/**
 * Browser- & Capacitor-safe Streamable HTTP MCP (Model Context Protocol)
 * client + opt-in server registry for TrueAI.
 *
 * Why HTTP instead of stdio?
 *   TrueAI runs inside a Vite browser / Capacitor Android WebView where
 *   `child_process` and stdio pipes do not exist. This client speaks the
 *   MCP Streamable HTTP JSON-RPC 2.0 transport (`POST` with JSON or SSE
 *   responses) so TrueAI's in-app agents can connect directly to:
 *     - Local MCP bridges (e.g. `npm run mcp:bridge` on 127.0.0.1:8787/mcp)
 *     - Any LAN/local Streamable HTTP MCP server configured by the user
 *
 * Local-first & security guarantees:
 *   1. Strictly opt-in: zero servers are configured by default and zero
 *      network requests are made unless the user adds and enables a server.
 *   2. Credential isolation: optional bearer auth tokens live exclusively
 *      in `secureStorage` under `__mcp_server_token__:<id>` — never inside
 *      `kvStore`'s non-sensitive server list and never in `localStorage`.
 *   3. URL validation: only `http:` and `https:` endpoints are permitted.
 */

import { z } from 'zod'
import { tool } from '@/lib/llm-runtime/ai-sdk'
import { kvStore } from '@/lib/llm-runtime/kv-store'
import { secureStorage } from '@/lib/native/secure-storage'

export const MCP_SERVERS_STORAGE_KEY = '__mcp_servers__'
export const MCP_SERVER_TOKEN_PREFIX = '__mcp_server_token__:'
export const MCP_PROTOCOL_VERSION = '2024-11-05'
const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TOOL_OUTPUT_CHARS = 32_768

export interface McpServerConfig {
  id: string
  name: string
  url: string
  enabled: boolean
  timeoutMs?: number
}

export interface McpToolSchema {
  type?: string
  properties?: Record<string, { type?: string; description?: string }>
  required?: string[]
  [key: string]: unknown
}

export interface McpRemoteTool {
  name: string
  description?: string
  inputSchema?: McpToolSchema
}

export interface McpServerInfo {
  name?: string
  version?: string
}

export interface McpCallToolResult {
  content: Array<{ type: string; text?: string; [key: string]: unknown }>
  isError?: boolean
}

export interface McpProbeResult {
  ok: boolean
  serverInfo?: McpServerInfo | null
  tools: McpRemoteTool[]
  latencyMs: number
  error?: string
}

interface JsonRpcResponse<T = unknown> {
  jsonrpc?: string
  id?: number | string | null
  result?: T
  error?: { code: number; message: string; data?: unknown }
}

/** Validate that a user-supplied MCP endpoint uses http: or https:. */
export function validateMcpServerUrl(rawUrl: string): URL {
  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new Error(`Invalid MCP server URL: "${rawUrl}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`MCP server URL must use http:// or https:// (got ${parsed.protocol})`)
  }
  return parsed
}

/** Parse either a direct JSON body or an SSE (`text/event-stream`) payload. */
export function parseMcpHttpPayload<T = unknown>(
  bodyText: string,
  contentType: string,
): JsonRpcResponse<T> {
  const trimmed = bodyText.trim()
  if (!trimmed) {
    throw new Error('MCP server returned an empty response body')
  }
  const isSse =
    contentType.toLowerCase().includes('text/event-stream') ||
    trimmed.startsWith('event:') ||
    trimmed.startsWith('data:')

  if (!isSse) {
    return JSON.parse(trimmed) as JsonRpcResponse<T>
  }

  // Extract JSON-RPC payloads from SSE `data:` lines; return the last
  // message carrying an `id` (or the last valid JSON object).
  let lastParsed: JsonRpcResponse<T> | null = null
  const blocks = trimmed.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const dataLines = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .filter((line) => line.length > 0 && line !== '[DONE]')
    if (dataLines.length === 0) continue
    try {
      const parsed = JSON.parse(dataLines.join('\n')) as JsonRpcResponse<T>
      lastParsed = parsed
      if (parsed.id !== undefined && parsed.id !== null) {
        return parsed
      }
    } catch {
      // Ignore non-JSON keepalive/comment frames.
    }
  }
  if (lastParsed) return lastParsed
  throw new Error('MCP SSE stream contained no valid JSON-RPC message')
}

export class McpHttpClient {
  private readonly url: string
  private readonly token?: string
  private readonly timeoutMs: number
  private readonly fetchImpl: typeof fetch
  private nextId = 1
  private sessionId: string | null = null
  private initialized = false
  public serverInfo: McpServerInfo | null = null

  constructor(opts: {
    url: string
    token?: string
    timeoutMs?: number
    fetchImpl?: typeof fetch
  }) {
    const parsed = validateMcpServerUrl(opts.url)
    this.url = parsed.toString()
    this.token = opts.token?.trim() || undefined
    this.timeoutMs =
      typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0
        ? opts.timeoutMs
        : DEFAULT_TIMEOUT_MS
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch
  }

  private async rpc<T>(
    method: string,
    params: Record<string, unknown>,
    opts: { notification?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (typeof this.fetchImpl !== 'function') {
      throw new Error('MCP HTTP client: fetch is unavailable in this environment')
    }
    const id = opts.notification ? undefined : this.nextId++
    const payload = opts.notification
      ? { jsonrpc: '2.0', method, params }
      : { jsonrpc: '2.0', id, method, params }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    if (this.token) {
      headers['Authorization'] = `Bearer ${this.token}`
    }
    if (this.sessionId) {
      headers['Mcp-Session-Id'] = this.sessionId
    }

    const controller = new AbortController()
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timeoutMs)
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort()
      else opts.signal.addEventListener('abort', () => controller.abort(), { once: true })
    }

    try {
      const res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      })
      const sid = res.headers?.get?.('mcp-session-id')
      if (sid) this.sessionId = sid

      if (opts.notification) {
        return undefined as T
      }

      const text = await res.text()
      if (!res.ok) {
        throw new Error(`MCP HTTP ${res.status} ${res.statusText}${text ? `: ${text.slice(0, 200)}` : ''}`)
      }
      const contentType = res.headers?.get?.('content-type') ?? ''
      const parsed = parseMcpHttpPayload<T>(text, contentType)
      if (parsed.error) {
        const err = new Error(`MCP error ${parsed.error.code}: ${parsed.error.message}`) as Error & {
          code?: number
          data?: unknown
        }
        err.code = parsed.error.code
        err.data = parsed.error.data
        throw err
      }
      return parsed.result as T
    } catch (err) {
      if (timedOut) {
        const timeoutErr = new Error(`MCP request "${method}" timed out after ${this.timeoutMs}ms`)
        ;(timeoutErr as Error & { cause?: unknown }).cause = err
        throw timeoutErr
      }
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  async initialize(signal?: AbortSignal): Promise<McpServerInfo | null> {
    if (this.initialized) return this.serverInfo
    const result = await this.rpc<{
      serverInfo?: McpServerInfo
    }>(
      'initialize',
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'trueai-app', version: '1.0.0' },
      },
      { signal },
    )
    this.serverInfo = result?.serverInfo ?? null
    this.initialized = true
    try {
      await this.rpc('notifications/initialized', {}, { notification: true, signal })
    } catch {
      // Best-effort per MCP Streamable HTTP servers that ignore notifications.
    }
    return this.serverInfo
  }

  async listTools(signal?: AbortSignal): Promise<McpRemoteTool[]> {
    if (!this.initialized) await this.initialize(signal)
    const result = await this.rpc<{ tools?: McpRemoteTool[] }>('tools/list', {}, { signal })
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<McpCallToolResult> {
    if (!this.initialized) await this.initialize(signal)
    const result = await this.rpc<McpCallToolResult>(
      'tools/call',
      { name, arguments: args },
      { signal },
    )
    return {
      content: Array.isArray(result?.content) ? result.content : [],
      isError: Boolean(result?.isError),
    }
  }

  async ping(signal?: AbortSignal): Promise<boolean> {
    await this.rpc('ping', {}, { signal })
    return true
  }
}

// ─── Persisted server list + secure token helpers ───────────────────────────

function sanitizeServerConfig(raw: McpServerConfig): McpServerConfig {
  // Never store any ad-hoc `token` / `apiKey` field inside the kvStore blob.
  return {
    id: raw.id,
    name: raw.name.trim() || 'MCP Server',
    url: validateMcpServerUrl(raw.url).toString(),
    enabled: Boolean(raw.enabled),
    ...(typeof raw.timeoutMs === 'number' && raw.timeoutMs > 0
      ? { timeoutMs: Math.floor(raw.timeoutMs) }
      : {}),
  }
}

export async function listMcpServers(): Promise<McpServerConfig[]> {
  const stored = await kvStore.get<McpServerConfig[]>(MCP_SERVERS_STORAGE_KEY)
  return Array.isArray(stored) ? stored : []
}

export async function saveMcpServers(servers: McpServerConfig[]): Promise<McpServerConfig[]> {
  const clean = servers.map(sanitizeServerConfig)
  await kvStore.set(MCP_SERVERS_STORAGE_KEY, clean)
  return clean
}

export async function getMcpServerToken(serverId: string): Promise<string | null> {
  try {
    return (await secureStorage.get(`${MCP_SERVER_TOKEN_PREFIX}${serverId}`)) ?? null
  } catch {
    return null
  }
}

export async function setMcpServerToken(serverId: string, token: string): Promise<void> {
  const trimmed = token.trim()
  const key = `${MCP_SERVER_TOKEN_PREFIX}${serverId}`
  if (trimmed.length > 0) {
    await secureStorage.set(key, trimmed)
  } else {
    await secureStorage.remove(key)
  }
}

export async function removeMcpServer(serverId: string): Promise<McpServerConfig[]> {
  const current = await listMcpServers()
  const next = current.filter((s) => s.id !== serverId)
  await kvStore.set(MCP_SERVERS_STORAGE_KEY, next)
  await secureStorage.remove(`${MCP_SERVER_TOKEN_PREFIX}${serverId}`)
  return next
}

/** Probe an MCP server endpoint: initialize + listTools + measure latency. */
export async function probeMcpServer(
  server: Pick<McpServerConfig, 'url' | 'timeoutMs'>,
  opts: { token?: string; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<McpProbeResult> {
  const started = Date.now()
  try {
    const client = new McpHttpClient({
      url: server.url,
      token: opts.token,
      timeoutMs: server.timeoutMs,
      fetchImpl: opts.fetchImpl,
    })
    const serverInfo = await client.initialize(opts.signal)
    const tools = await client.listTools(opts.signal)
    return {
      ok: true,
      serverInfo,
      tools,
      latencyMs: Date.now() - started,
    }
  } catch (err) {
    return {
      ok: false,
      tools: [],
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

// ─── AI-SDK ToolSet builder for enabled MCP servers ─────────────────────────

function sanitizeToolSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '')
  return cleaned.length > 0 ? cleaned : 'tool'
}

const MAX_TOOL_NAME_LEN = 64

function shortHash(value: string): string {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36).slice(0, 6)
}

/**
 * Build an AI-SDK/OpenAI/Anthropic-compatible tool identifier capped at 64
 * chars (`^[a-zA-Z0-9_-]{1,64}$`), using a deterministic hash suffix when
 * truncated and numeric deduplication on collisions.
 */
export function buildSafeMcpToolName(
  serverName: string,
  remoteToolName: string,
  usedNames: Set<string>,
): string {
  const serverSlug = sanitizeToolSegment(serverName).toLowerCase()
  const toolSlug = sanitizeToolSegment(remoteToolName)
  const raw = `mcp_${serverSlug}_${toolSlug}`
  let candidate =
    raw.length <= MAX_TOOL_NAME_LEN
      ? raw
      : `${raw.slice(0, MAX_TOOL_NAME_LEN - 7)}_${shortHash(raw)}`

  let suffix = 2
  while (usedNames.has(candidate)) {
    const tag = `_${suffix++}`
    candidate = `${candidate.slice(0, MAX_TOOL_NAME_LEN - tag.length)}${tag}`
  }
  usedNames.add(candidate)
  return candidate
}

/**
 * Convert an MCP tool's JSON Schema into a Zod object schema suitable for
 * the Vercel AI SDK. Preserves property descriptions and required fields
 * while allowing flexible JSON arguments for complex nested shapes.
 */
function buildZodSchemaFromMcp(schema?: McpToolSchema): z.ZodTypeAny {
  if (!schema || typeof schema !== 'object' || !schema.properties) {
    return z.record(z.string(), z.unknown())
  }
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : [])
  const shape: Record<string, z.ZodTypeAny> = {}
  for (const [propName, propSpec] of Object.entries(schema.properties)) {
    let field: z.ZodTypeAny
    switch (propSpec?.type) {
      case 'string':
        field = z.string()
        break
      case 'number':
      case 'integer':
        field = z.number()
        break
      case 'boolean':
        field = z.boolean()
        break
      case 'array':
        field = z.array(z.unknown())
        break
      case 'object':
        field = z.record(z.string(), z.unknown())
        break
      default:
        field = z.unknown()
        break
    }
    if (propSpec?.description) {
      field = field.describe(propSpec.description)
    }
    shape[propName] = requiredSet.has(propName) ? field : field.optional()
  }
  return z.object(shape).passthrough()
}

function formatMcpResultText(result: McpCallToolResult): string {
  const parts = result.content.map((item) =>
    item.type === 'text' && typeof item.text === 'string' ? item.text : JSON.stringify(item),
  )
  const joined = parts.join('\n')
  if (joined.length <= MAX_TOOL_OUTPUT_CHARS) return joined
  return `${joined.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…[truncated]`
}

/**
 * Discover tools from all user-enabled MCP servers and wrap them as AI-SDK
 * tools ready to pass into `buildAgentTools({ extraTools })` /
 * `streamTrueAIAgentRun`. Unreachable servers are skipped cleanly so a
 * single offline bridge never prevents local agent execution.
 */
export async function buildEnabledMcpTools(opts: {
  fetchImpl?: typeof fetch
  signal?: AbortSignal
} = {}): Promise<Record<string, ReturnType<typeof tool>>> {
  const servers = (await listMcpServers()).filter((s) => s.enabled)
  if (servers.length === 0) return {}

  const out: Record<string, ReturnType<typeof tool>> = {}
  const usedNames = new Set<string>()

  await Promise.all(
    servers.map(async (server) => {
      try {
        const token = (await getMcpServerToken(server.id)) ?? undefined
        const client = new McpHttpClient({
          url: server.url,
          token,
          timeoutMs: server.timeoutMs,
          fetchImpl: opts.fetchImpl,
        })
        const remoteTools = await client.listTools(opts.signal)
        for (const rt of remoteTools) {
          const toolName = buildSafeMcpToolName(server.name, rt.name, usedNames)
          out[toolName] = tool({
            description: `[MCP: ${server.name}] ${rt.description || rt.name}`,
            inputSchema: buildZodSchemaFromMcp(rt.inputSchema),
            execute: async (args: unknown, ctx?: { abortSignal?: AbortSignal }) => {
              const res = await client.callTool(
                rt.name,
                (args && typeof args === 'object' ? args : {}) as Record<string, unknown>,
                ctx?.abortSignal,
              )
              const output = formatMcpResultText(res)
              return {
                success: !res.isError,
                output,
                ...(res.isError ? { error: output } : {}),
              }
            },
          }) as unknown as ReturnType<typeof tool>
        }
      } catch (err) {
        console.warn(`[mcp-client] skipping unavailable server "${server.name}":`, err)
      }
    }),
  )

  return out
}
