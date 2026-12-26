// Previews in a Rex block beside the chat. Rex only has terminal blocks, so `viewer/` (oc-view, Rust)
// draws the page in one with headless Chrome, and takes the mouse and keyboard. One block per chat pane:
// later previews go to the block that's already open.

import { existsSync, realpathSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { fileExt, findRexBin, PROXY_URL, runCommand } from "./files.ts"

export interface ViewRequest {
  readonly url: string
  readonly title: string
  /** What "Open outside" opens. */
  readonly outside: string
  /** Reload when this file changes. */
  readonly watch?: string
  readonly theme: "dark" | "light"
}

const VIEWER_BIN = fileURLToPath(new URL("../viewer/target/release/oc-view", import.meta.url))
const START_TIMEOUT_MS = 6000

/** Chrome shows these itself, moving pictures and all. */
const CHROME_EXTS = new Set(["html", "htm", "svg", "gif", "webp", "avif", "mp4", "m4v", "mov", "webm", "mkv"])
/** Chrome can show these too, though our own pages do it better. */
const CHROME_FALLBACK_EXTS = new Set(["pdf", "png", "jpg", "jpeg", "ico", "bmp", "mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus"])
/** Neither Chrome nor our pages can play these. */
const OUTSIDE_EXTS = new Set(["avi"])
/** Folders the proxy's preview route reads from (`is_allowed_canonical_path` in proxy/src/preview.rs). */
const PROXY_ROOTS = ["/Users/", "/home/", "/tmp/", "/private/tmp/", "/Volumes/"]

/** The page that shows a file, or null when it needs an app of its own. */
export function viewUrl(fullPath: string, proxyUrl: string | null): string | null {
  const ext = fileExt(fullPath)
  if (OUTSIDE_EXTS.has(ext)) return null
  if (CHROME_EXTS.has(ext)) return pathToFileURL(fullPath).href
  if (proxyUrl && PROXY_ROOTS.some((root) => fullPath.startsWith(root))) {
    const page = ext === "pdf" ? "pdf/view" : "file/view"
    return `${proxyUrl}/_inline-ui/${page}?path=${encodeURIComponent(fullPath)}`
  }
  return CHROME_FALLBACK_EXTS.has(ext) ? pathToFileURL(fullPath).href : null
}

async function reachableProxy(): Promise<string | null> {
  try {
    const res = await fetch(`${PROXY_URL}/_inline-ui/file/view.js`, { method: "HEAD", signal: AbortSignal.timeout(1000) })
    // A proxy without this page passes the address on to OpenCode, which answers with its app
    return res.ok && res.headers.get("content-type")?.includes("javascript") ? PROXY_URL : null
  } catch {
    return null
  }
}

/** Hands a request to the viewer listening at `socket`: its Rex block, or null when there is none. */
function sendToViewer(socket: string, request: ViewRequest): Promise<string | null> {
  return new Promise((resolve) => {
    let reply = ""
    const conn = net.connect(socket)
    const finish = (block: string | null): void => {
      conn.destroy()
      resolve(block)
    }
    conn.setTimeout(3000, () => finish(null))
    conn.on("error", () => finish(null))
    conn.on("close", () => finish(null))
    conn.on("connect", () => conn.write(`${JSON.stringify(request)}\n`))
    conn.on("data", (data: Buffer) => {
      reply += data.toString("utf8")
      if (reply.includes("\n")) finish(reply.trim())
    })
  })
}

async function untilListening(socket: string): Promise<void> {
  const deadline = Date.now() + START_TIMEOUT_MS
  while (!existsSync(socket) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50))
}

async function showInBlock(request: ViewRequest, cwd?: string): Promise<boolean> {
  const rex = findRexBin()
  const self = process.env.REX_BLOCK
  if (!rex || !self || !existsSync(VIEWER_BIN)) return false
  // macOS allows socket paths of about 100 characters
  const socket = path.join(os.tmpdir(), `oc-view-${self.replace(/[^a-zA-Z0-9]/g, "").slice(-16)}.sock`)

  const open = await sendToViewer(socket, request)
  if (open !== null) {
    if (open) await runCommand(rex, ["block", "focus", open], 1500)
    return true
  }
  const split = ["split", "-b", self, "--split=right", "--label", "preview", "--shell=none", "--json"]
  const folder = cwd && existsSync(cwd) ? ["-c", cwd] : []
  const res = await runCommand(rex, [...split, ...folder, "--", VIEWER_BIN, "--socket", socket, JSON.stringify(request)], 4000)
  if (res.code !== 0) return false
  await untilListening(socket)
  return true
}

let queue: Promise<unknown> = Promise.resolve()

/** Shows a page in the preview block beside this pane, opening one if needed. False when that can't be done. */
export function openInViewer(request: ViewRequest, cwd?: string): Promise<boolean> {
  // One at a time: a second click while the block starts would open another
  const result = queue.then(() => showInBlock(request, cwd)).catch(() => false)
  queue = result
  return result
}

export async function openFileInViewer(fullPath: string, theme: ViewRequest["theme"], cwd?: string): Promise<boolean> {
  let real = fullPath
  try {
    real = realpathSync(fullPath)
  } catch {
    return false
  }
  const url = viewUrl(real, await reachableProxy())
  if (!url) return false
  return openInViewer({ url, title: path.basename(fullPath), outside: fullPath, watch: real, theme }, cwd)
}
