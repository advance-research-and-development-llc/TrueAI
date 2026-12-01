#!/usr/bin/env bash
# Launch TrueAI's local MCP HTTP bridge (:8787) and Vite dev server (:5000)
# detached via `nohup` so they stay alive across Termux app switches and
# OpenCode restarts.
#
# Usage:
#   ./scripts/start-local-stack.sh             # start MCP bridge + Vite dev server
#   ./scripts/start-local-stack.sh start-lite  # low-RAM mode: MCP bridge + static dist/ server (~20 MB)
#   ./scripts/start-local-stack.sh stop        # stop both services
#   ./scripts/start-local-stack.sh status      # check live health

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PID_DIR="${REPO_ROOT}/.local-stack"
mkdir -p "${PID_DIR}"

BRIDGE_PID_FILE="${PID_DIR}/mcp-bridge.pid"
DEV_PID_FILE="${PID_DIR}/vite-dev.pid"

stop_pid_file() {
  local file="$1"
  if [[ -f "$file" ]]; then
    local pid
    pid="$(cat "$file" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
    fi
    rm -f "$file"
  fi
}

case "${1:-start}" in
  stop)
    stop_pid_file "${BRIDGE_PID_FILE}"
    stop_pid_file "${DEV_PID_FILE}"
    echo "[trueai-stack] stopped."
    ;;
  status)
    echo -n "MCP bridge (:8787): "
    curl -sS http://127.0.0.1:8787/health 2>/dev/null || echo "down"
    echo ""
    echo -n "TrueAI app (:5000): HTTP "
    curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5000/ 2>/dev/null || true
    echo -n "llama-server (:8080): HTTP "
    curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/v1/models 2>/dev/null || true
    ;;
  start)
    stop_pid_file "${BRIDGE_PID_FILE}"
    stop_pid_file "${DEV_PID_FILE}"

    cd "${REPO_ROOT}"
    if command -v setsid >/dev/null 2>&1; then
      setsid node scripts/mcp-http-bridge.mjs --config ./scripts/mcp-bridge.config.json \
        > "${PID_DIR}/mcp-bridge.log" 2>&1 < /dev/null &
      echo $! > "${BRIDGE_PID_FILE}"

      setsid node ./node_modules/vite/bin/vite.js --host 127.0.0.1 \
        > "${PID_DIR}/vite-dev.log" 2>&1 < /dev/null &
      echo $! > "${DEV_PID_FILE}"
    else
      nohup node scripts/mcp-http-bridge.mjs --config ./scripts/mcp-bridge.config.json \
        > "${PID_DIR}/mcp-bridge.log" 2>&1 < /dev/null &
      echo $! > "${BRIDGE_PID_FILE}"

      nohup node ./node_modules/vite/bin/vite.js --host 127.0.0.1 \
        > "${PID_DIR}/vite-dev.log" 2>&1 < /dev/null &
      echo $! > "${DEV_PID_FILE}"
    fi

    sleep 3
    echo "[trueai-stack] started dev mode (logs in .local-stack/)"
    bash "$0" status
    ;;
  start-lite)
    stop_pid_file "${BRIDGE_PID_FILE}"
    stop_pid_file "${DEV_PID_FILE}"

    cd "${REPO_ROOT}"
    if [[ ! -f "${REPO_ROOT}/dist/index.html" ]]; then
      echo "[trueai-stack] dist/ missing — building once with npm run build:dev..."
      npm run build:dev
    fi

    if command -v setsid >/dev/null 2>&1; then
      setsid node scripts/mcp-http-bridge.mjs --config ./scripts/mcp-bridge.config.json \
        > "${PID_DIR}/mcp-bridge.log" 2>&1 < /dev/null &
      echo $! > "${BRIDGE_PID_FILE}"

      setsid node scripts/serve-dist.mjs --host 127.0.0.1 --port 5000 \
        > "${PID_DIR}/serve-dist.log" 2>&1 < /dev/null &
      echo $! > "${DEV_PID_FILE}"
    else
      nohup node scripts/mcp-http-bridge.mjs --config ./scripts/mcp-bridge.config.json \
        > "${PID_DIR}/mcp-bridge.log" 2>&1 < /dev/null &
      echo $! > "${BRIDGE_PID_FILE}"

      nohup node scripts/serve-dist.mjs --host 127.0.0.1 --port 5000 \
        > "${PID_DIR}/serve-dist.log" 2>&1 < /dev/null &
      echo $! > "${DEV_PID_FILE}"
    fi

    sleep 2
    echo "[trueai-stack] started low-RAM lite mode (logs in .local-stack/)"
    bash "$0" status
    ;;
  *)
    echo "Usage: $0 [start|start-lite|stop|status]" >&2
    exit 2
    ;;
esac
