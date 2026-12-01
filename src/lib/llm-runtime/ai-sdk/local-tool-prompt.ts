/**
 * Prompt-level tool-calling bridge for TrueAI's on-device runtimes
 * (`local-native` via Android JNI llama.cpp and `local-wasm` via @wllama/wllama).
 *
 * Neither llama.cpp's raw completion API nor wllama natively emits OpenAI
 * `tool_calls` arrays. When a caller (such as `ToolLoopAgent` or
 * `streamTrueAIAgentRun`) supplies function `tools`, this module:
 *   1. Injects a compact tool-specification instruction block into the prompt.
 *   2. Renders prior `tool-call` / `tool-result` turns into readable transcript
 *      lines so multi-step loops see real tool outputs on subsequent turns.
 *   3. Parses inline JSON / `<tool_call>` blocks from model output back into
 *      native `LanguageModelV3ToolCall` parts so the Vercel AI SDK executes
 *      tools offline with zero HTTP server required.
 *
 * When `callOpts.tools` is absent or empty, this module is a complete no-op so
 * normal chat prompts remain byte-identical to pre-existing behaviour.
 */

import type {
  LanguageModelV3CallOptions,
  LanguageModelV3FunctionTool,
  LanguageModelV3Message,
  LanguageModelV3ToolCall,
} from '@ai-sdk/provider'

function getFunctionTools(
  tools?: LanguageModelV3CallOptions['tools'],
): LanguageModelV3FunctionTool[] {
  if (!Array.isArray(tools) || tools.length === 0) return []
  return tools.filter(
    (t): t is LanguageModelV3FunctionTool => t?.type === 'function' && typeof t.name === 'string',
  )
}

export function hasFunctionTools(tools?: LanguageModelV3CallOptions['tools']): boolean {
  return getFunctionTools(tools).length > 0
}

/**
 * Render a compact, model-friendly tool declaration block for on-device GGUF
 * models. Returns `null` when no function tools are declared.
 */
export function formatToolsForLocalPrompt(
  tools?: LanguageModelV3CallOptions['tools'],
): string | null {
  const fnTools = getFunctionTools(tools)
  if (fnTools.length === 0) return null

  const lines = ['Available tools:']
  for (const t of fnTools) {
    const desc = t.description ? `: ${t.description}` : ''
    const schema = t.inputSchema ? ` Parameters: ${JSON.stringify(t.inputSchema)}` : ''
    lines.push(`- ${t.name}${desc}${schema}`)
  }
  lines.push(
    'When you need a tool, reply ONLY with a JSON object: {"name": "<tool_name>", "arguments": { ... }}',
    'Once you have the tool results, answer the user directly in plain text.',
  )
  return lines.join('\n')
}

function serializeToolOutput(output: unknown): string {
  if (typeof output === 'string') return output
  if (output && typeof output === 'object') {
    const obj = output as { type?: string; value?: unknown }
    if (obj.type === 'text' && typeof obj.value === 'string') return obj.value
    if (obj.type === 'json' && 'value' in obj) return JSON.stringify(obj.value)
    return JSON.stringify(output)
  }
  return String(output ?? '')
}

/**
 * Format an assistant or tool message's tool-call / tool-result parts into
 * plain text for on-device multi-step tool loops.
 */
export function formatToolPartsForLocalPrompt(message: LanguageModelV3Message): string {
  if (message.role === 'tool') {
    const lines: string[] = []
    for (const part of message.content) {
      if (part.type === 'tool-result') {
        lines.push(`Tool Result (${part.toolName}): ${serializeToolOutput(part.output)}`)
      }
    }
    return lines.join('\n')
  }
  if (message.role === 'assistant') {
    const parts: string[] = []
    for (const part of message.content) {
      if (part.type === 'text') {
        if (part.text) parts.push(part.text)
      } else if (part.type === 'tool-call') {
        const serializedInput =
          typeof part.input === 'string' ? part.input : JSON.stringify(part.input ?? {})
        parts.push(`Tool Call (${part.toolName}): ${serializedInput}`)
      }
    }
    return parts.join('\n')
  }
  return ''
}

let callCounter = 0

function parseJsonCandidates(raw: string): Array<{ name: string; args: Record<string, unknown> }> {
  try {
    const parsed: unknown = JSON.parse(raw.trim())
    const list = Array.isArray(parsed) ? parsed : [parsed]
    const out: Array<{ name: string; args: Record<string, unknown> }> = []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const obj = item as { name?: unknown; arguments?: unknown; parameters?: unknown }
      if (typeof obj.name !== 'string' || !obj.name.trim()) continue
      const rawArgs = obj.arguments ?? obj.parameters ?? {}
      const args =
        typeof rawArgs === 'string'
          ? (() => {
              try {
                const p = JSON.parse(rawArgs)
                return p && typeof p === 'object' ? (p as Record<string, unknown>) : { input: rawArgs }
              } catch {
                return { input: rawArgs }
              }
            })()
          : rawArgs && typeof rawArgs === 'object'
            ? (rawArgs as Record<string, unknown>)
            : {}
      out.push({ name: obj.name.trim(), args })
    }
    return out
  } catch {
    return []
  }
}

/**
 * Parse inline tool calls (`<tool_call>...</tool_call>`, fenced JSON, or bare
 * JSON) emitted by an on-device model into native `LanguageModelV3ToolCall`
 * parts, restricted strictly to declared function tool names.
 */
export function extractStructuredToolCalls(
  text: string,
  tools?: LanguageModelV3CallOptions['tools'],
): LanguageModelV3ToolCall[] {
  const fnTools = getFunctionTools(tools)
  if (fnTools.length === 0) return []
  const allowed = new Set(fnTools.map((t) => t.name))
  const trimmed = text.trim()
  if (!trimmed) return []

  const rawBlocks: string[] = []
  for (const m of trimmed.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi)) {
    rawBlocks.push(m[1])
  }
  for (const m of trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)\s*```/gi)) {
    rawBlocks.push(m[1])
  }
  if (rawBlocks.length === 0 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    rawBlocks.push(trimmed)
  }

  const calls: LanguageModelV3ToolCall[] = []
  for (const block of rawBlocks) {
    for (const parsed of parseJsonCandidates(block)) {
      if (!allowed.has(parsed.name)) continue
      callCounter += 1
      calls.push({
        type: 'tool-call',
        toolCallId: `local_call_${callCounter}`,
        toolName: parsed.name,
        input: JSON.stringify(parsed.args),
      })
    }
  }
  return calls
}
