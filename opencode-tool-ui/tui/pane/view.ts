// What the details pane draws of a step: what it was given above what came of it, each scrolling by itself.
// `../sections.ts` says what there is to show; this draws it, and has the pane's keys.

import {
  BoxRenderable,
  CodeRenderable,
  DiffRenderable,
  ImageRenderable,
  LineNumberRenderable,
  ScrollBoxRenderable,
  TextAttributes,
  TextRenderable,
  TextTableRenderable,
  type CliRenderer,
  type KeyEvent,
  type Renderable,
  type RGBA,
  type SyntaxStyle,
  type TextChunk,
  type TreeSitterClient,
} from "@opentui/core"
import { createEffect, createMemo, createSignal, untrack } from "solid-js"
import { classifyFilePath, classifyTool, homePrefix, isSafeUrl, looksLikeFilePath, shortenPath, type ToolRecord } from "../../gui/classify.ts"
import { ansiSpansToChunks, bold, chunk, dim, parseAnsiLines, resolveHighlightFiletype, resolveImageSource, styled, type TuiPalette } from "../../../opencode-inline-ui/tui/theme.ts"
import { clearChildren, makePanel, mix } from "../../../opencode-inline-ui/tui/panel.ts"
import { categoryIcon, makeAction, makeText, renderProxyFilePreview, renderRichMarkdown, type ToolTuiEnv } from "../render.ts"
import { colorLine, rawOf, sectionsOf, type Body, type Section, type Tone } from "../sections.ts"

/** The part of the pane's height the input may take while there is output too. */
const INPUT_SHARE = 0.4
const MAX_LIST = 500
/** The second g of gg comes within this many milliseconds. */
const TWICE = 600

export interface Look {
  readonly palette: TuiPalette
  readonly themeMode: "dark" | "light"
  readonly syntaxStyle: SyntaxStyle
  readonly treeSitterClient?: TreeSitterClient
}

export interface ViewOptions {
  readonly step: () => ToolRecord | undefined
  readonly look: () => Look | undefined
  readonly width: () => number
  readonly focused: () => boolean
  /** Shows the step before or after this one. */
  readonly move: (by: number) => void
  readonly openTarget: (target: string) => void
  readonly copyText: (text: string, label?: string) => void
  /** Makes the pane fill the window, or beside the chat again. */
  readonly zoom: () => void
  readonly close: () => void
}

interface View {
  readonly wrap: boolean
  readonly split: boolean
  readonly raw: boolean
  /** Sections that show their text instead of a preview of it. */
  readonly source: ReadonlySet<string>
}

// ── One section ─────────────────────────────────────────────────────

const toneColor = (palette: TuiPalette, tone: Tone): RGBA =>
  ({ plain: palette.text, faint: palette.faint, path: palette.cyan, link: palette.info, good: palette.success, bad: palette.error, warn: palette.warning, number: palette.purple })[tone]

const logChunks = (palette: TuiPalette, text: string): TextChunk[] =>
  text.split("\n").flatMap((line, i) => [
    ...(i ? [chunk("\n")] : []),
    ...colorLine(line).map((piece) => chunk(piece.text, { fg: toneColor(palette, piece.tone), ...(piece.tone === "link" && { attributes: TextAttributes.UNDERLINE, link: piece.text }) })),
  ])

function drawCode(env: ToolTuiEnv, text: string, filetype: string | undefined, wrap: boolean): CodeRenderable {
  return new CodeRenderable(env.ctx.renderer, {
    content: text,
    filetype,
    syntaxStyle: env.syntaxStyle,
    treeSitterClient: env.treeSitterClient,
    conceal: false,
    fg: env.palette.text,
    wrapMode: wrap ? "word" : "none",
    width: "100%",
  })
}

function numbered(env: ToolTuiEnv, code: CodeRenderable, lines: { readonly first: number } | { readonly numbers: Map<number, number> }): Renderable {
  code.width = "auto"
  code.flexGrow = 1
  return new LineNumberRenderable(env.ctx.renderer, {
    target: code,
    fg: env.palette.diffLineNumber,
    paddingRight: 1,
    width: "100%",
    ...("first" in lines ? { lineNumberOffset: lines.first - 1 } : { lineNumbers: lines.numbers }),
  })
}

function drawBody(env: ToolTuiEnv, body: Body, view: View, columns: number): Renderable[] {
  const { palette } = env
  const { renderer } = env.ctx
  const opens = (label: readonly TextChunk[], target: string): Renderable => makeText(env, label, { wrapMode: "char", onClick: () => env.openTarget(target) })
  const link = (text: string, color = palette.cyan): TextChunk => chunk(text, { fg: color, attributes: TextAttributes.UNDERLINE })
  switch (body.kind) {
    case "code": {
      const code = drawCode(env, body.text, resolveHighlightFiletype(body.path, body.language ?? (body.path && classifyFilePath(body.path).language)), view.wrap)
      return [body.firstLine === undefined ? code : numbered(env, code, { first: body.firstLine })]
    }
    case "diff":
      return [
        new DiffRenderable(renderer, {
          diff: body.patch,
          view: view.split ? "split" : "unified",
          filetype: resolveHighlightFiletype(body.path, classifyFilePath(body.path).language),
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
          wrapMode: view.wrap ? "word" : "none",
          addedBg: palette.diffAddedBg,
          removedBg: palette.diffRemovedBg,
          contextBg: palette.diffContextBg,
          addedSignColor: palette.diffAddedSign,
          removedSignColor: palette.diffRemovedSign,
          lineNumberFg: palette.diffLineNumber,
          showLineNumbers: true,
          width: "100%",
        }),
      ]
    case "terminal":
      return [makeText(env, parseAnsiLines(body.raw).flatMap((line, i) => [...(i ? [chunk("\n")] : []), ...ansiSpansToChunks(palette, line)]), { wrapMode: view.wrap ? "word" : "none" })]
    case "log":
      return [makeText(env, logChunks(palette, body.text), { wrapMode: view.wrap ? "word" : "none" })]
    case "markdown":
      return [renderRichMarkdown(env, body.text)]
    case "table":
      return [
        new TextTableRenderable(renderer, {
          content: [body.headers.map((cell) => [bold(cell, palette.accent)]), ...body.rows.map((row) => row.map((cell) => logChunks(palette, cell)))],
          border: false,
          columnGap: 2,
          wrapMode: "word",
        }),
      ]
    case "fields": {
      const wide = Math.min(20, Math.max(...body.fields.map(([key]) => key.length)))
      return body.fields.map(([key, value]) => {
        const row = new BoxRenderable(renderer, { flexDirection: "row", gap: 2, width: "100%" })
        row.add(makeText(env, [chunk(key.padEnd(wide), { fg: palette.muted })], { wrapMode: "none", flexShrink: 0 }))
        const target = isSafeUrl(value) || looksLikeFilePath(value) ? value : undefined
        const plain = /^(?:-?\d+(?:\.\d+)?|true|false|null)$/.test(value) ? palette.purple : palette.text
        const text = target ? opens([link(homePrefix(value))], target) : makeText(env, [chunk(value, { fg: plain })], { wrapMode: "word" })
        text.flexShrink = 1
        row.add(text)
        return row
      })
    }
    case "matches":
      return body.files.flatMap(({ path, lines }, i) => {
        const first = lines[0]?.number
        const { dir, base } = shortenPath(path)
        const heading = path ? opens([dim(dir && `${dir}/`, palette.muted), link(base), dim(lines.length ? `  ${lines.length}` : "", palette.faint)], first ? `${path}:${first}` : path) : makeText(env, "")
        if (i) heading.marginTop = 1
        if (!lines.length) return [heading]
        const code = drawCode(env, lines.map(({ text }) => text).join("\n"), resolveHighlightFiletype(path, classifyFilePath(path).language), false)
        // Without wrapping, a row on screen is a match
        code.onMouseUp = (event) => {
          const line = lines[event.y - code.y]?.number
          if (path && line && !renderer.getSelection()?.getSelectedText()) env.openTarget(`${path}:${line}`)
        }
        return [heading, first === undefined ? code : numbered(env, code, { numbers: new Map(lines.map(({ number = 0 }, at) => [at, number])) })]
      })
    case "paths":
      return body.paths.slice(0, MAX_LIST).map((path) => {
        const at = path.replace(/\/$/, "").lastIndexOf("/") + 1
        return opens([dim(homePrefix(path.slice(0, at)), palette.muted), link(path.slice(at))], path)
      })
    case "links":
      return body.items.flatMap((item, i) => {
        const about = [item.host, item.meta].filter(Boolean).join(" · ")
        const title = makeText(env, [link(item.title || item.url, palette.info), dim(about && `  ${about}`, palette.faint)], isSafeUrl(item.url) ? { onClick: () => env.openTarget(item.url) } : undefined)
        if (i) title.marginTop = 1
        return item.snippet ? [title, makeText(env, item.snippet, { fg: palette.muted })] : [title]
      })
    case "checklist": {
      const marks = { done: ["✓", palette.success], active: ["●", palette.accent], failed: ["✕", palette.error], open: ["○", palette.faint] } as const
      return body.items.map(({ text, state }) => makeText(env, [bold(`${marks[state][0]} `, marks[state][1]), chunk(text, { fg: state === "open" || state === "done" ? palette.muted : palette.text })]))
    }
    case "image": {
      const source = resolveImageSource(body.source.replace(/^~(?=\/)/, process.env.HOME ?? "~"))
      if (!source) return [makeText(env, [dim(body.source.slice(0, 200), palette.muted)])]
      return [new ImageRenderable(renderer, { source, width: columns, height: Math.min(30, Math.max(8, Math.round(columns * 0.35))), fit: "fit", protocol: "auto" })]
    }
    case "preview":
      return [renderProxyFilePreview(env, body.path, classifyFilePath(body.path).badge, columns)]
    case "note":
      return [makeText(env, [dim(body.text, palette.muted)])]
  }
}

// ── The pane ────────────────────────────────────────────────────────

/** A part of the pane that scrolls by itself, with the sections in it as they were last drawn. */
interface Area {
  readonly frame: BoxRenderable
  /** The heading of a section that is alone here; it stays while the rest scrolls. */
  readonly head: BoxRenderable
  readonly box: ScrollBoxRenderable
  drawn: { readonly id: string; readonly key: string; readonly box: BoxRenderable }[]
  sections: readonly Section[]
}

export function createView(renderer: CliRenderer, options: ViewOptions): { readonly root: Renderable; readonly press: (key: Pick<KeyEvent, "name" | "ctrl" | "shift" | "meta">) => boolean } {
  const { step, width, focused } = options
  const [view, setView] = createSignal<View>({ wrap: true, split: false, raw: false, source: new Set() })
  const env = (): ToolTuiEnv | undefined => {
    const look = options.look()
    // Outside OpenCode this is all there is of its context, and all that drawing takes
    const ctx = { renderer, themeMode: look?.themeMode } as unknown as ToolTuiEnv["ctx"]
    return look && { ctx, ...look, expanded: new Map(), scope: "pane", openTarget: options.openTarget, copyText: options.copyText }
  }

  const root = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1, minHeight: 0, width: "100%" })
  const header = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, width: "100%", paddingX: 1, flexShrink: 0 })
  const footer = new BoxRenderable(renderer, { flexDirection: "row", width: "100%", paddingX: 1, flexShrink: 0 })
  const makeArea = (): Area => {
    const frame = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", minHeight: 0, paddingTop: 1 })
    const head = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", flexShrink: 0 })
    const box = new ScrollBoxRenderable(renderer, { width: "100%", minHeight: 0, flexGrow: 1, flexBasis: 0, scrollY: true, stickyStart: "bottom", verticalScrollbarOptions: { visible: false } })
    frame.add(head)
    frame.add(box)
    return { frame, head, box, drawn: [], sections: [] }
  }
  const given = makeArea()
  const came = makeArea()
  given.frame.flexShrink = 0
  came.frame.flexGrow = 1
  came.frame.flexBasis = 0
  for (const part of [header, given.frame, came.frame, footer]) root.add(part)

  const [active, setActive] = createSignal<Area>(came)
  const other = (): Area => (active() === came ? given : came)
  const columns = createMemo(() => Math.max(20, width() - 6))

  /** The input is as high as it needs to be, up to its share. */
  const fit = (): void => {
    const room = root.height - header.height - footer.height
    for (const { frame, sections } of [given, came]) frame.visible = sections.length > 0
    const needs = ({ drawn }: Area): number => drawn.reduce((sum, { box }, i) => sum + box.height + (i ? 1 : 0), 0)
    const top = 1 + (given.sections.length === 1 ? 1 : 0)
    const most = came.sections.length ? Math.max(5, Math.floor(room * INPUT_SHARE)) : room
    given.frame.height = Math.max(top + 1, Math.min(top + needs(given), most))
    // Only the part the keys scroll has a scrollbar, and only when there is more than fits
    for (const area of [given, came]) area.box.verticalScrollBar.visible = untrack(focused) && untrack(active) === area && needs(area) > area.box.viewport.height
  }
  root.onSizeChange = fit

  const drawHeading = (look: ToolTuiEnv, section: Section, now: View): BoxRenderable => {
    const { palette } = look
    const heading = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, width: "100%", paddingLeft: 1 })
    const source = section.source && now.source.has(section.id)
    const color = section.role === "error" ? palette.error : section.role === "input" ? palette.accent : palette.success
    heading.add(makeText(look, [bold(section.title, color), dim(section.meta ? `  ${section.meta}` : "", palette.faint)], { wrapMode: "none", truncate: true, flexShrink: 1, minWidth: 0 }))
    heading.add(new BoxRenderable(renderer, { flexGrow: 1 }))
    const counts = [...(section.additions ? [bold(`+${section.additions} `, palette.success)] : []), ...(section.deletions ? [bold(`−${section.deletions}`, palette.error)] : [])]
    if (counts.length) heading.add(makeText(look, counts, { wrapMode: "none", flexShrink: 0 }))
    const action = (label: string, run: () => void, on = false): void => {
      const button = makeAction(look, label, run, on)
      button.flexShrink = 0
      heading.add(button)
    }
    if (section.source) action("Source", () => toggleSource(section.id), source)
    if (section.body.kind === "diff") action("Split", () => setView((before) => ({ ...before, split: !before.split })), now.split)
    const { copy, open } = section
    if (open) action("Open", () => options.openTarget(open))
    if (copy) action("Copy", () => options.copyText(copy, section.title.toLowerCase()))
    return heading
  }
  const drawPanel = (look: ToolTuiEnv, section: Section, now: View): BoxRenderable => {
    const { palette } = look
    const body = (now.source.has(section.id) && section.source) || section.body
    const { raised, text, error } = palette
    // These have a gutter of their own
    const close = body.kind === "diff" || (body.kind === "code" && body.firstLine !== undefined)
    const panel = makePanel(renderer, palette, { backgroundColor: section.role === "error" ? mix(raised, error, 0.12) : mix(raised, text, 0.05), paddingX: close ? 1 : 2 })
    for (const part of drawBody(look, body, now, untrack(columns))) panel.add(part)
    if (section.live) panel.add(makeText(look, [bold("▌", palette.accent)], { wrapMode: "none" }))
    return panel
  }

  /** Draws only what changed, so that a running step keeps its place. */
  const fill = (area: Area, look: ToolTuiEnv, sections: readonly Section[], now: View, afresh: boolean): void => {
    const next = sections.map((section) => ({ section, key: JSON.stringify([section, now.wrap, now.split, now.source.has(section.id), untrack(columns)]) }))
    const same = !afresh && next.length === area.drawn.length && next.every(({ section }, i) => section.id === area.drawn[i].id)
    if (!same) for (const { box } of area.drawn) box.destroyRecursively()
    area.sections = sections
    const alone = sections.length === 1
    if (!same) clearChildren(area.head)
    area.drawn = next.map(({ section, key }, i) => {
      const before = same ? area.drawn[i] : undefined
      if (before?.key === key) return before
      const box = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", flexShrink: 0, marginTop: i ? 1 : 0, onSizeChange: fit })
      const heading = drawHeading(look, section, now)
      if (alone) clearChildren(area.head)
      ;(alone ? area.head : box).add(heading)
      box.add(drawPanel(look, section, now))
      area.box.add(box, i)
      before?.box.destroyRecursively()
      return { id: section.id, key, box }
    })
  }

  const toggleSource = (id: string): void =>
    void setView((before) => {
      const source = new Set(before.source)
      if (!source.delete(id)) source.add(id)
      return { ...before, source }
    })

  let last = ""
  let lastPalette: TuiPalette | undefined
  createEffect(() => {
    const rec = step()
    const how = view()
    columns()
    const look = env()
    if (!rec || !look) return
    if (last && rec.id !== last && (how.raw || how.source.size)) return void setView({ ...how, raw: false, source: new Set() })
    untrack(() => {
      const sections = how.raw ? [{ id: "raw", role: "output" as const, title: "Raw", body: { kind: "code" as const, text: rawOf(rec), language: "json" }, copy: rawOf(rec) }] : sectionsOf(rec)
      const moved = rec.id !== last
      const afresh = moved || look.palette !== lastPalette
      last = rec.id
      lastPalette = look.palette
      came.box.stickyScroll = sections.some(({ live }) => live)
      fill(given, look, sections.filter(({ role }) => role === "input"), how, afresh)
      fill(came, look, sections.filter(({ role }) => role !== "input"), how, afresh)
      if (moved) {
        given.box.scrollTo(0)
        came.box.scrollTo(came.box.stickyScroll ? Infinity : 0)
        setActive(came.sections.length ? came : given)
      }
      fit()
      drawHeader(look, rec)
      root.requestRender()
    })
  })

  const drawHeader = (look: ToolTuiEnv, rec: ToolRecord): void => {
    const { palette } = look
    const about = classifyTool(rec)
    const live = rec.status === "running" || rec.status === "streaming"
    const failed = rec.status === "error" || Boolean(about.exitCode)
    const color = live ? palette.accent : failed ? palette.error : palette.muted
    const state = live ? "Running" : failed ? (about.exitCode ? `Exit ${about.exitCode}` : "Failed") : ""
    clearChildren(header)
    header.add(
      makeText(look, [chunk(live ? "◌ " : `${categoryIcon(about.category)} `, { fg: color }), chunk(`${about.verb} `, { fg: palette.muted }), bold(about.title || rec.name, palette.text), dim(about.detail ? ` ${about.detail}` : "", palette.faint)], {
        wrapMode: "none",
        truncate: true,
        flexShrink: 1,
        minWidth: 0,
      }),
    )
    header.add(new BoxRenderable(renderer, { flexGrow: 1 }))
    const end = [state && bold(state, color), about.duration && dim(about.duration, palette.faint)].filter((part) => typeof part === "object")
    if (end.length) header.add(makeText(look, end.flatMap((part, i) => (i ? [chunk("  "), part] : [part])), { wrapMode: "none", flexShrink: 0 }))
    const close = makeAction(look, "✕", options.close)
    close.flexShrink = 0
    header.add(close)
  }

  createEffect(() => {
    const palette = options.look()?.palette
    clearChildren(footer)
    if (!palette || !focused()) return
    const keys = [["q", "close"], ["Tab", "input/output"], ["n p", "step"], ["y", "copy"], ["o", "open"], ["w", "wrap"], ["s", "split"], ["r", "raw"], ["f", "full"]] as const
    // As many as fit, whole
    let room = width() - 4
    const fitting = keys.filter(([key, what]) => (room -= key.length + what.length + 4) >= -3)
    footer.add(new TextRenderable(renderer, { content: styled(fitting.flatMap(([key, what]) => [bold(key, palette.muted), dim(` ${what}   `, palette.faint)])), wrapMode: "none" }))
  })

  // ── Keys, while the pane has the keyboard ─────────────────────
  const page = (part: number) => () => active().box.scrollBy(Math.max(1, Math.round(active().box.height * part)))
  const jump = (by: number) => (): void => {
    const { box, drawn } = active()
    const tops = drawn.map((section) => section.box.y - box.viewport.y + box.scrollTop)
    const to = by > 0 ? tops.find((top) => top > box.scrollTop) : tops.reverse().find((top) => top < box.scrollTop)
    if (to !== undefined) box.scrollTo(to)
  }
  /** The section at the top of the part in use. */
  const inView = (): Section | undefined => {
    const { box, drawn, sections } = active()
    const at = drawn.findIndex((section) => section.box.y + section.box.height > box.viewport.y + 1)
    return sections[Math.max(0, at)]
  }
  const copy = (): void => {
    const section = inView()
    if (section?.copy) options.copyText(section.copy, section.title.toLowerCase())
  }
  const open = (): void => {
    const target = inView()?.open ?? [...came.sections, ...given.sections].find((section) => section.open)?.open
    if (target) options.openTarget(target)
  }
  const flip = (key: "wrap" | "split" | "raw") => (): void => void setView((before) => ({ ...before, [key]: !before[key] }))
  const source = (): void => {
    const section = [inView(), ...came.sections].find((one) => one?.source)
    if (section) toggleSource(section.id)
  }
  const keys: Readonly<Record<string, () => void>> = {
    j: () => active().box.scrollBy(1),
    k: () => active().box.scrollBy(-1),
    d: page(0.5),
    u: page(-0.5),
    pagedown: page(1),
    pageup: page(-1),
    home: () => active().box.scrollTo(0),
    G: () => active().box.scrollTo(Infinity),
    "]": jump(1),
    "[": jump(-1),
    tab: () => other().sections.length && setActive(other()),
    n: () => options.move(1),
    p: () => options.move(-1),
    y: copy,
    o: open,
    w: flip("wrap"),
    s: flip("split"),
    m: source,
    r: flip("raw"),
    f: options.zoom,
    q: options.close,
  }
  const SAME: Readonly<Record<string, string>> = { down: "j", up: "k", end: "G", return: "o", "ctrl+d": "d", "ctrl+u": "u", "ctrl+f": "pagedown", "ctrl+b": "pageup", "ctrl+c": "q", escape: "q" }
  let firstG = 0
  /** False when the key does nothing here. */
  const press = ({ name, ctrl, shift, meta }: Pick<KeyEvent, "name" | "ctrl" | "shift" | "meta">): boolean => {
    if (meta) return false
    const key = ctrl ? `ctrl+${name}` : shift && /^[a-z]$/.test(name) ? name.toUpperCase() : name
    const twice = key === "g" && Date.now() - firstG < TWICE
    firstG = key === "g" && !twice ? Date.now() : 0
    const run = twice ? keys.home : keys[SAME[key] ?? key]
    run?.()
    return run !== undefined
  }

  createEffect(() => {
    active()
    focused()
    untrack(fit)
  })
  return { root, press }
}
