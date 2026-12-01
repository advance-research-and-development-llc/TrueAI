#!/usr/bin/env node
/**
 * TrueAI — Developer & End-to-End Path-Tracing MCP Server (stdio, JSON-RPC 2.0)
 *
 * Exposes TrueAI-specific development, verification, and end-to-end path
 * tracing tools directly to OpenCode (and any other stdio MCP client) with
 * zero third-party dependencies and strict local-first / allowlist safety.
 *
 * Tools exposed:
 *   - trueai_repo_health       → git status/branch, toolchain, runtime config, localhost server probes
 *   - trueai_trace_path        → static + live end-to-end call-chain verification for a TrueAI flow
 *   - trueai_list_tools        → audit all registered TrueAI agent & MCP tools
 *   - trueai_run_check         → run an allowlisted npm verification script safely
 *   - trueai_coverage_summary  → inspect Vitest thresholds + latest coverage report
 */

import { createInterface } from 'node:readline'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const SERVER_NAME = 'trueai-dev'
const SERVER_VERSION = '0.1.0'
const PROTOCOL_VERSION = '2024-11-05'

const ALLOWED_CHECKS = new Set([
  'typecheck',
  'lint',
  'build:dev',
  'mcp:smoke',
  'mcp:client-smoke',
  'mcp:bridge-smoke',
  'check:agents',
  'check:agent-permissions',
  'check:prompts',
  'check:instructions',
  'check:model-policy',
  'check:tool-docs',
])

const END_TO_END_PATHS = {
  chat: [
    { layer: 'UI Input', file: 'src/components/chat/ChatInput.tsx', pattern: /onSend/ },
    { layer: 'App Orchestration', file: 'src/App.tsx', pattern: /useStreamingChat\(/ },
    { layer: 'Streaming Hook', file: 'src/hooks/use-streaming-chat.ts', pattern: /streamText\(/ },
    { layer: 'Provider Factory', file: 'src/lib/llm-runtime/ai-sdk/provider-factory.ts', pattern: /getLanguageModel/ },
    { layer: 'Runtime Config', file: 'src/lib/llm-runtime/config.ts', pattern: /ensureLLMRuntimeConfigLoaded/ },
    { layer: 'Message Rendering', file: 'src/components/chat/MessageBubble.tsx', pattern: /renderFormattedContent/ },
  ],
  agent: [
    { layer: 'App Agent Runner', file: 'src/App.tsx', pattern: /executeTrueAIAgentRun\(/ },
    { layer: 'Agent Runner + Local Tool-Call Fallback', file: 'src/lib/agent/agent-runner.ts', pattern: /extractInlineToolCalls/ },
    { layer: 'Tool Loop Agent', file: 'src/lib/agent/tool-loop-agent.ts', pattern: /export function streamTrueAIAgentRun/ },
    { layer: 'Local Tool Executor', file: 'src/lib/agent-tools.ts', pattern: /export class AgentToolExecutor/ },
    { layer: 'Typed Tool Registry', file: 'src/lib/agent/tool-registry.ts', pattern: /export class ToolRegistry/ },
    { layer: 'MCP Tool Discovery', file: 'src/lib/agent/mcp-client.ts', pattern: /export async function buildEnabledMcpTools/ },
    { layer: 'Local Trace Ring Buffer', file: 'src/lib/agent/trace.ts', pattern: /recordTraceEvent/ },
    { layer: 'Provider Factory', file: 'src/lib/llm-runtime/ai-sdk/provider-factory.ts', pattern: /getLanguageModel/ },
  ],
  workflow: [
    { layer: 'App Workflow Trigger', file: 'src/App.tsx', pattern: /runWorkflow\(/ },
    { layer: 'Workflow Builder UI', file: 'src/components/workflow/WorkflowBuilder.tsx', pattern: /onExecuteWorkflow/ },
    { layer: 'Workflow Runtime', file: 'src/lib/workflow-runtime.ts', pattern: /export async function runWorkflow/ },
    { layer: 'Safe Condition Evaluator', file: 'src/lib/workflow-runtime.ts', pattern: /export function evalCondition/ },
    { layer: 'Unified LLM Client', file: 'src/lib/llm-runtime/client.ts', pattern: /AI_SDK_DELEGATED_PROVIDERS/ },
  ],
  mcp: [
    { layer: 'Settings UI', file: 'src/components/settings/MCPServersSettings.tsx', pattern: /probeMcpServer/ },
    { layer: 'Settings Menu Wiring', file: 'src/components/settings/SettingsMenu.tsx', pattern: /MCPServersSettings/ },
    { layer: 'Browser/WebView HTTP Client', file: 'src/lib/agent/mcp-client.ts', pattern: /export class McpHttpClient/ },
    { layer: 'Secure Token Storage', file: 'src/lib/agent/mcp-client.ts', pattern: /secureStorage\.set/ },
    { layer: 'Local Stdio-to-HTTP Bridge', file: 'scripts/mcp-http-bridge.mjs', pattern: /startMcpHttpBridge/ },
    { layer: 'Multi-Server Bridge Config', file: 'scripts/mcp-bridge.config.json', pattern: /trueai-dev/ },
    { layer: 'Built-in Local MCP Server', file: 'scripts/mcp-server.mjs', pattern: /trueai-local/ },
    { layer: 'Dev MCP Server (OpenCode)', file: 'scripts/trueai-dev-mcp.mjs', pattern: /trueai_trace_path/ },
    { layer: 'OpenCode Project Config', file: 'opencode.json', pattern: /"trueai-dev"/ },
  ],
  'local-llm': [
    { layer: 'Runtime Config JSON', file: 'public/runtime.config.json', pattern: /"llm"\s*:/ },
    { layer: 'LLM Settings Panel', file: 'src/components/settings/LLMRuntimeSettings.tsx', pattern: /updateLLMRuntimeConfig/ },
    { layer: 'Provider Factory', file: 'src/lib/llm-runtime/ai-sdk/provider-factory.ts', pattern: /local-native/ },
    { layer: 'WASM Provider (wllama)', file: 'src/lib/llm-runtime/ai-sdk/local-wllama-provider.ts', pattern: /createLocalWllamaModel/ },
    { layer: 'Native Provider (Capacitor)', file: 'src/lib/llm-runtime/ai-sdk/local-native-provider.ts', pattern: /createLocalNativeModel/ },
    { layer: 'Android JNI Bridge', file: 'android/capacitor-llama/src/main/cpp/llama_jni.cpp', pattern: /llama_backend_init/ },
  ],
  security: [
    { layer: 'KV Store Secure Path', file: 'src/lib/llm-runtime/kv-store.ts', pattern: /async setSecure\(/ },
    { layer: 'Native Secure Storage', file: 'src/lib/native/secure-storage.ts', pattern: /secureStorage/ },
    { layer: 'API Key Isolation', file: 'src/lib/llm-runtime/config.ts', pattern: /__llm_runtime_api_key__/ },
    { layer: 'MCP Token Isolation', file: 'src/lib/agent/mcp-client.ts', pattern: /__mcp_server_token__:/ },
    { layer: 'Trace Secret Scrubbing', file: 'src/lib/agent/trace.ts', pattern: /scrubSensitive/ },
    { layer: 'No eval in Workflow Runtime', file: 'src/lib/workflow-runtime.ts', pattern: /^(?![\s\S]*\bnew Function\s*\()[\s\S]*$/ },
  ],
}

function safeGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 5_000,
    }).trim()
  } catch {
    return null
  }
}

async function probeLocalUrl(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1_500)
  try {
    const res = await fetch(url, { signal: controller.signal })
    return { reachable: res.ok, status: res.status }
  } catch (err) {
    return { reachable: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    clearTimeout(timer)
  }
}

async function toolRepoHealth() {
  const branch = safeGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  const head = safeGit(['rev-parse', '--short', 'HEAD'])
  const dirtyRaw = safeGit(['status', '--porcelain'])
  const dirtyCount = dirtyRaw ? dirtyRaw.split('\n').filter(Boolean).length : 0

  let runtimeConfig = null
  try {
    runtimeConfig = JSON.parse(readFileSync(join(REPO_ROOT, 'public/runtime.config.json'), 'utf8'))
  } catch {
    // leave null when runtime.config.json is absent or malformed
  }

  const [llamaServer, ollama, mcpBridge] = await Promise.all([
    probeLocalUrl('http://127.0.0.1:8080/v1/models'),
    probeLocalUrl('http://127.0.0.1:11434/v1/models'),
    probeLocalUrl('http://127.0.0.1:8787/health'),
  ])

  return {
    repoRoot: REPO_ROOT,
    git: { branch, head, dirtyCount },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      nodeModulesInstalled: existsSync(join(REPO_ROOT, 'node_modules')),
    },
    runtimeConfig: runtimeConfig
      ? {
          provider: runtimeConfig.llm?.provider,
          baseUrl: runtimeConfig.llm?.baseUrl,
          defaultModel: runtimeConfig.llm?.defaultModel,
          githubRepo: runtimeConfig.errorReporting?.github
            ? `${runtimeConfig.errorReporting.github.owner}/${runtimeConfig.errorReporting.github.repo}`
            : null,
        }
      : null,
    localServices: {
      llamaServer8080: llamaServer,
      ollama11434: ollama,
      mcpBridge8787: mcpBridge,
    },
  }
}

function toolTracePath({ path: flowName = 'all' }) {
  const targets =
    flowName === 'all'
      ? Object.keys(END_TO_END_PATHS)
      : flowName in END_TO_END_PATHS
        ? [flowName]
        : null

  if (!targets) {
    throw new Error(
      `Unknown path "${flowName}". Valid paths: all, ${Object.keys(END_TO_END_PATHS).join(', ')}`,
    )
  }

  const report = {}
  let allOk = true

  for (const key of targets) {
    const hops = END_TO_END_PATHS[key].map((hop) => {
      const abs = join(REPO_ROOT, hop.file)
      if (!existsSync(abs)) {
        allOk = false
        return { layer: hop.layer, file: hop.file, ok: false, reason: 'file missing' }
      }
      const content = readFileSync(abs, 'utf8')
      const matched = hop.pattern.test(content)
      if (!matched) allOk = false
      return {
        layer: hop.layer,
        file: hop.file,
        ok: matched,
        ...(matched ? {} : { reason: `expected pattern ${hop.pattern} not found` }),
      }
    })
    report[key] = {
      ok: hops.every((h) => h.ok),
      hops,
    }
  }

  return { ok: allOk, paths: report }
}

function toolListTools() {
  const regSrc = readFileSync(join(REPO_ROOT, 'src/lib/agent/tool-registry.ts'), 'utf8')
  const registryTools = Array.from(regSrc.matchAll(/name:\s*'([^']+)'/g)).map((m) => m[1])

  const loopSrc = readFileSync(join(REPO_ROOT, 'src/lib/agent/tool-loop-agent.ts'), 'utf8')
  const loopMatch = /ALL_TOOLS:\s*AgentTool\[\]\s*=\s*\[([\s\S]*?)\]/.exec(loopSrc)
  const agentTools = loopMatch
    ? Array.from(loopMatch[1].matchAll(/'([^']+)'/g)).map((m) => m[1])
    : []

  const mcpSrc = readFileSync(join(REPO_ROOT, 'scripts/mcp-server.mjs'), 'utf8')
  const mcpTools = Array.from(mcpSrc.matchAll(/name:\s*'([^']+)'/g)).map((m) => m[1])

  return {
    toolRegistryBuiltins: registryTools,
    agentLoopTools: agentTools,
    localMcpServerTools: mcpTools,
    devMcpServerTools: TOOLS.map((t) => t.name),
  }
}

function toolRunCheck({ check }) {
  if (typeof check !== 'string' || !ALLOWED_CHECKS.has(check)) {
    throw new Error(
      `Disallowed check "${check}". Allowed: ${Array.from(ALLOWED_CHECKS).join(', ')}`,
    )
  }
  const started = Date.now()
  const res = spawnSync('npm', ['run', check], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  })
  const trimTail = (s) => (s && s.length > 6000 ? `...[truncated]\n${s.slice(-6000)}` : s ?? '')
  return {
    check,
    ok: res.status === 0,
    exitCode: res.status,
    durationMs: Date.now() - started,
    stdout: trimTail(res.stdout),
    stderr: trimTail(res.stderr),
  }
}

function toolCoverageSummary() {
  const vitestCfg = readFileSync(join(REPO_ROOT, 'vitest.config.ts'), 'utf8')
  const extract = (key) => {
    const m = new RegExp(`${key}:\\s*([0-9.]+)`).exec(vitestCfg)
    return m ? Number(m[1]) : null
  }
  const thresholds = {
    lines: extract('lines'),
    functions: extract('functions'),
    branches: extract('branches'),
    statements: extract('statements'),
  }
  const summaryPath = join(REPO_ROOT, 'coverage/coverage-summary.json')
  let latest = null
  if (existsSync(summaryPath)) {
    try {
      const parsed = JSON.parse(readFileSync(summaryPath, 'utf8'))
      latest = parsed?.total ?? null
    } catch {
      latest = null
    }
  }
  return { thresholds, latest }
}

const TOOLS = [
  {
    name: 'trueai_repo_health',
    description:
      'Inspect TrueAI git status, Node runtime, public/runtime.config.json, and localhost probes (llama-server :8080, Ollama :11434, MCP bridge :8787).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => toolRepoHealth(),
  },
  {
    name: 'trueai_trace_path',
    description:
      'Verify end-to-end wiring along TrueAI code paths (chat, agent, workflow, mcp, local-llm, security, or all).',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          enum: ['all', 'chat', 'agent', 'workflow', 'mcp', 'local-llm', 'security'],
          description: 'Which end-to-end flow to trace (default: "all").',
        },
      },
      additionalProperties: false,
    },
    handler: (args) => toolTracePath(args ?? {}),
  },
  {
    name: 'trueai_list_tools',
    description:
      'List all tools across TrueAI ToolRegistry, ToolLoopAgent, built-in local MCP server, and dev MCP server.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => toolListTools(),
  },
  {
    name: 'trueai_run_check',
    description:
      'Run an allowlisted TrueAI verification script (typecheck, lint, build:dev, mcp:smoke, mcp:bridge-smoke, check:instructions, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        check: {
          type: 'string',
          enum: Array.from(ALLOWED_CHECKS),
          description: 'Name of the allowlisted npm script to run.',
        },
      },
      required: ['check'],
      additionalProperties: false,
    },
    handler: (args) => toolRunCheck(args ?? {}),
  },
  {
    name: 'trueai_coverage_summary',
    description:
      'Read TrueAI Vitest coverage thresholds from vitest.config.ts and the latest coverage-summary.json if generated.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => toolCoverageSummary(),
  },
]

// ---------- JSON-RPC stdio framing ------------------------------------------

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}
function ok(id, result) {
  send({ jsonrpc: '2.0', id, result })
}
function fail(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } })
}

async function handle(req) {
  const { id, method, params } = req
  const isNotification = id === undefined || id === null

  switch (method) {
    case 'initialize':
      return ok(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      })

    case 'notifications/initialized':
    case 'initialized':
      return

    case 'tools/list':
      return ok(id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({
          name,
          description,
          inputSchema,
        })),
      })

    case 'tools/call': {
      const name = params?.name
      const args = params?.arguments ?? {}
      const tool = TOOLS.find((t) => t.name === name)
      if (!tool) {
        return fail(id, -32602, `Unknown tool: ${name}`)
      }
      try {
        const value = await tool.handler(args)
        return ok(id, {
          content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
          isError: false,
        })
      } catch (err) {
        return ok(id, {
          content: [{ type: 'text', text: String(err?.message ?? err) }],
          isError: true,
        })
      }
    }

    case 'ping':
      return ok(id, {})

    default:
      if (!isNotification) fail(id, -32601, `Method not found: ${method}`)
  }
}

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', (line) => {
  const trimmed = line.trim()
  if (!trimmed) return
  let req
  try {
    req = JSON.parse(trimmed)
  } catch {
    fail(null, -32700, 'Parse error')
    return
  }
  Promise.resolve(handle(req)).catch((err) => {
    fail(req?.id ?? null, -32603, `Internal error: ${String(err?.message ?? err)}`)
  })
})

rl.on('close', () => process.exit(0))
