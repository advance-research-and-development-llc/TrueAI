#!/usr/bin/env node
/**
 * Ultra-lightweight static server for TrueAI's built `dist/` directory.
 * Uses pure Node stdlib (~18 MB RAM, zero file watchers) so TrueAI can run
 * smoothly on Android Termux alongside `llama-server` and OpenCode without
 * triggering low-memory kills.
 *
 * Usage:
 *   node scripts/serve-dist.mjs [--host 127.0.0.1] [--port 5000]
 */

import http from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DIST_DIR = resolve(__dirname, '..', 'dist')

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

function parseArgs(argv) {
  const out = { host: '127.0.0.1', port: 5000 }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) out.host = argv[++i]
    else if (argv[i] === '--port' && argv[i + 1]) out.port = Number(argv[++i])
  }
  return out
}

const { host, port } = parseArgs(process.argv.slice(2))

if (!existsSync(join(DIST_DIR, 'index.html'))) {
  console.error('[serve-dist] dist/index.html not found. Run `npm run build:dev` first.')
  process.exit(1)
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('Method Not Allowed')
    return
  }

  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url ?? '/', `http://${host}:${port}`).pathname)
  } catch {
    res.writeHead(400)
    res.end('Bad Request')
    return
  }

  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  let filePath = resolve(DIST_DIR, rel)

  // Block path traversal outside dist/
  if (!filePath.startsWith(DIST_DIR + '/') && filePath !== DIST_DIR) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }

  // SPA fallback to index.html for unknown routes
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = join(DIST_DIR, 'index.html')
  }

  const ext = extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream'
  const cacheControl = ext === '.html' || rel === 'runtime.config.json'
    ? 'no-cache'
    : 'public, max-age=3600'

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
  })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  createReadStream(filePath).pipe(res)
})

server.listen(port, host, () => {
  console.log(`[serve-dist] serving ${DIST_DIR} at http://${host}:${port}/`)
})

const shutdown = () => server.close(() => process.exit(0))
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
