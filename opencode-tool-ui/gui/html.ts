// The model's own HTML (the `html` MCP server) in the chat of OpenCode Web, which doesn't draw MCP
// Apps. A plugin can only draw the app's own nodes, so this keeps the room free and marks it; the
// proxy's page script (`opencode-inline-ui/proxy/web/html-frames.js`) lays the frame over the mark.
// How tall the HTML is comes back by way of the proxy, and a press on a button only the script sees.

import ui from "@opencode/ui"
import { asObj, type ToolRecord } from "./classify"
import type { ProxyAccess } from "./previews"

/** The CSS variables the HTML can use, as in `opencode-html/gui/init.ts`. */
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

/** Room for HTML nobody has measured yet. */
const FIRST_HEIGHT = 160
const MAX_HEIGHTS = 200
/** The proxy honours a token for a day. */
const ACCESS_AGE_S = 12 * 3600
const MARK = { left: 0, top: 0 }

/** The `html` server's tools that draw. */
export const HTML_TOOLS: readonly string[] = ["html_show", "html_update"]

/** Whether this call's result is HTML for the chat; the proxy says so in the card's data. */
export function isHtml(rec: ToolRecord): boolean {
  return rec.metadata.html === true && rec.status === "completed"
}

export interface HtmlViews {
  /** The room for a call's HTML, across the chat's width. */
  render(view: View, rec: ToolRecord, sessionId: string, scope: string): UiNode
}

export function installHtmlViews(
  ctx: WindowContext,
  proxy: () => Promise<ProxyAccess | null>,
  bumpScope: (scope: string) => void,
): HtmlViews {
  const Server = ctx.GetService("Server")
  const Theme = ctx.GetService("Theme")
  /** By call, so the chat keeps its place when it opens again. */
  const heights = ctx.GetService("Store").Value<Record<string, number>>("htmlHeights", {})
  const changed = ctx.CreateSignal()
  let access: ProxyAccess | null = null
  let wanted = false
  let themeV = 0

  async function load(tries: number): Promise<void> {
    try {
      access = await proxy()
      if (!access?.token) throw new Error("the server gave none")
      changed.Fire()
      task.delay(ACCESS_AGE_S, () => void load(5))
    } catch (err) {
      if (tries > 0) task.delay(3, () => void load(tries - 1))
      else console.warn("[tool-ui] no access for HTML in the chat", String(err))
    }
  }

  function css(): string {
    const colors = Object.entries(COLORS).map(([name, color]) => `--${name}:${Theme.Resolve(color)}`)
    return `:root{color-scheme:${Theme.Current().scheme};${colors.join(";")};--font:"${Theme.Font("sans")}";--mono:"${Theme.Font("mono")}"}`
  }

  Theme.Changed.Connect(() => {
    themeV++
    changed.Fire()
  })

  ctx.AddSlot({
    id: "html-host",
    at: "window.overlay",
    render(view) {
      changed.Version()
      const open = access
      if (!open) return null
      return view.Memo("html-host", `${themeV}:${view.dark ? 1 : 0}:${open.token}`, () =>
        ui.box({ pin: MARK, w: 1, h: 1, role: "img", label: `ochtml-host ${JSON.stringify({ url: open.url, token: open.token, css: css() })}` }),
      )
    },
  })

  async function measure(call: string, query: string, scope: string): Promise<void> {
    const res = await Server.RequestAsync("GET", `/_inline-ui/html/height?${query}`)
    const height = asObj(res.json).height
    if (typeof height !== "number" || heights.Get()[call] === height) return
    const { [call]: _old, ...rest } = heights.Get()
    heights.Set(Object.fromEntries([...Object.entries(rest).slice(1 - MAX_HEIGHTS), [call, height]]))
    bumpScope(scope)
  }

  return {
    render(view, rec, sessionId, scope) {
      if (!wanted) {
        wanted = true
        task.defer(() => void load(5))
      }
      const [message = "", call = ""] = rec.id.split(":t:")
      const query = [["session", sessionId], ["message", message], ["call", call]].map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
      return ui.box({ key: `html:${call}`, w: "full", h: heights.Get()[call] ?? FIRST_HEIGHT }, [
        ui.box({ w: "full", h: "full", role: "img", label: `ochtml-view ${JSON.stringify({ s: sessionId, m: message, c: call })}` }),
        ui.box({
          pin: MARK,
          w: 1,
          h: 1,
          label: `ochtml-size ${call}`,
          onPress: view.Handler(() => void measure(call, query, scope).catch((err: unknown) => console.warn("[tool-ui] HTML height", String(err)))),
        }),
      ])
    },
  }
}
