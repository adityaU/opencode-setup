// The details pane: what a step was given and what came of it, beside the chat instead of under the step.
// Off until the user turns it on. OpenCode owns the pane, its width and which side has the keyboard;
// `sections.ts` says what there is to show of a step, and this draws it.

import type { Plugin } from "@opencode/plugin/tui"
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
  type Renderable,
  type RGBA,
  type SyntaxStyle,
  type TextChunk,
  type TreeSitterClient,
} from "@opentui/core"
import { createEffect, createMemo, createRoot, createSignal, onCleanup, untrack } from "solid-js"
import { classifyFilePath, classifyTool, homePrefix, isSafeUrl, looksLikeFilePath, nestedScriptRecords, shortenPath, type ToolRecord } from "../gui/classify.ts"
import { ansiSpansToChunks, bold, chunk, dim, parseAnsiLines, resolveHighlightFiletype, resolveImageSource, resolvePalette, styled, type TuiPalette } from "../../opencode-inline-ui/tui/theme.ts"
import { clearChildren, makePanel, mix } from "../../opencode-inline-ui/tui/panel.ts"
import { categoryIcon, makeAction, makeText, renderProxyFilePreview, renderRichMarkdown, type ToolTuiEnv } from "./render.ts"
import { colorLine, rawOf, sectionsOf, type Body, type Section, type Tone } from "./sections.ts"

type PanelInput = Parameters<Extract<Parameters<Plugin.Context["ui"]["slot"]>[0], { readonly append: "session.panel" }>["render"]>[0]

const PANE = "step-details"
/** The part of the pane's height the input may take while there is output too. */
const INPUT_SHARE = 0.4
const MAX_LIST = 500
/** What a running command printed is read this often (ms), and this much of its end is kept. */
const READ_EVERY = 400
const MAX_LIVE = 200_000
/** In a window with fewer columns the pane takes all of it. */
const MIN_BESIDE = 100

/** How the rows in the chat use the pane. */
export interface StepPane {
  readonly isShown: (id: string) => boolean
  /** Shows a step, or closes the pane when it shows that step. */
  readonly toggle: (rec: ToolRecord) => void
  /** Runs `redraw` when the step with this id starts or stops being the one shown. */
  readonly watch: (id: string, row: Renderable, redraw: () => void) => void
}

export interface Details extends StepPane {
  /** Steps as a card has them now, with what it draws code with. */
  readonly offer: (records: Iterable<ToolRecord>, look: Look) => void
  /** Shows a step, in the pane that is open or a new one. */
  readonly open: (rec: ToolRecord) => void
  readonly close: () => void
  readonly dispose: () => void
}
export interface Look {
  readonly syntaxStyle: SyntaxStyle
  readonly treeSitterClient?: TreeSitterClient
}

export interface DetailsOptions {
  /** All steps of a session, in order. */
  readonly steps: (sessionID: string) => readonly ToolRecord[]
  readonly openTarget: (target: string) => void
  readonly copyText: (text: string, label?: string) => void
}

interface View {
  readonly wrap: boolean
  readonly split: boolean
  readonly raw: boolean
  /** Sections that show their text instead of a preview of it. */
  readonly source: ReadonlySet<string>
}

/** A step in a card and the same one in the list of a session differ in who numbered them. */
export const stepKey = (id: string): string => id.replace(/^\[.*"([^"\\]+)"\](?=$|:call:)/, "$1")

const withCalls = (rec: ToolRecord): ToolRecord[] => [rec, ...nestedScriptRecords(rec)]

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

export function createDetails(ctx: Plugin.Context, options: DetailsOptions): Details {
  const { renderer } = ctx
  const watchers = new Map<string, Set<() => void>>()
  let look: Look | undefined

  return createRoot((disposeRoot) => {
    const [step, setStep] = createSignal<{ readonly session: string; readonly rec: ToolRecord }>()
    const [view, setView] = createSignal<View>({ wrap: true, split: false, raw: false, source: new Set() })

    const shown = createMemo(() => {
      const pane = ctx.ui.panel.current()
      const now = step()
      return pane?.name === PANE && now?.session === pane.sessionID ? stepKey(now.rec.id) : undefined
    })
    createEffect((before: string | undefined) => {
      const now = shown()
      if (now !== before) for (const id of [before, now]) for (const redraw of [...(watchers.get(id ?? "") ?? [])]) untrack(redraw)
      return now
    })

    // ── What a running command has printed so far ───────────────────
    // OpenCode has it on the step only once the command has ended
    const [printed, setPrinted] = createSignal<{ readonly shell: string; readonly text: string }>()
    const running = createMemo(() => {
      const rec = shown() ? step()?.rec : undefined
      const shell = rec && classifyTool(rec).category === "shell" ? rec.metadata.shellID : undefined
      if (typeof shell !== "string") return undefined
      return rec?.status === "running" || ctx.data.shell.get(shell)?.status === "running" ? shell : undefined
    })
    createEffect(() => {
      const shell = running()
      if (!shell) return
      const location = untrack(() => ctx.location ?? ctx.data.location.default())
      let on = true
      let timer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => {
        on = false
        clearTimeout(timer)
      })
      const read = async (from: number, before: string): Promise<void> => {
        const more = await ctx.client.shell.output({ id: shell, cursor: from, location: { directory: location.directory } }).then(({ data }) => data, () => undefined)
        if (!on) return
        const text = more?.output ? (before + more.output).slice(-MAX_LIVE) : before
        if (more?.output) setPrinted({ shell, text })
        timer = setTimeout(() => void read(more?.cursor ?? from, text), READ_EVERY)
      }
      void read(0, "")
    })
    /** A step with what its command has printed, while that still runs. */
    const current = (rec: ToolRecord): ToolRecord => {
      const shell = running()
      if (!shell || rec.metadata.shellID !== shell) return rec
      const so = printed()
      const { output: _, ...metadata } = rec.metadata
      return { ...rec, status: "running", metadata, textOutput: so?.shell === shell ? so.text : "" }
    }

    const sessionOnScreen = (): string | undefined => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const show = (session: string, rec: ToolRecord): void => {
      if (stepKey(rec.id) !== stepKey(step()?.rec.id ?? "")) setView((before) => ({ ...before, raw: false, source: new Set() }))
      setStep({ session, rec })
    }
    const open = (rec: ToolRecord): void => {
      const session = sessionOnScreen()
      if (!session) return
      const pane = untrack(() => ctx.ui.panel.current())
      show(session, rec)
      if (pane?.name === PANE && pane.sessionID === session) return
      const beside = renderer.width >= MIN_BESIDE
      if (!ctx.ui.panel.open(PANE, { presentation: beside ? "panel" : "fullscreen" })) return ctx.ui.toast.show({ message: "The details pane can't open here", variant: "warning" })
      // OpenCode moves the keyboard to a new pane. It stays in the chat, to go on to the next step from there
      if (beside) setTimeout(() => ctx.keymap.dispatch("pane.focus.left"), 0)
    }

    const toggle = (rec: ToolRecord): void => (untrack(shown) === stepKey(rec.id) ? ctx.ui.panel.close() : open(rec))

    const env = (): ToolTuiEnv | undefined =>
      look && {
        ctx,
        palette: resolvePalette(ctx.theme, ctx.themeMode),
        ...look,
        expanded: new Map(),
        scope: PANE,
        openTarget: options.openTarget,
        copyText: options.copyText,
      }

    const render = (input: PanelInput): BoxRenderable => {
      const root = new BoxRenderable(renderer, { flexDirection: "column", flexGrow: 1, minHeight: 0, width: "100%", paddingX: 1 })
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
      const columns = createMemo(() => Math.max(20, input.width - 6))

      /** The input is as high as it needs to be, up to its share. */
      const fit = (): void => {
        const room = root.height - header.height - footer.height
        for (const { frame, sections } of [given, came]) frame.visible = sections.length > 0
        const needs = ({ drawn }: Area): number => drawn.reduce((sum, { box }, i) => sum + box.height + (i ? 1 : 0), 0)
        const top = 1 + (given.sections.length === 1 ? 1 : 0)
        const most = came.sections.length ? Math.max(5, Math.floor(room * INPUT_SHARE)) : room
        given.frame.height = Math.max(top + 1, Math.min(top + needs(given), most))
        // Only the part the keys scroll has a scrollbar, and only when there is more than fits
        for (const area of [given, came]) area.box.verticalScrollBar.visible = input.focused && untrack(active) === area && needs(area) > area.box.viewport.height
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
      let lastTheme: unknown
      createEffect(() => {
        const chosen = step()
        const now = chosen && { ...chosen, rec: current(chosen.rec) }
        const how = view()
        columns()
        const theme = ctx.theme
        const look = env()
        if (!now || !look || now.session !== input.sessionID) return
        untrack(() => {
          const key = stepKey(now.rec.id)
          const sections = how.raw ? [{ id: "raw", role: "output" as const, title: "Raw", body: { kind: "code" as const, text: rawOf(now.rec), language: "json" }, copy: rawOf(now.rec) }] : sectionsOf(now.rec)
          const moved = key !== last
          const afresh = moved || theme !== lastTheme
          last = key
          lastTheme = theme
          came.box.stickyScroll = sections.some(({ live }) => live)
          fill(given, look, sections.filter(({ role }) => role === "input"), how, afresh)
          fill(came, look, sections.filter(({ role }) => role !== "input"), how, afresh)
          if (moved) {
            given.box.scrollTo(0)
            came.box.scrollTo(came.box.stickyScroll ? Infinity : 0)
            setActive(came.sections.length ? came : given)
          }
          fit()
          drawHeader(look, now.rec)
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
        const close = makeAction(look, "✕", input.close)
        close.flexShrink = 0
        header.add(close)
      }

      createEffect(() => {
        const palette = resolvePalette(ctx.theme, ctx.themeMode)
        const enter = ctx.keymap.shortcuts("pane.focus.right")[0]
        const keys: readonly (readonly [string, string])[] = input.focused
          ? [["q", "close"], ["Tab", "input/output"], ["n p", "step"], ["y", "copy"], ["o", "open"], ["w", "wrap"], ["s", "split"], ["r", "raw"], ["f", "full"]]
          : enter ? [[enter, "go to this pane"]] : []
        // As many as fit, whole
        let room = input.width - 4
        const fitting = keys.filter(([key, what]) => (room -= key.length + what.length + 4) >= -3)
        clearChildren(footer)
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
      const move = (by: number) => (): void => {
        const all = options.steps(input.sessionID).flatMap(withCalls)
        const at = all.findIndex(({ id }) => stepKey(id) === stepKey(step()?.rec.id ?? ""))
        const next = at < 0 ? undefined : all[at + by]
        if (next) show(input.sessionID, next)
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
      const keys: readonly (readonly [bind: string, title: string, run: () => void])[] = [
        ["j,down", "Scroll down", () => active().box.scrollBy(1)],
        ["k,up", "Scroll up", () => active().box.scrollBy(-1)],
        ["d,ctrl+d", "Half a page down", page(0.5)],
        ["u,ctrl+u", "Half a page up", page(-0.5)],
        ["pagedown,ctrl+f", "Page down", page(1)],
        ["pageup,ctrl+b", "Page up", page(-1)],
        ["gg,home", "Top", () => active().box.scrollTo(0)],
        ["shift+g,end", "Bottom", () => active().box.scrollTo(Infinity)],
        ["]", "Next section", jump(1)],
        ["[", "Previous section", jump(-1)],
        ["tab,shift+tab", "Input or output", () => other().sections.length && setActive(other())],
        ["n", "Next step", move(1)],
        ["p", "Previous step", move(-1)],
        ["y", "Copy this section", copy],
        ["o,return", "Open the file or page", open],
        ["w", "Wrap long lines", flip("wrap")],
        ["s", "Changes side by side", flip("split")],
        ["m", "Preview or source", source],
        ["r", "Raw", flip("raw")],
        ["f", "Full screen", () => input.toggleFullscreen()],
        ["q,escape", "Close", () => input.close()],
      ]
      ctx.keymap.layer(() => ({
        enabled: () => input.focused,
        priority: 1,
        commands: keys.map(([bind, title, run]) => ({ bind, title, group: "Details", run: () => void run() })),
      }))

      createEffect(() => {
        active()
        if (input.focused !== undefined) untrack(fit)
      })
      onCleanup(() => root.destroyRecursively())
      return root
    }

    const removeSlot = ctx.ui.slot({ append: "session.panel", render: (input) => (input.name === PANE ? render(input) : null) })

    return {
      isShown: (id) => untrack(shown) === stepKey(id),
      toggle,
      open,
      watch(id, row, redraw) {
        const key = stepKey(id)
        const all = watchers.get(key) ?? new Set()
        watchers.set(key, all.add(redraw))
        row.once("destroyed", () => {
          all.delete(redraw)
          if (!all.size && watchers.get(key) === all) watchers.delete(key)
        })
      },
      offer(records, how) {
        look = how
        const now = untrack(step)
        const key = now && stepKey(now.rec.id)
        for (const rec of now ? records : []) {
          // A call of a script has its script's id in its own
          if (!key?.startsWith(stepKey(rec.id))) continue
          const found = withCalls(rec).find(({ id }) => stepKey(id) === key)
          if (found && now) queueMicrotask(() => untrack(step)?.rec === now.rec && setStep({ ...now, rec: found }))
        }
      },
      close: () => ctx.ui.panel.close(),
      dispose() {
        ctx.ui.panel.close()
        removeSlot()
        disposeRoot()
        watchers.clear()
      },
    }
  })
}
