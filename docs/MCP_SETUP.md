# TrueAI MCP Setup Guide (OpenCode + In-App Agents)

TrueAI supports the **Model Context Protocol (MCP)** across two complementary layers — both **100% local-first** and zero-dependency:

1. **OpenCode / IDE Integration (`opencode.json`)** — exposes TrueAI's local primitives and developer/path-tracing tools directly inside OpenCode.
2. **In-App Agent MCP Support (`Settings → MCP Servers`)** — lets TrueAI's on-device `ToolLoopAgent` connect to local or LAN Streamable HTTP MCP servers (including any stdio MCP server wrapped by TrueAI's built-in HTTP bridge).

---

## 1. OpenCode Platform Integration

The repository ships a project-scoped `opencode.json` that registers two local stdio MCP servers:

| Server | Script | Tools |
|---|---|---|
| `trueai-local` | `scripts/mcp-server.mjs` | `currentTime`, `mathEval` |
| `trueai-dev` | `scripts/trueai-dev-mcp.mjs` | `trueai_repo_health`, `trueai_trace_path`, `trueai_list_tools`, `trueai_run_check`, `trueai_coverage_summary` |

Verify both servers from the repo root:

```bash
opencode mcp list
npm run mcp:smoke
npm run mcp:client-smoke
npm run mcp:dev-smoke
```

To add additional external MCP servers (for example GitHub or filesystem) to OpenCode:

```bash
# Example: add a project-scoped MCP server
opencode mcp add <name> -- <command> [args...]
```

---

## 2. Connecting TrueAI In-App Agents to MCP Servers

Because TrueAI runs in Vite browser / Capacitor Android WebView environments where `child_process` / stdio pipes do not exist, in-app agents use the **Streamable HTTP MCP client** (`src/lib/agent/mcp-client.ts`).

### Option A — Bridge TrueAI's built-in local server (quick start)

```bash
npm run mcp:bridge
# Listening on http://127.0.0.1:8787/mcp
# Health check: http://127.0.0.1:8787/health
```

With optional bearer authentication:

```bash
TRUEAI_MCP_BRIDGE_TOKEN="your-local-secret" npm run mcp:bridge
```

### Option B — Bridge multiple stdio MCP servers at once

Create a local `mcp-servers.json` (do not commit credentials):

```json
{
  "mcpServers": {
    "trueai-local": {
      "command": "node",
      "args": ["./scripts/mcp-server.mjs"]
    },
    "trueai-dev": {
      "command": "node",
      "args": ["./scripts/trueai-dev-mcp.mjs"]
    }
  }
}
```

Start the bridge:

```bash
node scripts/mcp-http-bridge.mjs --config ./mcp-servers.json --port 8787
```

### Wire into the TrueAI App

1. Open TrueAI → **Settings** → **MCP Servers**.
2. Click **Use Local Bridge Preset** (`http://127.0.0.1:8787/mcp`) or enter any custom `http://` / `https://` Streamable HTTP MCP endpoint.
3. (Optional) Enter your bearer token — it is persisted exclusively in `secureStorage` (`__mcp_server_token__:<id>`), never in `localStorage`.
4. Click **Add MCP Server**, then **Test** to verify connectivity and inspect discovered tools.
5. Run any agent in the **Agents** tab — enabled MCP tools are automatically discovered and made available alongside built-in tools.

---

## 3. Pairing with Local `llama.cpp` (`llama-server`)

If you run `llama.cpp` locally (e.g., on Termux or desktop):

```bash
~/llama.cpp/build/bin/llama-server -m ~/models/<your-model>.gguf --host 127.0.0.1 --port 8080
```

Then in TrueAI → **Settings** → **LLM Runtime**:
- Provider: **llama.cpp (llama-server)**
- Base URL: `http://127.0.0.1:8080/v1`
- Click **Test Connection** to confirm discovered model IDs and save.
