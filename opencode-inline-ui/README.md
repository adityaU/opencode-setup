# opencode-inline-ui

Inline rich UI widget library for **OpenCode Desktop (v2.4+)** and **OpenCode Web** supporting all **37 `opman` A2UI block types**.

## Desktop vs. Web

- **OpenCode Desktop:** loads this package's `./gui-experimental` part (`@opencode/plugin/gui`) from `~/.config/opencode/opencode.json`.
- **OpenCode Web:** uses the Rust reverse proxy in `proxy/` (`opencode-web-proxy`), which:
  1. Serves the Web bundle at same-origin `/_inline-ui/widget.{js,css}` and injects it into OpenCode Web's HTML (works under `script-src 'self'`).
  2. Passes HTTP, SSE and WebSocket (terminal) traffic through to the OpenCode service. Sign-in is OpenCode's own in-app password; the proxy adds no auth of its own.
  3. Serves `/_inline-ui/preview` for file previews, checking the caller against OpenCode's auth.

## Quick Start (OpenCode Web)

```bash
# Set the OpenCode password once
~/.opencode/bin/opencode service set password "<password>"

# Start the OpenCode service and the proxy (creates ~/.config/opencode/web-proxy.env on first run)
./start-opencode-web.sh start      # also: stop [--all] | restart | status | fg
```

The proxy listens on `127.0.0.1:4096` by default. Set `OPENCODE_PROXY_BIND="0.0.0.0:4096"` in `~/.config/opencode/web-proxy.env` to reach it from your LAN or Tailscale.

See the repository README for the full setup.

## Usage in Chat

Emit a fenced code block tagged `ui`, `opman-ui`, or `a2ui` containing valid JSON:

````markdown
```ui
{
  "title": "System Health",
  "blocks": [
    { "type": "alert", "data": { "level": "success", "message": "All systems operational." } },
    {
      "type": "stat-group",
      "data": {
        "stats": [
          { "label": "CPU", "value": "18%", "trend": "down" },
          { "label": "Memory", "value": "6.4 GB", "trend": "flat" }
        ]
      }
    }
  ]
}
```
````

## Development

```bash
npm run typecheck
npm run build:all
cd proxy && cargo clippy --all-targets -- -D warnings && cargo build --release
```
