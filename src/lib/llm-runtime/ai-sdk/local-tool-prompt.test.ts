import { describe, expect, it } from 'vitest'
import type { LanguageModelV3CallOptions, LanguageModelV3Message } from '@ai-sdk/provider'
import {
  extractStructuredToolCalls,
  formatToolPartsForLocalPrompt,
  formatToolsForLocalPrompt,
  hasFunctionTools,
} from './local-tool-prompt'

const SAMPLE_TOOLS: LanguageModelV3CallOptions['tools'] = [
  {
    type: 'function',
    name: 'calculator',
    description: 'Evaluate arithmetic',
    inputSchema: {
      type: 'object',
      properties: { input: { type: 'string' } },
      required: ['input'],
    },
  },
]

describe('local-tool-prompt', () => {
  it('detects function tools and formats prompt block', () => {
    expect(hasFunctionTools(undefined)).toBe(false)
    expect(hasFunctionTools([])).toBe(false)
    expect(hasFunctionTools(SAMPLE_TOOLS)).toBe(true)

    expect(formatToolsForLocalPrompt(undefined)).toBeNull()
    const block = formatToolsForLocalPrompt(SAMPLE_TOOLS)!
    expect(block).toContain('Available tools:')
    expect(block).toContain('- calculator: Evaluate arithmetic')
    expect(block).toContain('"properties"')
  })

  it('formats assistant tool-call and tool-result messages for multi-step loops', () => {
    const toolMsg: LanguageModelV3Message = {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          toolCallId: 'c1',
          toolName: 'calculator',
          output: { type: 'text', value: 'Result: 20' },
        },
      ],
    }
    expect(formatToolPartsForLocalPrompt(toolMsg)).toBe('Tool Result (calculator): Result: 20')

    const assistantMsg: LanguageModelV3Message = {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Calculating...' },
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'calculator',
          input: '{"input":"(2+3)*4"}',
        },
      ],
    }
    expect(formatToolPartsForLocalPrompt(assistantMsg)).toContain(
      'Tool Call (calculator): {"input":"(2+3)*4"}',
    )
  })

  it('extracts structured LanguageModelV3ToolCall parts from fenced JSON, XML tags, or bare JSON', () => {
    const fenced = '```json\n{"name":"calculator","arguments":{"input":"2+2"}}\n```'
    const c1 = extractStructuredToolCalls(fenced, SAMPLE_TOOLS)
    expect(c1).toHaveLength(1)
    expect(c1[0]).toMatchObject({
      type: 'tool-call',
      toolName: 'calculator',
      input: '{"input":"2+2"}',
    })

    const xml = '<tool_call>{"name":"calculator","parameters":"6*7"}</tool_call>'
    const c2 = extractStructuredToolCalls(xml, SAMPLE_TOOLS)
    expect(c2).toHaveLength(1)
    expect(c2[0].input).toBe('{"input":"6*7"}')

    // Ignores disallowed tools and plain prose
    expect(
      extractStructuredToolCalls('{"name":"unknown","arguments":{}}', SAMPLE_TOOLS),
    ).toEqual([])
    expect(extractStructuredToolCalls('The answer is 4.', SAMPLE_TOOLS)).toEqual([])
    expect(extractStructuredToolCalls(fenced, undefined)).toEqual([])
  })
})
