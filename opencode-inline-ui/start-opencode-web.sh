#!/usr/bin/env bash
set -euo pipefail

SOURCE="${BASH_SOURCE[0]}"
while [[ -L "$SOURCE" ]]; do
  DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
  SOURCE="$(readlink "$SOURCE")"
  if [[ "$SOURCE" != /* ]]; then
    SOURCE="$DIR/$SOURCE"
  fi
done
ROOT_DIR="$(cd -P "$(dirname "$SOURCE")" && pwd)"
OPENCODE_BIN="${OPENCODE_BIN:-$HOME/.opencode/bin/opencode}"
PROXY_BIN="$ROOT_DIR/proxy/target/release/opencode-web-proxy"
ASSETS_DIR="$ROOT_DIR/dist/web"
CONFIG_DIR="$HOME/.config/opencode"
ENV_FILE="$CONFIG_DIR/web-proxy.env"
SERVICE_JSON="$CONFIG_DIR/service.json"
LOG_DIR="$HOME/.local/share/opencode/log"
LOG_FILE="$LOG_DIR/web-proxy.log"
PID_FILE="$LOG_DIR/web-proxy.pid"

ensure_env_file() {
  mkdir -p "$CONFIG_DIR" "$LOG_DIR"
  if [[ ! -f "$ENV_FILE" ]]; then
    cat >"$ENV_FILE" <<EOF
# OpenCode Web Inline-UI Proxy Configuration
# Authentication is handled natively by OpenCode (in-app sign-in, no browser Basic Auth).
# To set a custom static OpenCode password:
#   ~/.opencode/bin/opencode service set password "<your-password>"
#   $(basename "$0") restart

# Bind address for the web proxy:
#   127.0.0.1:4096 -> local Mac only
#   0.0.0.0:4096   -> accessible from LAN / Tailscale too
OPENCODE_PROXY_BIND="127.0.0.1:4096"

# Upstream OpenCode loopback service address (auto-detected on start)
OPENCODE_UPSTREAM_ADDR="127.0.0.1:49374"
EOF
    chmod 600 "$ENV_FILE"
    echo "Created proxy config at $ENV_FILE (chmod 600)."
  fi
}

load_env() {
  ensure_env_file
  # shellcheck disable=SC1090
  set -a
  source "$ENV_FILE"
  set +a
  export OPENCODE_WIDGET_ASSETS_DIR="${OPENCODE_WIDGET_ASSETS_DIR:-$ASSETS_DIR}"
  export OPENCODE_PROXY_BIND="${OPENCODE_PROXY_BIND:-127.0.0.1:4096}"
  export OPENCODE_UPSTREAM_ADDR="${OPENCODE_UPSTREAM_ADDR:-127.0.0.1:49374}"
}

ensure_built() {
  if [[ ! -f "$ASSETS_DIR/widget.js" || ! -f "$ASSETS_DIR/widget.css" ]]; then
    echo "Building web widget bundle..."
    (cd "$ROOT_DIR" && npm run build:web)
  fi
  if [[ ! -x "$PROXY_BIN" ]]; then
    echo "Building Rust proxy (release)..."
    (cd "$ROOT_DIR/proxy" && cargo build --release)
  fi
}

ensure_opencode_service() {
  if ! "$OPENCODE_BIN" service status >/dev/null 2>&1; then
    echo "Starting OpenCode background service..."
    "$OPENCODE_BIN" service start
  fi
  # Discover actual listening host:port from `opencode service status`
  local svc_url
  svc_url="$("$OPENCODE_BIN" service status 2>/dev/null | head -n 1 | tr -d '\r')"
  if [[ "$svc_url" =~ ^http://([0-9]+\.[0-9]+\.[0-9]+\.[0-9]+:[0-9]+) ]]; then
    export OPENCODE_UPSTREAM_ADDR="${BASH_REMATCH[1]}"
  fi
}

proxy_running() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

stop_proxy() {
  if proxy_running; then
    local pid
    pid="$(cat "$PID_FILE")"
    kill "$pid" 2>/dev/null || true
    for _ in {1..20}; do
      if ! kill -0 "$pid" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    rm -f "$PID_FILE"
    echo "Stopped opencode-web-proxy (pid $pid)."
  else
    rm -f "$PID_FILE"
    echo "opencode-web-proxy is not running."
  fi
}

start_proxy_bg() {
  load_env
  ensure_built
  ensure_opencode_service

  if proxy_running; then
    echo "opencode-web-proxy is already running (pid $(cat "$PID_FILE"))."
    show_status
    return 0
  fi

  nohup "$PROXY_BIN" </dev/null >>"$LOG_FILE" 2>&1 &
  local pid=$!
  disown "$pid" 2>/dev/null || true
  echo "$pid" >"$PID_FILE"

  sleep 0.4
  if ! kill -0 "$pid" 2>/dev/null; then
    echo "Failed to start opencode-web-proxy. Check $LOG_FILE:" >&2
    tail -n 20 "$LOG_FILE" >&2 || true
    rm -f "$PID_FILE"
    exit 1
  fi

  echo "Started opencode-web-proxy (pid $pid)."
  show_status
}

show_status() {
  load_env
  local svc_status
  svc_status="$("$OPENCODE_BIN" service status 2>/dev/null || echo "stopped")"
  echo "OpenCode service : $svc_status"
  if proxy_running; then
    echo "Web UI proxy     : running (pid $(cat "$PID_FILE")) on http://${OPENCODE_PROXY_BIND}"
  else
    echo "Web UI proxy     : stopped"
  fi
  echo "Auth mode        : OpenCode native in-app password (no browser Basic Auth)"
  echo "Service password : $SERVICE_JSON (set via: opencode service set password <pw>)"
  echo "Proxy config     : $ENV_FILE"
  echo "Proxy log        : $LOG_FILE"
}

cmd="${1:-start}"
case "$cmd" in
  start)
    start_proxy_bg
    ;;
  stop)
    stop_proxy
    if [[ "${2:-}" == "--all" ]]; then
      "$OPENCODE_BIN" service stop || true
    fi
    ;;
  restart)
    stop_proxy
    "$OPENCODE_BIN" service restart
    start_proxy_bg
    ;;
  status)
    show_status
    ;;
  fg)
    load_env
    ensure_built
    ensure_opencode_service
    exec "$PROXY_BIN"
    ;;
  *)
    echo "Usage: $(basename "$0") {start|stop [--all]|restart|status|fg}" >&2
    exit 2
    ;;
esac
