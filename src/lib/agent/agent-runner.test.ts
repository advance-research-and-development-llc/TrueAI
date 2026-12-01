import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MockLanguageModelV3 } from 'ai/test'
import { z } from 'zod'
import { tool, type LanguageModel } from '@/lib/llm-runtime/ai-sdk'
import { AgentToolExecutor } from '@/lib/agent-tools'
import { __resetKvStoreForTests } from '@/lib/llm-runtime/kv-store'
import { __resetTraceCacheForTests, readTrace, setTraceEnabled } from './trace'
import { executeTrueAIAgentRun, extractInlineToolCalls } from './agent-runner'
import type { Agent } from '@/lib/types'

const baseAgent: Agent = {
  id: 'agent-1',
  name: 'Math Helper',
  goal: 'Compute (10 + 5) * 2',
  model: 'qwen-coder',
  tools: ['calculator'],
  createdAt: 1000,
  status: 'idle',
}

function makeStreamModel(chunks: unknown[], generateTextReply = 'The answer is 30.'): LanguageModel {
  return new MockLanguageModelV3({
    provider: 'test',
    modelId: 'mock',
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const c of chunks) controller.enqueue(c)
          controller.close()
        },
      }),
    }),
    doGenerate: async () => ({
      content: [{ type: 'text', text: generateTextReply }],
      finishReason: 'stop',
      usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      warnings: [],
    }),
  } as unknown as ConstructorParameters<typeof MockLanguageModelV3>[0]) as unknown as LanguageModel
}

describe('extractInlineToolCalls', () => {
  const allowed = new Set(['calculator', 'datetime'])

  it('extracts fenced JSON tool calls emitted by local GGUF servers', () => {
    const text = '```json\n{\n  "name": "calculator",\n  "arguments": { "input": "2+2" }\n}\n```'
    expect(extractInlineToolCalls(text, allowed)).toEqual([
      { name: 'calculator', arguments: { input: '2+2' } },
    ])
  })

  it('extracts <tool_call> XML-wrapped calls and bare JSON arrays', () => {
    const xml = '<tool_call>{"name":"calculator","arguments":{"input":"6*7"}}</tool_call>'
    expect(extractInlineToolCalls(xml, allowed)).toEqual([
      { name: 'calculator', arguments: { input: '6*7' } },
    ])

    const arr = '[{"name":"datetime","parameters":"iso"},{"name":"unknown","arguments":{}}]'
    expect(extractInlineToolCalls(arr, allowed)).toEqual([
      { name: 'datetime', arguments: { input: 'iso' } },
    ])
  })

  it('returns empty array for plain text, disallowed tools, or invalid JSON', () => {
    expect(extractInlineToolCalls('Just a normal answer.', allowed)).toEqual([])
    expect(extractInlineToolCalls('```json\n{"name":"evil","arguments":{}}\n```', allowed)).toEqual([])
    expect(extractInlineToolCalls('```json\n{not json}\n```', allowed)).toEqual([])
    expect(extractInlineToolCalls('', allowed)).toEqual([])
  })
})

describe('executeTrueAIAgentRun', () => {
  beforeEach(() => {
    __resetKvStoreForTests()
    __resetTraceCacheForTests()
  })

  it('executes inline JSON tool calls (local llama-server fallback) and synthesizes the final answer', async () => {
    await setTraceEnabled(true)
    const model = makeStreamModel(
      [
        { type: 'text-start', id: 't1' },
        {
          type: 'text-delta',
          id: 't1',
          delta: '```json\n{"name":"calculator","arguments":{"input":"(10+5)*2"}}\n```',
        },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 } },
      ],
      'The computed result is 30.',
    )

    const stepSnapshots: number[] = []
    const res = await executeTrueAIAgentRun({
      agent: baseAgent,
      runId: 'run-inline-1',
      model,
      executor: new AgentToolExecutor(),
      mcpTools: {},
      onStepsUpdate: (steps) => stepSnapshots.push(steps.length),
    })

    expect(res.finalResult).toBe('The computed result is 30.')
    expect(res.steps).toHaveLength(2)
    expect(res.steps[0].type).toBe('tool_call')
    expect(res.steps[0].toolName).toBe('calculator')
    expect(res.steps[0].toolOutput).toBe('Result: 30')
    expect(res.steps[0].success).toBe(true)
    expect(res.steps[1].type).toBe('decision')
    expect(stepSnapshots.length).toBeGreaterThanOrEqual(2)

    const trace = await readTrace()
    expect(trace.map((e) => e.kind)).toEqual([
      'run-start',
      'prompt',
      'tool-call',
      'tool-result',
      'run-end',
    ])
  })

  it('executes inline MCP extra tools and handles tool execution errors cleanly', async () => {
    const failingMcpTool = tool({
      description: 'Failing MCP tool',
      inputSchema: z.object({ q: z.string() }),
      execute: async () => {
        throw new Error('bridge offline')
      },
    }) as unknown as ReturnType<typeof import('./tool-loop-agent').buildAgentTools>[string]

    const model = makeStreamModel(
      [
        { type: 'text-start', id: 't1' },
        {
          type: 'text-delta',
          id: 't1',
          delta: '{"name":"mcp_bridge_search","arguments":{"q":"hi"}}',
        },
        { type: 'text-end', id: 't1' },
        { type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
      ],
      'The MCP tool reported an error.',
    )

    const res = await executeTrueAIAgentRun({
      agent: { ...baseAgent, tools: [] },
      runId: 'run-mcp-err',
      model,
      mcpTools: { mcp_bridge_search: failingMcpTool },
    })

    expect(res.steps[0].success).toBe(false)
    expect(res.steps[0].toolOutput).toBe('bridge offline')
    expect(res.finalResult).toBe('The MCP tool reported an error.')
  })

  it('throws and records trace error when the model stream emits an error part', async () => {
    await setTraceEnabled(true)
    const model = makeStreamModel([
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'partial...' },
      { type: 'error', error: new Error('upstream connection reset') },
    ])

    await expect(
      executeTrueAIAgentRun({
        agent: baseAgent,
        runId: 'run-err',
        model,
        mcpTools: {},
      }),
    ).rejects.toThrow('upstream connection reset')

    const trace = await readTrace()
    expect(trace.some((e) => e.kind === 'error')).toBe(true)
    expect(trace[trace.length - 1]).toMatchObject({ kind: 'run-end', data: { ok: false } })
  })

  it('records native AI-SDK tool-call, tool-result, and tool-error stream parts', async () => {
    await setTraceEnabled(true)
    const executor = new AgentToolExecutor()
    const spy = vi.spyOn(executor, 'executeTool').mockImplementation(async (t, input) => {
      if (t === 'calculator') return { success: true, output: `Result: ${input}` }
      throw new Error('tool boom')
    })

    let turn = 0
    const model = new MockLanguageModelV3({
      provider: 'test',
      modelId: 'mock-native',
      doStream: async () => {
        turn++
        const chunks =
          turn === 1
            ? [
                {
                  type: 'tool-call',
                  toolCallId: 'call-1',
                  toolName: 'calculator',
                  input: JSON.stringify({ input: '42' }),
                },
                {
                  type: 'tool-call',
                  toolCallId: 'call-2',
                  toolName: 'datetime',
                  input: JSON.stringify({ input: 'iso' }),
                },
                { type: 'finish', finishReason: 'tool-calls', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
              ]
            : [
                { type: 'text-start', id: 't1' },
                { type: 'text-delta', id: 't1', delta: 'Done with native tools.' },
                { type: 'text-end', id: 't1' },
                { type: 'finish', finishReason: 'stop', usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } },
              ]
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const c of chunks) controller.enqueue(c)
              controller.close()
            },
          }),
        }
      },
    } as unknown as ConstructorParameters<typeof MockLanguageModelV3>[0]) as unknown as LanguageModel

    const res = await executeTrueAIAgentRun({
      agent: { ...baseAgent, tools: ['calculator', 'datetime'] },
      runId: 'run-native-1',
      model,
      executor,
      mcpTools: {},
    })

    expect(spy).toHaveBeenCalledTimes(2)
    expect(res.finalResult).toBe('Done with native tools.')
    expect(res.steps.some((s) => s.toolName === 'calculator' && s.success === true)).toBe(true)
    expect(res.steps.some((s) => s.toolName === 'datetime' && s.success === false)).toBe(true)
    spy.mockRestore()
  })

  it('returns fallback message when stream produces empty text', async () => {
    const model = makeStreamModel([
      { type: 'finish', finishReason: 'stop', usage: { inputTokens: 2, outputTokens: 0, totalTokens: 2 } },
    ])
    const res = await executeTrueAIAgentRun({
      agent: baseAgent,
      runId: 'run-empty',
      model,
      mcpTools: {},
    })
    expect(res.finalResult).toMatch(/without producing a text response/)
  })
})
