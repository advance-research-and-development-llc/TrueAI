import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  MCP_SERVERS_STORAGE_KEY,
  MCP_SERVER_TOKEN_PREFIX,
  McpHttpClient,
  buildEnabledMcpTools,
  buildSafeMcpToolName,
  getMcpServerToken,
  listMcpServers,
  parseMcpHttpPayload,
  probeMcpServer,
  removeMcpServer,
  saveMcpServers,
  setMcpServerToken,
  validateMcpServerUrl,
} from './mcp-client'
import { __resetKvStoreForTests, kvStore } from '@/lib/llm-runtime/kv-store'
import { secureStorage } from '@/lib/native/secure-storage'

function makeJsonResponse(
  body: unknown,
  opts: { status?: number; statusText?: string; headers?: Record<string, string> } = {},
): Response {
  const status = opts.status ?? 200
  const headers = new Headers({
    'content-type': 'application/json',
    ...(opts.headers ?? {}),
  })
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: opts.statusText ?? (status === 200 ? 'OK' : 'Error'),
    headers,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as unknown as Response
}

describe('validateMcpServerUrl', () => {
  it('accepts http and https URLs', () => {
    expect(validateMcpServerUrl('http://127.0.0.1:8787/mcp').href).toBe('http://127.0.0.1:8787/mcp')
    expect(validateMcpServerUrl('https://mcp.example.local/v1').href).toBe('https://mcp.example.local/v1')
  })

  it('rejects invalid URLs and non-HTTP protocols', () => {
    expect(() => validateMcpServerUrl('not-a-url')).toThrow(/Invalid MCP server URL/)
    expect(() => validateMcpServerUrl('file:///etc/passwd')).toThrow(/http:\/\/ or https:\/\//)
    expect(() => validateMcpServerUrl('javascript:alert(1)')).toThrow(/http:\/\/ or https:\/\//)
  })
})

describe('parseMcpHttpPayload', () => {
  it('parses standard JSON responses', () => {
    const parsed = parseMcpHttpPayload('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}', 'application/json')
    expect(parsed.id).toBe(1)
    expect(parsed.result).toEqual({ ok: true })
  })

  it('parses text/event-stream SSE responses', () => {
    const sse = [
      'event: message',
      'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{}}',
      '',
      'event: message',
      'data: {"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"mathEval"}]}}',
      '',
    ].join('\n')
    const parsed = parseMcpHttpPayload<{ tools: Array<{ name: string }> }>(sse, 'text/event-stream')
    expect(parsed.id).toBe(2)
    expect(parsed.result?.tools[0].name).toBe('mathEval')
  })

  it('throws on empty bodies or SSE with no JSON payloads', () => {
    expect(() => parseMcpHttpPayload('   ', 'application/json')).toThrow(/empty response/)
    expect(() => parseMcpHttpPayload('event: ping\ndata: [DONE]', 'text/event-stream')).toThrow(
      /no valid JSON-RPC/,
    )
  })
})

describe('McpHttpClient', () => {
  it('initializes, forwards Mcp-Session-Id & bearer auth, lists tools, calls tools, and pings', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: Record<string, unknown> }
      const headers = init?.headers as Record<string, string>
      expect(headers.Authorization).toBe('Bearer top-secret')

      if (req.method === 'initialize') {
        return makeJsonResponse(
          {
            jsonrpc: '2.0',
            id: req.id,
            result: { serverInfo: { name: 'bridge', version: '1.0' } },
          },
          { headers: { 'mcp-session-id': 'sess-42' } },
        )
      }
      if (req.method === 'notifications/initialized') {
        expect(headers['Mcp-Session-Id']).toBe('sess-42')
        return makeJsonResponse('', { status: 202 })
      }
      if (req.method === 'tools/list') {
        expect(headers['Mcp-Session-Id']).toBe('sess-42')
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: req.id,
          result: { tools: [{ name: 'mathEval', description: 'Math' }] },
        })
      }
      if (req.method === 'tools/call') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: req.id,
          result: { content: [{ type: 'text', text: '{"result":42}' }], isError: false },
        })
      }
      if (req.method === 'ping') {
        return makeJsonResponse({ jsonrpc: '2.0', id: req.id, result: {} })
      }
      throw new Error(`Unexpected method ${req.method}`)
    })

    const client = new McpHttpClient({
      url: 'http://127.0.0.1:8787/mcp',
      token: 'top-secret',
      fetchImpl: fetchMock as unknown as typeof fetch,
    })

    const info = await client.initialize()
    expect(info?.name).toBe('bridge')
    const tools = await client.listTools()
    expect(tools).toHaveLength(1)
    const call = await client.callTool('mathEval', { expression: '6*7' })
    expect(call.isError).toBe(false)
    expect(call.content[0].text).toBe('{"result":42}')
    expect(await client.ping()).toBe(true)
  })

  it('rejects on HTTP error status and JSON-RPC errors', async () => {
    const httpErrClient = new McpHttpClient({
      url: 'http://127.0.0.1:8787/mcp',
      fetchImpl: vi.fn(async () =>
        makeJsonResponse('Unauthorized', { status: 401, statusText: 'Unauthorized' }),
      ) as unknown as typeof fetch,
    })
    await expect(httpErrClient.initialize()).rejects.toThrow(/MCP HTTP 401/)

    const rpcErrClient = new McpHttpClient({
      url: 'http://127.0.0.1:8787/mcp',
      fetchImpl: vi.fn(async () =>
        makeJsonResponse({
          jsonrpc: '2.0',
          id: 1,
          error: { code: -32602, message: 'Unknown tool' },
        }),
      ) as unknown as typeof fetch,
    })
    await expect(rpcErrClient.initialize()).rejects.toMatchObject({
      message: /MCP error -32602/,
      code: -32602,
    })
  })
})

describe('MCP server persistence & secure token isolation', () => {
  beforeEach(() => {
    __resetKvStoreForTests()
    try {
      window.localStorage.clear()
    } catch {
      // ignore
    }
  })

  it('persists servers in kvStore and tokens exclusively in secureStorage (never localStorage)', async () => {
    const setSecureSpy = vi.spyOn(secureStorage, 'set')
    const removeSecureSpy = vi.spyOn(secureStorage, 'remove')

    await saveMcpServers([
      { id: 'srv-1', name: 'Local Bridge', url: 'http://127.0.0.1:8787/mcp', enabled: true },
    ])
    await setMcpServerToken('srv-1', 'mcp-secret-token-xyz')

    expect(setSecureSpy).toHaveBeenCalledWith(`${MCP_SERVER_TOKEN_PREFIX}srv-1`, 'mcp-secret-token-xyz')
    expect(await getMcpServerToken('srv-1')).toBe('mcp-secret-token-xyz')

    // Token must NOT appear in the kvStore server list or localStorage.
    const rawList = await kvStore.get(MCP_SERVERS_STORAGE_KEY)
    expect(JSON.stringify(rawList)).not.toContain('mcp-secret-token-xyz')
    for (let i = 0; i < window.localStorage.length; i++) {
      const k = window.localStorage.key(i)!
      expect(window.localStorage.getItem(k)).not.toContain('mcp-secret-token-xyz')
    }

    const remaining = await removeMcpServer('srv-1')
    expect(remaining).toEqual([])
    expect(removeSecureSpy).toHaveBeenCalledWith(`${MCP_SERVER_TOKEN_PREFIX}srv-1`)
    expect(await listMcpServers()).toEqual([])
  })
})

describe('probeMcpServer & buildEnabledMcpTools', () => {
  beforeEach(() => {
    __resetKvStoreForTests()
  })

  it('probes an MCP server and returns ok + tools', async () => {
    const fetchMock = vi.fn(async (_u: string | URL | Request, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (req.method === 'initialize') {
        return makeJsonResponse({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'demo' } } })
      }
      if (req.method === 'notifications/initialized') return makeJsonResponse('', { status: 202 })
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: req.id,
        result: {
          tools: [
            {
              name: 'mathEval',
              description: 'Evaluate arithmetic',
              inputSchema: {
                type: 'object',
                properties: {
                  expression: { type: 'string', description: 'Math expr' },
                  precision: { type: 'number' },
                  strict: { type: 'boolean' },
                },
                required: ['expression'],
              },
            },
          ],
        },
      })
    })

    const res = await probeMcpServer(
      { url: 'http://127.0.0.1:8787/mcp' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    )
    expect(res.ok).toBe(true)
    expect(res.serverInfo?.name).toBe('demo')
    expect(res.tools).toHaveLength(1)
  })

  it('returns ok=false on probe failure without throwing', async () => {
    const res = await probeMcpServer(
      { url: 'http://127.0.0.1:8787/mcp' },
      {
        fetchImpl: vi.fn(async () => {
          throw new Error('ECONNREFUSED')
        }) as unknown as typeof fetch,
      },
    )
    expect(res.ok).toBe(false)
    expect(res.error).toContain('ECONNREFUSED')
  })

  it('builds AI-SDK tools for enabled servers, skips disabled/offline ones, and executes tool calls', async () => {
    await saveMcpServers([
      { id: 'enabled-ok', name: 'Local Bridge', url: 'http://127.0.0.1:8787/mcp', enabled: true },
      { id: 'disabled', name: 'Off', url: 'http://127.0.0.1:8788/mcp', enabled: false },
      { id: 'offline', name: 'Down', url: 'http://127.0.0.1:8789/mcp', enabled: true },
    ])

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes('8789')) throw new Error('offline')
      const req = JSON.parse(String(init?.body)) as { id?: number; method: string; params?: { arguments?: unknown } }
      if (req.method === 'initialize') {
        return makeJsonResponse({ jsonrpc: '2.0', id: req.id, result: { serverInfo: { name: 'bridge' } } })
      }
      if (req.method === 'notifications/initialized') return makeJsonResponse('', { status: 202 })
      if (req.method === 'tools/list') {
        return makeJsonResponse({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            tools: [
              {
                name: 'echo',
                description: 'Echo text',
                inputSchema: {
                  type: 'object',
                  properties: { text: { type: 'string' } },
                  required: ['text'],
                },
              },
            ],
          },
        })
      }
      return makeJsonResponse({
        jsonrpc: '2.0',
        id: req.id,
        result: { content: [{ type: 'text', text: JSON.stringify(req.params?.arguments) }], isError: false },
      })
    })

    const tools = await buildEnabledMcpTools({ fetchImpl: fetchMock as unknown as typeof fetch })
    expect(Object.keys(tools)).toEqual(['mcp_local_bridge_echo'])

    const execResult = await (
      tools.mcp_local_bridge_echo as unknown as {
        execute: (args: { text: string }) => Promise<{ success: boolean; output: string }>
      }
    ).execute({ text: 'hello' })

    expect(execResult).toEqual({ success: true, output: '{"text":"hello"}' })
    warnSpy.mockRestore()
  })

  it('caps MCP tool names at 64 chars and deduplicates collisions safely', () => {
    const used = new Set<string>()
    const long1 = buildSafeMcpToolName(
      'My Very Long Local MCP Bridge Server Name',
      'trueai-dev__trueai_coverage_summary_with_extra_suffix',
      used,
    )
    const long2 = buildSafeMcpToolName(
      'My Very Long Local MCP Bridge Server Name',
      'trueai-dev__trueai_coverage_summary_with_extra_suffix',
      used,
    )
    expect(long1.length).toBeLessThanOrEqual(64)
    expect(long2.length).toBeLessThanOrEqual(64)
    expect(long1).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(long2).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
    expect(long1).not.toBe(long2)
  })
})
