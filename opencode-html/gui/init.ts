// OpenCode tells an MCP server's HTML only whether the app is light or dark. This sends the theme's
// own colours and fonts to the server part, now and whenever they change.

import plugin from "@opencode/plugin"

/** The CSS variables the HTML can use. `mcp/src/theme.rs` tells the model about them. */
const COLORS: Record<string, Color> = {
  bg: "bg-base",
  surface: "surface-1",
  raised: "surface-2",
  hover: "surface-hover",
  strong: "text-strong",
  text: "text-base",
  muted: "text-weak",
  faint: "text-weaker",
  border: "border-weak",
  "border-strong": "border-base",
  accent: "accent",
  "accent-bg": "accent-subtle",
  "on-accent": "text-on-accent",
  link: "text-interactive",
  success: "status-success",
  warning: "status-warning",
  danger: "status-danger",
  info: "status-info",
  "success-bg": "status-success-bg",
  "warning-bg": "status-warning-bg",
  "danger-bg": "status-danger-bg",
  "info-bg": "status-info-bg",
  c1: "avatar-blue",
  c2: "avatar-orange",
  c3: "avatar-green",
  c4: "avatar-purple",
  c5: "avatar-cyan",
  c6: "avatar-pink",
}

export default plugin.defineWindow((ctx) => {
  // OpenCode Web doesn't draw MCP Apps, and its theme may be another one
  if (ctx.GetService("App").Platform === "web") return
  const Server = ctx.GetService("Server")
  const Theme = ctx.GetService("Theme")
  let sent = ""

  const send = async (retries: number): Promise<void> => {
    const { name, scheme } = Theme.Current()
    const colors = Object.fromEntries(Object.entries(COLORS).map(([id, color]) => [id, Theme.Resolve(color)]))
    const input = { name, scheme, colors, sans: Theme.Font("sans"), mono: Theme.Font("mono") }
    const key = JSON.stringify(input)
    if (key === sent) return
    try {
      const res = await Server.RequestAsync("POST", "/api/rpc/ochtml/theme", { input })
      if (res.ok) sent = key
      else throw new Error(res.error)
    } catch {
      // The server may still be starting this folder's plugins
      if (retries > 0) task.delay(2, () => void send(retries - 1))
    }
  }

  Theme.Changed.Connect(() => void send(3))
  // Draws nothing, but a plugin with nothing on screen hears of a new theme only much later
  ctx.AddSlot({
    id: "theme",
    at: "window.overlay",
    render() {
      Theme.Resolve("bg-base")
      task.defer(() => void send(3))
      return null
    },
  })
  void send(5)
})
