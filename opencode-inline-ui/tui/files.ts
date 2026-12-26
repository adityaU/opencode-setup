// File link resolution, smart Rex Neovim reuse/split for text files, Rex preview opening
// for rich/binary files, TUI preview fallback, and clipboard helpers.

import type { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { existsSync, readdirSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { isWebUrl, parseDelimited, stripFilePosition } from "./format.ts"
import { openFileInViewer } from "./viewer.ts"

const MAX_PREVIEW_BYTES = 128_000
const MAX_PREVIEW_LINES = 200
const REX_CMD_TIMEOUT_MS = 3500
export const PROXY_URL = (process.env.OPENCODE_PROXY_URL || "http://127.0.0.1:4096").replace(/\/+$/, "")

const REX_BINS = [
  "rex",
  "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex",
  "/usr/local/bin/rex",
  "/opt/homebrew/bin/rex",
] as const

/** Formats rendered directly by OpenTUI ImageRenderable (png/jpeg/webp/gif). */
export const RASTER_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"])

/** 3D mesh / CAD formats rendered via the local Rust proxy (`/_inline-ui/mesh/frame`). */
export const MESH_PREVIEW_EXTS = new Set(["stl", "3mf", "obj", "ply", "glb", "gltf", "step", "stp"])

/** Formats the proxy can render into an image preview via `/_inline-ui/preview` (QuickLook / Apple image / SVG). */
export const PROXY_IMAGE_PREVIEW_EXTS = new Set([
  "svg", "bmp", "ico", "avif",
  "heic", "heif", "heics", "heifs", "hif", "avci", "avcs", "jpe", "tiff", "tif", "fax", "g3",
  "psd", "icns", "cur", "jp2", "j2k", "j2c", "jpf", "jpx", "jxl", "exr", "hdr", "pic", "tga",
  "sgi", "rgb", "pict", "pct", "pntg", "fpx", "mpo", "dib", "pbm", "pgm", "ppm", "pnm", "pfm",
  "xbm", "dds", "ktx", "ktx2", "astc", "pvr",
  "dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef",
  "srw", "raw", "3fr", "iiq", "kdc", "dcr", "mrw", "erf", "gpr",
  "usdz", "usd", "usda", "usdc", "dae", "abc", "scn", "fbx", "vdb", "mtlx",
  "docx", "xlsx", "pptx", "xls", "ppt", "pages", "numbers", "key", "rtf", "rtfd", "doc", "odt",
  "ai", "eps", "ps", "lpdf", "webarchive",
])

/** All non-plain-text rich/binary formats that should open as a real preview rather than in Neovim. */
const PREVIEWABLE_EXTS = new Set([
  ...RASTER_IMAGE_EXTS,
  ...MESH_PREVIEW_EXTS,
  ...PROXY_IMAGE_PREVIEW_EXTS,
  "pdf",
  "html", "htm",
  "mp4", "mov", "m4v", "webm", "mkv", "avi",
  "mp3", "mp2", "wav", "wave", "aif", "aiff", "aifc", "caf", "m4a", "m4b", "m4r", "aac",
  "adts", "flac", "ogg", "oga", "opus", "amr", "au", "snd", "ac3",
])

/** Formats that have readable text source underneath (can offer Preview/Source toggle in tool output). */
export const TEXT_SOURCE_PREVIEW_EXTS = new Set([
  "svg", "step", "stp", "stl", "obj", "ply", "gltf", "usda", "dae", "mtlx", "eps", "ps", "pbm", "pgm", "ppm", "pnm", "xbm", "rtf",
])

export function fileExt(filePath: string): string {
  const clean = stripFilePosition(filePath).path.trim()
  const base = path.basename(clean).toLowerCase()
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1) : ""
}

export function isRasterImageFile(filePath: string): boolean {
  return RASTER_IMAGE_EXTS.has(fileExt(filePath))
}

export function isMeshPreviewFile(filePath: string): boolean {
  return MESH_PREVIEW_EXTS.has(fileExt(filePath))
}

export function isProxyPreviewableFile(filePath: string): boolean {
  const ext = fileExt(filePath)
  return MESH_PREVIEW_EXTS.has(ext) || PROXY_IMAGE_PREVIEW_EXTS.has(ext)
}

export function isPreviewableFile(filePath: string): boolean {
  return PREVIEWABLE_EXTS.has(fileExt(filePath))
}

export function findRexBin(): string | undefined {
  // The running server's own copy first, so the client and server versions match
  const own = process.env.REX_BIN_DIR ? path.join(process.env.REX_BIN_DIR, "rex") : ""
  if (own && existsSync(own)) return own
  for (const bin of REX_BINS) {
    if (bin === "rex") continue
    if (existsSync(bin)) return bin
  }
  return process.env.REX_BLOCK ? "rex" : undefined
}

/** True when running inside a Rex terminal pane (or when a Rex binary + environment is active). */
export function isRexAvailable(): boolean {
  return Boolean(findRexBin() && (process.env.REX_BLOCK || process.env.REX_CLIENT || process.env.REX_SERVER))
}

function findNvimBin(): string {
  const envBin = process.env.NVIM_BIN?.trim()
  if (envBin && existsSync(envBin)) return envBin
  const home = os.homedir()
  const fixed = [
    path.join(home, ".local/share/mise/shims/nvim"),
    "/opt/homebrew/bin/nvim",
    "/usr/local/bin/nvim",
    "/usr/bin/nvim",
  ]
  for (const p of fixed) {
    if (existsSync(p)) return p
  }
  // Check mise neovim installs directly in case shims aren't on PATH inside TUI
  const miseDir = path.join(home, ".local/share/mise/installs/neovim")
  try {
    const versions = readdirSync(miseDir).sort().reverse()
    for (const v of versions) {
      const candidate = path.join(miseDir, v, "bin/nvim")
      if (existsSync(candidate)) return candidate
    }
  } catch {
    // ignore
  }
  return "nvim"
}

interface ExecResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

export function runCommand(cmd: string, args: readonly string[], timeoutMs = REX_CMD_TIMEOUT_MS): Promise<ExecResult> {
  return new Promise((resolve) => {
    let settled = false
    let stdout = ""
    let stderr = ""
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, [...args], { stdio: ["ignore", "pipe", "pipe"] })
    } catch {
      finish(null)
      return
    }
    child.stdout?.on("data", (d: Buffer) => {
      if (stdout.length < 256_000) stdout += d.toString("utf8")
    })
    child.stderr?.on("data", (d: Buffer) => {
      if (stderr.length < 64_000) stderr += d.toString("utf8")
    })
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        // ignore
      }
      finish(null)
    }, timeoutMs)
    child.on("error", () => finish(null))
    child.on("exit", (code) => finish(code))
  })
}

/** Runs `rex open <target>` asynchronously with a bounded timeout, returning true only if Rex accepted it. */
async function openTargetInRex(target: string, timeoutMs = 4000): Promise<boolean> {
  const rex = findRexBin()
  if (!rex) return false
  const res = await runCommand(rex, ["open", target], timeoutMs)
  return res.code === 0
}

/**
 * Opens a URL via Rex (`rex open`, which forwards localhost across SSH/Tailscale to the Rex client)
 * when Rex is available, automatically falling back to the OS default browser if unavailable or refused.
 */
export async function openUrlPreferRex(url: string): Promise<{ readonly opened: boolean; readonly via: "rex" | "system" }> {
  if (isRexAvailable()) {
    const ok = await openTargetInRex(url)
    if (ok) return { opened: true, via: "rex" }
  }
  return { opened: openExternally(url), via: "system" }
}

export function resolveLocalPath(raw: string, baseDir?: string): { readonly fullPath: string; readonly line?: number } {
  const { path: stripped, line } = stripFilePosition(raw)
  let p = stripped
  if (p.startsWith("~/")) {
    p = path.join(os.homedir(), p.slice(2))
  } else if (!path.isAbsolute(p) && baseDir) {
    p = path.resolve(baseDir, p)
  }
  return { fullPath: p, line }
}

function spawnDetached(cmd: string, args: readonly string[]): boolean {
  try {
    const child = spawn(cmd, [...args], { detached: true, stdio: "ignore" })
    child.unref()
    return true
  } catch {
    return false
  }
}

export function copyToClipboard(text: string): boolean {
  try {
    const cmd = process.platform === "darwin" ? "pbcopy" : "xclip"
    const args = process.platform === "darwin" ? [] : ["-selection", "clipboard"]
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] })
    child.stdin.write(text)
    child.stdin.end()
    return true
  } catch {
    return false
  }
}

// ── Rex Neovim Discovery, Reuse, and Split Launch ──────────────────

/** Maps Rex block_id -> Neovim RPC listen socket for splits we spawned. */
const rexNvimSockets = new Map<string, string>()

interface RexBlockEntry {
  readonly block_id: string
  readonly label?: string
  readonly flavor?: string
  readonly window_id?: string
}

interface RexProcNode {
  readonly pid?: number
  readonly name?: string
  readonly path?: string
}

interface RexProcessInfo {
  readonly last_exit?: number | null
  readonly child?: RexProcNode | null
  readonly foreground?: RexProcNode | null
  readonly ancestors?: readonly RexProcNode[]
}

function extractNvimPid(proc: RexProcessInfo): number | null {
  if (proc.last_exit !== null && proc.last_exit !== undefined) return null
  const isNvim = (n?: RexProcNode | null): boolean => {
    if (!n) return false
    const name = (n.name ?? "").toLowerCase()
    const bin = n.path ? path.basename(n.path).toLowerCase() : ""
    return name === "nvim" || bin === "nvim"
  }
  if (isNvim(proc.foreground) && proc.foreground?.pid) return proc.foreground.pid
  if (isNvim(proc.child) && proc.child?.pid) return proc.child.pid
  if (Array.isArray(proc.ancestors)) {
    for (const a of proc.ancestors) {
      if (isNvim(a) && a.pid) return a.pid
    }
  }
  return null
}

function findNvimSocketByPid(pid: number): string | null {
  const user = os.userInfo().username
  const roots = new Set([os.tmpdir(), "/tmp"])
  const prefix = `nvim.${pid}.`
  for (const root of roots) {
    const userDir = path.join(root, `nvim.${user}`)
    try {
      const subdirs = readdirSync(userDir)
      for (const sub of subdirs) {
        const dirPath = path.join(userDir, sub)
        try {
          for (const entry of readdirSync(dirPath)) {
            if (entry.startsWith(prefix)) return path.join(dirPath, entry)
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    // Also check direct sock in tmpdir matching pid
    try {
      for (const entry of readdirSync(root)) {
        if (entry.startsWith(prefix)) return path.join(root, entry)
      }
    } catch {
      // ignore
    }
  }
  return null
}

async function findExistingRexNvim(rex: string, selfBlock: string): Promise<{ readonly blockId: string; readonly pid: number } | null> {
  const lsRes = await runCommand(rex, ["block", "ls", "--json"], 2500)
  if (lsRes.code !== 0 || !lsRes.stdout.trim()) return null

  let blocks: RexBlockEntry[] = []
  try {
    const parsed = JSON.parse(lsRes.stdout) as { blocks?: RexBlockEntry[] }
    blocks = Array.isArray(parsed.blocks) ? parsed.blocks : []
  } catch {
    return null
  }

  const selfEntry = blocks.find((b) => b.block_id === selfBlock)
  const selfWin = selfEntry?.window_id

  const candidates = blocks
    .filter((b) => b.block_id !== selfBlock && (!b.flavor || b.flavor.includes("terminal")))
    .sort((a, b) => {
      const aSameWin = selfWin && a.window_id === selfWin ? 0 : 1
      const bSameWin = selfWin && b.window_id === selfWin ? 0 : 1
      if (aSameWin !== bSameWin) return aSameWin - bSameWin
      const aNvimLbl = (a.label ?? "").toLowerCase().includes("nvim") ? 0 : 1
      const bNvimLbl = (b.label ?? "").toLowerCase().includes("nvim") ? 0 : 1
      return aNvimLbl - bNvimLbl
    })

  if (candidates.length === 0) return null

  const checks = await Promise.all(
    candidates.slice(0, 12).map(async (b) => {
      const pRes = await runCommand(rex, ["block", "call", "-b", b.block_id, "process"], 2000)
      if (pRes.code !== 0 || !pRes.stdout.trim()) return null
      try {
        const info = JSON.parse(pRes.stdout) as RexProcessInfo
        const pid = extractNvimPid(info)
        return pid ? { blockId: b.block_id, pid } : null
      } catch {
        return null
      }
    }),
  )
  return checks.find((x): x is { readonly blockId: string; readonly pid: number } => x !== null) ?? null
}

async function openInExistingNvimRpc(nvimBin: string, sock: string, fullPath: string, line?: number): Promise<boolean> {
  // Exit insert/visual/terminal mode cleanly before opening the buffer.
  await runCommand(nvimBin, ["--server", sock, "--remote-send", "<C-\\><C-n>"], 2000)
  const editRes = await runCommand(nvimBin, ["--server", sock, "--remote-silent", fullPath], 2500)
  if (editRes.code !== 0) return false
  if (line && line > 0) {
    await runCommand(nvimBin, ["--server", sock, "--remote-expr", `cursor(${line}, 1)`], 1500)
    await runCommand(nvimBin, ["--server", sock, "--remote-send", "zz"], 1500)
  }
  return true
}

/**
 * Opens a text/code file in Neovim inside Rex:
 * - Reuses an already-open Neovim pane in this Rex session (preferring the same window) and focuses it.
 * - Otherwise spawns a new Rex split beside the current pane running Neovim with `--listen`.
 */
export async function openTextFileInRexNeovim(
  fullPath: string,
  line?: number,
  cwd?: string,
): Promise<{ readonly opened: boolean; readonly reused: boolean }> {
  const rex = findRexBin()
  const selfBlock = process.env.REX_BLOCK
  if (!rex || !selfBlock) return { opened: false, reused: false }

  const nvimBin = findNvimBin()
  const existing = await findExistingRexNvim(rex, selfBlock)

  if (existing) {
    const cachedSock = rexNvimSockets.get(existing.blockId)
    const sock = (cachedSock && existsSync(cachedSock) ? cachedSock : null) ?? findNvimSocketByPid(existing.pid)
    let ok = false
    if (sock) {
      rexNvimSockets.set(existing.blockId, sock)
      ok = await openInExistingNvimRpc(nvimBin, sock, fullPath, line)
    }
    if (!ok) {
      // Fallback: drive existing Neovim pane via Rex keystrokes.
      const escaped = fullPath.replace(/([ \\#%])/g, "\\$1")
      const cmd = line && line > 0 ? `:edit +${line} ${escaped}` : `:edit ${escaped}`
      await runCommand(rex, ["send-key", "-b", existing.blockId, "escape"], 1500)
      const sendRes = await runCommand(rex, ["send", "-b", existing.blockId, cmd], 1500)
      await runCommand(rex, ["send-key", "-b", existing.blockId, "enter"], 1500)
      ok = sendRes.code === 0
    }
    if (ok) {
      await runCommand(rex, ["block", "focus", existing.blockId], 1500)
      return { opened: true, reused: true }
    }
  }

  // No running Neovim block found: open a new Rex split beside the current pane.
  const safeId = selfBlock.replace(/[^a-zA-Z0-9_-]/g, "").slice(-16) || "pane"
  const sock = path.join(os.tmpdir(), `rex-nvim-${safeId}-${Date.now()}.sock`)
  const splitArgs = [
    "split",
    "-b",
    selfBlock,
    "--split=right",
    "--label",
    "nvim",
    "--json",
    ...(cwd && existsSync(cwd) ? ["-c", cwd] : []),
    "--",
    nvimBin,
    "--listen",
    sock,
    ...(line && line > 0 ? [`+${line}`] : []),
    fullPath,
  ]
  const res = await runCommand(rex, splitArgs, 4000)
  if (res.code !== 0) return { opened: false, reused: false }
  try {
    const parsed = JSON.parse(res.stdout) as { block_ids?: string[] }
    const newId = parsed.block_ids?.[0]
    if (newId) rexNvimSockets.set(newId, sock)
  } catch {
    // ignore JSON parse issues if split still succeeded
  }
  return { opened: true, reused: false }
}

/**
 * Opens a previewable file (image, PDF, 3D mesh, video, audio, Office doc, HTML) in a Rex block beside the
 * chat, or else in its default app: through Rex on the computer it runs on, or directly.
 */
export async function openPreviewableFile(
  fullPath: string,
  theme: "dark" | "light",
  cwd?: string,
): Promise<{ readonly opened: boolean; readonly via: "block" | "rex" | "system" }> {
  if (isRexAvailable()) {
    if (await openFileInViewer(fullPath, theme, cwd)) return { opened: true, via: "block" }
    if (await openTargetInRex(fullPath)) return { opened: true, via: "rex" }
  }
  return { opened: openExternally(fullPath), via: "system" }
}

// ── TUI Dialog Preview Fallback (outside Rex or explicit preview) ──

function formatTablePreview(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const all = headers.length > 0 ? [headers, ...rows.slice(0, 60)] : rows.slice(0, 60)
  const colCount = Math.max(0, ...all.map((r) => r.length))
  const widths = Array.from({ length: colCount }, (_, c) =>
    Math.min(28, Math.max(3, ...all.map((r) => (r[c] ?? "").length))),
  )
  const fmtRow = (r: readonly string[]) =>
    widths.map((w, i) => (r[i] ?? "").slice(0, w).padEnd(w)).join(" │ ")
  const out: string[] = []
  if (headers.length > 0) {
    out.push(fmtRow(headers))
    out.push(widths.map((w) => "─".repeat(w)).join("─┼─"))
  }
  for (const r of rows.slice(0, 60)) out.push(fmtRow(r))
  if (rows.length > 60) out.push(`… (${rows.length - 60} more rows)`)
  return out.join("\n")
}

export async function previewFileInDialog(ctx: Plugin.Context, fullPath: string, line?: number): Promise<void> {
  try {
    const info = await stat(fullPath)
    const ext = path.extname(fullPath).slice(1).toLowerCase()
    const base = path.basename(fullPath)
    if (info.isDirectory()) {
      await ctx.ui.dialog.alert({ title: `Folder: ${base}`, message: `${fullPath}\n(Directory)` })
      return
    }
    if (isPreviewableFile(fullPath) || info.size > MAX_PREVIEW_BYTES * 8) {
      const res = await openPreviewableFile(fullPath, ctx.themeMode)
      if (res.opened) {
        ctx.ui.toast.show({
          message: res.via === "block" ? `Opened ${base} beside the chat` : `Opened ${base} in its default app`,
          variant: "info",
          duration: 2000,
        })
      }
      return
    }

    const buf = await readFile(fullPath)
    const slice = buf.subarray(0, MAX_PREVIEW_BYTES)
    const raw = slice.toString("utf8")
    let formatted: string

    if (ext === "json" || ext === "jsonc") {
      try {
        formatted = JSON.stringify(JSON.parse(raw), null, 2)
      } catch {
        formatted = raw
      }
    } else if (ext === "csv" || ext === "tsv") {
      const parsed = parseDelimited(raw, ext === "tsv" ? "\t" : ",")
      formatted = formatTablePreview(parsed.headers, parsed.rows)
    } else {
      const lines = raw.split("\n")
      const start = line ? Math.max(0, line - 10) : 0
      const shown = lines.slice(start, start + MAX_PREVIEW_LINES)
      const numW = String(start + shown.length).length
      formatted = shown
        .map((l, i) => {
          const ln = start + i + 1
          const mark = line === ln ? ">" : " "
          return `${mark}${String(ln).padStart(numW)} │ ${l}`
        })
        .join("\n")
      if (lines.length > start + shown.length) {
        formatted += `\n… (${lines.length - (start + shown.length)} more lines)`
      }
    }

    await ctx.ui.dialog.alert({
      title: line ? `${base}:${line}` : base,
      message: formatted || "(empty file)",
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    ctx.ui.toast.show({ title: "Preview failed", message: msg, variant: "error" })
  }
}

export function openInRexSplit(fullPath: string, line?: number, cwd?: string): boolean {
  void openTextFileInRexNeovim(fullPath, line, cwd)
  return isRexAvailable()
}

export function openExternally(target: string): boolean {
  const cmd = process.platform === "darwin" ? "open" : "xdg-open"
  return spawnDetached(cmd, [target])
}

/**
 * Smart opener shared by Inline UI and Tool Output UI:
 * - Web URLs -> Rex (`rex open`) with browser fallback
 * - Previewable files (PDF, images, SVG, 3D meshes, media, Office, HTML) -> a preview block beside the chat
 * - Normal text/code files -> reuse existing Rex Neovim pane if open, else open in a new Rex Neovim split
 *   (falls back to TUI preview dialog outside Rex).
 */
export async function openLinkOrFile(ctx: Plugin.Context, target: string, baseDir?: string): Promise<void> {
  const trimmed = target.trim()
  if (!trimmed) return

  if (isWebUrl(trimmed)) {
    const res = await openUrlPreferRex(trimmed)
    if (res.opened) {
      ctx.ui.toast.show({
        message: res.via === "rex" ? `Opened via Rex: ${trimmed}` : `Opened ${trimmed}`,
        variant: "info",
        duration: 2000,
      })
    } else {
      ctx.ui.toast.show({ title: "Open URL failed", message: trimmed, variant: "error" })
    }
    return
  }

  const { fullPath, line } = resolveLocalPath(trimmed, baseDir)
  const label = line ? `${path.basename(fullPath)}:${line}` : path.basename(fullPath)
  // Neovim would show a new, empty file, and `open` would fail without a word
  if (!existsSync(fullPath)) {
    ctx.ui.toast.show({ title: "File not found", message: fullPath, variant: "warning" })
    return
  }

  // Previewable rich/binary files: a preview block beside the chat, else the file's own app.
  if (isPreviewableFile(fullPath)) {
    const res = await openPreviewableFile(fullPath, ctx.themeMode, baseDir)
    if (res.opened) {
      ctx.ui.toast.show({
        message: res.via === "block" ? `Opened ${label} beside the chat` : `Opened ${label} in its default app`,
        variant: "info",
        duration: 2000,
      })
    } else {
      ctx.ui.toast.show({ title: "Open preview failed", message: fullPath, variant: "error" })
    }
    return
  }

  // Normal text/code files (or directories): open in existing Rex Neovim pane if running, else new Rex split.
  if (isRexAvailable()) {
    const res = await openTextFileInRexNeovim(fullPath, line, baseDir)
    if (res.opened) {
      ctx.ui.toast.show({
        message: res.reused ? `Opened ${label} in Rex Neovim` : `Opened ${label} in new Rex Neovim split`,
        variant: "success",
        duration: 2000,
      })
      return
    }
  }

  // Fallback outside Rex: preview directly in TUI dialog.
  await previewFileInDialog(ctx, fullPath, line)
}
