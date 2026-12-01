#!/usr/bin/env node
/**
 * TrueAI — Local MCP Stdio-to-HTTP Bridge (Node-only, zero-dep)
 *
 * Bridges one or more stdio MCP servers (such as `scripts/mcp-server.mjs`,
 * filesystem, git, or GitHub MCP servers) onto a localhost Streamable HTTP
 * JSON-RPC 2.0 endpoint so TrueAI's Vite browser / Capacitor Android app
 * can discover and call their tools via `src/lib/agent/mcp-client.ts`.
 *
 * Security defaults:
 *   - Listens on 127.0.0.1 ONLY unless explicitly overridden with --host.
 *   - Restricts CORS to localhost / Capacitor origins.
 *   - Supports optional Bearer auth via `--token <secret>` or
 *     `TRUEAI_MCP_BRIDGE_TOKEN`.
 *
 * Usage:
 *   # Bridge TrueAI's built-in local MCP server on http://127.0.0.1:8787/mcp
 *   node scripts/mcp-http-bridge.mjs
 *
 *   # Bridge a custom stdio MCP server
 *   node scripts/mcp-http-bridge.mjs --port 8787 --server "node ./scripts/mcp-server.mjs"
 *
 *   # Bridge multiple stdio MCP servers from a standard mcpServers JSON file
 *   node scripts/mcp-http-bridge.mjs --config ./mcp-servers.json
 */

import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-client.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SERVER_SCRIPT = join(__dirname, 'mcp-server.mjs')
const PROTOCOL_VERSION = '2024-11-05'
const BRIDGE_NAME = 'trueai-mcp-http-bridge'
const BRIDGE_VERSION = '0.1.0'
const MAX_BODY_BYTES = 1024 * 1024 // 1 MiB

function isAllowedOrigin(origin) {
  if (!origin) return false
  return (
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin) ||
    origin === 'capacitor://localhost' ||
    origin === 'ionic://localhost'
  )
}

function setCorsHeaders(req, res) {
  const origin = req.headers.origin
  if (origin && isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Content-Type, Accept, Authorization, Mcp-Session-Id',
  )
  res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id')
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function readJsonBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim()
        resolveBody(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('Invalid JSON body'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Create and start an HTTP bridge wrapping one or more stdio MCP server specs.
 *
 * @param {{
 *   host?: string,
 *   port?: number,
 *   token?: string,
 *   servers?: Array<{ name: string, command: string, args?: string[], env?: Record<string,string>, cwd?: string }>,
 *   timeoutMs?: number,
 * }} opts
 */
export async function startMcpHttpBridge(opts = {}) {
  const host = opts.host ?? '127.0.0.1'
  const port = opts.port ?? 8787
  const token = opts.token?.trim() || undefined
  const timeoutMs = opts.timeoutMs ?? 15_000
  const serverSpecs =
    opts.servers && opts.servers.length > 0
      ? opts.servers
      : [
          {
            name: 'trueai-local',
            command: process.execPath,
            args: [DEFAULT_SERVER_SCRIPT],
          },
        ]

  const multi = serverSpecs.length > 1
  const clients = new Map()
  const toolRoutes = new Map()
  let aggregatedTools = []

  async function refreshTools() {
    const nextTools = []
    toolRoutes.clear()
    for (const [serverName, client] of clients.entries()) {
      const tools = await client.listTools()
      for (const t of tools) {
        const exposedName = multi ? `${serverName}__${t.name}` : t.name
        toolRoutes.set(exposedName, { serverName, remoteName: t.name, client })
        nextTools.push({
          ...t,
          name: exposedName,
          description: multi ? `[${serverName}] ${t.description ?? t.name}` : t.description,
        })
      }
    }
    aggregatedTools = nextTools
    return aggregatedTools
  }

  for (const spec of serverSpecs) {
    const client = new McpClient({
      command: spec.command,
      args: spec.args ?? [],
      env: spec.env,
      cwd: spec.cwd,
      timeoutMs,
    })
    await client.connect()
    clients.set(spec.name, client)
  }
  await refreshTools()

  const server = http.createServer(async (req, res) => {
    setCorsHeaders(req, res)

    if (req.method === 'OPTIONS') {
      res.writeHead(204)
      res.end()
      return
    }

    const reqUrl = new URL(req.url ?? '/', `http://${host}:${port}`)

    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        bridge: BRIDGE_NAME,
        version: BRIDGE_VERSION,
        servers: Array.from(clients.keys()),
        toolCount: aggregatedTools.length,
      })
    }

    if (req.method !== 'POST' || reqUrl.pathname !== '/mcp') {
      return sendJson(res, 404, { error: 'Not found. Use POST /mcp or GET /health.' })
    }

    if (token) {
      const auth = req.headers.authorization ?? ''
      if (auth !== `Bearer ${token}`) {
        return sendJson(res, 401, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32001, message: 'Unauthorized: invalid or missing bearer token' },
        })
      }
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (err) {
      return sendJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err.message },
      })
    }

    const { id, method, params } = body ?? {}
    const isNotification = id === undefined || id === null

    try {
      switch (method) {
        case 'initialize':
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion: PROTOCOL_VERSION,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: BRIDGE_NAME, version: BRIDGE_VERSION },
            },
          })

        case 'notifications/initialized':
        case 'initialized':
          res.writeHead(202)
          res.end()
          return

        case 'ping':
          return sendJson(res, 200, { jsonrpc: '2.0', id, result: {} })

        case 'tools/list': {
          const tools = await refreshTools()
          return sendJson(res, 200, { jsonrpc: '2.0', id, result: { tools } })
        }

        case 'tools/call': {
          const name = params?.name
          const args = params?.arguments ?? {}
          const route = toolRoutes.get(name)
          if (!route) {
            return sendJson(res, 200, {
              jsonrpc: '2.0',
              id,
              error: { code: -32602, message: `Unknown tool: ${name}` },
            })
          }
          const result = await route.client.callTool(route.remoteName, args)
          return sendJson(res, 200, { jsonrpc: '2.0', id, result })
        }

        default:
          if (isNotification) {
            res.writeHead(202)
            res.end()
            return
          }
          return sendJson(res, 200, {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${method}` },
          })
      }
    } catch (err) {
      const code = typeof err?.code === 'number' ? err.code : -32603
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code, message: String(err?.message ?? err) },
      })
    }
  })

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })

  const addr = server.address()
  const actualPort = typeof addr === 'object' && addr ? addr.port : port
  const url = `http://${host}:${actualPort}/mcp`

  async function close() {
    await new Promise((r) => server.close(() => r()))
    await Promise.all(Array.from(clients.values()).map((c) => c.close().catch(() => {})))
  }

  return { server, host, port: actualPort, url, close, toolCount: aggregatedTools.length }
}

// ---------- CLI -------------------------------------------------------------

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--host') out.host = argv[++i]
    else if (k === '--port') out.port = Number(argv[++i])
    else if (k === '--token') out.token = argv[++i]
    else if (k === '--server') out.server = argv[++i]
    else if (k === '--config') out.config = argv[++i]
    else if (k === '--timeout') out.timeoutMs = Number(argv[++i])
    else if (k === '--help' || k === '-h') out.help = true
  }
  return out
}

function loadServersFromConfig(configPath) {
  const abs = resolve(configPath)
  const raw = JSON.parse(readFileSync(abs, 'utf8'))
  const map = raw?.mcpServers ?? raw
  if (!map || typeof map !== 'object') {
    throw new Error(`Invalid MCP config file: ${abs}`)
  }
  const specs = []
  for (const [name, entry] of Object.entries(map)) {
    if (!entry || typeof entry !== 'object' || typeof entry.command !== 'string') continue
    specs.push({
      name,
      command: entry.command,
      args: Array.isArray(entry.args) ? entry.args : [],
      env: entry.env && typeof entry.env === 'object' ? entry.env : undefined,
      cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
    })
  }
  if (specs.length === 0) {
    throw new Error(`No runnable stdio servers found in ${abs}`)
  }
  return specs
}

function printHelp() {
  console.log(`
TrueAI MCP Stdio-to-HTTP Bridge

  --host <addr>         bind address (default: 127.0.0.1)
  --port <num>          port to listen on (default: 8787)
  --token <secret>      optional bearer token (or set TRUEAI_MCP_BRIDGE_TOKEN)
  --server "<cmd>"      stdio MCP command (default: built-in scripts/mcp-server.mjs)
  --config <file.json>  JSON file with { "mcpServers": { ... } } entries
  --timeout <ms>        per-request timeout (default: 15000)
  --help                show this help
`.trimEnd())
}

async function runCli() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) {
    printHelp()
    process.exit(0)
  }

  let servers
  if (args.config) {
    servers = loadServersFromConfig(args.config)
  } else if (args.server) {
    const [cmd, ...rest] = args.server.trim().split(/\s+/)
    servers = [{ name: 'custom', command: cmd, args: rest }]
  }

  const bridge = await startMcpHttpBridge({
    host: args.host,
    port: args.port,
    token: args.token ?? process.env.TRUEAI_MCP_BRIDGE_TOKEN,
    servers,
    timeoutMs: args.timeoutMs,
  })

  console.log(
    `[trueai-mcp-bridge] listening on ${bridge.url} (${bridge.toolCount} tool(s) ready)`,
  )
  console.log(`[trueai-mcp-bridge] health check: http://${bridge.host}:${bridge.port}/health`)

  const shutdown = async () => {
    console.log('\n[trueai-mcp-bridge] shutting down...')
    await bridge.close()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

const isCli = import.meta.url === `file://${process.argv[1]}`
if (isCli) {
  runCli().catch((err) => {
    console.error('[trueai-mcp-bridge] failed to start:', err.message)
    process.exit(1)
  })
}
