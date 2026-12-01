#!/usr/bin/env node
/**
 * Smoke test for scripts/mcp-http-bridge.mjs — starts the bridge on an
 * ephemeral localhost port, checks /health, bearer-token enforcement,
 * initialize, tools/list, tools/call (success + error), and unknown tool.
 */

import assert from 'node:assert/strict'
import { startMcpHttpBridge } from './mcp-http-bridge.mjs'

async function postRpc(url, payload, token) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  }
  if (token) headers.Authorization = `Bearer ${token}`
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
  })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}

async function main() {
  const token = 'bridge-smoke-secret'
  const bridge = await startMcpHttpBridge({ port: 0, token })
  try {
    // 1. Health endpoint
    const healthRes = await fetch(`http://${bridge.host}:${bridge.port}/health`)
    assert.equal(healthRes.status, 200)
    const health = await healthRes.json()
    assert.equal(health.ok, true)
    assert.equal(health.toolCount, 2)

    // 2. Rejects unauthorized POST /mcp
    const unauth = await postRpc(bridge.url, { jsonrpc: '2.0', id: 1, method: 'ping' })
    assert.equal(unauth.status, 401)

    // 3. Initialize
    const init = await postRpc(
      bridge.url,
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      token,
    )
    assert.equal(init.status, 200)
    assert.equal(init.body.result.serverInfo.name, 'trueai-mcp-http-bridge')

    // 4. List tools
    const list = await postRpc(
      bridge.url,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      token,
    )
    const names = list.body.result.tools.map((t) => t.name).sort()
    assert.deepEqual(names, ['currentTime', 'mathEval'])

    // 5. Call mathEval
    const calc = await postRpc(
      bridge.url,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'mathEval', arguments: { expression: '(6 + 4) * 3' } },
      },
      token,
    )
    assert.equal(calc.body.result.isError, false)
    assert.equal(JSON.parse(calc.body.result.content[0].text).result, 30)

    // 6. Unknown tool returns -32602
    const unknown = await postRpc(
      bridge.url,
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'doesNotExist', arguments: {} },
      },
      token,
    )
    assert.equal(unknown.body.error.code, -32602)

    console.log('mcp-http-bridge smoke test: 6/6 OK')
  } finally {
    await bridge.close()
  }
}

main().catch((err) => {
  console.error('mcp-http-bridge smoke test FAILED:', err)
  process.exit(1)
})
