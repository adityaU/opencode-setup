// Tool Output UI for OpenCode Desktop & Web (Rune / Psychoscript, contract 1.23)
// Electron-parity tool and thought cards for all providers and all tools, rendered inline
// under assistant messages (`session.message.footer`), with per-message memoization,
// grouping settings, and side-panel file links.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { glanceToolCards, isGlanced, parseToolCardsNdjson } from "./ndjson"
import { renderSheetHeader, renderToolDetails, renderUnifiedCard, setThemeResolver, tint, type RenderHost } from "./render"
import { createSheetDrag, renderSheet } from "./sheet"
import { installFeatures } from "./features"
import { FoldLabels, foldTurn, parseFoldLine, renderFoldLine, type Folds } from "./folds"
import { hasExtension, sameExtensions, VIEWER_EXTENSIONS } from "./extensions"
import { installSettings } from "./settings"
import { createFilePreviews, fileOpener, filesProxy, webProxy } from "./previews"
import { HTML_TOOLS, installHtmlViews, isHtml } from "./html"
import { isQuestion, type ToolRecord } from "./classify"
import { eventData, groupToolAndReasoningParts, ToolStore, type GroupMode, type SessionSnapshot } from "./store"

type InlineMode = "auto" | "always" | "off"
type OpenTarget = "panel" | "neovim"

interface ImageEntry {
  readonly id: ImageId | null
}

function normalizeInlineMode(raw: unknown): InlineMode {
  return raw === "always" || raw === "off" ? raw : "auto"
}

function normalizeOpenTarget(raw: unknown): OpenTarget {
  return raw === "neovim" ? "neovim" : "panel"
}

// Images the card used to load itself; the proxy now draws them, as it does in the file panel.
const PROXY_IMAGE_EXTENSIONS = new Set("png jpg jpeg gif webp bmp ico avif svg".split(" "))

function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1)
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : ""
}

const isPreviewFile = (path: string): boolean => hasExtension(path, VIEWER_EXTENSIONS)

function normalizeGroupMode(raw: unknown): GroupMode {
  return raw === "context" || raw === "none" ? raw : "all"
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Links = ctx.GetService("Links")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")
  const Theme = ctx.GetService("Theme")
  const Store = ctx.GetService("Store")
  const Images = ctx.GetService("Images")
  const Workspace = ctx.GetService("Workspace")
  const Layout = ctx.GetService("Layout")
  // The phone layout (bottom drawer) is Web's: Desktop windows keep cards expanding in place
  const web = ctx.GetService("App").Platform === "web"

  let Sessions: SessionsService | null = null
  try {
    Sessions = ctx.GetService("Sessions")
  } catch {
    Sessions = null
  }
  let Composer: ComposerService | null = null
  try {
    Composer = ctx.GetService("Composer")
  } catch {
    Composer = null
  }

  // Persisted user preferences (Settings › Plugins › Tool Output UI)
  // "auto": renders inline cards for messages without in-place ```tool-cards blocks
  // (Claude Agent, ChatGPT, Copilot, Anthropic on direct Desktop) while avoiding duplicates
  // on turns that already render ```tool-cards in-place.
  const inlineModePref = Store.Value<InlineMode>("inlineFallbackMode", "auto")
  const openTargetPref = Store.Value<OpenTarget>("openTarget", "panel")
  // Null while it is the default, so that later additions to that reach it too
  const panelExtensionsPref = Store.Value<string[] | null>("panelExtensions", null)
  const panelExtensions = (): readonly string[] => {
    const saved = panelExtensionsPref.Get()
    return Array.isArray(saved) ? saved.filter((ext) => typeof ext === "string") : VIEWER_EXTENSIONS
  }
  const groupModePref = Store.Value<GroupMode>("groupMode", "all")
  const showThoughtsPref = Store.Value<boolean>("showThoughts", true)
  const autoExpandShellPref = Store.Value<boolean>("autoExpandShell", false)
  const autoExpandEditPref = Store.Value<boolean>("autoExpandEdit", false)
  const turnSummaryPref = Store.Value<boolean>("turnSummary", true)
  const liveBarPref = Store.Value<boolean>("liveBar", true)

  const changed = ctx.CreateSignal()
  /** Redraws every tool card in the chat: colours and settings, which all of them show. */
  const allCards = ctx.CreateSignal()

  let themeV = 0
  let prefsV = 0
  let fetchEpoch = 0

  setThemeResolver((c) => Theme.Resolve(c))
  Theme.Changed.Connect(() => {
    setThemeResolver((c) => Theme.Resolve(c))
    themeV++
    allCards.Fire()
    changed.Fire()
  })

  let expandedMap: Record<string, boolean> = {}
  let rawMap: Record<string, boolean> = {}
  let modeMap: Record<string, string> = {}

  // Per-scope UI versions so clicking a card in message A never rebuilds messages B..Z.
  const scopeVersions = new Map<string, number>()
  const imageCache = new Map<string, ImageEntry>()

  function getScopeVersion(scope: string): number {
    return scopeVersions.get(scope) ?? 0
  }

  // Each card listens to a signal of its own. With one for all, a change in one card had Web draw
  // every card in the session again.
  const cardSignals = new Map<string, ReturnType<typeof ctx.CreateSignal>>()
  function cardSignal(key: string): ReturnType<typeof ctx.CreateSignal> {
    let signal = cardSignals.get(key)
    if (!signal) cardSignals.set(key, (signal = ctx.CreateSignal()))
    return signal
  }

  function bumpScope(scope: string): void {
    scopeVersions.set(scope, (scopeVersions.get(scope) ?? 0) + 1)
    cardSignals.get(scope)?.Fire()
    changed.Fire()
  }

  // Throttle rapid streaming delta redraws (~65 ms) so streaming doesn't saturate the UI thread.
  let deltaPending = false
  let refetchPending = false

  function scheduleDeltaFire(): void {
    if (deltaPending) return
    deltaPending = true
    task.delay(0.065, () => {
      deltaPending = false
      changed.Fire()
    })
  }

  function scheduleDebouncedRefetch(): void {
    if (refetchPending) return
    refetchPending = true
    task.delay(0.35, () => {
      refetchPending = false
      fetchEpoch++
      changed.Fire()
    })
  }

  ctx.BindHotState(
    () => ({ expandedMap, rawMap, modeMap }),
    (saved: {
      expandedMap?: Record<string, boolean>
      rawMap?: Record<string, boolean>
      modeMap?: Record<string, string>
    } | null) => {
      if (!saved || typeof saved !== "object") return
      if (saved.expandedMap && typeof saved.expandedMap === "object") expandedMap = saved.expandedMap
      if (saved.rawMap && typeof saved.rawMap === "object") rawMap = saved.rawMap
      if (saved.modeMap && typeof saved.modeMap === "object") modeMap = saved.modeMap
    },
  )

  const store = new ToolStore((messageId) => {
    if (messageId) scheduleDeltaFire()
    else changed.Fire()
  })

  const onServerEvent = (evt: ServerEvent) => {
    const res = store.ingestEvent(evt)
    if (res.needsRefetch) scheduleDebouncedRefetch()
    if (!res.changed) return
    if (evt.type.startsWith("session.tool.")) {
      const data = eventData(evt)
      const rec = typeof data.id === "string" ? store.tools.get(data.id) : undefined
      if (rec && typeof data.sessionID === "string") features.noteStep(data.sessionID, rec.id, rec)
    }
    if (res.isDelta) scheduleDeltaFire()
    else changed.Fire()
  }

  // Subscribe to both V2 (`session.tool.*`, `session.reasoning.*`) and V1 (`message.*`) streams.
  Server.OnEvent("session.tool.").Connect(onServerEvent)
  Server.OnEvent("session.reasoning.").Connect(onServerEvent)
  Server.OnEvent("message.").Connect(onServerEvent)

  function sessionDirectory(sessionId?: string): string | undefined {
    if (sessionId) {
      try {
        const s = Sessions?.Get(sessionId)
        if (s && s.directory) return s.directory
      } catch {
        // Ignore
      }
    }
    try {
      const d = Composer?.Directory()
      if (d) return d
    } catch {
      // Ignore
    }
    return undefined
  }

  function activeSessionId(preferred?: string): string | undefined {
    if (preferred) return preferred
    try {
      const s = Sessions?.Routed()
      if (s && s.id) return s.id
    } catch {
      // Ignore
    }
    return undefined
  }

  function expandHomePath(path: string, directory?: string): string {
    if (!path.startsWith("~/")) return path
    const m = /^(\/(?:Users|home)\/[^/]+)/.exec(directory || "")
    return m ? `${m[1]}/${path.slice(2)}` : path
  }

  /** An absolute path for `path`, resolved against the session folder. */
  function absolutePath(path: string, directory?: string): string {
    const clean = expandHomePath(path.trim(), directory).replace(/^\.\//, "")
    if (!clean.startsWith("/") && !directory) return clean
    const whole = clean.startsWith("/") ? clean : `${(directory ?? "").replace(/\/+$/, "")}/${clean}`
    if (!/\/\.\.?(\/|$)/.test(whole)) return whole
    // `../other/file` names a file beside the folder
    const parts: string[] = []
    for (const part of whole.split("/")) {
      if (part === "..") parts.pop()
      else if (part && part !== ".") parts.push(part)
    }
    return `/${parts.join("/")}`
  }

  /** Opens a tool card's file link where the "Open files in" setting says. */
  // The Neovim plugin's window contract (plugins can't run each other's commands).
  interface NeovimContract {
    openTab(sessionId: string): unknown
    focus(sessionId: string): unknown
  }
  const neovimContract = ctx.GetService("Contracts").Use<NeovimContract>("opencode-nvim")
  const neovim = (): NeovimContract | null => (neovimContract.State() === "active" ? neovimContract.Get() : null)

  // Step trace for file links, written to ~/.local/share/opencode/log/opencode-nvim.log.
  function diag(message: string): void {
    try {
      void Server.RequestAsync("POST", "/api/rpc/ocnvim/log", { input: { message: `[tool-ui] ${message}` } }).catch(() => undefined)
    } catch {
      // Tracing is best effort
    }
  }

  function openFileLink(path: string, sessionId?: string, directory?: string, line?: number): void {
    const target = normalizeOpenTarget(openTargetPref.Get())
    diag(`link ${path} line=${line ?? "-"} target=${target} session=${sessionId ?? "-"}`)
    if (target === "panel") return openInSidePanel(path, sessionId, directory, line)
    const sid = activeSessionId(sessionId)
    const dir = directory || sessionDirectory(sid)
    const abs = absolutePath(path, dir)
    if (!sid || hasExtension(abs, panelExtensions())) return openInSidePanel(path, sessionId, directory, line)
    void openInNeovim(sid, abs, dir, line, path).catch((err) => {
      diag(`openInNeovim threw: ${String(err)}`)
      Toast.Show({ title: "Couldn't open in Neovim", description: String(err), variant: "error", duration: 4 })
    })
  }

  /** Opens `abs` in the session's Neovim, starting the Neovim tab first when none is attached. */
  async function openInNeovim(
    sessionId: string,
    abs: string,
    directory: string | undefined,
    line: number | undefined,
    original: string,
  ): Promise<void> {
    const input = { sessionID: sessionId, path: abs, line: typeof line === "number" && line >= 1 ? line : null }
    type Reply = { ok: boolean; status: number; json?: unknown; error?: string }
    // `Server.RpcAsync` fails on some hosts; the same route as a plain request works.
    const call = async (): Promise<Reply> => {
      let first: Reply
      try {
        first = await Server.RpcAsync("ocnvim", "open", input, { directory })
      } catch (err) {
        first = { ok: false, status: -1, error: String(err) }
      }
      if (first.ok) return first
      try {
        const plain: Reply = await Server.RequestAsync("POST", "/api/rpc/ocnvim/open", { input }, { directory })
        return plain.ok ? plain : { ...plain, error: `rpc: ${first.error ?? first.status}; http: ${plain.error ?? plain.status}` }
      } catch (err) {
        return { ok: false, status: -1, error: `rpc: ${first.error ?? first.status}; http: ${String(err)}` }
      }
    }
    // RPC answers arrive as `{ output }`; older hosts unwrap it.
    const answer = (r: { json?: unknown }) => {
      const body = r.json as { output?: Record<string, unknown> } & Record<string, unknown> | undefined
      return (body?.output ?? body ?? {}) as { opened?: unknown; error?: unknown }
    }
    let res = await call()
    diag(`open #0 ok=${res.ok} status=${res.status} body=${JSON.stringify(res.json ?? null).slice(0, 200)} err=${res.error ?? "-"}`)
    if (res.ok && answer(res).opened) return focusNeovim(sessionId)
    if (!res.ok) {
      // The call itself failed: no permission, plugin missing, or the server is away.
      Toast.Show({
        title: "Couldn't reach Neovim",
        description: `${res.error ?? "no error text"} (HTTP ${res.status}). Opening in the side panel.`,
        variant: "error",
        duration: 4,
      })
      return openInSidePanel(original, sessionId, directory, line)
    }
    // No Neovim attached yet: open the Neovim tab and wait for it to attach.
    const nvim = neovim()
    let started = false
    if (nvim) {
      try {
        void Promise.resolve(nvim.openTab(sessionId)).catch((err: unknown) => diag(`openTab rejected: ${String(err)}`))
        started = true
      } catch (err) {
        diag(`openTab threw: ${String(err)}`)
      }
    }
    diag(`contract opencode-nvim state=${neovimContract.State()} -> started=${started}`)
    if (!started) {
      Toast.Show({ title: "Neovim plugin isn't enabled", description: "Opening in the side panel", duration: 3 })
      return openInSidePanel(original, sessionId, directory, line)
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      await task.wait(0.75)
      res = await call()
      diag(`open #${attempt + 1} ok=${res.ok} status=${res.status} body=${JSON.stringify(res.json ?? null).slice(0, 160)}`)
      if (res.ok && answer(res).opened) return focusNeovim(sessionId)
    }
    Toast.Show({ title: "Neovim didn't attach", description: String(answer(res).error ?? abs), variant: "error", duration: 4 })
  }

  function focusNeovim(sessionId: string): void {
    try {
      neovim()?.focus(sessionId)
    } catch (err) {
      diag(`focus threw: ${String(err)}`)
    }
  }

  function openInSidePanel(path: string, sessionId?: string, directory?: string, line?: number): void {
    const raw = path.trim()
    if (!raw) return
    const sid = activeSessionId(sessionId)
    const dir = directory || sessionDirectory(sid)
    const home = expandHomePath(raw, dir).replace(/^\.\//, "")
    const clean = home.includes("..") ? absolutePath(home, dir) : home
    const opts: OpenFileOptions = { preview: false }
    if (typeof line === "number" && line >= 1) {
      opts.startLine = line
      opts.endLine = line
    }

    // 1. Inside the session workspace: Workspace.OpenFile opens directly in a side-panel tab (+ line jump).
    if (sid) {
      const rel = dir ? Workspace.Relative(clean, dir) : null
      if (rel) {
        try {
          Workspace.OpenFile(sid, rel, opts)
          return
        } catch {
          // Fall through
        }
      } else if (clean.startsWith("/")) {
        // Outside the session's folder, where the app shows nothing: the plugin's own read-only tab.
        diag(`side panel: outside tab ${clean}`)
        return openOutsideFile(sid, clean, line)
      }
    }

    // 2. Host link router (handles workspace paths, relative paths, and plugin link handlers).
    try {
      const link: Link = {
        href: clean,
        exact: true,
        sessionId: sid,
        base: dir,
      }
      if (Links.Open(link)) {
        diag(`side panel: Links.Open took ${clean}`)
        return
      }
    } catch {
      // Fall through
    }

    // 3. Direct Workspace.OpenFile attempt with the normalized path (for relative paths when dir wasn't resolved).
    // An absolute path outside the workspace has no side-panel viewer; OpenFile would do nothing.
    if (sid && !clean.startsWith("/")) {
      try {
        Workspace.OpenFile(sid, clean, opts)
        return
      } catch {
        // Fall through
      }
    }

    // 4. Desktop fallback for files outside the active workspace (e.g. ~/.config/opencode or ~/opencode-tools).
    try {
      if (System.OpenPath(clean)) return
    } catch {
      // Unavailable on Web
    }

    Toast.Show({
      title: "Can't show this file in the side panel",
      description: `${clean} is outside the session's folder. Set "Open files in" to Neovim to open it there.`,
      duration: 4,
    })
  }

  // The file panel's previews (3D, documents, audio, Preview.app images), drawn by the same code as
  // Inline UI's file viewers: previews.ts is a copy of its files.ts. Plugins can't draw each
  // other's nodes, so Tool UI runs its own copy. A preview changing (it loaded, a new 3D frame)
  // rebuilds only the cards that show one.
  const optional = <T,>(get: () => T): T | null => {
    try {
      return get()
    } catch {
      return null
    }
  }
  const previews = createFilePreviews(ctx, {
    Http: ctx.GetService("Http"),
    Images,
    Theme,
    Workspace,
    Embeds: optional(() => ctx.GetService("Embeds")),
    Audio: optional(() => ctx.GetService("Audio")),
    // No Open button: the card's file name already opens the file (side panel or Neovim).
    open: null,
    tint,
    proxy: filesProxy(ctx),
    openTab: web ? (url) => System.OpenExternal(url) : null,
  })
  /** Whether a file has a preview, rather than its text. */
  const showsPreview = (abs: string): boolean => previews.previewable(abs) || PROXY_IMAGE_EXTENSIONS.has(extOf(abs))
  const previewScopes = new Set<string>()
  const tracedPreviews = new Set<string>()
  previews.onChange(() => {
    for (const scope of previewScopes) {
      scopeVersions.set(scope, (scopeVersions.get(scope) ?? 0) + 1)
      cardSignals.get(scope)?.Fire()
    }
    if (previewScopes.size > 0) changed.Fire()
  })

  // ── Phone layout: tool details in a bottom sheet ──
  // In a narrow window a tool row opens its details in a sheet over the timeline (the
  // `window.overlay` slot) instead of growing in place, as the old Web phone layout did.

  interface ToolSheet {
    readonly toolId: string
    // In-place `tool-cards` blocks carry their calls themselves, not in the store, so the sheet
    // keeps the tapped one. Only that one: holding every block's calls ran Web out of memory.
    readonly rec: ToolRecord
    readonly scope: string
    /** The card it was opened from, and that card's record `rec` was copied from. */
    readonly cardScope: string
    readonly drawn?: ToolRecord
    readonly sessionId?: string
    readonly directory?: string
  }
  let sheet: ToolSheet | null = null

  function isNarrow(): boolean {
    try {
      return web && Layout.Narrow()
    } catch {
      return false
    }
  }

  // On phones, tool cards in the timeline draw less: see `RenderHost.light`
  const lightCardsPref = Store.Value<boolean>("phoneLightCards", true)

  function closeSheet(): void {
    if (!sheet) return
    sheet = null
    sheetDrag.reset()
    changed.Fire()
  }
  // A record is replaced whenever its call changes
  let sheetRec: ToolRecord | null = null
  let sheetRecV = 0
  function recordVersion(rec: ToolRecord): number {
    if (rec !== sheetRec) {
      sheetRec = rec
      sheetRecV++
    }
    // A running shell's output is polled apart from its record
    return rec.status === "running" ? changed.Version() : sheetRecV
  }
  const sheetDrag = createSheetDrag(() => changed.Fire(), closeSheet)

  /** What was drawn that opens and closes, for the keys. */
  const foldables = new Map<string, { readonly scope: string; readonly defaultOpen: boolean }>()
  const MAX_FOLDABLES = 4000
  const foldLabels = new FoldLabels(MAX_FOLDABLES)
  function noteFoldable(key: string, scope: string, defaultOpen: boolean): void {
    foldables.delete(key)
    foldables.set(key, { scope, defaultOpen })
    if (foldables.size > MAX_FOLDABLES) {
      const first = foldables.keys().next()
      if (!first.done) foldables.delete(first.value)
    }
  }

  function makeHost(view: View, scope: string, sessionId?: string, directory?: string): RenderHost {
    const autoExpandShell = Boolean(autoExpandShellPref.Get())
    const autoExpandEdit = Boolean(autoExpandEditPref.Get())

    return {
      view,
      store,
      Server,
      sessionId,
      directory,
      autoExpandShell,
      autoExpandEdit,
      isExpanded(key, defaultOpen) {
        noteFoldable(key, scope, defaultOpen)
        return key in expandedMap ? Boolean(expandedMap[key]) : defaultOpen
      },
      toggleExpanded(key, defaultOpen) {
        const cur = key in expandedMap ? Boolean(expandedMap[key]) : defaultOpen
        expandedMap[key] = !cur
        bumpScope(scope)
      },
      foldLabel: (key, title) => foldLabels.label(key, title),
      isRaw(key) {
        return Boolean(rawMap[key])
      },
      toggleRaw(key) {
        rawMap[key] = !rawMap[key]
        bumpScope(scope)
      },
      getMode(key, fallback) {
        return key in modeMap ? modeMap[key] : fallback
      },
      setMode(key, value) {
        modeMap[key] = value
        bumpScope(scope)
      },
      copy(text) {
        try {
          System.CopyText(text)
          Toast.Show({ title: "Copied", duration: 1.4, variant: "success" })
        } catch {
          Toast.Show({ title: "Copy failed", variant: "error" })
        }
      },
      openFile(path, line) {
        openFileLink(path, sessionId, directory, line)
      },
      openExternal(url) {
        try {
          System.OpenExternal(url)
        } catch {
          Toast.Show({ title: "Couldn't open link", description: url, variant: "error" })
        }
      },
      loadImage(src) {
        let entry = imageCache.get(src)
        if (!entry) {
          let id: ImageId | null = null
          try {
            id = Images.Load(src, { maxSize: 2048 })
          } catch {
            id = null
          }
          entry = { id }
          imageCache.set(src, entry)
          if (imageCache.size > 60) {
            const first = imageCache.keys().next()
            if (!first.done) imageCache.delete(first.value)
          }
        }
        if (!entry.id) return { id: null, state: null }
        try {
          let state = Images.State(entry.id)
          // The app lets go of images that haven't been on screen for a few seconds, and then doesn't know their id
          if (state.error === "no such image") {
            const id = Images.Load(src, { maxSize: 2048 })
            if (id !== entry.id) {
              entry = { id }
              imageCache.set(src, entry)
              state = Images.State(id)
            }
          }
          return { id: entry.id, state }
        } catch {
          return { id: entry.id, state: null }
        }
      },
      bump() {
        bumpScope(scope)
      },
      narrow: isNarrow(),
      light: isNarrow() && lightCardsPref.Get(),
      openSheet(rec, scopeKey) {
        sheet = { toolId: rec.id, rec: { ...rec }, scope: scopeKey, cardScope: scope, sessionId, directory }
        // The card hands over the step's whole record as it draws
        bumpScope(scope)
      },
      filePreview(path) {
        const abs = absolutePath(path, directory)
        if (!showsPreview(abs)) return null
        previewScopes.add(scope)
        if (!tracedPreviews.has(abs)) {
          tracedPreviews.add(abs)
          diag(`preview drawn for ${abs}`)
        }
        try {
          return previews.render(view, { path: abs, sessionId, directory: directory ?? "" })
        } catch {
          return null
        }
      },
    }
  }

  const proxyAccess = webProxy(ctx)
  const html = proxyAccess ? installHtmlViews(ctx, proxyAccess, bumpScope) : null

  // ── Whole turns, settings and commands ───────────────────────────

  const features = installFeatures(ctx, {
    store,
    web,
    isNarrow,
    makeHost,
    sessionDirectory,
    scopeVersion: getScopeVersion,
    look: (view) => `${prefsV}:${themeV}:${view.dark ? 1 : 0}`,
    showSummary: turnSummaryPref,
    showLiveBar: liveBarPref,
  })

  installSettings(ctx, {
    inlineMode: { get: () => normalizeInlineMode(inlineModePref.Get()), set: (v) => inlineModePref.Set(normalizeInlineMode(v)) },
    openTarget: { get: () => normalizeOpenTarget(openTargetPref.Get()), set: (v) => openTargetPref.Set(normalizeOpenTarget(v)) },
    panelExtensions: {
      get: panelExtensions,
      set: (v) => panelExtensionsPref.Set(sameExtensions(v, VIEWER_EXTENSIONS) ? null : [...v]),
    },
    groupMode: { get: () => normalizeGroupMode(groupModePref.Get()), set: (v) => groupModePref.Set(normalizeGroupMode(v)) },
    showThoughts: showThoughtsPref,
    expandShell: autoExpandShellPref,
    expandEdit: autoExpandEditPref,
    lightCards: web ? lightCardsPref : null,
    turnSummary: turnSummaryPref,
    liveBar: liveBarPref,
    changed,
    onChange() {
      prefsV++
      allCards.Fire()
      changed.Fire()
    },
    makeHost: (view) => makeHost(view, "settings-preview"),
    version: (view) => `${prefsV}:${themeV}:${view.dark ? 1 : 0}:${getScopeVersion("settings-preview")}`,
  })

  ctx.AddCommand({
    id: "toggle-inline",
    title: "Tool Output UI: Cycle inline footer cards (Auto / Always / Off)",
    section: "session",
    run() {
      const cur = normalizeInlineMode(inlineModePref.Get())
      const next: InlineMode = cur === "auto" ? "always" : cur === "always" ? "off" : "auto"
      inlineModePref.Set(next)
      prefsV++
      allCards.Fire()
      changed.Fire()
      const label = next === "auto" ? "Auto (non-card messages)" : next === "always" ? "Always" : "Off"
      Toast.Show({
        title: `Inline footer cards: ${label}`,
        duration: 1.6,
      })
    },
  })

  ctx.AddCommand({
    id: "cycle-grouping",
    title: "Tool Output UI: Cycle tool grouping (Context / All / None)",
    section: "session",
    run() {
      const cur = normalizeGroupMode(groupModePref.Get())
      const next: GroupMode = cur === "context" ? "all" : cur === "all" ? "none" : "context"
      groupModePref.Set(next)
      prefsV++
      allCards.Fire()
      changed.Fire()
      const label = next === "context" ? "Context" : next === "all" ? "All steps" : "Ungrouped"
      Toast.Show({ title: `Tool grouping: ${label}`, duration: 1.6 })
    },
  })

  // ── Outside-workspace file tabs ──
  // Desktop's file viewer only shows files in the session's folder. Other text files open
  // in a read-only tab here; the server reads them with the file's own folder as location.

  /** Open tabs' target lines, by absolute path. */
  const outsideLines = new Map<string, number>()
  /** Read results, by absolute path; filled by `loadOutside`. */
  const outsideFiles = new Map<string, { text?: string; error?: string }>()
  const outsideChanged = ctx.CreateSignal()

  // `Server.Resource` won't send a location, so the read goes through `RequestAsync`.
  async function loadOutside(abs: string): Promise<void> {
    const slash = abs.lastIndexOf("/")
    const folder = abs.slice(0, slash) || "/"
    const name = abs.slice(slash + 1)
    // An empty entry marks the read as under way, so renders don't start another.
    outsideFiles.set(abs, {})
    try {
      const res = await Server.RequestAsync("GET", `/api/fs/read/${Server.EncodeUri(name)}`, undefined, { directory: folder })
      outsideFiles.set(
        abs,
        res.ok
          ? { text: res.text ?? (res.json === undefined ? "" : JSON.stringify(res.json, null, 2)) }
          : { error: res.error ?? `HTTP ${res.status}` },
      )
    } catch (err) {
      outsideFiles.set(abs, { error: String(err) })
    }
    outsideChanged.Fire()
  }

  const openElsewhere = fileOpener(ctx)

  function openOutsideFile(sessionId: string, abs: string, line?: number): void {
    // Web has no web view for a plugin's tab; a browser tab shows a PDF
    if (web && extOf(abs) === "pdf") return openElsewhere(abs)
    if (typeof line === "number" && line >= 1) outsideLines.set(abs, line)
    else outsideLines.delete(abs)
    // Read it again on every open, so an edited file shows its new text.
    outsideFiles.delete(abs)
    if (!showsPreview(abs) && !isPreviewFile(abs)) void loadOutside(abs)
    Layout.OpenPanel("file", { sessionId, instance: encodeURIComponent(abs) })
  }

  ctx.AddPanel({
    id: "file",
    title: "File",
    icon: "code",
    launcher: false,
    list: (_sessionId, open) =>
      open.map((instance) => {
        const abs = decodeURIComponent(instance)
        return { instance, title: abs.slice(abs.lastIndexOf("/") + 1) || abs }
      }),
    onClose: (props) => {
      if (props.instance) outsideFiles.delete(decodeURIComponent(props.instance))
    },
    render(view, props) {
      if (!props.instance) return null
      const abs = decodeURIComponent(props.instance)
      const version = outsideChanged.Version()
      const header = (line?: number): UiNode =>
        ui.row({ w: "full", px: 14, py: 6, gap: 8, align: "center" }, [
          ui.text(abs.replace(/^\/Users\/[^/]+/, "~"), { size: 11.5, mono: true, color: "text-weak", truncate: true, shrink: true, grow: 1 }),
          line ? ui.text(`line ${line}`, { size: 11.5, mono: true, color: "text-weaker", noWrap: true }) : null,
          ui.iconButton({ icon: "copy", label: "Copy path", help: "Copy path", size: "small", variant: "ghost-muted", onPress: view.Handler(() => System.CopyText(abs)) }),
          ui.iconButton({
            icon: "arrow-up-right", label: "Open", help: web ? "Open in a browser tab" : "Open in its own app", size: "small", variant: "ghost-muted",
            onPress: view.Handler(() => openElsewhere(abs)),
          }),
        ])
      if (showsPreview(abs) || isPreviewFile(abs)) {
        const body = showsPreview(abs)
          ? previews.render(view, { path: abs, sessionId: props.sessionId, directory: "" })
          : ui.col({ w: "full", h: "full", center: true, pad: 24 }, [ui.text("There's no preview for this kind of file.", { size: 12.5, color: "text-weak", wrap: true })])
        return ui.col({ w: "full", h: "full", gap: 0 }, [header(), ui.box({ w: "full", grow: 1, minH: 0, clip: true }, [body])])
      }
      const file = outsideFiles.get(abs)
      // A tab restored after a restart has nothing loaded yet.
      if (!file) void loadOutside(abs)
      const line = outsideLines.get(abs)
      const name = abs.slice(abs.lastIndexOf("/") + 1)
      const dot = name.lastIndexOf(".")
      const language = dot > 0 ? name.slice(dot + 1).toLowerCase() : "text"
      return view.Memo(`file:${abs}`, `${version}:${line ?? 0}:${props.height}`, () => {
        const body =
          file?.text !== undefined
            ? ui.code({
                content: file.text.slice(0, 400000),
                language,
                lineNumbers: true,
                w: "full",
                maxLines: Math.max(8, Math.floor((props.height - 40) / 19)),
              })
            : ui.box({ w: "full", px: 14, py: 10 }, [
                ui.text(file?.error ? `Couldn't read the file: ${file.error}` : "Loading…", { size: 12, color: "text-weak", wrap: true }),
              ])
        return ui.col({ w: "full", h: "full", gap: 0 }, [header(line), body])
      })
    },
  })

  /** The file a link names when it is outside its session's folder, and the line, if it says one. */
  function outsideLink(link: Link): { sid: string; path: string; line?: number } | null {
    const sid = activeSessionId(link.sessionId)
    const dir = sessionDirectory(sid)
    if (!sid || !dir) return null
    const target = /^(?:file:\/\/(?:localhost)?)?((?:\/(?!\/)|~\/|\.\.\/).*?)(?::(\d+)(?::\d+)?)?$/.exec(link.href.trim())
    if (!target || target[1].startsWith("/api/")) return null
    let named = target[1]
    if (link.href.trim().startsWith("file://")) {
      try {
        named = decodeURIComponent(named)
      } catch {
        return null
      }
    }
    const path = absolutePath(named, dir)
    // A name without an ending may be a folder, which stays with the app
    if (!path.startsWith("/") || !extOf(path) || Workspace.Relative(path, dir) !== null) return null
    return { sid, path, line: target[2] ? Number(target[2]) : undefined }
  }

  // The app takes a link to such a file and shows nothing
  ctx.AddLinkHandler({
    id: "outside-file",
    priority: 10,
    match: (link) => outsideLink(link) !== null,
    open(link) {
      const file = outsideLink(link)
      if (file) openFileLink(file.path, file.sid, sessionDirectory(file.sid), file.line)
    },
  })

  // Inline UI opens a widget's file here too: plugins can't open each other's panels
  ctx.GetService("Contracts").Provide("opencode-tool-ui.files", {
    open(path: string): boolean {
      const sid = activeSessionId()
      if (!sid) return false
      openOutsideFile(sid, path)
      return true
    },
  })

  const turnFold: Folds["turn"] = (sessionId, message, op, oldest) => {
    task.spawn(async () => {
      const wrong = await foldTurn(Server, sessionId, message, op, oldest)
      if (wrong) Toast.Show({ title: wrong, variant: "error" })
    })
  }
  ctx.GetService("Contracts").Provide("opencode-tool-ui.folds", {
    step(labels, op) {
      const known = labels.flatMap((label) => {
        const key = foldLabels.key(label)
        const drawn = key === undefined ? undefined : foldables.get(key)
        if (key === undefined || !drawn) return []
        return [{ label, key, scope: drawn.scope, open: key in expandedMap ? Boolean(expandedMap[key]) : drawn.defaultOpen }]
      })
      const step = op === "close" ? known.find(({ open }) => open) : known[0]
      if (!step) return undefined
      const next = op === "toggle" ? !step.open : op === "open"
      if (next !== step.open) {
        expandedMap[step.key] = next
        bumpScope(step.scope)
      }
      return step.label
    },
    turn: turnFold,
  } satisfies Folds)
  ctx.AddCodeBlock({
    id: "turn-fold",
    languages: ["turn-fold"],
    render(view, props) {
      const line = parseFoldLine(props?.code ?? "")
      const sessionId = props?.sessionId || activeSessionId()
      // Half of it while it streams
      if (!line || !sessionId) return ui.box({})
      // The cards that told the step are out of sight
      if (line.state === "working") features.forgetStep(sessionId)
      return renderFoldLine(line, view.Handler(() => turnFold(sessionId, line.id, "open")))
    },
  })

  // ── 0. In-Place Streaming Tool Cards (`AddCodeBlock("tool-cards")`) ──
  // Renders the exact unified Electron-style card UI directly in-place where
  // provider-executed tools & thoughts run (live while streaming, above the reply),
  // on both OpenCode Desktop and OpenCode Web (WASM).

  // The app stops a plugin that draws for 250 ms at a stretch. A long session's cards can all come
  // at once, so past a share of that the rest wait for the next redraw.
  const DRAW_BUDGET_MS = 70
  let drawMs = 0
  let drawReset = false
  const waiting = new Set<string>()
  const overBudget = (): boolean => drawMs > DRAW_BUDGET_MS
  function timed<T>(work: () => T): T {
    const at = Date.now()
    try {
      return work()
    } finally {
      // Cards read before are cheap, and must not use up the turn of those still waiting
      const took = Date.now() - at
      if (took > 4) drawMs += took
      if (!drawReset) {
        drawReset = true
        task.delay(0.02, () => {
          drawReset = false
          drawMs = 0
          const keys = [...waiting]
          waiting.clear()
          for (const key of keys) {
            scopeVersions.set(key, (scopeVersions.get(key) ?? 0) + 1)
            cardSignal(key).Fire()
          }
        })
      }
    }
  }
  const cardPlaceholder = (): UiNode =>
    ui.box({ w: "full", px: 12, py: 9, radius: 7, fill: "surface-1", border: "border-weak" }, [ui.shimmer("Loading steps…", { size: 12, color: "text-weak" })])

  ctx.AddCodeBlock({
    id: "tool-cards",
    languages: ["tool-cards"],
    render(view, props) {
      allCards.Version()
      const code = props?.code ?? ""
      if (overBudget() && !isGlanced(code)) {
        // Its start tells it from other cards until it can be read
        const key = `unread:${code.slice(0, 160)}`
        cardSignal(key).Version()
        waiting.add(key)
        return cardPlaceholder()
      }
      const glance = timed(() => glanceToolCards(code))
      if (glance.empty) {
        const label = props?.streaming ? "Loading tool activity…" : "Tool activity is unavailable."
        return ui.box({ w: "full", px: 12, py: 8, radius: 7, fill: "surface-1", border: "border-weak" }, [
          props?.streaming
            ? ui.shimmer(label, { size: 12, color: "text-weak" })
            : ui.text(label, { size: 12, color: "text-weak" }),
        ])
      }

      const sessionId = props?.sessionId || activeSessionId()
      const scope = `cb:${JSON.stringify([sessionId, glance.blockKey])}`
      cardSignal(scope).Version()
      // A running call in the sheet follows its block's new parses
      if (sheet && sheet.cardScope === scope) {
        const fresh = parseToolCardsNdjson(code).tools.get(sheet.toolId)
        if (fresh && fresh !== sheet.drawn) {
          sheet = { ...sheet, drawn: fresh, rec: { ...fresh } }
          task.delay(0, () => changed.Fire())
        }
      }
      if (sessionId) {
        let running: ToolRecord | null = null
        if (glance.running) for (const rec of parseToolCardsNdjson(code).tools.values()) if (rec.status === "running" || rec.status === "streaming") running = rec
        features.noteStep(sessionId, scope, running)
      }
      const uiV = getScopeVersion(scope)
      const memoKey = `${glance.revision}:${isNarrow() ? 1 : 0}:${props?.streaming ? 1 : 0}:${uiV}:${prefsV}:${view.dark ? 1 : 0}:${themeV}`

      const build = (): UiNode => {
        const parsed = glance.parsed ?? parseToolCardsNdjson(code)
        const showThoughts = Boolean(showThoughtsPref.Get())
        const groupMode = normalizeGroupMode(groupModePref.Get())
        const host = makeHost(view, scope, sessionId, sessionDirectory(sessionId))
        const kids: (UiNode | null)[] = []
        const card = (from: number, to: number) => {
          const refs = parsed.refs.slice(from, to)
          const grouped = groupToolAndReasoningParts(refs, parsed.tools, parsed.reasonings, showThoughts, groupMode)
          kids.push(renderUnifiedCard(host, grouped, from === 0 ? scope : `${scope}:${from}`))
        }
        // The model's own HTML and its questions stand in the chat by themselves, between the cards
        // before and after them
        let from = 0
        parsed.refs.forEach((ref, at) => {
          const rec = ref.kind === "tool" ? parsed.tools.get(ref.id) : undefined
          const own = !rec ? null
            : isQuestion(rec) ? renderUnifiedCard(host, [{ kind: "tool", item: rec }], `${scope}:question:${ref.id}`)
            : html && sessionId && isHtml(rec) ? html.render(view, rec, sessionId, scope)
            : null
          if (!own) return
          card(from, at)
          kids.push(own)
          from = at + 1
        })
        card(from, parsed.refs.length)
        const drawn = kids.filter(Boolean)
        // A null result asks the host to draw the source, including hidden thoughts.
        return drawn.length > 0 ? ui.col({ w: "full", py: 2, gap: 8 }, drawn) : ui.box({})
      }
      return view.Memo(scope, memoKey, () => {
        if (!overBudget()) return timed(build)
        waiting.add(scope)
        return cardPlaceholder()
      })
    },
  })

  // ── 1. Inline Timeline Slot (`session.message.footer`) ───────────
  // Memoized strictly per-message: expanding a card or streaming in message N
  // costs ZERO script work for all other messages in the session.

  // Each footer reads only its own message (`/message/{id}`), decoded once per fetch. Reading the
  // whole session's list in every footer, again on every refetch, ran past Web's 64 MB plugin
  // memory limit on long sessions. A finished message is fetched once; only a running one follows
  // the refetch epoch.
  const messageSnaps = new Map<string, { key: string; snap: SessionSnapshot }>()
  function messageSnapshot(sessionId: string, messageId: string, res: Resource): SessionSnapshot | null {
    const id = `${sessionId}:${messageId}`
    const key = `${res.generation}:${res.status}:${store.liveRevision}`
    const hit = messageSnaps.get(id)
    // The store may have dropped some of its records to stay within memory: read the message again
    const complete = (snap: SessionSnapshot) =>
      (snap.byMessage.get(messageId) ?? []).every((ref) => ref.kind !== "tool" || store.tools.has(ref.id))
    if (hit && hit.key === key && complete(hit.snap)) return hit.snap
    const body = res.json as { data?: unknown } | undefined
    if (body === undefined) return hit?.snap ?? null
    const message = body && typeof body === "object" && "data" in body ? body.data : body
    const snap = store.ingestMessages(message ? [message] : [])
    messageSnaps.delete(id)
    messageSnaps.set(id, { key, snap })
    if (messageSnaps.size > 400) {
      const first = messageSnaps.keys().next()
      if (!first.done) messageSnaps.delete(first.value)
    }
    return snap
  }

  ctx.AddSlot({
    id: "tool-sheet",
    at: "window.overlay",
    render(view, props) {
      changed.Version()
      const open = sheet
      if (!open) return null
      // Left the phone layout, or moved to another session: drop the sheet
      if (!isNarrow() || (props?.sessionId && open.sessionId && props.sessionId !== open.sessionId)) {
        sheet = null
        return null
      }
      const rec = store.tools.get(open.toolId) ?? open.rec
      if (!rec) return null

      const scope = "sheet"
      const base = makeHost(view, scope, open.sessionId, open.directory)
      const host: RenderHost = { ...base, narrow: false, openSheet: undefined, fullHeight: true }
      return renderSheet(view, {
        label: "Tool details",
        height: props?.height ?? 800,
        drag: sheetDrag,
        onClose: closeSheet,
        headerHeight: 56,
        header: renderSheetHeader(host, rec, view.Handler(closeSheet)),
        // A one-row virtual list, not a scroll box: on Web a touch drag scrolls the host's
        // lists, but not a plugin's scroll box outside the timeline
        body: (maxH) => ui.virtualList({
          w: "full",
          maxH,
          count: 1,
          estimatedRowHeight: 600,
          // Not the signal's version: dragging the sheet fires it for every move
          version: `${recordVersion(rec)}:${getScopeVersion(scope)}:${prefsV}:${themeV}:${view.dark ? 1 : 0}`,
          renderRow: () => ui.col({ w: "full", pb: 16 }, [renderToolDetails(host, rec, open.scope)]),
        }),
      })
    },
  })

  ctx.AddSlot({
    id: "inline-tool-cards",
    at: "session.message.footer",
    order: 5,
    render(view, props) {
      // Read signal once so the slot wakes when preferences or its own message change
      changed.Version()
      const inlineMode = normalizeInlineMode(inlineModePref.Get())
      if (inlineMode === "off") return null
      const sessionId = props?.sessionId
      const messageId = props?.messageId
      if (!sessionId || !messageId) return null

      const version = props.completed ? "done" : fetchEpoch
      const res = Server.Resource(
        // On its own the footer shows only what the proxy put in no card: it leaves the rest out
        `/api/session/${Server.EncodeUri(sessionId)}/message/${Server.EncodeUri(messageId)}${inlineMode === "auto" ? "?inline-ui=uncarded" : ""}`,
        version,
      )
      const scope = `inline:${JSON.stringify([sessionId, messageId])}`
      const msgV = store.getMessageVersion(messageId)
      const uiV = getScopeVersion(scope)
      const memoKey = `${version}:${isNarrow() ? 1 : 0}:${res.generation}:${res.status}:${msgV}:${uiV}:${prefsV}:${view.dark ? 1 : 0}:${themeV}:${props.steps}:${props.completed ? 1 : 0}`

      return view.Memo(scope, memoKey, () => {
        const snap = messageSnapshot(sessionId, messageId, res)
        const refs = snap?.byMessage.get(messageId)
        if (!refs || refs.length === 0) return null
        // Opened while a step runs: its events came before this window
        const last = props.completed ? undefined : refs[refs.length - 1]
        const step = last?.kind === "tool" ? store.tools.get(last.id) : undefined
        if (step) features.noteStep(sessionId, step.id, step)

        const showThoughts = Boolean(showThoughtsPref.Get())
        const groupMode = normalizeGroupMode(groupModePref.Get())
        // OpenCode draws the model's HTML in the chat itself where the call reaches it as it is
        const native = refs.filter((ref) => ref.embedded || ref.kind !== "tool" || !HTML_TOOLS.includes(store.tools.get(ref.id)?.name ?? ""))
        const footerRefs = inlineMode === "auto" ? native.filter((ref) => !ref.embedded) : native
        const host = makeHost(view, scope, sessionId, sessionDirectory(sessionId))
        const cards: UiNode[] = []
        const add = (node: UiNode | null) => void (node && cards.push(node))
        let from = 0
        const steps = (to: number) => add(renderUnifiedCard(host, store.groupParts(footerRefs.slice(from, to), showThoughts, groupMode), from === 0 ? scope : `${scope}:${from}`))
        footerRefs.forEach((ref, at) => {
          const rec = ref.kind === "tool" ? store.tools.get(ref.id) : undefined
          if (!rec || !isQuestion(rec)) return
          steps(at)
          add(renderUnifiedCard(host, [{ kind: "tool", item: rec }], `${scope}:question:${ref.id}`))
          from = at + 1
        })
        steps(footerRefs.length)
        if (cards.length === 0) return null

        return ui.col({ w: "full", pt: 6, pb: 2, gap: 8 }, cards)
      })
    },
  })
})
