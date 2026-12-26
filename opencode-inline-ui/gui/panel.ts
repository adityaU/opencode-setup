// The file panel with nothing above the file. The app puts two rows over every file: the file tree's button
// with the folder's name, and the file's path with its buttons. Plugins can't take them away, so each viewer
// here is drawn over them, and what they offered is in a small floating bar at the top right that opens on
// hover. The app keeps its file tree button on top of the viewer, at the top left.
//
// Office files and files without an extension stay with the app: it doesn't ask plugins about those.

import ui from "@opencode/ui"
import {
  APP_IMAGE_EXTS, baseName, errorStage, extOf, formatBytes, loadingStage, MAX_SOURCE, PREVIEW_VIEWERS, proxyUrl, readText, toolButton, watchFile,
  type FilePreviews, type FileServices,
} from "./files"

/** The rows' heights: a viewer starts this far below the tabs. An open file tree has the first row to itself. */
const FOLDER_ROW = 48
const PATH_ROW = 44
/** An open file tree takes more than this from the side panel's width. */
const TREE_MIN = 100
/** How long the bar stays once the pointer has left it. */
const LINGER = 0.35
/** How old the text of an unwatched file may be when it is drawn, in milliseconds. */
const RECHECK = 3000
const MAX_PDFS = 4
const MAX_TEXTS = 12
/** Rows of a table shown at most. */
const MAX_ROWS = 500

const TEXT_EXTS = [
  "txt", "text", "log", "json", "jsonc", "json5", "jsonl", "ndjson", "yaml", "yml", "toml", "ini", "cfg", "conf", "env", "properties", "lock",
  "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "css", "scss", "sass", "less", "vue", "svelte", "astro",
  "rs", "go", "py", "pyi", "rb", "php", "java", "kt", "kts", "scala", "swift", "m", "mm", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "fs",
  "zig", "nim", "lua", "pl", "pm", "r", "jl", "dart", "ex", "exs", "erl", "hs", "ml", "mli", "clj", "cljs", "el", "lisp", "scm", "nix",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "graphql", "gql", "proto", "tf", "hcl", "cmake", "mk", "gradle", "patch", "diff",
  "xml", "plist", "tex", "bib", "rst", "adoc", "org", "ino", "scad", "wgsl", "glsl", "metal", "vert", "frag", "csv", "tsv", "html", "htm", "svg",
]
const MARKDOWN_EXTS = ["md", "markdown", "mdx"]
/** Text that also has a picture of itself, shown when asked. */
const RENDERED_EXTS = ["csv", "tsv", "html", "htm", "svg"]

export interface PanelServices extends FileServices {
  readonly System: SystemService
  readonly Menu: MenuService
  readonly Layout: LayoutService
  readonly openUrl: (url: string) => void
}

interface TextFile {
  text: string | null
  error: string
  svg: ImageId | null
  /** The web view showing it as a page. */
  page: { id: string | null; error: string } | null
  watch: WatchHandle | null
  /** When its text was last asked for. */
  asked: number
  used: number
}

interface PdfFile {
  readonly path: string
  readonly directory: string
  id: string | null
  error: string
  size: number
  page: number
  pages: number
  scale: number
  fit: boolean
  /** The app's own PDF viewer shows instead, for printing, drawing and forms. A view of its own, so
   *  the plain page keeps its place. */
  tools: boolean
  toolsId: string | null
  watch: WatchHandle | null
  used: number
}

/** What a viewer hands the bar. */
interface BarParts {
  readonly facts: string
  readonly groups: UiNode[][]
  /** What Copy takes; the path when the file has no text. */
  readonly copy: string | null
}

export function registerPanelViewers(ctx: WindowContext, svc: PanelServices, previews: FilePreviews): { setText(on: boolean): void } {
  const changed = ctx.CreateSignal()
  const redraw = (): void => changed.Fire()

  // ── The bar ──

  const bar = { open: false, inside: false, menu: false, leave: 0 }
  const pageField = ctx.CreateEditor("")
  function setOpen(open: boolean): void {
    if (bar.open === open) return
    bar.open = open
    redraw()
  }
  function closeSoon(): void {
    const n = ++bar.leave
    task.delay(LINGER, () => {
      if (n === bar.leave && !bar.inside && !bar.menu && !pageField.Focused()) setOpen(false)
    })
  }
  pageField.FocusChanged.Connect((focused) => {
    if (!focused) closeSoon()
  })

  const sep = (): UiNode => ui.box({ w: 1, h: 16, fill: "border-base", mx: 3 })
  const icon = (name: IconName, label: string, onPress: UiHandler, more?: Partial<UiIconButtonProps>): UiNode =>
    ui.iconButton({ icon: name, label, help: label, size: "small", variant: "ghost-muted", onPress, ...more })

  async function fileMenu(path: string): Promise<void> {
    bar.menu = true
    try {
      const picked = await svc.Menu.OpenAsync({
        anchorKey: "file-bar-more", label: "File actions", align: "end", minWidth: 170,
        items: [{ id: "path", title: "Copy path" }, { id: "reveal", title: "Show in Finder" }],
      })
      if (picked === "path") svc.System.CopyText(path)
      if (picked === "reveal") svc.System.Reveal(path)
    } finally {
      bar.menu = false
      closeSoon()
    }
  }

  function absolute(props: FileViewerProps): string {
    return props.path.startsWith("/") ? props.path : `${props.directory.replace(/\/+$/, "")}/${props.path}`
  }

  function barNode(view: View, props: FileViewerProps, parts: BarParts): UiNode {
    const path = absolute(props)
    const shown = svc.Workspace.Relative(props.path, props.directory) ?? props.path
    const name = baseName(shown)
    const folder = shown.slice(0, shown.length - name.length)
    const hover = view.Handler((ev) => {
      bar.inside = ev.entered === true
      if (bar.inside) setOpen(true)
      else closeSoon()
    })
    const items = !bar.open
      ? [icon("outline-dots", "File tools", view.Handler(() => setOpen(true)), { expanded: false })]
      : [
          ui.row({ px: 6, shrink: true, minW: 0 }, [
            folder ? ui.text(folder, { size: 12, color: "text-weak", truncate: true, maxW: 160 }) : null,
            ui.text(name, { size: 12, color: "text-strong", truncate: true, maxW: 260 }),
          ]),
          parts.facts ? ui.text(parts.facts, { size: 12, color: "text-weak", noWrap: true, mr: 3 }) : null,
          ...parts.groups.filter((g) => g.length).map((g) => ui.row({ gap: 3, align: "center" }, [sep(), ...g])),
          ui.row({ gap: 3, align: "center" }, [
            sep(),
            icon("copy", parts.copy === null ? "Copy path" : "Copy contents", view.Handler(() => svc.System.CopyText(parts.copy ?? path))),
            icon("arrow-up-right", "Open in the default app", view.Handler(() => void svc.System.OpenPath(path))),
            icon("outline-dots", "File actions", view.Handler(() => void fileMenu(path)), { key: "file-bar-more", menuTrigger: true }),
          ]),
        ]
    return ui.row({ pin: { top: 8, right: 12, left: 52 }, justify: "end" }, [
      ui.row({
        key: "file-bar", role: "group", label: "File tools", px: 4, py: 4, gap: 3, radius: 9, align: "center", justify: "end", wrap: true,
        shrink: true, minW: 0, fill: "surface-1", border: "border-strong", shadow: "floating", onHover: hover,
      }, items),
    ])
  }

  /** A viewer over the app's rows, with the bar on top.
   *
   *  Nothing tells a plugin whether the file tree is open, which moves the first row off the viewer. But
   *  an open tree makes the viewer narrower than the side panel, so two boxes that fit on one line only
   *  without the tree wrap with it, and push the file down (or the button's backing out of sight). */
  function frame(view: View, props: FileViewerProps, body: UiNode, parts: BarParts): UiNode {
    const wide = Math.max(200, svc.Layout.SideWidth() - TREE_MIN)
    return ui.box({ w: "full", h: "full" }, [
      ui.col({ pin: { top: -(FOLDER_ROW * 2 + PATH_ROW), left: 0, right: 0, bottom: 0 } }, [
        ui.row({ w: "full", wrap: true, shrink: false }, [
          ui.box({ w: wide, h: FOLDER_ROW, shrink: false }),
          ui.box({ w: 20, h: FOLDER_ROW, shrink: false }),
        ]),
        // A press on the file mustn't reach the app's buttons underneath
        ui.box({ w: "full", grow: 1, minH: 0, fill: "bg-base", clip: true, role: "none", onPress: view.Handler(() => undefined), cursor: "default" }, [
          body,
          // The app's file tree button sits here while the tree is shut; a page may be any colour behind it
          ui.box({ pin: { top: 0, left: 0 }, w: "full", h: 48, clip: true }, [
            ui.row({ w: "full", wrap: true }, [
              ui.box({ w: 20, h: 48, shrink: false }),
              ui.box({ w: wide, h: 48, shrink: false }, [
                ui.box({ pin: { top: 8, left: -12 }, w: 36, h: 32, radius: 9, fill: "surface-1", border: "border-strong" }),
              ]),
            ]),
          ]),
          barNode(view, props, parts),
        ]),
      ]),
    ])
  }

  // ── Text ──

  const texts = new Map<string, TextFile>()
  /** Files whose other form shows: Markdown's source, or a table, page or picture of the rest. */
  const flipped = new Set<string>()

  function dropRendered(t: TextFile): void {
    if (t.svg) svc.Images.Release(t.svg)
    if (t.page?.id) svc.Embeds?.Close(t.page.id)
    t.svg = null
    t.page = null
  }

  /** An HTML file as a page of its own: what it links to beside it isn't loaded. */
  function htmlPage(t: TextFile, html: string): UiNode {
    if (!t.page) {
      const page: { id: string | null; error: string } = { id: null, error: "" }
      t.page = page
      task.spawn(async () => {
        try {
          if (!svc.Embeds?.Available()) throw new Error("This build has no embedded web view.")
          const id = await svc.Embeds.CreateAsync({ html, backgroundColor: "#ffffff" })
          if (t.page === page) page.id = id
          else svc.Embeds.Close(id)
        } catch (err) {
          page.error = String(err instanceof Error ? err.message : err)
        }
        redraw()
      })
    }
    const page = t.page
    return page.error
      ? errorStage(page.error, () => {
          t.page = null
          redraw()
        })
      : page.id
        ? ui.box({ w: "full", h: "full", fill: "#ffffff" }, [ui.embed({ key: page.id, embed: page.id, w: "full", h: "full", label: "Page" })])
        : loadingStage("Opening page…")
  }

  function loadText(t: TextFile, path: string, directory: string): void {
    t.asked = Date.now()
    void readText(svc, path, directory).then(
      (text) => {
        if (t.text === text && !t.error) return
        t.text = text
        t.error = ""
        dropRendered(t)
        redraw()
      },
      (err: unknown) => {
        t.error = String(err instanceof Error ? err.message : err)
        redraw()
      },
    )
  }
  function textFor(props: FileViewerProps): TextFile {
    const key = `${props.directory}|${props.path}`
    let t = texts.get(key)
    if (!t) {
      const made: TextFile = { text: null, error: "", svg: null, page: null, watch: null, asked: Date.now(), used: 0 }
      t = made
      texts.set(key, made)
      const load = (): void => loadText(made, props.path, props.directory)
      task.defer(() => {
        load()
        if (texts.get(key) === made) made.watch = watchFile(svc, props.path, props.directory, load)
      })
      if (texts.size > MAX_TEXTS) {
        const oldest = [...texts].filter(([k]) => k !== key).sort((a, b) => a[1].used - b[1].used)[0]
        if (oldest) {
          dropRendered(oldest[1])
          oldest[1].watch?.Close()
          texts.delete(oldest[0])
        }
      }
    }
    t.used = Date.now()
    // Nothing watches a file on another machine: look again when it is drawn
    if (!t.watch && t.used - t.asked > RECHECK) {
      const known = t
      known.asked = t.used
      task.defer(() => loadText(known, props.path, props.directory))
    }
    return t
  }

  /** The cells of a CSV or TSV file, quotes and all. */
  function cells(text: string, by: string): string[][] {
    const rows: string[][] = [[]]
    let cell = ""
    let quoted = false
    for (let i = 0; i < text.length && rows.length <= MAX_ROWS + 1; i++) {
      const c = text[i]
      if (quoted) {
        if (c !== '"') cell += c
        else if (text[i + 1] === '"') cell += text[++i]
        else quoted = false
      } else if (c === '"' && !cell) quoted = true
      else if (c === by || c === "\n") {
        rows[rows.length - 1].push(cell.replace(/\r$/, ""))
        cell = ""
        if (c === "\n") rows.push([])
      } else cell += c
    }
    if (cell) rows[rows.length - 1].push(cell)
    return rows.filter((r) => r.some(Boolean))
  }

  function scrolling(children: UiNode[], px = 0): UiNode {
    return ui.col({ w: "full", h: "full", scrollY: true, px, pt: 48, pb: 24 }, children)
  }

  function rendered(ext: string, t: TextFile, text: string): UiNode {
    if (ext === "svg") {
      if (!t.svg) t.svg = svc.Images.FromSvg(text)
      return ui.col({ w: "full", h: "full", pad: 48, center: true }, [
        t.svg ? ui.image({ image: t.svg, w: "full", h: "full", fit: "contain" }) : ui.text("This picture couldn't be drawn.", { color: "text-weak" }),
      ])
    }
    const [head = [], ...rows] = cells(text, ext === "tsv" ? "\t" : ",")
    return scrolling([
      ui.table({
        columns: head.map((title, i) => ({ key: String(i), title: title || `Column ${i + 1}` })),
        rows: rows.slice(0, MAX_ROWS).map((r) => Object.fromEntries(head.map((_, i) => [String(i), r[i] ?? ""]))),
        compact: true, striped: true,
      }),
      rows.length > MAX_ROWS ? ui.text(`The first ${MAX_ROWS} rows. The rest is in the source.`, { size: 12, color: "text-weak", pt: 8 }) : null,
    ].filter((n): n is UiNode => n !== null), 16)
  }

  function textView(view: View, props: FileViewerProps): UiNode {
    const t = textFor(props)
    const ext = extOf(props.path)
    const markdown = MARKDOWN_EXTS.includes(ext)
    const key = `${props.directory}|${props.path}`
    const flip = flipped.has(key)
    const canRender = markdown || RENDERED_EXTS.includes(ext)
    const show = markdown !== flip
    const page = show && (ext === "html" || ext === "htm")
    const version = `${changed.Version()}:${svc.Layout.SideWidth()}:${view.dark ? 1 : 0}`
    const draw = (): UiNode => {
      let body: UiNode
      if (t.error) body = errorStage(t.error, view.Handler(() => loadText(t, props.path, props.directory)))
      else if (t.text === null) body = loadingStage("Opening…")
      else if (page) body = htmlPage(t, t.text)
      else if (show && markdown) body = scrolling([ui.markdown({ source: t.text, selectable: true, onLink: view.Handler((ev) => {
        if (ev.href) svc.openUrl(ev.href)
      }) })], 24)
      else if (show) body = rendered(ext, t, t.text)
      else {
        const long = t.text.length > MAX_SOURCE
        body = scrolling([
          ui.code({ content: long ? t.text.slice(0, MAX_SOURCE) : t.text, language: ext, lineNumbers: true, wrap: true, w: "full" }),
          ...(long ? [ui.text(`The first ${formatBytes(MAX_SOURCE)} of this file. Open it in another app to see all of it.`, { size: 12, color: "text-weak", px: 16, pt: 8 })] : []),
        ])
      }
      return frame(view, props, body, {
        facts: t.text === null ? "" : formatBytes(t.text.length),
        copy: t.text,
        groups: !canRender ? [] : [[icon(show ? "code" : "eye", show ? "Show source" : "Show preview", view.Handler(() => {
          if (!flipped.delete(key)) flipped.add(key)
          redraw()
        }))]],
      })
    }
    // Desktop stops drawing a web view inside a memo as soon as the memo is reused
    return page ? draw() : view.Memo(`panel-text:${key}`, version, draw) ?? loadingStage("Opening…")
  }

  // ── PDF ──

  const pdfs = new Map<string, PdfFile>()

  function colors(): Record<string, string> {
    const hex = (c: Color): string => svc.Theme.Resolve(c)
    return {
      bg: hex("bg-base"), surface: hex("surface-1"), text: hex("text-strong"), muted: hex("text-weak"), border: hex("border-strong"),
      accent: hex("accent"), light: svc.Theme.IsDark() ? "0" : "1",
    }
  }
  /** The page reads its colours, and where to start, from its address. */
  function pageHash(page = 1): string {
    return Object.entries({ ...colors(), page: String(page) }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
  }
  function query(p: PdfFile): string {
    return `path=${encodeURIComponent(p.path)}&dir=${encodeURIComponent(p.directory)}`
  }
  /** Runs one of the page's own functions (`src/pdf/view.ts`). */
  function tell(p: PdfFile, call: string): void {
    if (p.id) svc.Embeds?.EvalAsync(p.id, `window.ocPdf && ocPdf.${call}; 0`).catch((err: unknown) => console.warn("[inline-ui] PDF page", String(err)))
  }

  async function openPdf(p: PdfFile): Promise<void> {
    p.error = ""
    redraw()
    try {
      const Embeds = svc.Embeds
      if (!Embeds?.Available()) throw new Error("This build has no embedded web view.")
      const head = await svc.Http.FetchAsync({ url: await proxyUrl("/_inline-ui/preview", query(p)), method: "HEAD", timeout: 60 })
      if (head.status === 0) throw new Error("The local web proxy isn't answering. Start it with: opencode-web start")
      if (!head.ok) throw new Error(head.status === 404 ? "File not found" : `The proxy answered ${head.status}.`)
      p.size = Number(head.headers["content-length"]) || 0
      p.id = await Embeds.CreateAsync({ url: `${await proxyUrl("/_inline-ui/pdf/view", query(p))}#${pageHash()}`, backgroundColor: "bg-base" })
    } catch (err) {
      p.error = String(err instanceof Error ? err.message : err)
    }
    redraw()
  }

  function pdfFor(props: FileViewerProps): PdfFile {
    const key = `${props.directory}|${props.path}`
    let p = pdfs.get(key)
    if (!p) {
      const made: PdfFile = { path: props.path, directory: props.directory, id: null, error: "", size: 0, page: 1, pages: 0, scale: 100, fit: true, tools: false, toolsId: null, watch: null, used: 0 }
      p = made
      pdfs.set(key, made)
      task.defer(() => {
        void openPdf(made)
        if (pdfs.get(key) === made) made.watch = watchFile(svc, props.path, props.directory, () => reloadPdf(made))
      })
      if (pdfs.size > MAX_PDFS) {
        const oldest = [...pdfs].filter(([k]) => k !== key).sort((a, b) => a[1].used - b[1].used)[0]
        if (oldest) {
          if (oldest[1].id) svc.Embeds?.Close(oldest[1].id)
          closeTools(oldest[1])
          oldest[1].watch?.Close()
          pdfs.delete(oldest[0])
        }
      }
    }
    p.used = Date.now()
    return p
  }

  function reloadPdf(p: PdfFile): void {
    if (!p.id) return void openPdf(p)
    void proxyUrl("/_inline-ui/pdf/view", query(p)).then((url) => {
      // A new address, or the page would only be asked to scroll
      if (p.id) svc.Embeds?.Navigate(p.id, `${url}&v=${Date.now()}#${pageHash(p.page)}`)
    })
  }

  function closeTools(p: PdfFile): void {
    if (p.toolsId) svc.Embeds?.Close(p.toolsId)
    p.toolsId = null
  }
  async function setTools(p: PdfFile, on: boolean): Promise<void> {
    p.tools = on
    closeTools(p)
    redraw()
    if (!on) return
    try {
      p.toolsId = await svc.Embeds?.CreateAsync({ url: `${await proxyUrl("/_inline-ui/preview", `${query(p)}&as=tools`)}#page=${p.page}&view=FitH&navpanes=0`, backgroundColor: "bg-base" }) ?? null
    } catch (err) {
      console.warn("[inline-ui] PDF tools", String(err))
      p.tools = false
    }
    redraw()
  }

  svc.Embeds?.Message.Connect((id, payload: unknown) => {
    const m = (payload ?? {}) as { type?: string; page?: number; pages?: number; scale?: number; fit?: boolean; url?: string }
    pdfs.forEach((p) => {
      if (p.id !== id) return
      if (m.type === "link" && m.url) svc.openUrl(m.url)
      if (m.type !== "pdf") return
      p.page = m.page ?? p.page
      p.pages = m.pages ?? p.pages
      p.scale = m.scale ?? p.scale
      p.fit = m.fit === true
      redraw()
    })
  })
  svc.Embeds?.Changed.Connect((id) => {
    pdfs.forEach((p) => {
      if (p.id !== id) return
      const at = svc.Embeds?.State(id)
      if (at?.status !== "error" && at?.status !== "unavailable") return
      // The app's browser didn't start or lost the page: let go of it, so Retry begins again
      svc.Embeds?.Close(id)
      p.id = null
      p.tools = false
      p.error = at.error || "The page didn't load."
      redraw()
    })
  })
  svc.Theme.Changed.Connect(() => {
    const now = JSON.stringify(colors())
    pdfs.forEach((p) => tell(p, `colors(${now})`))
    redraw()
  })

  let current: PdfFile | null = null
  pageField.Submitted.Connect((text) => {
    const n = Number.parseInt(text, 10)
    if (current && n >= 1) tell(current, `page(${Math.min(n, current.pages || n)})`)
    pageField.Blur()
  })

  function pdfView(view: View, props: FileViewerProps): UiNode {
    const p = pdfFor(props)
    current = p
    if (!pageField.Focused() && pageField.Text() !== String(p.page)) task.defer(() => {
      if (!pageField.Focused()) pageField.SetText(String(p.page))
    })
    const press = (call: string) => view.Handler(() => tell(p, call))
    // No memo: Desktop stops drawing a web view inside one as soon as the memo is reused
    changed.Version()
    pageField.Version()
    const shown = p.tools ? p.toolsId : p.id
    const body = p.error
      ? errorStage(p.error, view.Handler(() => void openPdf(p)))
      : shown
        // The app's PDF toolbar needs the room the bar would cover
        ? ui.box({ w: "full", h: "full", pt: p.tools ? 48 : 0 }, [ui.embed({ key: shown, embed: shown, w: "full", h: "full", label: baseName(p.path) })])
        : loadingStage("Opening PDF…")
    const groups: UiNode[][] = p.tools || !p.pages ? [] : [
      [
        ui.field({ editor: pageField, w: 44, h: 24, size: "small", label: "Page" }),
        ui.text(`of ${p.pages}`, { size: 12, color: "text-weak", noWrap: true }),
      ],
      [
        icon("minus", "Zoom out", press("zoomOut()")),
        toolButton(p.fit ? "Fit" : `${p.scale}%`, p.fit, press("fit()"), "Fit the page to the panel"),
        icon("plus", "Zoom in", press("zoomIn()")),
      ],
      [icon("magnifying-glass", "Find in this PDF", view.Handler(() => {
        tell(p, "find()")
      }))],
    ]
    if (p.id) groups.push([toolButton("PDF tools", p.tools, view.Handler(() => void setTools(p, !p.tools)), p.tools ? "Back to the plain page" : "Print, draw and fill in forms")])
    return frame(view, props, body, { facts: p.size ? formatBytes(p.size) : "", copy: null, groups })
  }

  // ── The previews this plugin already draws ──

  function previewView(view: View, props: FileViewerProps): UiNode {
    changed.Version()
    previews.controlsVersion(props)
    return frame(view, props, previews.renderBare(view, props), { facts: previews.facts(props), copy: null, groups: previews.controls(view, props) })
  }

  svc.Workspace.FileChanged.Connect((path) => {
    const same = (key: string): boolean => key.endsWith(`|${path}`) || key.endsWith(`/${path}`)
    texts.forEach((t, key) => {
      if (!t.watch && same(key)) loadText(t, key.slice(key.indexOf("|") + 1), key.slice(0, key.indexOf("|")))
    })
    pdfs.forEach((p, key) => {
      if (!p.watch && same(key)) reloadPdf(p)
    })
  })

  for (const [id, title, extensions] of PREVIEW_VIEWERS) ctx.AddFileViewer({ id, title, extensions, render: previewView })
  ctx.AddFileViewer({ id: "panel-image", title: "Image", extensions: APP_IMAGE_EXTS, render: previewView })
  ctx.AddFileViewer({ id: "panel-pdf", title: "PDF", extensions: ["pdf"], render: pdfView })

  let text: Contribution[] = []
  return {
    setText(on) {
      if (on === text.length > 0) return
      text.forEach((t) => t.Withdraw())
      text = !on ? [] : [
        ctx.AddFileViewer({ id: "panel-markdown", title: "Markdown", extensions: MARKDOWN_EXTS, render: textView }),
        ctx.AddFileViewer({ id: "panel-text", title: "Text", extensions: TEXT_EXTS, render: textView }),
      ]
    },
  }
}
