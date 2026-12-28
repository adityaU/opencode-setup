// File previews in the file panel for what the app can't show itself: 3D models (orbited live, each frame
// drawn by the local web proxy in Rust), Quick Look 3D scenes, the image formats Preview.app opens and its
// documents. The look follows the old web previewer (`src/filePreview.tsx`, `src/meshViewer.tsx`).
// On Desktop `panel.ts` puts these, and the app's own kinds of file, under one small floating bar.

import ui from "@opencode/ui"

// Shared with Tool Output UI: its gui/previews.ts is a copy of this file (the plugin loader skips symlinks),
// so it imports only `@opencode/ui`. After editing, copy it there: `cp gui/files.ts ../opencode-tool-ui/gui/previews.ts`.
// Each plugin hands in its own tint; see `FileServices.tint`.
let tint: (c: Color, alpha: number) => Color = (c) => c

const PROXY = "http://127.0.0.1:4096"
/** A preview token is asked for again after this long; the proxy honours it for a day. */
const ACCESS_TTL_MS = 12 * 60 * 60 * 1000
/** Frames are drawn at this many pixels per point (Retina). */
const DEVICE_SCALE = 2
/** Previews kept at once; the least recently shown goes first. */
const MAX_FILES = 12
/** Waveform columns asked of the proxy. */
const WAVE_BINS = 600
/** Characters of source shown at most; more slows the window down. */
export const MAX_SOURCE = 600_000
/** Embedded web views for documents kept at once. */
const MAX_EMBEDS = 4

const MESH_EXTS = ["stl", "3mf", "obj", "ply", "glb", "gltf", "step", "stp"]
/** Videos the app's player takes. */
const VIDEO_EXTS = ["mp4", "m4v", "mov", "webm"]
const AUDIO_EXTS = [
  "mp3", "mp2", "wav", "wave", "aif", "aiff", "aifc", "caf", "m4a", "m4b", "m4r", "aac", "adts", "flac", "ogg", "oga",
  "opus", "amr", "au", "snd", "ac3",
]
const QUICKLOOK_3D_EXTS = ["usdz", "usd", "usda", "usdc", "dae", "abc", "scn", "fbx", "vdb", "mtlx"]
const IMAGE_EXTS = [
  "heic", "heif", "heics", "heifs", "hif", "avci", "avcs", "jpe", "tiff", "tif", "fax", "g3", "psd", "icns", "cur",
  "jp2", "j2k", "j2c", "jpf", "jpx", "jxl", "exr", "hdr", "pic", "tga", "sgi", "rgb", "pict", "pct", "pntg", "fpx",
  "mpo", "dib", "pbm", "pgm", "ppm", "pnm", "pfm", "xbm", "dds", "ktx", "ktx2", "astc", "pvr",
  "dng", "cr2", "cr3", "crw", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw", "raw", "3fr",
  "iiq", "kdc", "dcr", "mrw", "erf", "gpr",
]
const DOC_EXTS = ["ai", "eps", "ps", "lpdf", "ofd", "pset", "rtf", "rtfd", "doc", "odt", "pages", "numbers", "key", "webarchive"]
/** Pictures the app decodes itself: read straight from the workspace, so they need no proxy. */
export const APP_IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif"]
/** Formats Desktop's own viewers show in the file panel; the proxy previews them too, for other surfaces. */
const OTHER_PREVIEW_EXTS = [
  "pdf", "docx", "xlsx", "pptx", "xls", "ppt", "mp4", "mov", "m4v", "webm", "mkv", "avi", "bmp", "ico", "avif",
]
/** Formats that are text underneath, so the viewer offers their source too. */
const TEXT_SOURCE_EXTS = ["step", "stp", "stl", "obj", "ply", "gltf", "usda", "dae", "mtlx", "eps", "ps", "pbm", "pgm", "ppm", "pnm", "xbm", "rtf"]

export interface FileServices {
  readonly Http: HttpService
  readonly Images: ImagesService
  readonly Theme: ThemeService
  readonly Workspace: WorkspaceService
  readonly Embeds: EmbedsService | null
  /** Opens the file in its default app; null hides the Open buttons (a tool card's file name already opens it). */
  readonly open: ((path: string) => void) | null
  readonly Audio: AudioService | null
  /** Theme colour with alpha, from the plugin's own palette helper. */
  readonly tint: (c: Color, alpha: number) => Color
  /** Where the preview routes are. */
  readonly proxy: FileProxy
  /** Opens an address in a browser tab, where audio plays: Web's app plays none. Null on Desktop. */
  readonly openTab: ((url: string) => void) | null
  /** A file's text through the window's server, for one outside the workspace. */
  readonly serverText?: (path: string) => Promise<string>
}

/** A proxy's preview routes: its base URL and the token that opens them, if it needs one. */
export interface ProxyAccess {
  readonly url: string
  readonly token: string | null
}

const LOCAL_PROXY: ProxyAccess = { url: PROXY, token: null }

/** Which proxy has the session's files, and its leave to show one of them. */
export interface FileProxy {
  /** The proxy's address, or empty for this machine's own. */
  where(): string
  /** `file` is the query naming it (`path=…&dir=…`); empty for the routes that aren't about a file. */
  ask(file: string): Promise<ProxyAccess>
}

// A link opens one file only, so each file is asked for by itself. Shared by the plugin's previews,
// so a PDF widget's file finds the same proxy.
interface Grant {
  readonly at: number
  readonly ask: Promise<ProxyAccess>
  access: ProxyAccess | null
}
const MAX_GRANTS = 200
const grants = new Map<string, Grant>()
let fileProxy: FileProxy = { where: () => "", ask: () => Promise.resolve(LOCAL_PROXY) }

const grantKey = (q: string): string => `${fileProxy.where()}|${q.split("&").filter((part) => /^(path|dir)=/.test(part)).join("&")}`

/** The proxy to load a file from, asking for it first (or again, when `fresh` or old). */
function ensureAccess(q: string, fresh = false): Promise<ProxyAccess> {
  const key = grantKey(q)
  const known = grants.get(key)
  if (known && !fresh && Date.now() - known.at < ACCESS_TTL_MS) return known.ask
  const ask = fileProxy.ask(key.slice(key.indexOf("|") + 1))
  const grant: Grant = { at: Date.now(), ask, access: null }
  grants.set(key, grant)
  if (grants.size > MAX_GRANTS) {
    const first = grants.keys().next()
    if (!first.done) grants.delete(first.value)
  }
  ask.then(
    (access) => (grant.access = access),
    () => {
      if (grants.get(key) === grant) grants.delete(key)
    },
  )
  return ask
}

const accessFor = (q: string): ProxyAccess => grants.get(grantKey(q))?.access ?? LOCAL_PROXY

/** A proxy route's URL, once the proxy may be used for it. */
export async function proxyUrl(path: string, q: string): Promise<string> {
  await ensureAccess(q)
  return route(path, q)
}

/** The same, for a file `ensureAccess` has answered for. */
function route(path: string, q: string): string {
  const access = accessFor(q)
  return `${access.url}${path}?${q}${access.token ? `&t=${access.token}` : ""}`
}

/** Where a file plays or shows by itself, as a player, a web view or a browser tab wants it. */
export function fileUrl(path: string, directory = ""): Promise<string> {
  const q = fileQuery(path, directory)
  const ext = extOf(path)
  if (VIDEO_EXTS.indexOf(ext) >= 0) return proxyUrl(videoRoute(path), q)
  // Browsers don't play every format; the proxy turns the rest into one they do
  if (AUDIO_EXTS.indexOf(ext) >= 0) return proxyUrl("/_inline-ui/audio/stream", /^(mp3|m4a|m4b|aac|wav|flac)$/.test(ext) ? q : `${q}&format=wav`)
  return proxyUrl("/_inline-ui/preview", q)
}

/** The name is for players that go by a file's extension. */
const videoRoute = (path: string): string => `/_inline-ui/media/${encodeURIComponent(baseName(path))}`

/** Tells when a file in the workspace changes on disk: `Workspace.FileChanged` alone stays silent about
 *  files nobody watches. Null for a file outside the workspace, or on another machine. */
export function watchFile(svc: FileServices, path: string, directory: string, onChange: () => void): WatchHandle | null {
  const inside = svc.Workspace.Relative(path, directory)
  if (inside === null) return null
  try {
    const watch = svc.Workspace.WatchPath(inside)
    let n = 0
    // An editor's save is often several changes in a row
    watch.Changed.Connect(() => {
      const mine = ++n
      task.delay(0.15, () => {
        if (mine === n) onChange()
      })
    })
    return watch
  } catch {
    return null
  }
}

/** A file's text, or why it can't be read. */
export async function readText(svc: FileServices, path: string, directory: string): Promise<string> {
  const res = await svc.Workspace.ReadFileAsync(svc.Workspace.Relative(path, directory) ?? path)
  if (typeof res.text === "string") return res.text
  if (svc.serverText && path.startsWith("/")) return svc.serverText(path)
  throw new Error(res.error || "The file couldn't be read.")
}

/** On Web, what the proxy in front of the window's server offers besides files is opened with a token
 * it gives the app's own signed-in request: this machine's address is the phone's or the browser's,
 * not the server's. Null on Desktop, which uses this machine's proxy. */
export function webProxy(ctx: WindowContext): (() => Promise<ProxyAccess | null>) | null {
  if (ctx.GetService("App").Platform !== "web") return null
  const proxy = filesProxy(ctx)
  return () => proxy.ask("").catch(() => null)
}

/** The proxy on the machine the session's files are on: this one, or the server's on Web and for a
 * Desktop window that works with a remote server. That one lets a signed-in app have a file. */
export function filesProxy(ctx: WindowContext): FileProxy {
  const web = ctx.GetService("App").Platform === "web"
  const Server = ctx.GetService("Server")
  const Servers = ctx.GetService("Servers")
  const where = (): string => {
    const server = Servers.Endpoint()
    return !web && (server?.sameMachine ?? true) ? "" : (server?.url.replace(/\/+$/, "") ?? "")
  }
  return {
    where,
    async ask(file) {
      const url = where()
      if (!url && !web) return LOCAL_PROXY
      const res = await Server.RequestAsync<{ token?: string; error?: string }>("GET", `/_inline-ui/preview-token${file ? `?${file}` : ""}`)
      if (url && res.ok && res.json?.token) return { url, token: res.json.token }
      throw new Error(res.json?.error || (res.status === 0 ? "The server isn't answering." : "The server this file is on doesn't offer previews."))
    },
  }
}

/** Opens a file the app itself won't, being outside the session's folder: in its own app when it is
 *  on this machine, or in a browser tab. */
export function fileOpener(ctx: WindowContext): (path: string) => void {
  const Http = ctx.GetService("Http")
  const System = ctx.GetService("System")
  const proxy = filesProxy(ctx)
  const web = ctx.GetService("App").Platform === "web"
  const reason = (res: HttpResponse): string =>
    res.status === 0 ? "The web proxy isn't answering." : res.status === 404 ? "The file isn't there any more." : (res.text ?? "").trim() || `The proxy answered ${res.status}.`
  async function open(path: string): Promise<void> {
    if (!web && !proxy.where()) {
      const res = await Http.FetchAsync({ url: `${PROXY}/_inline-ui/open-file?${fileQuery(path, "")}`, method: "POST", timeout: 12 })
      if (!res.ok) throw new Error(reason(res))
      return
    }
    const url = await fileUrl(path)
    // Only the headers: these files can be large. A refusal says why in its body
    const there = await Http.FetchAsync({ url, method: "HEAD", timeout: 60 })
    if (!there.ok) throw new Error(reason(there.status === 0 ? there : await Http.FetchAsync({ url, timeout: 60 })))
    System.OpenExternal(url)
  }
  return (path) => {
    open(path).catch((err: unknown) =>
      ctx.GetService("Toast").Show({ title: "Couldn't open the file", description: `${err instanceof Error ? err.message : String(err)}\n${path}`, variant: "error" }))
  }
}

interface MeshMeta {
  readonly format: string
  readonly triangles: number
  readonly rendered_triangles: number
  readonly vertices: number
  readonly parts: number
  readonly unit: string
  readonly dimensions: number[]
  readonly file_size: number
  readonly decimated: boolean
}

interface ImageMeta {
  readonly format: string
  readonly width: number
  readonly height: number
  readonly file_size: number
  readonly engine: string
}

interface AudioMeta {
  readonly format: string
  readonly codec: string
  readonly duration: number
  readonly sample_rate: number
  readonly channels: number
  readonly bits_per_sample: number | null
  readonly bitrate_kbps: number | null
  readonly file_size: number
  readonly title: string | null
  readonly artist: string | null
  readonly album: string | null
  readonly peaks: number[][]
  readonly rms: number[]
  readonly engine: string
}

interface DocMeta {
  readonly format: string
  readonly file_size: number
  readonly engine: string
}

type Loaded =
  | { readonly kind: "mesh"; readonly meta: MeshMeta }
  | { readonly kind: "image"; readonly image: ImageId; readonly meta: ImageMeta }
  | { readonly kind: "pdf" | "html" | "video"; readonly url: string; readonly meta: DocMeta }
  | { readonly kind: "audio"; readonly meta: AudioMeta }

type Status =
  | { readonly s: "loading" }
  | { readonly s: "ready"; readonly data: Loaded }
  | { readonly s: "error"; readonly message: string }

type Shading = "shaded" | "wireframe" | "xray" | "normals"
type Preset = "iso" | "front" | "top" | "right"

interface Camera {
  yaw: number
  pitch: number
  dist: number
  panX: number
  panY: number
}

interface MeshView {
  readonly cam: Camera
  mode: Shading
  grid: boolean
  /** The stage in points, as its pointer events report it; a guess until the first one. */
  w: number
  h: number
  surface: ImageId | null
  surfaceW: number
  surfaceH: number
  /** A frame is on its way; `dirty` asks for another when it lands. */
  busy: boolean
  dirty: boolean
  /** The next frame is the sharp one, drawn when the camera settles. */
  sharp: boolean
  /** A frame has reached the surface, so the loader can go. */
  shown: boolean
  error: string
  settle: number
  drag: { x: number; y: number; pan: boolean } | null
  lastDown: { t: number; x: number; y: number } | null
  frameMs: number
}

interface ImageView {
  fit: boolean
  zoom: number
  rotation: number
  checker: boolean
  panX: number
  panY: number
  drag: { x: number; y: number } | null
  lastDown: { t: number; x: number; y: number } | null
}

interface FileEntry {
  readonly key: string
  readonly path: string
  readonly directory: string
  readonly ext: string
  status: Status
  seq: number
  source: boolean
  /** The file's text, once its source was asked for. */
  text: string | null
  mesh: MeshView | null
  image: ImageView | null
  watch: WatchHandle | null
  used: number
}

interface EmbedEntry {
  id: string | null
  status: "creating" | "loading" | "ready" | "error" | "unavailable"
  error: string
  used: number
}

export function extOf(path: string): string {
  const base = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || ""
  const dot = base.lastIndexOf(".")
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ""
}

export function baseName(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path
}

export function fileQuery(path: string, directory: string): string {
  let q = `path=${encodeURIComponent(path)}`
  if (directory && !path.startsWith("/")) q += `&dir=${encodeURIComponent(directory)}`
  return q
}

function parseMeta<T>(raw: string | undefined): T | null {
  if (!raw) return null
  try {
    const v: unknown = JSON.parse(raw)
    return v && typeof v === "object" ? (v as T) : null
  } catch {
    return null
  }
}

function groupDigits(n: number): string {
  const s = String(Math.round(n))
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
}

/** A size as the old viewer wrote one: 512 B, 12.3 KB, 4.20 MB. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDim(v: number): string {
  if (!Number.isFinite(v)) return "?"
  if (Math.abs(v) >= 100) return v.toFixed(1)
  if (Math.abs(v) >= 10) return v.toFixed(2)
  return v.toFixed(3)
}

function clampN(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

function presetCamera(cam: Camera, p: Preset): void {
  cam.panX = 0
  cam.panY = 0
  cam.dist = 3.45
  if (p === "iso") {
    cam.yaw = Math.PI * 0.25
    cam.pitch = 0.42
  } else if (p === "front") {
    cam.yaw = 0
    cam.pitch = 0.04
  } else if (p === "top") {
    cam.yaw = 0
    cam.pitch = 1.48
  } else {
    cam.yaw = Math.PI * 0.5
    cam.pitch = 0.04
  }
}

function newMeshView(): MeshView {
  const cam: Camera = { yaw: 0, pitch: 0, dist: 0, panX: 0, panY: 0 }
  presetCamera(cam, "iso")
  return {
    cam, mode: "shaded", grid: true, w: 640, h: 480, surface: null, surfaceW: 0, surfaceH: 0,
    busy: false, dirty: false, sharp: true, shown: false, error: "", settle: 0, drag: null, lastDown: null, frameMs: 0,
  }
}

function newImageView(): ImageView {
  return { fit: true, zoom: 1, rotation: 0, checker: false, panX: 0, panY: 0, drag: null, lastDown: null }
}

// ── Look ────────────────────────────────────────────────────────────────────────────────────────────────

const HINT_TEXT: UiTextProps = { size: 11, color: "text-weaker", noWrap: true }

/** A toolbar button as `.ocfp-btn`: quiet text, a soft hover, and an info tint when active. */
export function toolButton(text: string, active: boolean, onPress: UiHandler, help?: string): UiNode {
  return ui.row({
    h: 23,
    px: 8,
    radius: 5,
    align: "center",
    justify: "center",
    fill: active ? tint("status-info", 0.14) : undefined,
    border: active ? tint("status-info", 0.32) : undefined,
    hover: active ? undefined : "surface-hover",
    press: "surface-press",
    hoverTransition: 0.11,
    hoverGroup: true,
    cursor: "pointer",
    role: "button",
    label: help || text,
    help,
    selected: active,
    onPress,
  }, [
    ui.text(text, { size: 11.5, weight: "medium", color: active ? "status-info" : "text-weak", hoverGroupColor: active ? undefined : "text-strong", noWrap: true }),
  ])
}

function segment(children: UiNode[]): UiNode {
  return ui.row({ gap: 2, align: "center" }, children)
}

function toolbarSep(): UiNode {
  return ui.box({ w: 1, h: 15, fill: "border-weak" })
}

/** The floating control strip at the top of a stage (`.ocfp-3d-controls`). */
function floatingToolbar(label: string, groups: UiNode[][]): UiNode {
  const items: UiNode[] = []
  groups.forEach((g, i) => {
    if (i > 0) items.push(toolbarSep())
    items.push(...g)
  })
  return ui.row({ pin: { top: 10, left: 12, right: 12 }, justify: "center" }, [
    ui.row({
      gap: 6,
      px: 6,
      py: 4,
      radius: 8,
      align: "center",
      fill: tint("surface-1", 0.9),
      border: "border-weak",
      shadow: "raised",
      role: "group",
      label,
      shrink: true,
      scrollX: true,
    }, items),
  ])
}

/** The pill at the bottom of a stage (`.ocfp-3d-hint`). */
function hintPill(text: string): UiNode {
  return ui.row({ pin: { bottom: 10, left: 12, right: 12 }, justify: "center" }, [
    ui.row({ px: 9, py: 3, radius: 999, fill: tint("surface-1", 0.8), border: "border-weak" }, [ui.text(text, HINT_TEXT)]),
  ])
}

function badge(text: string): UiNode {
  return ui.row({ px: 6, py: 1, radius: 4, border: "border-strong", fill: "surface-2", align: "center" }, [
    ui.text(text, { size: 10.5, weight: "semibold", color: "text-strong", tracking: 0.4, noWrap: true }),
  ])
}

type HudItem = string | { readonly text: string; readonly muted: true } | UiNode

/** The strip under a preview (`.ocfp-hud`): a format badge, then facts in tabular mono, then actions. */
function hud(format: string, items: HudItem[], actions: UiNode[]): UiNode {
  const row: UiNode[] = [badge(format)]
  let first = true
  for (const it of items) {
    if (!first) row.push(ui.text("·", { size: 11.5, mono: true, color: "text-faint" }))
    first = false
    if (typeof it === "string") row.push(ui.text(it, { size: 11.5, mono: true, tabular: true, color: "text-base", noWrap: true }))
    else if ("muted" in it) row.push(ui.text(it.text, { size: 11.5, mono: true, tabular: true, color: "text-faint", noWrap: true }))
    else row.push(it)
  }
  return ui.col({ w: "full", shrink: false }, [
    ui.divider(),
    ui.row({ w: "full", px: 14, py: 7, gap: 7, align: "center", fill: "surface-1", wrap: true }, [
      ...row,
      actions.length ? ui.spacer() : null,
      ...actions,
    ]),
  ])
}

/** A small bordered button for the strip, as the old toolbar's Source toggle. */
function hudButton(text: string, icon: IconName | undefined, onPress: UiHandler, help?: string): UiNode {
  return ui.row({
    h: 22,
    px: 8,
    gap: 5,
    radius: 6,
    align: "center",
    fill: "surface-1",
    border: "border-weak",
    hover: "surface-2",
    press: "surface-press",
    hoverTransition: 0.12,
    hoverGroup: true,
    cursor: "pointer",
    role: "button",
    label: help || text,
    help,
    onPress,
  }, [
    icon ? ui.icon(icon, { size: 12, color: "icon-weak", hoverGroupColor: "icon-strong" }) : null,
    ui.text(text, { size: 11.5, weight: "medium", color: "text-weak", hoverGroupColor: "text-strong", noWrap: true }),
  ])
}

function centered(children: UiNode[]): UiNode {
  return ui.col({ w: "full", grow: 1, minH: 0, pad: 24, gap: 8, center: true, fill: "bg-base" }, children)
}

export function loadingStage(text = "Rendering preview…"): UiNode {
  return centered([ui.loader({ size: 20 }), ui.text(text, { size: 12.5, color: "text-weak" })])
}

export function errorStage(message: string, retry: UiHandler): UiNode {
  return centered([
    ui.icon("warning", { size: 20, color: "icon-weak" }),
    ui.text("Preview unavailable", { size: 13.5, weight: "semibold", color: "text-strong" }),
    message ? ui.text(message, { size: 12, color: "text-weak", wrap: true, maxW: 440, textAlign: "center" }) : null,
    ui.box({ h: 4 }),
    toolButton("Retry", false, retry),
  ])
}

// ── Viewers ─────────────────────────────────────────────────────────────────────────────────────────────

/** What `registerFileViewers` shares with other plugins: the same previews, drawn anywhere. */
export interface FilePreviews {
  /** Whether `render` can draw this file. */
  previewable(path: string): boolean
  /** Draws the preview; it fills its parent, so give the parent a height. */
  render(view: View, props: FileViewerProps): UiNode
  /** The preview alone, for a panel that shows `controls` and `facts` in a bar of its own. */
  renderBare(view: View, props: FileViewerProps): UiNode
  /** The buttons of the preview as it stands, in groups. */
  controls(view: View, props: FileViewerProps): UiNode[][]
  /** Changes when `controls` or `facts` would. */
  controlsVersion(props: FileViewerProps): string
  /** Its size and the like, once known. */
  facts(props: FileViewerProps): string
  /** Fires whenever a preview changes (loads, a new 3D frame, playback). */
  onChange(callback: () => void): Connection
}

/** The previews, without registering them as file viewers. */
export function createFilePreviews(ctx: WindowContext, svc: FileServices): FilePreviews {
  tint = svc.tint
  fileProxy = svc.proxy
  const changed = ctx.CreateSignal()
  const files = new Map<string, FileEntry>()
  const embeds = new Map<string, EmbedEntry>()
  let checker: ImageId | null = null
  let themeV = 0
  svc.Theme.Changed.Connect(() => {
    themeV++
    checker = null
    files.forEach((f) => {
      if (f.mesh) requestFrame(f, true)
    })
    changed.Fire()
  })

  function redraw(): void {
    changed.Fire()
  }

  function entryFor(path: string, directory: string): FileEntry {
    const key = `${directory}|${path}`
    let f = files.get(key)
    if (!f) {
      const ext = extOf(path)
      const entry: FileEntry = { key, path, directory, ext, status: { s: "loading" }, seq: 0, source: false, text: null, mesh: null, image: null, watch: null, used: 0 }
      f = entry
      files.set(key, entry)
      task.defer(() => {
        load(entry)
        if (files.get(key) === entry) entry.watch = watchFile(svc, path, directory, () => reread(entry))
      })
      if (files.size > MAX_FILES) {
        let oldest: FileEntry | null = null
        files.forEach((v) => {
          if (v !== entry && (!oldest || v.used < oldest.used)) oldest = v
        })
        if (oldest) forget(oldest)
      }
    }
    f.used = Date.now()
    return f
  }

  function forget(f: FileEntry): void {
    files.delete(f.key)
    f.watch?.Close()
    f.watch = null
    f.seq++
    if (f.mesh && f.mesh.surface) svc.Images.Release(f.mesh.surface)
    if (f.status.s === "ready" && f.status.data.kind === "image") svc.Images.Release(f.status.data.image)
  }

  // ── Loading ──

  /** The app decodes this one itself; null when it can't be read that way. */
  async function appImage(f: FileEntry): Promise<Loaded | null> {
    const bytes = await svc.Workspace.ReadBytesAsync(svc.Workspace.Relative(f.path, f.directory) ?? f.path)
    const image = bytes ? svc.Images.FromEncoded(bytes) : null
    if (!bytes || !image) return null
    for (let i = 0; i < 100; i++) {
      const at = svc.Images.State(image)
      if (at.status === "failed") return null
      if (at.width && at.height) {
        return { kind: "image", image, meta: { format: f.ext.toUpperCase(), width: at.width, height: at.height, file_size: bytes.length, engine: "" } }
      }
      await task.wait(0.05)
    }
    return null
  }

  /** `quiet` keeps what shows until the new one is ready, for a file that changed on disk. */
  function load(f: FileEntry, retried = false, quiet = false): void {
    const seq = ++f.seq
    const shown = f.status.s === "ready" && f.status.data.kind === "image" ? f.status.data.image : null
    if (!quiet || f.status.s !== "ready") f.status = { s: "loading" }
    redraw()
    task.spawn(async () => {
      let next: Status
      if (APP_IMAGE_EXTS.indexOf(f.ext) >= 0) {
        const own = await appImage(f).catch(() => null)
        if (seq !== f.seq) return
        if (own) {
          if (!f.image) f.image = newImageView()
          f.status = { s: "ready", data: own }
          if (shown) svc.Images.Release(shown)
          redraw()
          return
        }
      }
      try {
        const q = fileQuery(f.path, f.directory)
        const access = await ensureAccess(q, retried)
        if (seq !== f.seq) return
        const url = route("/_inline-ui/preview", q)
        // A token the proxy no longer honours (it restarted): ask for a new one, once
        const stale = (status: number) => status === 401 && !retried && access.token !== null
        if (VIDEO_EXTS.indexOf(f.ext) >= 0) {
          const src = route(videoRoute(f.path), q)
          const head = await svc.Http.FetchAsync({ url: src, method: "HEAD", timeout: 60 })
          if (seq !== f.seq) return
          if (stale(head.status)) return load(f, true)
          if (!head.ok) throw new Error(await failure(src, head))
          f.status = { s: "ready", data: { kind: "video", url: src, meta: { format: f.ext.toUpperCase(), file_size: Number(head.headers["content-length"]) || 0, engine: "" } } }
          redraw()
          return
        }
        if (AUDIO_EXTS.indexOf(f.ext) >= 0) {
          const info = route("/_inline-ui/audio/info", `${fileQuery(f.path, f.directory)}&bins=${WAVE_BINS}`)
          const res = await svc.Http.FetchAsync<AudioMeta>({ url: info, timeout: 120 })
          if (seq !== f.seq) return
          if (stale(res.status)) return load(f, true)
          if (!res.ok || !res.json || !Array.isArray(res.json.peaks)) throw new Error(res.ok ? "The proxy sent no audio details." : await failure(info, res))
          f.status = { s: "ready", data: { kind: "audio", meta: res.json } }
          redraw()
          return
        }
        // The headers say what the proxy made (and it keeps the result), so a mesh or a document needs no body here.
        const head = await svc.Http.FetchAsync({ url, method: "HEAD", timeout: 120 })
        if (seq !== f.seq) return
        if (stale(head.status)) return load(f, true)
        if (!head.ok) throw new Error(await failure(url, head))
        const kind = (head.headers["x-ocui-preview-kind"] || "").toLowerCase()
        const meta = head.headers["x-ocui-preview-meta"]
        if (kind === "mesh") {
          const m = parseMeta<MeshMeta>(meta)
          if (!m) throw new Error("The proxy sent no model details.")
          next = { s: "ready", data: { kind: "mesh", meta: m } }
          if (!f.mesh) f.mesh = newMeshView()
        } else if (kind === "pdf" || kind === "html") {
          next = { s: "ready", data: { kind, url, meta: parseMeta<DocMeta>(meta) || { format: f.ext.toUpperCase(), file_size: 0, engine: "" } } }
        } else {
          const res = await svc.Http.FetchAsync({ url, responseType: "bytes", timeout: 120 })
          if (seq !== f.seq) return
          if (!res.ok || !res.bytes) throw new Error(res.ok ? "The preview was empty." : await failure(url, res))
          const image = svc.Images.FromEncoded(res.bytes)
          if (!image) throw new Error("The preview image couldn't be decoded.")
          const m = parseMeta<ImageMeta>(res.headers["x-ocui-preview-meta"]) || { format: f.ext.toUpperCase(), width: 0, height: 0, file_size: 0, engine: "" }
          next = { s: "ready", data: { kind: "image", image, meta: m } }
          if (!f.image) f.image = newImageView()
        }
      } catch (err) {
        if (seq !== f.seq) return
        next = { s: "error", message: String(err instanceof Error ? err.message : err) }
      }
      f.status = next
      if (next.s === "ready" && next.data.kind === "mesh") requestFrame(f, true)
      redraw()
    })
  }

  function reread(f: FileEntry): void {
    f.text = null
    if (f.status.s === "ready" && f.status.data.kind !== "audio") load(f, false, true)
  }
  svc.Workspace.FileChanged.Connect((changedPath) => {
    files.forEach((f) => {
      if (!f.watch && (f.path === changedPath || f.path.endsWith(`/${changedPath}`))) reread(f)
    })
  })

  async function failure(url: string, res: HttpResponse): Promise<string> {
    if (res.status === 0) {
      return fileProxy.where()
        ? `The web proxy isn't answering (${fileProxy.where()}).`
        : `The local web proxy isn't answering (${PROXY}). Start it with start-opencode-web.sh.`
    }
    // A HEAD reply has no body; ask again for the reason.
    let text = (res.text || "").trim()
    if (!text) {
      try {
        const again = await svc.Http.FetchAsync({ url, timeout: 120 })
        text = (again.text || "").trim()
      } catch {
        text = ""
      }
    }
    return text || `HTTP ${res.status}`
  }

  // ── 3D: frames from the proxy ──

  function bgHex(): string {
    try {
      const c = svc.Theme.Resolve("bg-base")
      const m = /^#?([0-9a-f]{6})/i.exec(c)
      return m ? m[1] : ""
    } catch {
      return ""
    }
  }

  function isLight(): boolean {
    try {
      return !svc.Theme.IsDark()
    } catch {
      return false
    }
  }

  function frameUrl(f: FileEntry, v: MeshView, sharp: boolean): string {
    const w = Math.max(16, Math.round(v.w * DEVICE_SCALE))
    const h = Math.max(16, Math.round(v.h * DEVICE_SCALE))
    const c = v.cam
    const bg = bgHex()
    return route("/_inline-ui/mesh/frame", `${fileQuery(f.path, f.directory)}&w=${w}&h=${h}&ss=${sharp ? 2 : 1}`) +
      `&yaw=${c.yaw.toFixed(4)}&pitch=${c.pitch.toFixed(4)}&dist=${c.dist.toFixed(4)}&panx=${c.panX.toFixed(4)}&pany=${c.panY.toFixed(4)}` +
      `&mode=${v.mode}&grid=${v.grid ? 1 : 0}&light=${isLight() ? 1 : 0}${bg ? `&bg=${bg}` : ""}&fmt=${sharp ? "png" : "jpeg"}`
  }

  /** Asks for a frame of the current camera. One is in flight at a time; moves while it draws coalesce
   *  into the next. A quick frame follows the pointer, and a sharp one comes once it rests. */
  function requestFrame(f: FileEntry, sharp: boolean): void {
    const v = f.mesh
    if (!v) return
    if (!sharp) v.sharp = false
    else v.sharp = true
    if (v.busy) {
      v.dirty = true
      return
    }
    pump(f, v)
  }

  function pump(f: FileEntry, v: MeshView): void {
    const seq = f.seq
    const sharp = v.sharp
    const w = Math.max(16, Math.round(v.w * DEVICE_SCALE))
    const h = Math.max(16, Math.round(v.h * DEVICE_SCALE))
    if (!v.surface || v.surfaceW !== w || v.surfaceH !== h) {
      if (v.surface) svc.Images.Release(v.surface)
      v.surface = svc.Images.CreateSurface(w, h)
      v.surfaceW = w
      v.surfaceH = h
      v.shown = false
      redraw()
    }
    const surface = v.surface
    if (!surface) {
      v.error = "The app refused a drawing surface for the model."
      redraw()
      return
    }
    v.busy = true
    v.dirty = false
    const url = frameUrl(f, v, sharp)
    task.spawn(async () => {
      try {
        const res = await svc.Http.FetchAsync({ url, responseType: "bytes", timeout: 30 })
        if (seq !== f.seq) return
        if (res.ok && res.bytes) {
          let ok = false
          if (typeof svc.Images.UpdateEncodedAsync === "function") ok = await svc.Images.UpdateEncodedAsync(surface, res.bytes)
          else {
            // Hosts before contract 1.22 can't refill a surface from a PNG: hand over each frame as an image.
            const id = svc.Images.FromEncoded(res.bytes)
            if (id) {
              const old = v.surface
              v.surface = id
              if (old) svc.Images.Release(old)
              ok = true
              redraw()
            }
          }
          const ms = Number(res.headers["x-ocui-frame-ms"])
          if (Number.isFinite(ms)) v.frameMs = ms
          if (ok && (!v.shown || v.error)) {
            v.shown = true
            v.error = ""
            redraw()
          }
        } else if (!v.shown || !v.error) {
          v.error = res.status === 0 ? `The web proxy isn't answering (${fileProxy.where() || PROXY}).` : (res.text || "").trim() || `HTTP ${res.status}`
          redraw()
        }
      } catch (err) {
        v.error = String(err instanceof Error ? err.message : err)
        redraw()
      } finally {
        v.busy = false
        if (seq === f.seq && (v.dirty || (v.sharp && !sharp))) pump(f, v)
      }
    })
  }

  /** After the last move, the sharp frame (wheel and keys have no "up" to wait for). */
  function settleLater(f: FileEntry, v: MeshView): void {
    const n = ++v.settle
    task.delay(0.16, () => {
      if (n === v.settle && !v.drag) requestFrame(f, true)
    })
  }

  function noteSize(f: FileEntry, v: MeshView, ev: { width?: number; height?: number }): void {
    const w = typeof ev.width === "number" ? Math.round(ev.width) : 0
    const h = typeof ev.height === "number" ? Math.round(ev.height) : 0
    if (w > 8 && h > 8 && (Math.abs(w - v.w) > 1 || Math.abs(h - v.h) > 1)) {
      v.w = w
      v.h = h
      requestFrame(f, true)
    }
  }

  function meshControls(view: View, f: FileEntry): UiNode[][] {
    const v = f.mesh || (f.mesh = newMeshView())
    const setMode = (m: Shading) => view.Handler(() => {
      v.mode = m
      requestFrame(f, true)
      redraw()
    })
    const preset = (p: Preset) => view.Handler(() => {
      presetCamera(v.cam, p)
      requestFrame(f, true)
    })
    return [
      [segment([
        toolButton("Shaded", v.mode === "shaded", setMode("shaded")),
        toolButton("Wire", v.mode === "wireframe", setMode("wireframe"), "Wireframe"),
        toolButton("X-Ray", v.mode === "xray", setMode("xray")),
        toolButton("Normals", v.mode === "normals", setMode("normals")),
      ])],
      [segment([
        toolButton("Iso", false, preset("iso"), "Isometric view"),
        toolButton("Front", false, preset("front"), "Front view"),
        toolButton("Top", false, preset("top"), "Top view"),
        toolButton("Right", false, preset("right"), "Right view"),
      ])],
      [toolButton("Grid", v.grid, view.Handler(() => {
        v.grid = !v.grid
        requestFrame(f, true)
        redraw()
      }), "Build plate grid")],
    ]
  }

  function meshStage(view: View, f: FileEntry, meta: MeshMeta, bare: boolean): UiNode {
    const v = f.mesh || (f.mesh = newMeshView())
    const down = view.Handler((ev) => {
      const e = ev as unknown as SurfacePointerEvent
      noteSize(f, v, e)
      const now = Date.now()
      const prev = v.lastDown
      v.lastDown = { t: now, x: e.x, y: e.y }
      if (prev && now - prev.t < 350 && Math.abs(prev.x - e.x) < 5 && Math.abs(prev.y - e.y) < 5) {
        v.lastDown = null
        v.drag = null
        presetCamera(v.cam, "iso")
        requestFrame(f, true)
        return
      }
      v.drag = { x: e.x, y: e.y, pan: e.button === "right" || e.button === "middle" || e.shift === true }
    })
    const move = view.Handler((ev) => {
      const e = ev as unknown as SurfacePointerEvent
      noteSize(f, v, e)
      const d = v.drag
      if (!d) return
      if (!e.buttons) {
        v.drag = null
        requestFrame(f, true)
        return
      }
      const dx = e.x - d.x
      const dy = e.y - d.y
      d.x = e.x
      d.y = e.y
      if (!dx && !dy) return
      const c = v.cam
      if (d.pan) {
        const k = c.dist * 0.0018
        c.panX = clampN(c.panX - dx * k, -50, 50)
        c.panY = clampN(c.panY + dy * k, -50, 50)
      } else {
        c.yaw -= dx * 0.0085
        c.pitch = clampN(c.pitch + dy * 0.0085, -1.52, 1.52)
      }
      requestFrame(f, false)
    })
    const up = view.Handler(() => {
      if (!v.drag) return
      v.drag = null
      requestFrame(f, true)
    })
    const scroll = view.Handler((ev) => {
      const e = ev as unknown as SurfaceScrollEvent
      noteSize(f, v, e)
      const dy = (typeof e.dy === "number" ? e.dy : 0) * (e.precise ? 1 : 40)
      if (!dy) return
      v.cam.dist = clampN(v.cam.dist * Math.exp(dy * 0.0014), 0.75, 18)
      requestFrame(f, false)
      settleLater(f, v)
    })
    const key = view.Handler((ev) => {
      const e = ev as unknown as SurfaceKeyEvent
      const c = v.cam
      const k = e.key
      if (k === "ArrowLeft") c.yaw += 0.12
      else if (k === "ArrowRight") c.yaw -= 0.12
      else if (k === "ArrowUp") c.pitch = clampN(c.pitch - 0.12, -1.52, 1.52)
      else if (k === "ArrowDown") c.pitch = clampN(c.pitch + 0.12, -1.52, 1.52)
      else if (k === "=" || k === "+") c.dist = clampN(c.dist / 1.15, 0.75, 18)
      else if (k === "-") c.dist = clampN(c.dist * 1.15, 0.75, 18)
      else if (k === "0" || k === "Home") presetCamera(c, "iso")
      else return
      requestFrame(f, false)
      settleLater(f, v)
    })

    const stage = ui.box({ w: "full", grow: 1, minH: 0, clip: true, fill: "bg-base" }, [
      ui.surface({
        key: "mesh-surface",
        w: "full",
        h: "full",
        image: v.surface || undefined,
        fit: "contain",
        placeholder: "bg-base",
        cursor: v.drag ? "grabbing" : "grab",
        focusable: true,
        label: `3D view of ${baseName(f.path)}`,
        onPointerDown: down,
        onPointerMove: move,
        onPointerUp: up,
        onScroll: scroll,
        onKeyDown: key,
      }),
      !v.shown && !v.error
        ? ui.col({ pin: { top: 0, left: 0, right: 0, bottom: 0 }, center: true, gap: 8 }, [
            ui.loader({ size: 20 }), ui.text("Rendering preview…", { size: 12.5, color: "text-weak" }),
          ])
        : null,
      v.error && !v.shown
        ? ui.col({ pin: { top: 0, left: 0, right: 0, bottom: 0 }, center: true, gap: 8, pad: 24 }, [
            ui.text("Preview unavailable", { size: 13.5, weight: "semibold", color: "text-strong" }),
            ui.text(v.error, { size: 12, color: "text-weak", wrap: true, maxW: 440, textAlign: "center" }),
            toolButton("Retry", false, view.Handler(() => requestFrame(f, true))),
          ])
        : null,
      bare ? null : floatingToolbar("3D viewer controls", meshControls(view, f)),
      hintPill("Drag to orbit · Shift+drag to pan · Scroll to zoom · Double-click to reset"),
    ])

    const d = meta.dimensions || []
    const dims = d.length >= 3 ? `${formatDim(d[0])} × ${formatDim(d[1])} × ${formatDim(d[2])} ${meta.unit || ""}`.trim() : ""
    const tris = `${groupDigits(meta.triangles)} tris${meta.decimated ? ` (${groupDigits(meta.rendered_triangles)} shown)` : ""}`
    const items: HudItem[] = []
    if (dims) items.push(dims)
    items.push(tris)
    if (meta.parts > 1) items.push(`${meta.parts} parts`)
    items.push(formatBytes(meta.file_size))
    return ui.col({ w: "full", h: "full", minH: 0 }, [
      stage,
      hud(meta.format || f.ext.toUpperCase(), items, bare ? [] : actions(view, f)),
    ])
  }

  // ── Images ──

  function checkerImage(): ImageId | null {
    if (checker) return checker
    const svg = "<svg xmlns='http://www.w3.org/2000/svg' width='2400' height='1800'><defs>" +
      "<pattern id='c' width='18' height='18' patternUnits='userSpaceOnUse'>" +
      "<rect width='9' height='9' fill='rgb(128,128,128)' fill-opacity='0.16'/>" +
      "<rect x='9' y='9' width='9' height='9' fill='rgb(128,128,128)' fill-opacity='0.16'/>" +
      "</pattern></defs><rect width='2400' height='1800' fill='url(#c)'/></svg>"
    try {
      checker = svc.Images.FromSvg(svg)
    } catch {
      checker = null
    }
    return checker
  }

  function resetImage(v: ImageView): void {
    v.fit = true
    v.zoom = 1
    v.panX = 0
    v.panY = 0
    v.rotation = 0
  }
  function zoomImage(v: ImageView, factor: number): void {
    v.fit = false
    v.zoom = clampN(Number((v.zoom * factor).toFixed(3)), 0.15, 12)
  }

  function imageControls(view: View, f: FileEntry): UiNode[][] {
    const v = f.image || (f.image = newImageView())
    const act = (fn: () => void) => view.Handler(() => {
      fn()
      redraw()
    })
    return [
      [segment([
        toolButton("Fit", v.fit, act(() => resetImage(v)), "Fit to the panel"),
        toolButton("100%", !v.fit && Math.abs(v.zoom - 1) < 0.02, act(() => {
          v.fit = false
          v.zoom = 1
          v.panX = 0
          v.panY = 0
        }), "Actual size"),
        toolButton("−", false, act(() => zoomImage(v, 0.8)), "Zoom out"),
        toolButton("+", false, act(() => zoomImage(v, 1.25)), "Zoom in"),
      ])],
      [toolButton("↻", false, act(() => {
        v.rotation = (v.rotation + 90) % 360
      }), "Rotate 90°")],
      [toolButton("Alpha", v.checker, act(() => {
        v.checker = !v.checker
      }), "Show transparency as a checkerboard")],
    ]
  }

  function imageStage(view: View, f: FileEntry, image: ImageId, meta: ImageMeta, bare: boolean): UiNode {
    const v = f.image || (f.image = newImageView())
    const down = view.Handler((ev) => {
      const e = ev as unknown as SurfacePointerEvent
      const now = Date.now()
      const prev = v.lastDown
      v.lastDown = { t: now, x: e.x, y: e.y }
      if (prev && now - prev.t < 350 && Math.abs(prev.x - e.x) < 5 && Math.abs(prev.y - e.y) < 5) {
        v.lastDown = null
        v.drag = null
        if (v.fit) {
          v.fit = false
          v.zoom = 1.5
        } else resetImage(v)
        redraw()
        return
      }
      v.drag = v.fit ? null : { x: e.x, y: e.y }
    })
    const move = view.Handler((ev) => {
      const e = ev as unknown as SurfacePointerEvent
      const d = v.drag
      if (!d) return
      if (!e.buttons) {
        v.drag = null
        return
      }
      v.panX += e.x - d.x
      v.panY += e.y - d.y
      d.x = e.x
      d.y = e.y
      redraw()
    })
    const up = view.Handler(() => {
      v.drag = null
    })
    const scroll = view.Handler((ev) => {
      const e = ev as unknown as SurfaceScrollEvent
      // As the old stage: the wheel zooms once zoomed in, or with Ctrl/Cmd held while fitted.
      if (v.fit && !e.ctrl && !e.meta && !e.mod) return
      const dy = (typeof e.dy === "number" ? e.dy : 0) * (e.precise ? 1 : 40)
      if (!dy) return
      zoomImage(v, Math.exp(-dy * 0.002))
      redraw()
    })

    // Fitted, the picture sits inside the stage's margins; zoomed, it is drawn at its own size in points.
    const natW = meta.width > 0 ? meta.width / DEVICE_SCALE : 0
    const natH = meta.height > 0 ? meta.height / DEVICE_SCALE : 0
    const pic = v.fit || !natW || !natH
      ? ui.box({ pin: { top: bare ? 18 : 46, left: 18, right: 18, bottom: 18 }, center: true }, [
          ui.box({ w: "full", h: "full", rotate: v.rotation || undefined }, [
            ui.image({ image, w: "full", h: "full", fit: "contain", label: baseName(f.path) }),
          ]),
        ])
      : ui.box({ pin: { top: 0, left: 0, right: 0, bottom: 0 }, center: true }, [
          ui.box({ w: natW, h: natH, shrink: false, scale: v.zoom, rotate: v.rotation || undefined, offset: { x: v.panX, y: v.panY }, radius: 4, shadow: "floating" }, [
            ui.image({ image, w: "full", h: "full", fit: "fill", radius: 4, label: baseName(f.path) }),
          ]),
        ])
    const check = v.checker ? checkerImage() : null
    const stage = ui.box({ w: "full", grow: 1, minH: 0, clip: true, fill: "bg-base" }, [
      check ? ui.image({ image: check, pin: { top: 0, left: 0 }, w: 2400, h: 1800, fit: "fill" }) : null,
      pic,
      ui.surface({
        key: "image-input",
        pin: { top: 0, left: 0, right: 0, bottom: 0 },
        w: "full",
        h: "full",
        cursor: v.fit ? "default" : v.drag ? "grabbing" : "grab",
        label: `Image ${baseName(f.path)}`,
        onPointerDown: down,
        onPointerMove: move,
        onPointerUp: up,
        onScroll: scroll,
      }),
      bare ? null : floatingToolbar("Image preview controls", imageControls(view, f)),
    ])
    const items: HudItem[] = []
    if (meta.width > 0 && meta.height > 0) items.push(`${meta.width} × ${meta.height} px`)
    items.push(formatBytes(meta.file_size))
    if (!v.fit) items.push(`${Math.round(v.zoom * 100)}%`)
    if (meta.engine) items.push({ text: meta.engine, muted: true })
    return ui.col({ w: "full", h: "full", minH: 0 }, [stage, hud(meta.format || f.ext.toUpperCase(), items, bare ? [] : actions(view, f))])
  }

  // ── Documents ──

  function embedFor(url: string): EmbedEntry {
    let e = embeds.get(url)
    if (!e) {
      const entry: EmbedEntry = { id: null, status: "creating", error: "", used: Date.now() }
      e = entry
      embeds.set(url, entry)
      const svcE = svc.Embeds
      let ok = false
      try {
        ok = Boolean(svcE && svcE.Available())
      } catch {
        ok = false
      }
      if (!ok || !svcE) entry.status = "unavailable"
      else {
        task.spawn(async () => {
          try {
            entry.id = await svcE.CreateAsync({ url, backgroundColor: "bg-base" })
            entry.status = "loading"
            watchEmbed(entry, 0)
          } catch (err) {
            entry.status = "error"
            entry.error = String(err instanceof Error ? err.message : err)
          }
          redraw()
        })
      }
      if (embeds.size > MAX_EMBEDS) {
        let oldest = ""
        let at = Infinity
        embeds.forEach((v, k) => {
          if (k !== url && v.used < at) {
            at = v.used
            oldest = k
          }
        })
        const old = embeds.get(oldest)
        if (old && old.id && svcE) {
          try {
            svcE.Close(old.id)
          } catch {
            // Already gone
          }
        }
        embeds.delete(oldest)
      }
    }
    e.used = Date.now()
    return e
  }

  function watchEmbed(entry: EmbedEntry, tries: number): void {
    const svcE = svc.Embeds
    if (!entry.id || !svcE) return
    let state: EmbedState | null = null
    try {
      state = svcE.State(entry.id)
    } catch {
      state = null
    }
    const before = entry.status
    if (state && state.status === "ready" && !state.loading) entry.status = "ready"
    else if (state && (state.status === "error" || state.status === "unavailable" || state.status === "closed")) {
      entry.status = state.status === "closed" ? "error" : state.status
      entry.error = state.error || state.status
    }
    if (entry.status !== before) redraw()
    if (entry.status === "loading" && tries < 120) task.delay(0.25, () => watchEmbed(entry, tries + 1))
  }

  function videoStage(view: View, f: FileEntry, url: string, meta: DocMeta, bare: boolean): UiNode {
    let failed = false
    try {
      failed = svc.Images.VideoFailed(url)
    } catch {
      failed = false
    }
    if (failed) return errorStage("This video's format doesn't play here.", view.Handler(() => load(f, true)))
    return ui.col({ w: "full", h: "full", minH: 0 }, [
      ui.box({ w: "full", grow: 1, minH: 0, fill: "#000000" }, [
        ui.video({ src: url, w: "full", h: "full", controls: true, playing: false, muted: false, loop: false, fit: "contain", label: baseName(f.path) }),
      ]),
      hud(meta.format, meta.file_size > 0 ? [formatBytes(meta.file_size)] : [], bare ? [] : actions(view, f)),
    ])
  }

  function docStage(view: View, f: FileEntry, url: string, kind: "pdf" | "html", meta: DocMeta, bare: boolean): UiNode {
    const e = embedFor(url)
    let stage: UiNode
    if (e.id && (e.status === "ready" || e.status === "loading")) {
      stage = ui.box({ w: "full", grow: 1, minH: 0, fill: kind === "html" ? "#ffffffff" : "bg-base" }, [
        ui.embed({ embed: e.id, w: "full", h: "full", label: baseName(f.path) }),
        e.status === "loading"
          ? ui.col({ pin: { top: 0, left: 0, right: 0, bottom: 0 }, center: true, gap: 8, fill: "bg-base" }, [
              ui.loader({ size: 20 }), ui.text("Rendering preview…", { size: 12.5, color: "text-weak" }),
            ])
          : null,
      ])
    } else if (e.status === "creating") {
      stage = loadingStage()
    } else {
      stage = centered([
        ui.icon(`file:${baseName(f.path)}` as IconName, { size: 32, color: "text-weak" }),
        ui.text(baseName(f.path), { size: 14, weight: "medium", color: "text-strong" }),
        ui.text(e.status === "unavailable" ? svc.openTab ? "OpenCode Web can't show this kind of document here." : "This build has no embedded web view, so the page can't be shown here." : `The page didn't load${e.error ? `: ${e.error}` : "."}`,
          { size: 13, color: "text-weak", wrap: true, maxW: 440, textAlign: "center" }),
        ui.box({ h: 4 }),
        svc.openTab
          ? toolButton("Open in a browser tab", false, view.Handler(() => svc.openTab?.(url)))
          : svc.open ? toolButton("Open in Preview", false, view.Handler(() => svc.open?.(f.path))) : null,
      ])
    }
    const items: HudItem[] = []
    if (meta.file_size > 0) items.push(formatBytes(meta.file_size))
    if (meta.engine) items.push({ text: meta.engine, muted: true })
    return ui.col({ w: "full", h: "full", minH: 0 }, [stage, hud(meta.format || (kind === "pdf" ? "PDF" : "DOC"), items, bare ? [] : actions(view, f))])
  }

  // ── Audio ──

  /** The one clip the plugin plays: Audio plays a single clip per plugin. */
  const player = { key: "", status: "idle" as "idle" | "loading" | "playing" | "paused", time: 0, duration: 0, rate: 1, seekTo: -1, run: 0, started: 0, lastTick: 0 }
  const audioUi = new Map<string, { hover: number }>()

  function streamUrl(f: FileEntry): string {
    return route("/_inline-ui/audio/stream", fileQuery(f.path, f.directory))
  }

  function pollPlayer(run: number): void {
    const A = svc.Audio
    if (!A || run !== player.run || (player.status !== "playing" && player.status !== "loading")) return
    let pos: AudioPosition | null = null
    try {
      pos = typeof A.Position === "function" ? A.Position() : null
    } catch {
      pos = null
    }
    const now = Date.now()
    if (!pos && now - player.started > 1200) {
      // No position from this host (or not yet): keep our own clock so the playhead still moves.
      if (player.status === "loading") player.status = "playing"
      if (player.status === "playing" && player.lastTick) player.time += ((now - player.lastTick) / 1000) * player.rate
      player.lastTick = now
      redraw()
    }
    if (pos) {
      if (player.status === "loading") {
        player.status = "playing"
        if (player.rate !== 1) A.SetRate(player.rate)
      }
      if (player.seekTo >= 0) {
        A.Seek(player.seekTo)
        player.time = player.seekTo
        player.seekTo = -1
      } else player.time = pos.time
      if (pos.duration > 0) player.duration = pos.duration
      redraw()
    }
    task.delay(0.1, () => pollPlayer(run))
  }

  function play(f: FileEntry, from: number): void {
    if (svc.openTab) {
      const openTab = svc.openTab
      void fileUrl(f.path, f.directory).then(openTab, () => load(f, true))
      return
    }
    const A = svc.Audio
    if (!A) return
    if (player.key === f.key && player.status === "paused") {
      A.Resume()
      player.status = "playing"
      player.lastTick = 0
      if (from >= 0) A.Seek(from)
      pollPlayer(player.run)
      redraw()
      return
    }
    A.Stop()
    const run = ++player.run
    player.key = f.key
    player.status = "loading"
    player.time = from > 0 ? from : 0
    player.seekTo = from > 0 ? from : -1
    player.started = Date.now()
    player.lastTick = 0
    redraw()
    task.spawn(async () => {
      try {
        await A.PlayFileAsync(streamUrl(f))
      } catch {
        // Ended or failed either way: back to idle
      }
      if (run !== player.run) return
      player.status = "idle"
      player.time = 0
      redraw()
    })
    pollPlayer(run)
  }

  function pause(): void {
    const A = svc.Audio
    if (!A || player.status !== "playing") return
    A.Pause()
    player.status = "paused"
    redraw()
  }

  function seek(f: FileEntry, t: number, duration: number): void {
    const to = clampN(t, 0, Math.max(0, duration - 0.05))
    if (player.key !== f.key || player.status === "idle") {
      play(f, to)
      return
    }
    if (player.status === "loading") player.seekTo = to
    else if (svc.Audio) svc.Audio.Seek(to)
    player.time = to
    redraw()
  }

  function clock(s: number): string {
    if (!Number.isFinite(s) || s < 0) s = 0
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const sec = Math.floor(s % 60)
    const mm = h ? String(m).padStart(2, "0") : String(m)
    return `${h ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`
  }

  /** Mirrored bars, played part in the accent, a thin playhead and the pointer's position. */
  function waveShapes(meta: AudioMeta, played: number, hover: number): CanvasOp[] {
    const peaks = meta.peaks
    const n = Math.max(1, peaks.length)
    // Quiet recordings still fill the box: scale to the loudest bin.
    let top = 0.0001
    for (const p of peaks) top = Math.max(top, Math.abs(p[0] || 0), Math.abs(p[1] || 0))
    const k = 46 / Math.min(1, top * 1.05)
    const cut = Math.round(played * n)
    let a = ""
    let b = ""
    for (let i = 0; i < n; i++) {
      const p = peaks[i] || [0, 0]
      const y0 = 50 - Math.max(0.6, (p[1] || 0) * k)
      const y1 = 50 - Math.min(-0.6, (p[0] || 0) * k)
      const seg = `M${(i + 0.12).toFixed(2)} ${y0.toFixed(1)}h0.76V${y1.toFixed(1)}h-0.76Z`
      if (i < cut) a += seg
      else b += seg
    }
    const out: CanvasOp[] = [{ kind: "line", from: [0, 50], to: [n, 50], color: tint("border-weak", 0.6), width: 0.15 }]
    if (b) out.push({ kind: "path", d: b, fill: tint("text-weak", 0.42) })
    if (a) out.push({ kind: "path", d: a, fill: "accent" })
    if (played > 0) out.push({ kind: "line", from: [played * n, 2], to: [played * n, 98], color: "accent", width: 0.35 })
    if (hover >= 0) out.push({ kind: "line", from: [hover * n, 2], to: [hover * n, 98], color: tint("text-strong", 0.5), width: 0.25 })
    return out
  }

  function playGlyph(playing: boolean): UiNode {
    const shapes: CanvasOp[] = playing
      ? [{ kind: "rect", rect: [3.5, 2.5, 3.2, 11], radius: 1, fill: "text-on-accent" }, { kind: "rect", rect: [9.3, 2.5, 3.2, 11], radius: 1, fill: "text-on-accent" }]
      : [{ kind: "polygon", points: [[4.5, 2.2], [13.5, 8], [4.5, 13.8]], fill: "text-on-accent", stroke: "text-on-accent", strokeWidth: 1.2, join: "round" }]
    return ui.canvas({ w: 16, h: 16, viewBox: [16, 16], shapes })
  }

  function audioStage(view: View, f: FileEntry, meta: AudioMeta, bare: boolean): UiNode {
    const mine = player.key === f.key
    const status = mine ? player.status : "idle"
    const duration = meta.duration > 0 ? meta.duration : mine ? player.duration : 0
    const time = mine && status !== "idle" ? player.time : 0
    const played = duration > 0 ? clampN(time / duration, 0, 1) : 0
    let u = audioUi.get(f.key)
    if (!u) {
      u = { hover: -1 }
      audioUi.set(f.key, u)
    }
    const ux = u
    const noAudio = !svc.Audio && !svc.openTab
    const toggle = view.Handler(() => {
      if (status === "playing") pause()
      else play(f, -1)
    })
    const skip = (d: number) => view.Handler(() => seek(f, time + d, duration))
    const wave = ui.canvas({
      key: "wave",
      w: "full",
      h: 150,
      viewBox: [Math.max(1, meta.peaks.length), 100],
      shapes: waveShapes(meta, played, ux.hover),
      cursor: noAudio ? "default" : "pointer",
      label: "Waveform: press to play from there",
      onPointerDown: view.Handler((ev) => {
        if (!noAudio && typeof ev.nx === "number") seek(f, ev.nx * duration, duration)
      }),
      onPointerMove: view.Handler((ev) => {
        const h = ev.inside === false || typeof ev.nx !== "number" ? -1 : clampN(ev.nx, 0, 1)
        if (Math.abs(h - ux.hover) > 0.002) {
          ux.hover = h
          redraw()
        }
      }),
    })
    const rates = [0.5, 1, 1.5, 2]
    const rate = mine ? player.rate : 1
    const titleText = meta.title || baseName(f.path)
    const sub = [meta.artist, meta.album].filter((x): x is string => Boolean(x)).join(" · ")
    const stage = ui.col({ w: "full", grow: 1, minH: 0, fill: "bg-base", px: 24, py: 20, gap: 16, justify: "center", scrollY: true }, [
      ui.col({ w: "full", gap: 3 }, [
        ui.text(titleText, { size: 15, weight: "semibold", color: "text-strong", truncate: true }),
        sub ? ui.text(sub, { size: 12.5, color: "text-weak", truncate: true }) : null,
      ]),
      ui.box({ w: "full", px: 12, py: 10, radius: 10, fill: "surface-1", border: "border-weak" }, [
        wave,
        ux.hover >= 0 && duration > 0
          ? ui.row({ pin: { top: 6, right: 10 }, px: 6, py: 1, radius: 4, fill: tint("bg-base", 0.85) }, [
              ui.text(clock(ux.hover * duration), { size: 11, mono: true, tabular: true, color: "text-base" }),
            ])
          : null,
      ]),
      ui.row({ w: "full", gap: 10, align: "center" }, [
        ui.row({
          w: 36, h: 36, radius: 999, center: true,
          fill: noAudio ? "surface-2" : "accent", hover: noAudio ? undefined : "accent-hover",
          cursor: noAudio ? "not-allowed" : "pointer", role: "button", focusable: !noAudio,
          label: status === "playing" ? "Pause" : "Play", help: noAudio ? "This build can't play audio" : undefined,
          onPress: noAudio ? undefined : toggle,
        }, [status === "loading" ? ui.loader({ size: 14 }) : playGlyph(status === "playing")]),
        toolButton("−10s", false, skip(-10), "Back 10 seconds"),
        toolButton("+10s", false, skip(10), "Forward 10 seconds"),
        ui.text(`${clock(time)} / ${clock(duration)}`, { size: 12, mono: true, tabular: true, color: "text-base", noWrap: true, pl: 4 }),
        ui.spacer(),
        ui.row({ gap: 2, px: 3, py: 3, radius: 7, border: "border-weak", fill: "surface-1" }, rates.map((r) =>
          toolButton(`${r}×`, Math.abs(rate - r) < 0.01, view.Handler(() => {
            player.rate = r
            if (mine && status !== "idle" && svc.Audio) svc.Audio.SetRate(r)
            redraw()
          }), `Play at ${r}× speed`))),
      ]),
    ])
    const items: HudItem[] = []
    if (duration > 0) items.push(clock(duration))
    if (meta.sample_rate > 0) items.push(`${(meta.sample_rate / 1000).toFixed(meta.sample_rate % 1000 ? 1 : 0)} kHz`)
    if (meta.channels > 0) items.push(meta.channels === 1 ? "Mono" : meta.channels === 2 ? "Stereo" : `${meta.channels} ch`)
    if (meta.bits_per_sample) items.push(`${meta.bits_per_sample}-bit`)
    if (meta.bitrate_kbps) items.push(`${Math.round(meta.bitrate_kbps)} kbps`)
    items.push(formatBytes(meta.file_size))
    if (meta.codec && meta.codec.toUpperCase() !== (meta.format || "").toUpperCase()) items.push({ text: meta.codec, muted: true })
    return ui.col({ w: "full", h: "full", minH: 0 }, [stage, hud(meta.format || f.ext.toUpperCase(), items, bare ? [] : actions(view, f))])
  }

  // ── Shared ──

  function toggleSource(f: FileEntry): void {
    f.source = !f.source
    redraw()
  }

  function actions(view: View, f: FileEntry): UiNode[] {
    const out: UiNode[] = []
    if (TEXT_SOURCE_EXTS.indexOf(f.ext) >= 0) {
      out.push(hudButton(f.source ? "Preview" : "Source", f.source ? "eye" : "code", view.Handler(() => toggleSource(f)),
        f.source ? "Switch to the visual preview" : "Switch to the raw source"))
    }
    const open = svc.open
    if (open) out.push(hudButton("Open", "arrow-up-right", view.Handler(() => open(f.path)), "Open in the default app"))
    return out
  }

  // `ui.codeView` would be the natural choice, but the app stops a file viewer that opens a document for it.
  function sourceView(view: View, f: FileEntry, bare: boolean): UiNode {
    if (f.text === null) {
      f.text = ""
      task.defer(() => void readText(svc, f.path, f.directory).then(
        (text) => {
          f.text = text.length > MAX_SOURCE ? `${text.slice(0, MAX_SOURCE)}\n…` : text
          redraw()
        },
        (err: unknown) => {
          f.text = String(err instanceof Error ? err.message : err)
          redraw()
        },
      ))
    }
    return ui.col({ w: "full", h: "full", minH: 0 }, [
      ui.box({ w: "full", grow: 1, minH: 0, scrollY: true, fill: "bg-base", pt: bare ? 44 : 6 }, [
        ui.code({ content: f.text, language: f.ext, lineNumbers: true, wrap: true, w: "full" }),
      ]),
      hud(f.ext.toUpperCase(), ["Source"], bare ? [] : actions(view, f)),
    ])
  }

  function draw(view: View, props: FileViewerProps, bare: boolean): UiNode {
    const f = entryFor(props.path, props.directory)
    const st = f.status
    const version = [changed.Version(), themeV, view.dark ? 1 : 0, st.s, bare ? 1 : 0, stateOf(f)].join(":")
    const drawn = (): UiNode => {
      if (f.source) return sourceView(view, f, bare)
      if (st.s === "loading") return loadingStage()
      if (st.s === "error") return errorStage(st.message, view.Handler(() => load(f)))
      const d = st.data
      if (d.kind === "mesh") return meshStage(view, f, d.meta, bare)
      if (d.kind === "image") return imageStage(view, f, d.image, d.meta, bare)
      if (d.kind === "audio") return audioStage(view, f, d.meta, bare)
      if (d.kind === "video") return videoStage(view, f, d.url, d.meta, bare)
      return docStage(view, f, d.url, d.kind, d.meta, bare)
    }
    // Desktop stops drawing a web view inside a memo as soon as the memo is reused, and a player keeps its own state
    const webView = st.s === "ready" && !f.source && st.data.kind !== "mesh" && st.data.kind !== "image" && st.data.kind !== "audio"
    return webView ? drawn() : view.Memo(`file-preview:${f.key}`, version, drawn) || loadingStage()
  }

  function stateOf(f: FileEntry): string {
    const m = f.mesh
    const i = f.image
    return [
      f.status.s, f.source ? 1 : 0,
      m ? `${m.mode}${m.grid ? 1 : 0}${m.shown ? 1 : 0}${m.error}${m.surface || ""}${m.drag ? 1 : 0}` : "",
      i ? `${i.fit ? 1 : 0}${i.zoom === 1 ? 1 : 0}${i.checker ? 1 : 0}` : "",
    ].join(":")
  }

  function controls(view: View, props: FileViewerProps): UiNode[][] {
    const f = entryFor(props.path, props.directory)
    const out: UiNode[][] = []
    if (f.status.s === "ready" && !f.source) {
      if (f.status.data.kind === "mesh") out.push(...meshControls(view, f))
      if (f.status.data.kind === "image") out.push(...imageControls(view, f))
    }
    if (TEXT_SOURCE_EXTS.indexOf(f.ext) >= 0) {
      out.push([toolButton("Source", f.source, view.Handler(() => toggleSource(f)), f.source ? "Switch to the visual preview" : "Switch to the raw source")])
    }
    return out
  }

  function facts(props: FileViewerProps): string {
    const st = entryFor(props.path, props.directory).status
    return st.s === "ready" && st.data.meta.file_size > 0 ? formatBytes(st.data.meta.file_size) : ""
  }

  const previewable = new Set([...MESH_EXTS, ...QUICKLOOK_3D_EXTS, ...IMAGE_EXTS, ...DOC_EXTS, ...AUDIO_EXTS, ...OTHER_PREVIEW_EXTS])
  return {
    previewable: (path) => previewable.has(extOf(path)),
    render: (view, props) => draw(view, props, false),
    renderBare: (view, props) => draw(view, props, true),
    controls,
    controlsVersion: (props) => `${changed.Version()}:${stateOf(entryFor(props.path, props.directory))}`,
    facts,
    onChange: (callback) => changed.Connect(() => callback()),
  }
}

/** The kinds of file these previews add to the file panel. */
export const PREVIEW_VIEWERS: readonly (readonly [id: string, title: string, extensions: string[]])[] = [
  ["mesh3d", "3D model", MESH_EXTS],
  ["quicklook3d", "3D scene", QUICKLOOK_3D_EXTS],
  ["preview-image", "Image", IMAGE_EXTS],
  ["preview-document", "Document", DOC_EXTS],
  ["audio", "Audio", AUDIO_EXTS],
]

/** The previews, as file viewers in the file panel. */
export function registerFileViewers(ctx: WindowContext, previews: FilePreviews): void {
  for (const [id, title, extensions] of PREVIEW_VIEWERS) {
    ctx.AddFileViewer({ id, title, extensions, render: (view, props) => previews.render(view, props) })
  }
}
