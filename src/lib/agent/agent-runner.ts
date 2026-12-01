/**
 * End-to-end agent execution runner for TrueAI.
 *
 * Bridges the UI (`src/App.tsx`) to `streamTrueAIAgentRun`, `AgentToolExecutor`,
 * opt-in MCP tools (`buildEnabledMcpTools`), and local-only tracing
 * (`src/lib/agent/trace.ts`).
 *
 * Local-first accuracy enhancement:
 *   When talking to local GGUF servers (e.g. `llama-server` without `--jinja`
 *   or small quantized models like Qwen-Coder / Llama 3.2), the model may emit
 *   tool calls inline as fenced JSON (` ```json {"name":..., "arguments":...} ``` `)
 *   or `<tool_call>...</tool_call>` blocks instead of OpenAI's structured
 *   `message.tool_calls` array. When native tool calls didn't trigger,
 *   `extractInlineToolCalls` detects valid calls against the active tool set,
 *   executes them locally (or via MCP), and runs a concise follow-up synthesis
 *   pass so the user receives the real computed answer instead of raw JSON.
 */

import type { Agent, AgentRun, AgentTool } from '@/lib/types'
import { generateText, getLanguageModel, type LanguageModel } from '@/lib/llm-runtime/ai-sdk'
import { AgentToolExecutor, toolExecutor as defaultExecutor } from '@/lib/agent-tools'
import { buildAgentTools, streamTrueAIAgentRun } from './tool-loop-agent'
import { buildEnabledMcpTools } from './mcp-client'
import { isTraceEnabled, recordTraceEvent } from './trace'

export interface InlineToolCall {
  name: string
  arguments: Record<string, unknown>
}

export interface ExecuteAgentRunOptions {
  agent: Agent
  runId: string
  defaultModel?: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  onStepsUpdate?: (steps: AgentRun['steps']) => void
  // Dependency-injection seams for deterministic testing
  model?: LanguageModel
  executor?: AgentToolExecutor
  mcpTools?: Record<string, ReturnType<typeof buildAgentTools>[string]>
}

export interface ExecuteAgentRunResult {
  steps: AgentRun['steps']
  finalResult: string
  tokensIn: number
  tokensOut: number
  modelId: string
}

function parseCandidateJson(raw: string): InlineToolCall[] {
  try {
    const parsed: unknown = JSON.parse(raw.trim())
    const items = Array.isArray(parsed) ? parsed : [parsed]
    const out: InlineToolCall[] = []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const obj = item as { name?: unknown; arguments?: unknown; parameters?: unknown }
      if (typeof obj.name !== 'string' || !obj.name.trim()) continue
      const rawArgs = obj.arguments ?? obj.parameters ?? {}
      const args =
        typeof rawArgs === 'string'
          ? (() => {
              try {
                const parsedArgs = JSON.parse(rawArgs)
                return parsedArgs && typeof parsedArgs === 'object'
                  ? (parsedArgs as Record<string, unknown>)
                  : { input: rawArgs }
              } catch {
                return { input: rawArgs }
              }
            })()
          : rawArgs && typeof rawArgs === 'object'
            ? (rawArgs as Record<string, unknown>)
            : {}
      out.push({ name: obj.name.trim(), arguments: args })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Extract inline JSON tool calls emitted in assistant text by local models
 * that do not populate OpenAI's structured `tool_calls` array. Only calls
 * whose `name` is in `allowedNames` are returned.
 */
export function extractInlineToolCalls(
  text: string,
  allowedNames: ReadonlySet<string>,
): InlineToolCall[] {
  const trimmed = text.trim()
  if (!trimmed || allowedNames.size === 0) return []

  const candidates: string[] = []

  // 1. `<tool_call>...</tool_call>` XML-style wrappers (Qwen / Hermes)
  for (const m of trimmed.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) {
    candidates.push(m[1])
  }

  // 2. Fenced ```json ... ``` or ``` ... ``` blocks
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)) {
    candidates.push(m[1])
  }

  // 3. Bare JSON object or array covering the entire message
  if (candidates.length === 0 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    candidates.push(trimmed)
  }

  const found: InlineToolCall[] = []
  for (const raw of candidates) {
    for (const call of parseCandidateJson(raw)) {
      if (allowedNames.has(call.name)) {
        found.push(call)
      }
    }
  }
  return found
}

function serializeToolInput(input: unknown): string {
  if (typeof input === 'string') return input
  if (
    input &&
    typeof input === 'object' &&
    'input' in input &&
    typeof (input as { input: unknown }).input === 'string'
  ) {
    return (input as { input: string }).input
  }
  return JSON.stringify(input ?? {})
}

function normalizeToolOutput(output: unknown): { text: string; success: boolean } {
  if (output && typeof output === 'object') {
    const obj = output as { success?: unknown; output?: unknown }
    const text =
      typeof obj.output === 'string' ? obj.output : JSON.stringify(output)
    const success = typeof obj.success === 'boolean' ? obj.success : true
    return { text, success }
  }
  return {
    text: typeof output === 'string' ? output : JSON.stringify(output ?? ''),
    success: true,
  }
}

/**
 * Execute an agent end to end using AI SDK streaming + local & MCP tools +
 * inline tool-call fallback for local GGUF servers + optional local tracing.
 */
export async function executeTrueAIAgentRun(
  opts: ExecuteAgentRunOptions,
): Promise<ExecuteAgentRunResult> {
  const { agent, runId, onStepsUpdate, abortSignal } = opts
  const executor = opts.executor ?? defaultExecutor
  const modelId = agent.model || opts.defaultModel || 'llama3.2'
  const tracingOn = await isTraceEnabled()

  if (tracingOn) {
    await recordTraceEvent(runId, 'run-start', { agentId: agent.id, goal: agent.goal })
    await recordTraceEvent(runId, 'prompt', { text: agent.goal })
  }

  const steps: AgentRun['steps'] = []
  const pendingToolStarts = new Map<string, { stepIndex: number; startedAt: number }>()

  try {
    const languageModel = opts.model ?? (await getLanguageModel(modelId))
    const mcpTools = opts.mcpTools ?? (await buildEnabledMcpTools({ signal: abortSignal }))
    const allTools = buildAgentTools({
      executor,
      tools: agent.tools,
      extraTools: mcpTools,
    })

    const result = streamTrueAIAgentRun(
      {
        model: languageModel,
        system: agent.systemPrompt || undefined,
        tools: agent.tools,
        extraTools: mcpTools,
        executor,
        budget: {
          maxWallTimeMs: Math.max(10_000, opts.timeoutMs ?? 120_000),
        },
      },
      { goal: agent.goal, abortSignal },
    )

    let finalResult = ''
    let sawNativeToolCall = false

    for await (const part of result.fullStream) {
      if (typeof part !== 'object' || part === null) continue
      const p = part as { type?: string }
      if (p.type === 'text-delta') {
        const tp = p as { text?: string; delta?: string }
        finalResult += tp.text ?? tp.delta ?? ''
      } else if (p.type === 'tool-call') {
        sawNativeToolCall = true
        const tc = p as { toolCallId?: string; toolName?: string; input?: unknown }
        const callId = tc.toolCallId ?? `tc-${Date.now()}-${steps.length}`
        const toolName = tc.toolName ?? 'tool'
        const stepIndex = steps.length
        pendingToolStarts.set(callId, { stepIndex, startedAt: Date.now() })
        steps.push({
          id: `step-${callId}`,
          type: 'tool_call',
          content: `Executing ${toolName}`,
          toolName: toolName as AgentTool,
          toolInput: serializeToolInput(tc.input),
          timestamp: Date.now(),
        })
        onStepsUpdate?.([...steps])
        if (tracingOn) {
          await recordTraceEvent(runId, 'tool-call', { name: toolName, input: tc.input })
        }
      } else if (p.type === 'tool-result') {
        const tr = p as { toolCallId?: string; toolName?: string; output?: unknown }
        const meta = tr.toolCallId ? pendingToolStarts.get(tr.toolCallId) : undefined
        const { text, success } = normalizeToolOutput(tr.output)
        if (meta && steps[meta.stepIndex]) {
          steps[meta.stepIndex] = {
            ...steps[meta.stepIndex],
            toolOutput: text,
            duration: Date.now() - meta.startedAt,
            success,
          }
          onStepsUpdate?.([...steps])
        }
        if (tracingOn) {
          await recordTraceEvent(runId, 'tool-result', {
            name: tr.toolName ?? 'tool',
            output: tr.output,
          })
        }
      } else if (p.type === 'tool-error') {
        const te = p as { toolCallId?: string; toolName?: string; error?: unknown }
        const meta = te.toolCallId ? pendingToolStarts.get(te.toolCallId) : undefined
        const errMsg = te.error instanceof Error ? te.error.message : String(te.error ?? 'Tool error')
        if (meta && steps[meta.stepIndex]) {
          steps[meta.stepIndex] = {
            ...steps[meta.stepIndex],
            toolOutput: errMsg,
            duration: Date.now() - meta.startedAt,
            success: false,
          }
          onStepsUpdate?.([...steps])
        }
        if (tracingOn) {
          await recordTraceEvent(runId, 'error', { name: te.toolName ?? 'tool', message: errMsg })
        }
      } else if (p.type === 'error') {
        const ep = p as { error?: unknown }
        throw ep.error instanceof Error
          ? ep.error
          : new Error(String(ep.error ?? 'Agent stream error'))
      }
    }

    if (!finalResult.trim()) {
      finalResult = (await result.text) || ''
    }

    // Fallback for local models (e.g. llama-server without --jinja) that emit
    // JSON tool calls as plain text instead of structured `tool_calls`.
    if (!sawNativeToolCall && finalResult.trim()) {
      const allowedNames = new Set(Object.keys(allTools))
      const inlineCalls = extractInlineToolCalls(finalResult, allowedNames)
      if (inlineCalls.length > 0) {
        const toolSummaries: string[] = []
        for (let idx = 0; idx < inlineCalls.length; idx++) {
          const call = inlineCalls[idx]
          const tDef = allTools[call.name] as unknown as {
            execute?: (args: Record<string, unknown>, ctx?: { abortSignal?: AbortSignal }) => Promise<unknown>
          }
          const startedAt = Date.now()
          const stepIndex = steps.length
          steps.push({
            id: `step-inline-${startedAt}-${idx}`,
            type: 'tool_call',
            content: `Executing ${call.name}`,
            toolName: call.name as AgentTool,
            toolInput: serializeToolInput(call.arguments),
            timestamp: startedAt,
          })
          onStepsUpdate?.([...steps])
          if (tracingOn) {
            await recordTraceEvent(runId, 'tool-call', { name: call.name, input: call.arguments })
          }

          try {
            const rawOut = tDef?.execute
              ? await tDef.execute(call.arguments, { abortSignal })
              : { success: false, output: `Tool "${call.name}" is not executable` }
            const { text, success } = normalizeToolOutput(rawOut)
            steps[stepIndex] = {
              ...steps[stepIndex],
              toolOutput: text,
              duration: Date.now() - startedAt,
              success,
            }
            toolSummaries.push(`Tool ${call.name} (${success ? 'ok' : 'error'}): ${text}`)
            if (tracingOn) {
              await recordTraceEvent(runId, 'tool-result', { name: call.name, output: rawOut })
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            steps[stepIndex] = {
              ...steps[stepIndex],
              toolOutput: msg,
              duration: Date.now() - startedAt,
              success: false,
            }
            toolSummaries.push(`Tool ${call.name} (error): ${msg}`)
            if (tracingOn) {
              await recordTraceEvent(runId, 'error', { name: call.name, message: msg })
            }
          }
          onStepsUpdate?.([...steps])
        }

        // Synthesize a clean final answer grounded in the actual tool results.
        const synthesis = await generateText({
          model: languageModel,
          system: agent.systemPrompt || undefined,
          prompt:
            `Goal: ${agent.goal}\n\nTool results:\n${toolSummaries.join('\n')}\n\n` +
            'Provide a clear, concise final answer based on these tool results.',
          abortSignal,
        })
        finalResult = synthesis.text.trim() || toolSummaries.join('\n')
      }
    }

    if (!finalResult.trim()) {
      finalResult = 'Agent finished without producing a text response.'
    }

    steps.push({
      id: `step-${Date.now()}-final`,
      type: 'decision',
      content: finalResult,
      timestamp: Date.now(),
    })
    onStepsUpdate?.([...steps])

    const tokensIn = Math.ceil(
      (agent.goal.length +
        (agent.systemPrompt?.length ?? 0) +
        steps.reduce((acc, s) => acc + (s.toolOutput?.length ?? 0), 0)) /
        4,
    )
    const tokensOut = Math.ceil(finalResult.length / 4)

    if (tracingOn) {
      await recordTraceEvent(runId, 'run-end', { ok: true, stepsCount: steps.length })
    }

    return { steps, finalResult, tokensIn, tokensOut, modelId }
  } catch (err) {
    if (tracingOn) {
      const message = err instanceof Error ? err.message : String(err)
      await recordTraceEvent(runId, 'error', { message })
      await recordTraceEvent(runId, 'run-end', { ok: false })
    }
    throw err
  }
}
