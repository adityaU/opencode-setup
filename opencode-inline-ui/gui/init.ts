// Inline UI for OpenCode Desktop: renders ```ui / ```opman-ui / ```a2ui JSON widget blocks with native
// `ui.*` nodes. Blocks that are not JSON are the app's own outline syntax and go to `ui.genUi`.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { hashText, looksLikeJson, parseSource, scanPartial, type Parsed } from "./parse"
import { callbackMessage } from "./reply"
import { type BlockState, type EmbedView, type Env, type Host, type ImageRef, errorRow, plain, setThemeResolver, tint } from "./kit"
import { renderPayload, renderStreaming } from "./render"
import { DEMO_PAYLOAD } from "./demo"
import { createLiveStore, proxyFetcher } from "./live"
import { createAnswers } from "./answers"
import { createFilePreviews, registerFileViewers, webProxy, type FilePreviews, type FileServices, type ProxyAccess } from "./files"
import { registerPanelViewers } from "./panel"

const LANGUAGES = ["ui", "opman-ui", "a2ui"]
const MAX_STATES = 400
const MAX_PARSED = 200
const MAX_DIFFS = 40
const SPARE_EDITORS = 48
/** Embedded web views (PDFs) kept at once; the least recently drawn closes first. */
const MAX_EMBEDS = 6

/** Seconds an image may take before it is asked for again (twice as long each time), and how often that happens. */
const IMAGE_PATIENCE = 2
const IMAGE_RETRIES = 3

interface ImageEntry {
  /** Ways to load it, in order. `again` counts the retries: the same source is the same image to the app, stuck or not. */
  readonly loaders: ((again: number) => ImageId | null)[]
  index: number
  id: ImageId | null
  retries: number
  /** When it was last asked for. */
  asked: number
}

/** The file a widget URL names on this machine: an absolute path or a `file://` URL. */
function localPath(url: string): string | undefined {
  const u = url.trim()
  if (u.startsWith("file://")) {
    try {
      return decodeURIComponent(u.slice(7).replace(/^localhost/, ""))
    } catch {
      return undefined
    }
  }
  if (u.startsWith("~/")) return undefined
  if (u.startsWith("/") && !u.startsWith("//") && !u.startsWith("/api/")) return u
  return undefined
}

const LOCAL_PROXY = "http://127.0.0.1:4096"

/** The server route that reads a local file with the window's sign-in. */
function serverFileRoute(path: string): string {
  const i = path.lastIndexOf("/")
  const dir = i > 0 ? path.slice(0, i) : "/"
  const base = path.slice(i + 1)
  return `/api/fs/read/${encodeURIComponent(base)}?location%5Bdirectory%5D=${encodeURIComponent(dir)}`
}

function trimMap<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done) return
    map.delete(first.value)
  }
}

export default plugin.defineWindow((ctx) => {
  const Composer = ctx.GetService("Composer")
  const Toast = ctx.GetService("Toast")
  const System = ctx.GetService("System")
  const Links = ctx.GetService("Links")
  const Images = ctx.GetService("Images")
  const Diff = ctx.GetService("Diff")
  const Dialog = ctx.GetService("Dialog")
  const Theme = ctx.GetService("Theme")
  const Http = ctx.GetService("Http")
  // Embedded web views for PDFs, and the browser beside the session. Both need the "embeds" capability.
  let Embeds: EmbedsService | null = null
  let Browser: BrowserService | null = null
  try {
    Embeds = ctx.GetService("Embeds")
  } catch {
    Embeds = null
  }
  try {
    Browser = ctx.GetService("Browser")
  } catch {
    Browser = null
  }
  const changed = ctx.CreateSignal()
  // Series, tint and button colors come from the theme's resolved colors; a theme change rebuilds every block.
  let themeV = 0
  setThemeResolver((c) => Theme.Resolve(c))
  Theme.Changed.Connect(() => {
    setThemeResolver((c) => Theme.Resolve(c))
    themeV++
    changed.Fire()
  })

  // The Web proxy's phone bars (`proxy/web/native-web.js`) are page elements outside the canvas, so
  // they can't ask the theme. This invisible node hands them its colors through the accessibility tree.
  // Web only: Desktop has no such page.
  const web = ctx.GetService("App").Platform === "web"
  const Store = ctx.GetService("Store")
  const Layout = ctx.GetService("Layout")
  const Menu = ctx.GetService("Menu")
  const isNarrow = (): boolean => {
    try {
      return web && Layout.Narrow()
    } catch {
      return false
    }
  }

  // ── Phone settings, for the same page script: it reads them from the node beside the colors ──
  const fpsPref = Store.Value<boolean>("phoneFpsMeter", false)
  const hidePref = Store.Value<string>("phoneComposerHide", "settle")
  const densityPref = Store.Value<string>("phoneDensity", "2")
  const gesturesPref = Store.Value<boolean>("phoneGestures", true)
  const notifyPref = Store.Value<boolean>("phoneNotify", false)
  const phonePrefs = [fpsPref, hidePref, densityPref, gesturesPref, notifyPref]
  /** Desktop: the floating bar on code and text files too, in place of the app's own code view. */
  const panelTextPref = Store.Value<boolean>("panelBarText", true)
  const phoneV = () => phonePrefs.map((p) => p.Version()).join(".")

  // Turning notifications on needs the server's leave: its proxy hands the page a token
  const proxyAccess = webProxy(ctx)
  let push: { readonly url: string; readonly token: string } | null = null
  let pushV = 0
  function loadPush(): void {
    if (!proxyAccess || !notifyPref.Get()) return
    void proxyAccess().then((access) => {
      push = access
      pushV++
      changed.Fire()
    }).catch((err: unknown) => console.warn("[inline-ui] no access for notifications", String(err)))
  }
  for (const pref of phonePrefs) pref.Changed.Connect(() => changed.Fire())
  notifyPref.Changed.Connect(loadPush)
  if (web) loadPush()

  interface SettingRow {
    readonly id: string
    readonly title: string
    readonly description: string
    readonly value: string | boolean
    readonly items?: readonly { readonly id: string; readonly label: string }[]
  }
  const HIDE_ITEMS = [{ id: "settle", label: "After scrolling" }, { id: "scroll", label: "While scrolling" }, { id: "off", label: "Never" }]
  const DENSITY_ITEMS = [{ id: "2", label: "Faster" }, { id: "native", label: "Sharpest" }]
  const phoneSettings = (): SettingRow[] => !web ? [] : [
    { id: "phone-notify", title: "Notifications", value: notifyPref.Get(), description: "When a turn finishes, or needs an answer or a permission. The text is encrypted for this phone and carried by your browser's push service." },
    { id: "phone-gestures", title: "Swipe and pull gestures", value: gesturesPref.Get(), description: "Swipe sideways to switch between Session and Changes. Pull the title bar down to reload." },
    { id: "phone-composer-hide", title: "Hide the message box", value: hidePref.Get(), items: HIDE_ITEMS, description: "Scrolling back makes room for the conversation. Waiting until the scroll ends keeps it smooth." },
    { id: "phone-density", title: "Drawing resolution", value: densityPref.Get(), items: DENSITY_ITEMS, description: "Faster draws about 40% fewer pixels on very sharp screens, with slightly softer text." },
    { id: "phone-fps", title: "FPS meter", value: fpsPref.Get(), description: "Frames per second and missed frames, in the top corner." },
  ]
  function setPhone(id: string, value: string | boolean): void {
    if (id === "phone-notify") notifyPref.Set(value === true)
    else if (id === "phone-gestures") gesturesPref.Set(value === true)
    else if (id === "phone-fps") fpsPref.Set(value === true)
    else if (id === "phone-composer-hide") hidePref.Set(String(value))
    else if (id === "phone-density") densityPref.Set(String(value))
    else if (id === "panel-text") panelTextPref.Set(value === true)
  }

  // Tool Output UI shows these on its own settings page, with everything else these plugins add.
  // Without it they are rows of this plugin.
  const Contracts = ctx.GetService("Contracts")
  const panelSettings = (): SettingRow[] => web ? [] : [{
    id: "panel-text", title: "Floating buttons on code and text", value: panelTextPref.Get(),
    description: "Files in the side panel start right under the tabs. Turn this off to get OpenCode's own code view back: it jumps to the line in a link and lets you comment on lines.",
  }]
  Contracts.Provide("opencode-inline-ui.settings", { rows: phoneSettings, panelRows: panelSettings, set: setPhone })
  const hub = Contracts.Use<{ readonly page: string }>("opencode-tool-ui.settings-page")
  let ownRows: Contribution[] = []
  function placeSettings(): void {
    const own = hub.State() !== "active"
    if (own === ownRows.length > 0) return
    for (const row of ownRows) row.Withdraw()
    const rows = (): SettingRow[] => [...phoneSettings(), ...panelSettings()]
    ownRows = own ? rows().map((row) => ctx.AddSetting({
      id: row.id,
      title: row.id.startsWith("phone-") ? `Phone: ${row.title}` : row.title,
      description: row.description,
      render(view) {
        const now = rows().find((r) => r.id === row.id) ?? row
        return view.Memo(row.id, `${String(now.value)}:${phoneV()}:${panelTextPref.Version()}`, () => now.items
          ? ui.segmented({ value: String(now.value), items: [...now.items], onChange: view.Handler((ev) => setPhone(row.id, String(ev.value))) })
          : ui.switch({ checked: now.value === true, label: row.title, onChange: view.Handler((ev) => setPhone(row.id, ev.checked === true)) }))
      },
    })) : []
  }
  hub.Changed.Connect(placeSettings)
  // The other plugin may still be starting: rows that go again a moment later would flash
  task.delay(3, placeSettings)

  if (web) ctx.AddSlot({
    id: "theme-bridge",
    at: "window.overlay",
    render(view) {
      changed.Version()
      return view.Memo("theme-bridge", `${themeV}:${view.dark ? 1 : 0}:${phoneV()}:${pushV}`, () => {
        const colors = {
          bg: Theme.Resolve("bg-weak"),
          fg: Theme.Resolve("text-chrome"),
          muted: Theme.Resolve("text-muted"),
          line: Theme.Resolve("border-weak"),
          edge: Theme.Resolve("border-base"),
          hover: Theme.Resolve("surface-hover"),
          accent: Theme.Resolve("accent"),
          surface: Theme.Resolve("surface-1"),
          raised: Theme.Resolve("surface-2"),
        }
        const phone = {
          fps: fpsPref.Get() === true,
          hide: hidePref.Get(),
          dpr: densityPref.Get(),
          gestures: gesturesPref.Get() === true,
          notify: notifyPref.Get() === true,
          push: notifyPref.Get() === true ? push : null,
        }
        return ui.box({ pin: { left: 0, top: 0 }, w: 1, h: 1 }, [
          ui.box({ pin: { left: 0, top: 0 }, w: 1, h: 1, role: "img", label: `inline-ui-theme ${JSON.stringify(colors)}` }),
          ui.box({ pin: { left: 0, top: 0 }, w: 1, h: 1, role: "img", label: `inline-ui-phone ${JSON.stringify(phone)}` }),
        ])
      })
    },
  })

  let states = new Map<string, BlockState>()
  const parsed = new Map<string, Parsed>()
  const editors = new Map<string, Editor>()
  /** The editors each block's fields use, by block key (an editor key's part before the first "|"). */
  const blockEditors = new Map<string, Editor[]>()
  const images = new Map<string, ImageEntry>()
  const diffs = new Map<string, DiffDocument | null>()
  const spare: Editor[] = []
  for (let i = 0; i < SPARE_EDITORS; i++) {
    try {
      spare.push(ctx.CreateEditor(""))
    } catch {
      break
    }
  }

  ctx.BindHotState(
    () => {
      const out: Record<string, { v: number; ui: Record<string, unknown> }> = {}
      states.forEach((st, k) => {
        out[k] = { v: st.v, ui: st.ui }
      })
      return out
    },
    (saved: Record<string, { v: number; ui: Record<string, unknown> }> | null) => {
      if (!saved || typeof saved !== "object") return
      const next = new Map<string, BlockState>()
      for (const k of Object.keys(saved)) {
        const s = saved[k]
        if (s && typeof s === "object") next.set(k, { v: Number(s.v) || 0, ui: s.ui || {}, images: [], videos: [] })
      }
      states = next
    },
  )

  function state(key: string): BlockState {
    let st = states.get(key)
    if (!st) {
      st = { v: 0, ui: {}, images: [], videos: [] }
      states.set(key, st)
      trimMap(states, MAX_STATES)
    }
    return st
  }

  function parse(code: string): Parsed {
    let p = parsed.get(code)
    if (!p) {
      p = parseSource(code)
      parsed.set(code, p)
      trimMap(parsed, MAX_PARSED)
    }
    return p
  }

  function sendReply(label: string, payload: unknown): void {
    const message = callbackMessage(label, payload)
    try {
      if (Composer.Active()) {
        const id = Composer.AttachNote({ text: message, title: plain(label).slice(0, 80) || "Reply", origin: ctx.id })
        if (id) {
          if (Composer.SendAttachment(id)) return
          Composer.DetachAttachment(id)
        }
      }
    } catch (err) {
      console.warn("[inline-ui] sending the reply as a note failed", String(err))
    }
    try {
      const draft = Composer.Text()
      if (draft && draft.trim()) Composer.InsertText(`\n${message}`)
      else Composer.SetText(message)
      Composer.Focus()
      Toast.Show({ title: "Reply ready in the composer", description: "Press Enter to send it.", icon: "speech-bubble" })
    } catch {
      Toast.Show({ title: "Couldn't send the reply", description: message, variant: "error" })
    }
  }

  function loadImage(url: string): ImageEntry {
    const u = url.trim()
    const loaders: ((again: number) => ImageId | null)[] = []
    const local = localPath(u)
    if (/^(https?:|data:image\/)/i.test(u)) {
      loaders.push(() => Images.Load(u, { maxSize: 2048 }))
    } else if (local) {
      let dir = ""
      try {
        dir = Composer.Directory() || ""
      } catch {
        dir = ""
      }
      if (dir && local.startsWith(dir.replace(/\/$/, "") + "/")) loaders.push(() => Images.LoadWorkspace(local, { maxSize: 2048 }))
      loaders.push((again) => Images.Load(serverFileRoute(local) + (again ? `&again=${again}` : ""), { maxSize: 2048 }))
    } else if (u.startsWith("/api/")) {
      loaders.push(() => Images.Load(u, { maxSize: 2048 }))
    }
    const entry: ImageEntry = { loaders, index: -1, id: null, retries: 0, asked: 0 }
    advance(entry)
    return entry
  }

  function advance(entry: ImageEntry): void {
    const asked = (entry.asked = Date.now())
    task.delay(IMAGE_PATIENCE * 2 ** entry.retries, () => {
      if (entry.asked !== asked || !entry.id || entry.retries >= IMAGE_RETRIES || stateOf(entry.id)?.status !== "loading") return
      entry.retries++
      reload(entry)
      changed.Fire()
    })
    while (entry.index + 1 < entry.loaders.length) {
      entry.index++
      try {
        entry.id = entry.loaders[entry.index](entry.retries) || null
      } catch {
        entry.id = null
      }
      if (entry.id) return
    }
  }

  function reload(entry: ImageEntry): void {
    entry.index = -1
    entry.id = null
    advance(entry)
  }

  function stateOf(id: ImageId): ImageState | null {
    try {
      return Images.State(id)
    } catch {
      return null
    }
  }

  function imageRef(url: string): ImageRef {
    let entry = images.get(url)
    if (!entry) {
      entry = loadImage(url)
      images.set(url, entry)
    }
    for (;;) {
      if (!entry.id) return { id: null, state: null }
      const st = stateOf(entry.id)
      // The app lets go of images that haven't been on screen for a few seconds, and then doesn't know their id
      if ((!st || st.error === "no such image") && Date.now() - entry.asked > 500) {
        reload(entry)
        continue
      }
      // A workspace read that fails falls back to the server's file route.
      if (st && st.status === "failed" && entry.index + 1 < entry.loaders.length) {
        advance(entry)
        continue
      }
      return { id: entry.id, state: st }
    }
  }

  const Workspace = ctx.GetService("Workspace")
  const Servers = ctx.GetService("Servers")
  const Server = ctx.GetService("Server")

  function sessionFolder(): string {
    try {
      return Composer.Directory() || ""
    } catch {
      return ""
    }
  }

  /** The file a widget names, with `~` filled in from the session's folder. */
  function filePath(url: string): string | undefined {
    const u = url.trim()
    const home = u.startsWith("~/") ? /^\/(?:Users|home)\/[^/]+/.exec(sessionFolder())?.[0] : undefined
    return localPath(home ? home + u.slice(1) : u)
  }

  const inSessionFolder = (path: string): boolean => {
    const dir = sessionFolder()
    return Boolean(dir) && Workspace.Relative(path, dir) !== null
  }

  /** Opens a file outside the session's folder, which the app itself won't: in its own app on this
   *  Mac, or in a browser tab from the server it is on. */
  async function openOutside(path: string): Promise<void> {
    let why = "The file is on another machine."
    if (!web && (Servers.Endpoint()?.sameMachine ?? true)) {
      const res = await Http.FetchAsync({ url: `${LOCAL_PROXY}/_inline-ui/open-file?path=${encodeURIComponent(path)}`, method: "POST", timeout: 12 })
      if (res.ok) return
      why = res.status === 404 && /not found/i.test(res.text ?? "") ? "The file isn't there any more." : (res.text ?? "").trim() || `The proxy answered ${res.status}.`
    } else if (VIDEO.test(path) || AUDIO.test(path)) {
      const from = await mediaAccess()
      if (from) {
        const url = AUDIO.test(path) ? audioUrl(from, path) : videoUrl(from, path)
        const there = await Http.FetchAsync({ url, headers: { range: "bytes=0-0" }, timeout: 12 })
        if (there.ok) return System.OpenExternal(url)
        why = there.status === 404 ? "The file isn't there any more." : `The server answered ${there.status}.`
      }
    }
    Toast.Show({ title: "Couldn't open the file", description: `${why}\n${path}`, variant: "error" })
  }

  function open(href: string): void {
    const u = href.trim()
    if (/^(https?:|mailto:)/i.test(u)) {
      System.OpenExternal(u)
      return
    }
    const path = filePath(u)
    // The app says it opened a file outside the session's folder, and then shows nothing
    // Web's app plays no audio at all, so a clip gets a tab, which does
    if (path && (!inSessionFolder(path) || (web && AUDIO.test(path)))) {
      void openOutside(path).catch((err: unknown) => Toast.Show({ title: "Couldn't open the file", description: String(err), variant: "error" }))
      return
    }
    try {
      if (Links.Open({ href: path || u })) return
    } catch {
      // Fall through to the OS
    }
    try {
      if (System.OpenPath(path || u)) return
    } catch {
      // Fall through to the toast
    }
    Toast.Show({ title: "Couldn't open the link", description: u, variant: "error" })
  }

  // ── Videos and audio in cards ──
  const AUDIO = /\.(mp3|mp2|wav|wave|aiff?|aifc|caf|m4[abr]|aac|adts|flac|og[ga]|opus|amr|au|snd|ac3)$/i
  const VIDEO = /\.(mp4|m4v|mov|webm)$/i
  let mediaFrom: ProxyAccess | null = null
  let mediaAsk: Promise<ProxyAccess | null> | null = null
  let mediaAt = 0

  /** The session's server, with a token for it: a player takes only an address. Asked again well
   *  before the token's day is over. */
  function mediaAccess(): Promise<ProxyAccess | null> {
    if (mediaAsk && Date.now() - mediaAt < 12 * 3600_000) return mediaAsk
    mediaAt = Date.now()
    mediaAsk = (async () => {
      const url = Servers.Endpoint()?.url.replace(/\/+$/, "")
      const res = url ? await Server.RequestAsync<{ token?: string }>("GET", "/_inline-ui/preview-token").catch(() => null) : null
      const token = res?.ok ? res.json?.token : undefined
      // Connected to OpenCode without the proxy: this Mac's own one has the same files
      return url && token ? { url, token } : web ? null : { url: LOCAL_PROXY, token: null }
    })().catch(() => null).then((from) => {
      mediaFrom = from
      if (!from) mediaAsk = null
      return from
    })
    return mediaAsk
  }

  function videoUrl(from: ProxyAccess, path: string): string {
    const name = encodeURIComponent(path.slice(path.lastIndexOf("/") + 1))
    return `${from.url}/_inline-ui/media/${name}?path=${encodeURIComponent(path)}${from.token ? `&t=${from.token}` : ""}`
  }

  /** The address each file plays from, kept so a new token doesn't restart a player. */
  const videoUrls = new Map<string, string>()

  function audioUrl(from: ProxyAccess, path: string): string {
    const format = /\.(mp3|m4a|m4b|aac|wav|flac)$/i.test(path) ? "" : "&format=wav"
    return `${from.url}/_inline-ui/audio/stream?path=${encodeURIComponent(path)}${format}${from.token ? `&t=${from.token}` : ""}`
  }

  function videoSource(url: string, st: BlockState): string | null {
    if (/^https?:/i.test(url.trim())) return url.trim()
    const path = filePath(url)
    if (!path || !VIDEO.test(path)) return null
    const known = videoUrls.get(path)
    if (known) return known
    if (mediaFrom) {
      const src = videoUrl(mediaFrom, path)
      videoUrls.set(path, src)
      trimMap(videoUrls, 60)
      return src
    }
    if (mediaAt && !mediaAsk) return null
    void mediaAccess().then(() => host.bump(st))
    return ""
  }

  const videoFailed = (src: string): boolean => {
    try {
      return Images.VideoFailed(src)
    } catch {
      return false
    }
  }

  let previews: FilePreviews | null = null
  /** The blocks that show an audio player, which draws itself again as it plays. */
  const audioBlocks = new Set<BlockState>()

  function audioPlayer(view: View, url: string, st: BlockState): UiNode | null {
    const path = filePath(url)
    if (web || !path || !previews?.previewable(path)) return null
    audioBlocks.add(st)
    return previews.renderBare(view, { path, directory: sessionFolder() })
  }

  interface EmbedEntry {
    id: string | null
    status: EmbedView["status"]
    error: string
    used: number
    readonly readers: Set<BlockState>
  }
  const embeds = new Map<string, EmbedEntry>()

  function embedFor(url: string, height: number, st: BlockState): EmbedView {
    let e = embeds.get(url)
    if (!e) {
      const entry: EmbedEntry = { id: null, status: "creating", error: "", used: Date.now(), readers: new Set() }
      e = entry
      embeds.set(url, entry)
      let ok = false
      try {
        ok = Boolean(Embeds && Embeds.Available())
      } catch {
        ok = false
      }
      if (!ok || !Embeds) {
        entry.status = "unavailable"
      } else {
        const svc = Embeds
        task.spawn(async () => {
          try {
            entry.id = await svc.CreateAsync({ url, height, backgroundColor: "surface-1" })
            entry.status = "loading"
            watchEmbed(entry, 0)
          } catch (err) {
            entry.status = "error"
            entry.error = String(err instanceof Error ? err.message : err)
          }
          entry.readers.forEach((r) => host.bump(r))
        })
      }
      // Too many web views: close the one drawn least recently.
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
        if (old && old.id && Embeds) {
          try {
            Embeds.Close(old.id)
          } catch {
            // Already gone
          }
        }
        embeds.delete(oldest)
      }
    }
    e.used = Date.now()
    e.readers.add(st)
    return { id: e.id, status: e.status, error: e.error }
  }

  function hasEmbed(st: BlockState): boolean {
    for (const e of embeds.values()) if (e.readers.has(st)) return true
    return false
  }

  /** Follows a new web view until it loads or fails, redrawing its widgets as the state changes. */
  function watchEmbed(entry: EmbedEntry, tries: number): void {
    if (!entry.id || !Embeds) return
    let state: EmbedState | null = null
    try {
      state = Embeds.State(entry.id)
    } catch {
      state = null
    }
    const before = entry.status
    if (state && state.status === "ready" && !state.loading) entry.status = "ready"
    else if (state && (state.status === "error" || state.status === "unavailable" || state.status === "closed")) {
      entry.status = state.status === "closed" ? "error" : state.status
      entry.error = state.error || state.status
    }
    if (entry.status !== before) entry.readers.forEach((r) => host.bump(r))
    if (entry.status === "loading" && tries < 60) task.delay(0.5, () => watchEmbed(entry, tries + 1))
  }

  function openSide(url: string): void {
    const fallback = (): void => open(url)
    if (!Browser) return fallback()
    let ok = false
    try {
      ok = Browser.Available()
    } catch {
      ok = false
    }
    if (!ok) return fallback()
    const svc = Browser
    task.spawn(async () => {
      try {
        const tab = await svc.OpenAsync({ url })
        if (!tab) fallback()
      } catch {
        fallback()
      }
    })
  }

  const live = createLiveStore(proxyFetcher(Http), (st) => {
    st.v++
    changed.Fire()
  })

  // What was answered where, so a reply stays settled after a reload and on every other device
  const Sessions = ctx.GetService("Sessions")
  const answers = createAnswers({
    Server: ctx.GetService("Server"),
    cache: Store.Value<Record<string, string>>("answerCache", {}),
    unsent: Store.Value<Record<string, string>>("answers", {}),
    changed: () => changed.Fire(),
  })

  function makeHost(send: (label: string, payload: unknown) => void): Host {
    return {
      send,
      answer: (key) => answers.get(key),
      setAnswer: (key, value) => answers.set(key, value),
      reply(key, value, label, payload, refused) {
        const session = Sessions.Routed()?.id
        void answers.claim(key, value).then((mine) => {
          if (!mine) {
            refused()
            Toast.Show({ title: "Already answered on another device", description: "Your reply wasn't sent.", icon: "speech-bubble" })
          } else if (Sessions.Routed()?.id !== session) {
            // The composer is another session's by now
            answers.set(key, undefined)
            refused()
            Toast.Show({ title: "Reply not sent", description: "You switched sessions before it went out.", variant: "error" })
          } else send(label, payload)
        })
      },
      async menu(anchorKey, label, items) {
        return Menu.OpenAsync({ anchorKey, label, items, align: "end", minWidth: 210 })
      },
      bump(st) {
        st.v++
        changed.Fire()
      },
      editor(key, initial) {
        let ed = editors.get(key)
        if (ed) return ed
        ed = spare.shift()
        if (ed) {
          if (initial) ed.SetText(initial)
        } else {
          try {
            ed = ctx.CreateEditor(initial)
          } catch (err) {
            console.warn("[inline-ui] no text field available", String(err))
            return null
          }
        }
        editors.set(key, ed)
        const block = key.split("|")[0]
        const list = blockEditors.get(block)
        if (list) list.push(ed)
        else blockEditors.set(block, [ed])
        return ed
      },
      copy(text) {
        System.CopyText(text)
        Toast.Show({ title: "Copied", duration: 1.5, variant: "success" })
      },
      open,
      image: imageRef,
      video(url, st) {
        const src = videoSource(url, st)
        if (!src) return src
        st.videos.push(src)
        return videoFailed(src) ? null : src
      },
      audio: audioPlayer,
      diff(patch) {
        const k = hashText(patch)
        if (diffs.has(k)) return diffs.get(k) || null
        let doc: DiffDocument | null = null
        try {
          doc = Diff.FromPatch(patch)
        } catch {
          doc = null
        }
        diffs.set(k, doc)
        trimMap(diffs, MAX_DIFFS)
        return doc
      },
      live: (req, st) => live.read(req, st),
      reloadLive: (req) => live.reload(req),
      embed: embedFor,
      openSide,
    }
  }

  const host = makeHost(sendReply)
  const demoHost = makeHost((label, payload) => {
    Toast.Show({ title: "Demo reply (not sent)", description: callbackMessage(label, payload), icon: "speech-bubble" })
  })

  /** A field draws its text, caret and focus only when its block renders again, so a block's version
   *  follows its editors' versions (reading them in the render also asks for that render). */
  function editorVersion(blockKey: string): string {
    const list = blockEditors.get(blockKey)
    if (!list) return ""
    return list.map((ed) => {
      try {
        return ed.Version()
      } catch {
        return 0
      }
    }).join(".")
  }

  /** Which images a block drew last time and their load state, so it rebuilds as they land. The state alone isn't
   *  enough: another tab's image landing would look like the first tab's, long loaded. */
  function imageVersion(st: BlockState): string {
    if (!st.images.length && !st.videos.length) return ""
    return st.images.map((src) => {
      const ref = imageRef(src)
      return `${ref.id ?? ""}${ref.state ? ref.state.status : "-"}`
    }).concat(st.videos.map((src) => (videoFailed(src) ? "x" : "v"))).join()
  }

  ctx.AddCodeBlock({
    id: "widgets",
    languages: LANGUAGES,
    render(view, props) {
      const code = props.code || ""
      if (!looksLikeJson(code)) return ui.genUi({ source: code, streaming: props.streaming })
      // Read so the window redraws this block after an interaction; each block's own version decides.
      changed.Version()
      const hash = hashText(code)
      const key = `${props.sessionId || "-"}:${hash}`
      let p = parse(code)
      if (p.kind !== "ok" && props.streaming) {
        const shape = scanPartial(code)
        if (!shape) return ui.shimmer("Building widget…", { size: 12.5, color: "text-weak" })
        const st = state(key)
        return view.Memo("ocui-stream", `${hash}:${st.v}:${answers.version(key)}`, () => {
          try {
            return renderStreaming({ view, host, st, key, narrow: isNarrow() }, shape)
          } catch (err) {
            return errorRow("ui", err)
          }
        })
      }
      if (p.kind === "outline") return ui.genUi({ source: code, streaming: props.streaming })
      if (p.kind !== "ok") return errorRow("Widget", "Incomplete or invalid widget JSON")
      const payload = p.payload
      const st = state(key)
      const narrow = isNarrow()
      const version = `${hash}:${narrow ? 1 : 0}:${answers.version(key)}:${st.v}:${view.dark ? 1 : 0}:${themeV}:${imageVersion(st)}:${editorVersion(key)}`
      const draw = (): UiNode => {
        st.images = []
        st.videos = []
        const env: Env = { view, host, st, key, narrow }
        try {
          return renderPayload(env, payload)
        } catch (err) {
          return errorRow("ui", err)
        }
      }
      // Desktop stops drawing a web view (a PDF) inside a memo as soon as the memo is reused
      const node = hasEmbed(st) ? draw() : view.Memo("ocui", version, draw)
      // Fields the build just made: read their versions too, so focus and typing redraw the block.
      editorVersion(key)
      return node
    },
  })

  ctx.AddDialog({
    id: "gallery",
    title: "Inline UI widget gallery",
    size: "x-large",
    render(view) {
      changed.Version()
      const st = state("demo:gallery")
      const node = view.Memo("gallery", `${st.v}:${answers.version("demo:gallery")}:${view.dark ? 1 : 0}:${themeV}:${imageVersion(st)}:${editorVersion("demo:gallery")}`, () => {
        st.images = []
          st.videos = []
        const env: Env = { view, host: demoHost, st, key: "demo:gallery", narrow: isNarrow() }
        let body: UiNode
        try {
          body = renderPayload(env, DEMO_PAYLOAD)
        } catch (err) {
          body = errorRow("gallery", err)
        }
        return ui.col({ w: "full", h: "full", gap: 0 }, [
          ui.dialogHeader({ title: "Inline UI widget gallery", description: "Every ```ui widget, drawn with native nodes. Replies here show as toasts instead of sending." }),
          ui.col({ w: "full", grow: 1, shrink: true, minH: 0, scrollY: true, px: 16, pb: 16, gap: 12 }, [body]),
        ])
      })
      editorVersion("demo:gallery")
      return node
    },
  })

  // Previews in the file panel for 3D models and the formats Preview.app opens that the app can't show.
  let Audio: AudioService | null = null
  try {
    Audio = ctx.GetService("Audio")
  } catch {
    Audio = null
  }
  const fileServices: FileServices = {
    Http, Images, Theme, Workspace, Embeds, open, Audio, tint, proxy: webProxy(ctx),
    async serverText(path) {
      const res = await Server.RequestAsync("GET", serverFileRoute(path))
      if (!res.ok || typeof res.text !== "string") throw new Error(res.status === 404 ? "File not found" : `The file couldn't be read (${res.status}).`)
      return res.text
    },
  }
  const filePreviews = createFilePreviews(ctx, fileServices)
  previews = filePreviews
  filePreviews.onChange(() => {
    if (!audioBlocks.size) return
    for (const st of audioBlocks) st.v++
    changed.Fire()
  })
  // Web keeps the app's rows: its phone layout places them itself
  if (web) registerFileViewers(ctx, filePreviews)
  else {
    const panel = registerPanelViewers(ctx, { ...fileServices, System, Menu, Layout, openUrl: open }, filePreviews)
    const apply = (): void => panel.setText(panelTextPref.Get())
    panelTextPref.Changed.Connect(apply)
    apply()
  }

  ctx.AddCommand({
    id: "demo",
    title: "Inline UI: Widget gallery",
    description: "Preview every ```ui widget the assistant can draw",
    keywords: "ui widget a2ui opman gallery demo chart table form",
    slash: { name: "ui-demo" },
    run() {
      Dialog.Open("gallery")
    },
  })
})
