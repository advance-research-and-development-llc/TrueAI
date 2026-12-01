#!/usr/bin/env node
/**
 * Smoke test for scripts/trueai-dev-mcp.mjs — connects via McpClient,
 * verifies all 5 dev tools, runs end-to-end path tracing (`all`), and
 * confirms disallowed check commands are rejected.
 */

import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpClient } from './mcp-client.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const SERVER = join(__dirname, 'trueai-dev-mcp.mjs')

async function main() {
  const client = new McpClient({
    command: process.execPath,
    args: [SERVER],
    timeoutMs: 10_000,
  })
  try {
    const info = await client.connect()
    assert.equal(info.name, 'trueai-dev')

    const tools = await client.listTools()
    const names = tools.map((t) => t.name).sort()
    assert.deepEqual(names, [
      'trueai_coverage_summary',
      'trueai_list_tools',
      'trueai_repo_health',
      'trueai_run_check',
      'trueai_trace_path',
    ])

    // End-to-end path tracer across all 6 TrueAI flows!
    const traceRes = await client.callTool('trueai_trace_path', { path: 'all' })
    assert.equal(traceRes.isError, false)
    const traceData = JSON.parse(traceRes.content[0].text)
    assert.equal(traceData.ok, true, `Path trace failed: ${traceRes.content[0].text}`)

    // List tools
    const listRes = await client.callTool('trueai_list_tools', {})
    assert.equal(listRes.isError, false)
    const listData = JSON.parse(listRes.content[0].text)
    assert.ok(listData.agentLoopTools.includes('calculator'))

    // Coverage summary
    const covRes = await client.callTool('trueai_coverage_summary', {})
    assert.equal(covRes.isError, false)
    const covData = JSON.parse(covRes.content[0].text)
    assert.equal(typeof covData.thresholds.lines, 'number')

    // Rejects disallowed check name
    const badCheck = await client.callTool('trueai_run_check', { check: 'rm -rf /' })
    assert.equal(badCheck.isError, true)
    assert.match(badCheck.content[0].text, /Disallowed check/)

    // Repo health
    const healthRes = await client.callTool('trueai_repo_health', {})
    assert.equal(healthRes.isError, false)
    const healthData = JSON.parse(healthRes.content[0].text)
    assert.equal(healthData.runtimeConfig.githubRepo, 'advance-research-and-development-llc/TrueAI')

    console.log('trueai-dev-mcp smoke test: 6/6 OK')
  } finally {
    await client.close()
  }
}

main().catch((err) => {
  console.error('trueai-dev-mcp smoke test FAILED:', err)
  process.exit(1)
})
