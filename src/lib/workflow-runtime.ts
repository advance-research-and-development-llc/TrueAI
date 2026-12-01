/**
 * Real workflow executor. Replaces the previous `executeWorkflow` stub
 * in `src/App.tsx` (which only fired a toast). Walks the workflow's
 * directed graph from the `start` node along edges, executing each
 * `agent` / `tool` / `decision` / `loop` node with the existing
 * `AgentToolExecutor` and the LLM client. State is intentionally pure
 * here so it's straightforward to unit-test; the App-level wrapper is
 * responsible for persisting `WorkflowExecution` records and recording
 * cost entries.
 *
 * Design notes:
 *  - Each non-control node receives the previous node's output as
 *    its input. Initial input is the empty string.
 *  - Decision nodes evaluate `data.condition` via a safe, zero-eval
 *    recursive-descent expression evaluator with `last` (string) and
 *    `vars` (Record<string, unknown>) in scope. A truthy result picks the
 *    edge whose `condition === 'true'` (or the first outgoing edge
 *    when none match); a falsy result picks `'false'` / second edge.
 *  - Loop nodes iterate their (single) outgoing edge `iterations`
 *    times; after the last iteration the runtime resumes after the
 *    loop. We enforce a hard `maxSteps` cap (default 100) so a
 *    malformed graph can't run forever.
 *  - `parallel` / `merge` are recorded as pass-through in this v1.
 */

import type { Workflow, WorkflowEdge, WorkflowNode } from './workflow-types'
import type { AgentTool } from './types'
import { toolExecutor as defaultToolExecutor } from './agent-tools'

type NodeType = WorkflowNode['type']

export interface WorkflowRunStep {
  /** Unique id within the run. */
  id: string
  nodeId: string
  nodeType: NodeType
  label: string
  input: string
  output: string
  success: boolean
  startedAt: number
  duration: number
  error?: string
  /** For agent/tool nodes that called the LLM, populated. */
  tokensIn?: number
  tokensOut?: number
  model?: string
}

export interface WorkflowRunResult {
  status: 'completed' | 'error' | 'cancelled'
  steps: WorkflowRunStep[]
  /** Map of nodeId → last output produced by that node. */
  results: Record<string, string>
  error?: string
  tokensIn: number
  tokensOut: number
  /** Set of distinct model ids used by agent nodes during the run. */
  modelsUsed: string[]
}

export interface WorkflowAgent {
  id: string
  name?: string
  goal?: string
  /** Maps to `Agent.systemPrompt` on the app-level `Agent` type. */
  systemPrompt?: string
  model?: string
}

export interface WorkflowRuntimeDeps {
  /** Agent-tool executor. Defaults to the singleton from `agent-tools.ts`. */
  toolExecutor?: {
    executeTool(tool: AgentTool, input: string): Promise<{ success: boolean; output: string }>
  }
  /** LLM call. Defaults to `globalThis.spark.llm` (the local-runtime shim). */
  llm?: (prompt: string, model: string) => Promise<string>
  /** Resolves a workflow `agent` node's referenced agent. */
  resolveAgent?: (agentId: string) => WorkflowAgent | undefined
  /** Default model used when an agent node has no `agentId` or no model. */
  defaultModel?: string
  /** Hard cap on executed steps to bound malformed graphs. Default 100. */
  maxSteps?: number
  /** Per-step progress callback. */
  onStep?: (step: WorkflowRunStep) => void
}

/** Internal: pick the next node id from `current` along outgoing edges. */
function outgoing(edges: WorkflowEdge[], from: string): WorkflowEdge[] {
  return edges.filter(e => e.source === from)
}

type CondToken =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'id'; value: string }
  | { type: 'op'; value: string }

const FORBIDDEN_PROPS = new Set(['__proto__', 'constructor', 'prototype'])

function tokenizeCondition(expr: string): CondToken[] {
  const tokens: CondToken[] = []
  let i = 0
  while (i < expr.length) {
    const ch = expr[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const three = expr.slice(i, i + 3)
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'op', value: three })
      i += 3
      continue
    }
    const two = expr.slice(i, i + 2)
    if (two === '&&' || two === '||' || two === '==' || two === '!=' || two === '<=' || two === '>=') {
      tokens.push({ type: 'op', value: two })
      i += 2
      continue
    }
    if ('()[].,!<>+-*/'.includes(ch)) {
      tokens.push({ type: 'op', value: ch })
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      let str = ''
      while (i < expr.length && expr[i] !== quote) {
        if (expr[i] === '\\' && i + 1 < expr.length) {
          i++
          str += expr[i]
        } else {
          str += expr[i]
        }
        i++
      }
      if (i >= expr.length) throw new Error('Unterminated string literal')
      i++
      tokens.push({ type: 'str', value: str })
      continue
    }
    if (/[0-9]/.test(ch)) {
      const start = i
      while (i < expr.length && /[0-9.]/.test(expr[i])) i++
      const n = Number(expr.slice(start, i))
      if (!Number.isFinite(n)) throw new Error('Invalid number')
      tokens.push({ type: 'num', value: n })
      continue
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i
      while (i < expr.length && /[a-zA-Z0-9_$]/.test(expr[i])) i++
      tokens.push({ type: 'id', value: expr.slice(start, i) })
      continue
    }
    throw new Error(`Unexpected character "${ch}"`)
  }
  return tokens
}

/**
 * Evaluate a decision condition with a safe, zero-eval recursive-descent
 * parser (no `eval` / `new Function`, blocking prototype access and global
 * escapes). Returns `true` on empty or malformed expressions so a typo
 * doesn't dead-end the run.
 */
export function evalCondition(
  expr: string | undefined,
  last: string,
  vars: Record<string, unknown>,
): boolean {
  if (!expr || !expr.trim()) return true
  try {
    const tokens = tokenizeCondition(expr)
    let pos = 0
    const peek = () => tokens[pos]
    const consumeOp = (op: string): boolean => {
      const t = tokens[pos]
      if (t && t.type === 'op' && t.value === op) {
        pos++
        return true
      }
      return false
    }

    const parseOr = (): unknown => {
      let left = parseAnd()
      while (consumeOp('||')) {
        const right = parseAnd()
        left = left || right
      }
      return left
    }

    const parseAnd = (): unknown => {
      let left = parseEquality()
      while (consumeOp('&&')) {
        const right = parseEquality()
        left = left && right
      }
      return left
    }

    const parseEquality = (): unknown => {
      let left = parseComparison()
      while (true) {
        if (consumeOp('===')) left = left === parseComparison()
        else if (consumeOp('!==')) left = left !== parseComparison()
        else if (consumeOp('==')) left = left == parseComparison()
        else if (consumeOp('!=')) left = left != parseComparison()
        else break
      }
      return left
    }

    const parseComparison = (): unknown => {
      let left = parseAdditive()
      while (true) {
        if (consumeOp('<=')) left = Number(left) <= Number(parseAdditive())
        else if (consumeOp('>=')) left = Number(left) >= Number(parseAdditive())
        else if (consumeOp('<')) left = Number(left) < Number(parseAdditive())
        else if (consumeOp('>')) left = Number(left) > Number(parseAdditive())
        else break
      }
      return left
    }

    const parseAdditive = (): unknown => {
      let left = parseMultiplicative()
      while (true) {
        if (consumeOp('+')) {
          const right = parseMultiplicative()
          left =
            typeof left === 'string' || typeof right === 'string'
              ? String(left) + String(right)
              : Number(left) + Number(right)
        } else if (consumeOp('-')) {
          left = Number(left) - Number(parseMultiplicative())
        } else {
          break
        }
      }
      return left
    }

    const parseMultiplicative = (): unknown => {
      let left = parseUnary()
      while (true) {
        if (consumeOp('*')) left = Number(left) * Number(parseUnary())
        else if (consumeOp('/')) left = Number(left) / Number(parseUnary())
        else break
      }
      return left
    }

    const parseUnary = (): unknown => {
      if (consumeOp('!')) return !parseUnary()
      if (consumeOp('-')) return -Number(parseUnary())
      if (consumeOp('+')) return +Number(parseUnary())
      return parsePostfix()
    }

    const parsePostfix = (): unknown => {
      let target = parsePrimary()
      while (true) {
        if (consumeOp('.')) {
          const propTok = tokens[pos]
          if (!propTok || propTok.type !== 'id') throw new Error('Expected property name')
          pos++
          const prop = propTok.value
          if (FORBIDDEN_PROPS.has(prop)) throw new Error('Forbidden property')
          // Allow safe read-only string methods when followed by `(...)`.
          if (consumeOp('(')) {
            const args: unknown[] = []
            if (!consumeOp(')')) {
              args.push(parseOr())
              while (consumeOp(',')) args.push(parseOr())
              if (!consumeOp(')')) throw new Error('Expected ")"')
            }
            const s = typeof target === 'string' ? target : ''
            if (prop === 'includes') target = s.includes(String(args[0] ?? ''))
            else if (prop === 'startsWith') target = s.startsWith(String(args[0] ?? ''))
            else if (prop === 'endsWith') target = s.endsWith(String(args[0] ?? ''))
            else if (prop === 'toLowerCase') target = s.toLowerCase()
            else if (prop === 'toUpperCase') target = s.toUpperCase()
            else if (prop === 'trim') target = s.trim()
            else throw new Error(`Unsupported method "${prop}"`)
          } else if (prop === 'length' && (typeof target === 'string' || Array.isArray(target))) {
            target = target.length
          } else if (target && typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, prop)) {
            target = (target as Record<string, unknown>)[prop]
          } else {
            target = undefined
          }
        } else if (consumeOp('[')) {
          const key = String(parseOr())
          if (!consumeOp(']')) throw new Error('Expected "]"')
          if (FORBIDDEN_PROPS.has(key)) throw new Error('Forbidden property')
          if (target && typeof target === 'object' && Object.prototype.hasOwnProperty.call(target, key)) {
            target = (target as Record<string, unknown>)[key]
          } else {
            target = undefined
          }
        } else {
          break
        }
      }
      return target
    }

    const parsePrimary = (): unknown => {
      const t = peek()
      if (!t) throw new Error('Unexpected end of expression')
      if (t.type === 'num' || t.type === 'str') {
        pos++
        return t.value
      }
      if (t.type === 'id') {
        pos++
        if (t.value === 'true') return true
        if (t.value === 'false') return false
        if (t.value === 'null') return null
        if (t.value === 'undefined') return undefined
        if (t.value === 'last') return last
        if (t.value === 'vars') return vars
        throw new Error(`Unknown identifier "${t.value}"`)
      }
      if (consumeOp('(')) {
        const val = parseOr()
        if (!consumeOp(')')) throw new Error('Missing closing parenthesis')
        return val
      }
      throw new Error('Unexpected token')
    }

    const result = parseOr()
    if (pos !== tokens.length) throw new Error('Unexpected trailing tokens')
    return Boolean(result)
  } catch {
    return true
  }
}

function pickDecisionEdge(
  edges: WorkflowEdge[],
  branch: boolean,
): WorkflowEdge | undefined {
  if (edges.length === 0) return undefined
  // Prefer an edge explicitly labelled 'true' / 'false'.
  const wanted = branch ? 'true' : 'false'
  const labelled = edges.find(
    e => (e.label ?? '').toLowerCase() === wanted ||
         (e.condition ?? '').toLowerCase() === wanted,
  )
  if (labelled) return labelled
  // Otherwise: 1st edge for true, 2nd for false (or first if only one).
  return branch ? edges[0] : edges[1] ?? edges[0]
}

interface NodeExecResult {
  output: string
  success: boolean
  error?: string
  /** True/false result of a decision node condition evaluation. */
  branch?: boolean
  tokensIn?: number
  tokensOut?: number
  model?: string
}

function estimateTokens(s: string): number {
  // Same heuristic as runAgent / sendMessage in App.tsx.
  return Math.ceil(s.length / 4)
}

async function executeNode(
  node: WorkflowNode,
  input: string,
  deps: Required<Omit<WorkflowRuntimeDeps, 'onStep'>> & Pick<WorkflowRuntimeDeps, 'onStep'>,
  vars: Record<string, unknown>,
): Promise<NodeExecResult> {
  switch (node.type) {
    case 'start':
    case 'end':
    case 'merge':
    case 'parallel':
      return { output: input, success: true }

    case 'tool': {
      const toolName = (node.data?.toolName ?? '') as AgentTool
      if (!toolName) {
        return { output: '', success: false, error: 'tool node missing toolName' }
      }
      const toolInput =
        typeof node.data?.config?.input === 'string'
          ? (node.data.config.input as string)
          : input
      const res = await deps.toolExecutor.executeTool(toolName, toolInput)
      return { output: res.output, success: res.success }
    }

    case 'agent': {
      const agentId = node.data?.agentId
      const agent = agentId ? deps.resolveAgent(agentId) : undefined
      const model = agent?.model ?? deps.defaultModel
      const goal = agent?.goal ?? node.data?.label ?? ''
      const instructions = agent?.systemPrompt ?? ''
      const prompt =
        `You are an AI agent inside a workflow step.\n` +
        (instructions ? `Instructions: ${instructions}\n` : '') +
        (goal ? `Goal: ${goal}\n` : '') +
        (input ? `Input from previous step:\n${input}\n` : '') +
        `Respond with the result of this step in 1-3 sentences.`
      try {
        const out = await deps.llm(prompt, model)
        return {
          output: out,
          success: true,
          tokensIn: estimateTokens(prompt),
          tokensOut: estimateTokens(out),
          model,
        }
      } catch (err) {
        return {
          output: '',
          success: false,
          error: err instanceof Error ? err.message : String(err),
          model,
        }
      }
    }

    case 'decision': {
      // Output mirrors the input; the branch decision is carried in the
      // dedicated `branch` field rather than overloading `error`.
      const branch = evalCondition(node.data?.condition, input, vars)
      return { output: input, success: true, branch }
    }

    case 'loop': {
      // Loop control is handled by the run loop using `data.iterations`;
      // executing the node itself is a pass-through.
      return { output: input, success: true }
    }

    default:
      return { output: input, success: true }
  }
}

/**
 * Execute `workflow` to completion (or step cap / error) and return a
 * structured result. Pure with respect to React state — the caller
 * persists the run record and dispatches cost tracking.
 */
export async function runWorkflow(
  workflow: Workflow,
  rawDeps: WorkflowRuntimeDeps = {},
): Promise<WorkflowRunResult> {
  const deps: Required<Omit<WorkflowRuntimeDeps, 'onStep'>> &
    Pick<WorkflowRuntimeDeps, 'onStep'> = {
    toolExecutor: rawDeps.toolExecutor ?? defaultToolExecutor,
    llm:
      rawDeps.llm ??
      (async (prompt, model) => {
        // Lazy reference to globalThis.spark.llm so tests can override
        // by passing `llm` in deps without needing a global mock.
        const g = globalThis as unknown as {
          spark?: { llm?: (p: string, m: string) => Promise<string> }
        }
        if (g.spark?.llm) return g.spark.llm(prompt, model)
        throw new Error('No LLM client available (spark.llm undefined)')
      }),
    resolveAgent: rawDeps.resolveAgent ?? (() => undefined),
    defaultModel: rawDeps.defaultModel ?? 'gpt-4o-mini',
    maxSteps: rawDeps.maxSteps ?? 100,
    onStep: rawDeps.onStep,
  }

  const steps: WorkflowRunStep[] = []
  const results: Record<string, string> = {}
  const vars: Record<string, unknown> = { ...(workflow.variables ?? {}) }
  const modelsUsed = new Set<string>()
  let tokensIn = 0
  let tokensOut = 0

  if (!workflow.nodes || workflow.nodes.length === 0) {
    return {
      status: 'error',
      steps,
      results,
      error: 'workflow has no nodes',
      tokensIn,
      tokensOut,
      modelsUsed: [],
    }
  }

  // Start at the first `start` node, or the first node if no explicit start.
  const startNode =
    workflow.nodes.find(n => n.type === 'start') ?? workflow.nodes[0]
  let currentId: string | undefined = startNode.id
  let lastOutput = ''

  // Loop counters: nodeId → remaining iterations.
  const loopRemaining = new Map<string, number>()

  while (currentId && steps.length < deps.maxSteps) {
    const node = workflow.nodes.find(n => n.id === currentId)
    if (!node) {
      return {
        status: 'error',
        steps,
        results,
        error: `dangling edge to missing node ${currentId}`,
        tokensIn,
        tokensOut,
        modelsUsed: [...modelsUsed],
      }
    }

    const startedAt = Date.now()
    const exec = await executeNode(node, lastOutput, deps, vars)
    const duration = Date.now() - startedAt

    const step: WorkflowRunStep = {
      id: `wfstep-${startedAt}-${steps.length}`,
      nodeId: node.id,
      nodeType: node.type,
      label: node.data?.label ?? node.type,
      input: lastOutput,
      output: exec.output,
      success: exec.success,
      startedAt,
      duration,
      error: node.type === 'decision' ? undefined : exec.error,
      tokensIn: exec.tokensIn,
      tokensOut: exec.tokensOut,
      model: exec.model,
    }
    steps.push(step)
    deps.onStep?.(step)
    results[node.id] = exec.output
    if (exec.tokensIn) tokensIn += exec.tokensIn
    if (exec.tokensOut) tokensOut += exec.tokensOut
    if (exec.model) modelsUsed.add(exec.model)

    if (!exec.success && node.type !== 'decision') {
      return {
        status: 'error',
        steps,
        results,
        error: exec.error ?? `node ${node.id} failed`,
        tokensIn,
        tokensOut,
        modelsUsed: [...modelsUsed],
      }
    }

    if (node.type === 'end') {
      return {
        status: 'completed',
        steps,
        results,
        tokensIn,
        tokensOut,
        modelsUsed: [...modelsUsed],
      }
    }

    lastOutput = exec.output

    // Decide where to go next.
    const nextEdges = outgoing(workflow.edges, node.id)
    if (nextEdges.length === 0) {
      // No outgoing edges: terminate cleanly.
      return {
        status: 'completed',
        steps,
        results,
        tokensIn,
        tokensOut,
        modelsUsed: [...modelsUsed],
      }
    }

    if (node.type === 'decision') {
      // exec.branch is the boolean result of the condition — see executeNode.
      const branch = exec.branch ?? false
      const edge = pickDecisionEdge(nextEdges, branch)
      currentId = edge?.target
      continue
    }

    if (node.type === 'loop') {
      const requested = Math.max(0, node.data?.iterations ?? 1)
      const remaining = loopRemaining.has(node.id)
        ? loopRemaining.get(node.id)!
        : requested
      if (remaining > 0) {
        loopRemaining.set(node.id, remaining - 1)
        // Body edge: prefer one labelled 'body', else first; loop-exit
        // edge: labelled 'exit'/'done', else last (when 2+ exist).
        const bodyEdge =
          nextEdges.find(e => /^(body|loop|continue)$/i.test(e.label ?? '')) ??
          nextEdges[0]
        currentId = bodyEdge.target
      } else {
        loopRemaining.delete(node.id)
        const exitEdge =
          nextEdges.find(e => /^(exit|done|out|after)$/i.test(e.label ?? '')) ??
          nextEdges[nextEdges.length - 1]
        currentId = exitEdge.target
      }
      continue
    }

    // Default: take the first outgoing edge.
    currentId = nextEdges[0].target
  }

  if (steps.length >= deps.maxSteps) {
    return {
      status: 'error',
      steps,
      results,
      error: `workflow exceeded max steps (${deps.maxSteps})`,
      tokensIn,
      tokensOut,
      modelsUsed: [...modelsUsed],
    }
  }

  return {
    status: 'completed',
    steps,
    results,
    tokensIn,
    tokensOut,
    modelsUsed: [...modelsUsed],
  }
}
