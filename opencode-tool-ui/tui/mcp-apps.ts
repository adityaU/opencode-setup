// MCP Apps (`io.modelcontextprotocol/ui` + `opencode-html`) detection & Rex-first pop-out for OpenCode TUI.

import type { Plugin } from "@opencode/plugin/tui"
import { isRexAvailable, openUrlPreferRex } from "../../opencode-inline-ui/tui/files.ts"
import { openInViewer } from "../../opencode-inline-ui/tui/viewer.ts"
import { asObj, normalizedToolName, strVal, type ToolRecord } from "../gui/classify.ts"

const DEFAULT_PROXY_URL = "http://127.0.0.1:4096"
const HTML_TOOL_NAMES = new Set(["html_show", "html_update", "html:show", "html:update", "show", "update"])
const MAX_SNAPSHOT_CACHE = 40

export interface McpAppSnapshot {
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
}

const snapshotCache = new Map<string, McpAppSnapshot>()

function cacheSnapshot(key: string, snap: McpAppSnapshot): void {
  snapshotCache.set(key, snap)
  while (snapshotCache.size > MAX_SNAPSHOT_CACHE) {
    const first = snapshotCache.keys().next()
    if (first.done) break
    snapshotCache.delete(first.value)
  }
}

export interface McpAppTarget {
  readonly sessionId: string
  readonly messageId: string
  readonly callId: string
  readonly server: string
  readonly resourceUri: string
  readonly toolName: string
  readonly title: string
}

function proxyBaseUrl(): string {
  const raw = (process.env.OPENCODE_PROXY_URL || DEFAULT_PROXY_URL).trim()
  return raw.replace(/\/+$/, "") || DEFAULT_PROXY_URL
}

/** Extracts `(messageId, callId)` from either a `tool-cards` composite ID (`msg_...:t:call_...`) or native fields. */
export function splitMessageAndCall(rec: Pick<ToolRecord, "id" | "messageId">): { readonly messageId: string; readonly callId: string } {
  const composite = rec.id.indexOf(":t:")
  if (composite > 0) {
    return {
      messageId: rec.id.slice(0, composite),
      callId: rec.id.slice(composite + 3),
    }
  }
  return {
    messageId: rec.messageId || "",
    callId: rec.id || "",
  }
}

/** Detects whether a tool record carries an MCP App view (`metadata.mcpApp`, `metadata.html`, or `html_show`/`html_update`). */
export function extractMcpAppTarget(rec: ToolRecord, sessionId?: string): McpAppTarget | null {
  const meta = asObj(rec.metadata)
  const rawApp = asObj(meta.mcpApp)
  const hasAppMeta =
    typeof rawApp.server === "string" ||
    typeof rawApp.resourceUri === "string" ||
    meta.html === true
  const norm = normalizedToolName(rec.name)
  const isHtmlTool =
    meta.html === true ||
    norm === "html_show" ||
    norm === "html_update" ||
    norm === "html:show" ||
    norm === "html:update"

  if (!hasAppMeta && !isHtmlTool) return null

  const { messageId, callId } = splitMessageAndCall(rec)
  const server =
    strVal(rawApp, "server") ||
    (isHtmlTool ? "html" : "") ||
    (rec.name.includes("_") ? rec.name.split("_")[0] : rec.name.includes(":") ? rec.name.split(":")[0] : "mcp")
  const resourceUri = strVal(rawApp, "resourceUri") || (isHtmlTool ? "ui://html/view" : "")
  const templateName = strVal(asObj(rec.input), "template", "title", "name")
  const title = templateName
    ? `${server}: ${templateName}`
    : HTML_TOOL_NAMES.has(norm)
      ? `HTML view (${rec.name})`
      : `${rec.name} (${server})`

  return {
    sessionId: sessionId || "",
    messageId,
    callId,
    server,
    resourceUri,
    toolName: rec.name,
    title,
  }
}

/** Builds the standalone pop-out viewer URL served by `opencode-web-proxy`. */
export function buildMcpAppPopoutUrl(target: McpAppTarget, baseUrl = proxyBaseUrl()): string | null {
  if (!target.sessionId || !target.messageId || !target.callId) return null
  const params = new URLSearchParams({
    session: target.sessionId,
    message: target.messageId,
    call: target.callId,
  })
  return `${baseUrl.replace(/\/+$/, "")}/_inline-ui/mcp-app/view?${params.toString()}`
}

/** Builds the headless Chromium PNG snapshot URL served by `opencode-web-proxy`. */
export function buildMcpAppSnapshotUrl(
  target: McpAppTarget,
  opts?: { readonly theme?: "dark" | "light"; readonly width?: number; readonly refresh?: boolean; readonly baseUrl?: string },
): string | null {
  if (!target.sessionId || !target.messageId || !target.callId) return null
  const params = new URLSearchParams({
    session: target.sessionId,
    message: target.messageId,
    call: target.callId,
    theme: opts?.theme === "light" ? "light" : "dark",
    w: String(Math.min(1440, Math.max(320, Math.round(opts?.width ?? 900)))),
  })
  if (opts?.refresh) params.set("refresh", "1")
  const base = (opts?.baseUrl ?? proxyBaseUrl()).replace(/\/+$/, "")
  return `${base}/_inline-ui/mcp-app/snapshot?${params.toString()}`
}

export function getCachedMcpAppSnapshot(target: McpAppTarget, theme: "dark" | "light"): McpAppSnapshot | undefined {
  const key = `${target.sessionId}:${target.messageId}:${target.callId}:${theme}`
  return snapshotCache.get(key)
}

/** Fetches (or returns cached) a headless-browser PNG snapshot for inline Kitty display. */
export async function fetchMcpAppSnapshot(
  target: McpAppTarget,
  opts?: { readonly theme?: "dark" | "light"; readonly width?: number; readonly refresh?: boolean; readonly signal?: AbortSignal },
): Promise<McpAppSnapshot> {
  const theme = opts?.theme === "light" ? "light" : "dark"
  const key = `${target.sessionId}:${target.messageId}:${target.callId}:${theme}`
  if (!opts?.refresh) {
    const cached = snapshotCache.get(key)
    if (cached) return cached
  }
  const url = buildMcpAppSnapshotUrl(target, {
    theme,
    width: opts?.width ?? 900,
    refresh: opts?.refresh,
  })
  if (!url) throw new Error("Missing session, message, or call ID")

  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  opts?.signal?.addEventListener("abort", onAbort, { once: true })
  const timeout = setTimeout(() => controller.abort(), 15_000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) {
      let msg = `HTTP ${res.status}`
      try {
        const body = (await res.json()) as { error?: string }
        if (body?.error) msg = body.error
      } catch {
        // ignore non-json error body
      }
      throw new Error(msg)
    }
    const buf = new Uint8Array(await res.arrayBuffer())
    if (buf.byteLength === 0) throw new Error("Empty snapshot image")
    const width = Number(res.headers.get("x-ocui-preview-width")) || 900
    const height = Number(res.headers.get("x-ocui-preview-height")) || 450
    const snap: McpAppSnapshot = { bytes: buf, width, height }
    cacheSnapshot(key, snap)
    return snap
  } finally {
    clearTimeout(timeout)
    opts?.signal?.removeEventListener("abort", onAbort)
  }
}

/** Estimates terminal cell height for an inline Kitty image from pixel dimensions and target column width. */
export function snapshotCellHeight(widthPx: number, heightPx: number, cols = 64): number {
  if (!(widthPx > 0) || !(heightPx > 0)) return 14
  // Typical terminal cell aspect ratio is ~1:2 (width:height), so height_cells ≈ cols * (h / w) * 0.5
  const raw = Math.round(cols * (heightPx / widthPx) * 0.5)
  return Math.min(24, Math.max(6, raw))
}

export function mcpAppActionLabel(): string {
  return isRexAvailable() ? "↗ Open beside the chat" : "↗ Open MCP App"
}

export async function popOutMcpApp(ctx: Plugin.Context, target: McpAppTarget): Promise<boolean> {
  const url = buildMcpAppPopoutUrl(target)
  if (!url) {
    ctx.ui.toast.show({
      title: "Cannot pop out MCP App",
      message: "Missing session, message, or call ID for this tool invocation.",
      variant: "warning",
    })
    return false
  }
  const view = { url: `${url}&bare=1&theme=${ctx.themeMode}`, title: target.title, outside: url, theme: ctx.themeMode }
  if (isRexAvailable() && (await openInViewer(view))) {
    ctx.ui.toast.show({ message: `Opened ${target.title} beside the chat`, variant: "success", duration: 2500 })
    return true
  }
  const res = await openUrlPreferRex(url)
  if (res.opened) {
    ctx.ui.toast.show({
      message: res.via === "rex" ? `Opened ${target.title} via Rex` : `Opened ${target.title} in browser`,
      variant: "success",
      duration: 2500,
    })
    return true
  }
  ctx.ui.toast.show({
    title: "Pop-out failed",
    message: `Could not open ${url}`,
    variant: "error",
  })
  return false
}
