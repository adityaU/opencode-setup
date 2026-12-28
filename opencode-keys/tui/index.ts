// Vim keys for OpenCode in the terminal, as `gui/init.ts` has for Desktop: Escape leaves the message box
// for a cursor on the conversation, which moves, selects, copies and clicks without the mouse.
//
// The cursor reads the screen as it was drawn (the renderer's buffer) and draws itself over it. The
// message box keeps the keyboard; in normal mode the keys are taken before they get there.

import { Plugin } from "@opencode/plugin/tui"
import {
  BoxRenderable,
  MarkdownRenderable,
  ScrollBoxRenderable,
  TextAttributes,
  TextRenderable,
  EditBufferRenderable,
  type KeyEvent,
  type MouseEvent,
  type OptimizedBuffer,
  type Renderable,
} from "@opentui/core"
import { copyToClipboard } from "../../opencode-inline-ui/tui/files.ts"
import { bold, chunk, resolvePalette, styled, type TuiPalette } from "../../opencode-inline-ui/tui/theme.ts"
import { INSET, makePanel } from "../../opencode-inline-ui/tui/panel.ts"
import type { FoldOp } from "../../opencode-tool-ui/gui/fold-line.ts"
import { FOLDS, type TerminalFolds } from "../../opencode-tool-ui/tui/fold-contract.ts"
import { relabel } from "./labels.ts"
import { FOLD } from "../gui/leader.ts"
import { choices, choose, columns, isGroup, LEADER, shortcuts, type Entry, type Group } from "./leader.ts"
import { isMotion, isText, labels, lineStart, move, nearestText, typed, type Motion, type Row, type Spot } from "./motions.ts"

type Pick = "press" | "copy" | "cursor"
interface Hint {
  readonly label: string
  readonly at: Spot
  readonly run: () => void
}
type Screen =
  | { readonly ev: "insert" }
  | { readonly ev: "read" }
  | { readonly ev: "help" }
  | { readonly ev: "hints"; readonly pick: Pick; readonly typed: string; readonly hints: readonly Hint[] }
  /** After Space, or z: what can follow, of everything or of one group. */
  | { readonly ev: "leader"; readonly all: readonly Entry[]; readonly group?: Group }
  /** The other end of the selection, by the text it is in, as that moves when the chat scrolls. */
  | { readonly ev: "select"; readonly lines: boolean; readonly node: Renderable; readonly from: Spot }

/** The text a place on screen belongs to. */
type Leaf = Renderable & { getSelectedText(): string; readonly plainText?: string }

const WHAT: Record<Pick, string> = {
  press: "Type the letters to click",
  copy: "Type the letters to copy that text",
  cursor: "Type the letters to put the cursor there",
}
const HELP: readonly (readonly [keys: string, what: string])[] = [
  ["i  a", "Back to the message box"],
  ["h j k l", "Move the cursor. Also w b e, 0 $, { }"],
  ["d  u", "Half a page down, up"],
  ["gg  G", "Top, bottom"],
  ["za zo zc", "Fold, open, close the step or else the whole reply"],
  ["zR  zM", "Open, close all replies"],
  ["y", "Copy the paragraph, code block or line the cursor is in"],
  ["v  V", "Select text or whole lines, then y copies"],
  ["o", "While selecting: go to the other end"],
  ["Enter", "Click what the cursor is on"],
  ["f", "Click anything by its letters"],
  ["s", "Put the cursor anywhere by its letters"],
  ["Y", "Copy any text by its letters"],
  [":", "Open the command palette"],
  ["Space", "Show all shortcuts, by group"],
]
/** Rows kept between the cursor and the edge while there is more to scroll to. */
const MARGIN = 2
/** Scrolling on to text that isn't on screen yet ends after this many tries. */
const MAX_SEEK = 30
/** The chat has stopped scrolling after this many frames in one place; it gets this many in all. */
const STILL = 12
const MAX_SETTLE = 150
/** The same after a fold, which nothing has to load for. */
const FOLD_STILL = 3
const MAX_FOLD_SETTLE = 30

/** A trackpad goes on scrolling by itself. After such a pause, in milliseconds, it is a new scroll. */
const SCROLL_PAUSE = 250

/** The terminal UI runs in Bun. */
declare const Bun: { stringWidth(text: string): number }
const graphemes = new Intl.Segmenter()
const characters = (text: string): string[] => (/^[\x00-\x7f]*$/.test(text) ? [...text] : Array.from(graphemes.segment(text), (part) => part.segment))

const inside = (outer: Renderable, node: Renderable): boolean => {
  for (let at: Renderable | null = node; at; at = at.parent) if (at === outer) return true
  return false
}

function* visible(node: Renderable): Generator<Renderable> {
  if (!node.visible) return
  yield node
  for (const child of node.getChildren()) yield* visible(child as Renderable)
}

const isLeaf = (node: Renderable): node is Leaf => node.selectable && node.width > 0 && node.height > 0 && "getSelectedText" in node
const holds = (node: Renderable, { x, y }: Spot): boolean => x >= node.x && x < node.x + node.width && y >= node.y && y < node.y + node.height

type OnMouse = (event: MouseEvent) => void
/** What happens on a click there. OpenTUI has no public way to ask. */
const mouseHandlers = (node: Renderable): { readonly up?: OnMouse; readonly down?: OnMouse } =>
  (node as unknown as { _mouseListeners?: { up?: OnMouse; down?: OnMouse } })._mouseListeners ?? {}
const clickable = (node: Renderable): boolean => Boolean(mouseHandlers(node).up ?? mouseHandlers(node).down)

/** What is open on the right, such as the diff viewer; it has keys of its own. */
const isRightPane = (node: Renderable): boolean => node.id === "session-panel"

const LOADED = Symbol.for("opencode-keys.tui")

export default Plugin.define({
  id: "opencode-keys.tui",
  setup(ctx) {
    // Both the server and cli.json can name this plugin; one of them is enough
    const loaded = globalThis as { [LOADED]?: boolean }
    if (loaded[LOADED]) return
    loaded[LOADED] = true
    const { renderer } = ctx
    const [prefs, updatePrefs] = ctx.storage.store("vim", { initial: { on: true } })

    let screen: Screen = { ev: "insert" }
    let rows: readonly Row[] = []
    /** Link and file names on screen, as [first column, row]. */
    let links: readonly Spot[] = []
    let cursor: Spot | undefined
    let column = 0
    let chat: ScrollBoxRenderable | undefined
    let scrolled = 0
    /** The chat's width, and the boxes the cursor is in: a pane beside the chat that opens or closes moves all text. */
    let wide = 0
    let around: { readonly at: string; readonly boxes: readonly Renderable[] } | undefined
    /** The first g of gg. */
    let first = false
    let editor: EditBufferRenderable | undefined
    let shell = false
    /** Run once the next frame is drawn, on its text. */
    let next: (() => void)[] = []

    const palette = (): TuiPalette => resolvePalette(ctx.theme, ctx.themeMode)
    const inSession = (): boolean => ctx.ui.router.current().type === "session"
    /** The start page has no text to move on, but its message box has the same modes. */
    const hasModes = (): boolean => prefs.on !== false && (inSession() || ctx.ui.router.current().type === "home")
    /** Nothing in front of the chat has the keyboard, such as a dialog or a question. */
    const ready = (): boolean => hasModes() && ctx.keymap.mode.current() === "base"
    const toast = (message: string): void => ctx.ui.toast.show({ message, duration: 2000 })

    // ── The list of keys and the help ───────────────────────────────
    /** A panel as in the chat, in front of everything, so that it is drawn and rounded like all others. */
    let card: BoxRenderable | undefined
    const line = (...chunks: Parameters<typeof styled>[0]): TextRenderable =>
      new TextRenderable(renderer, { content: styled(chunks), wrapMode: "none", truncate: true, flexShrink: 0, selectable: false })

    const makeCard = (title: string, note: string, width: number, content: readonly Renderable[]): BoxRenderable => {
      const colors = palette()
      const around = new BoxRenderable(renderer, { position: "absolute", zIndex: 1000, width, paddingX: 1, paddingY: 1, backgroundColor: colors.bg })
      const panel = makePanel(renderer, colors, { flexShrink: 0 })
      const heading = new BoxRenderable(renderer, { flexDirection: "row", justifyContent: "space-between", flexShrink: 0, marginBottom: 1 })
      heading.add(line(bold(title, colors.accent)))
      if (title.length + note.length + 2 < width - 2 - 2 * INSET) heading.add(line(chunk(note, { fg: colors.muted })))
      panel.add(heading)
      for (const part of content) panel.add(part)
      around.add(panel)
      return around
    }

    /** These two are OpenCode's own keybinds, so they can change. */
    const paneKeys = (): (readonly [string, string])[] =>
      ([["pane.focus.left", "left"], ["pane.focus.right", "right"]] as const).flatMap(([id, side]) => {
        const key = ctx.keymap.shortcuts(id)[0]
        return key ? [[key, `Go to the ${side} pane, in any mode`] as const] : []
      })

    const helpCard = (): BoxRenderable => {
      const { text } = palette()
      const width = Math.min(74, renderer.width)
      const made = makeCard("Keyboard navigation", "/vim turns these keys off · Any key closes", width, [
        ...[["Esc", "Leave the message box"] as const, ...HELP, ...paneKeys()].map(([keys, what]) => line(bold(keys.padEnd(9) + " ", text), chunk(what, { fg: text }))),
      ])
      made.left = Math.floor((renderer.width - width) / 2)
      made.top = Math.max(0, Math.floor((renderer.height - HELP.length - 7) / 2))
      return made
    }

    /** The keys that can follow, at the bottom of the window. */
    const leaderCard = (all: readonly Entry[], group: Group | undefined): BoxRenderable => {
      const { text, accent, cyan } = palette()
      const entries = (group?.items ?? all).map((entry) => ({
        key: entry.key === "space" ? "␣" : entry.key,
        name: isGroup(entry) ? `+${entry.name}` : (entry.name ?? ""),
        color: isGroup(entry) ? cyan : text,
      }))
      const wide = Math.max(...entries.map(({ key }) => key.length)) + 2
      const fit = columns(entries.length, wide + 3 + Math.max(...entries.map(({ name }) => name.length)), renderer.width - 2 - 2 * INSET)
      const lines = Array.from({ length: fit.rows }, (_, row) =>
        line(
          ...entries.flatMap(({ key, name, color }, i) =>
            i % fit.rows === row
              ? [bold(key.padEnd(wide), accent), chunk(name.slice(0, Math.max(0, fit.width - wide - 1)).padEnd(fit.width - wide), { fg: color })]
              : [],
          ),
        ),
      )
      const made = makeCard(group ? `${group.alone ? "" : "Space "}${group.key}  ${group.name}` : "Space", group && !group.alone ? "Backspace goes back · Esc closes" : "Esc closes", renderer.width, lines)
      made.left = 0
      made.bottom = 0
      return made
    }

    const openCard = (): void => {
      card?.destroyRecursively()
      card = screen.ev === "help" ? helpCard() : screen.ev === "leader" ? leaderCard(screen.all, screen.group) : undefined
      if (card) renderer.root.add(card)
    }

    // ── The mode label ──────────────────────────────────────────────
    const badges = new Set<TextRenderable>()
    const label = () => {
      if (!hasModes()) return styled([])
      const { success, accent, warning } = palette()
      const [name, color] =
        screen.ev === "insert" ? ["INSERT", success] : screen.ev === "select" ? [screen.lines ? "V-LINE" : "VISUAL", warning] : ["NORMAL", accent]
      return styled([bold(name, color)])
    }
    ctx.ui.slot({
      append: "prompt.footer.status",
      render: (input) => {
        const badge: TextRenderable = new TextRenderable(renderer, {
          content: label(),
          wrapMode: "none",
          flexShrink: 0,
          selectable: false,
          onMouseUp: () => (screen.ev === "insert" ? leave() : compose()),
        })
        badges.add(badge)
        badge.once("destroyed", () => badges.delete(badge))
        shell = input.mode === "shell"
        return badge
      },
    })

    const show = (to: Screen): void => {
      if (screen.ev === "select" && to.ev !== "select") renderer.clearSelection()
      screen = to
      openCard()
      for (const badge of badges) badge.content = label()
      renderer.requestRender()
    }

    /** The message box with all around it, up to where the chat is beside it. */
    const composers = (): Renderable[] =>
      [...badges].map((badge) => {
        let box: Renderable = badge
        while (box.parent && box.parent !== renderer.root && !box.parent.getChildren().some((child) => child instanceof ScrollBoxRenderable)) box = box.parent
        return box
      })
    /** A field in the chat that has the keyboard, such as one of a form. */
    const field = (): EditBufferRenderable | undefined => {
      const focused = renderer.currentFocusedEditor
      const box = findChat()
      return focused && box && inside(box, focused) ? focused : undefined
    }
    const messageBox = (): EditBufferRenderable | undefined => {
      for (const badge of badges)
        for (let box = badge.parent; box; box = box.parent)
          for (const node of visible(box)) if (node instanceof EditBufferRenderable && !(chat && inside(chat, node))) return node
      return undefined
    }
    /** The message box that has the keyboard, with the lines that belong to it. */
    const composer = (): Renderable | undefined => {
      const focused = renderer.currentFocusedEditor
      if (!focused || field()) return undefined
      for (let box = focused.parent; box; box = box.parent) for (const badge of badges) if (inside(box, badge)) return box
      return undefined
    }

    /** Gives the message box its cursor and its own click back. */
    let release = (): void => {}
    const compose = (): void => {
      release()
      if (editor && !editor.isDestroyed) editor.focus()
      show({ ev: "insert" })
    }

    /** Takes the cursor and the click from the message box that has the keyboard now. */
    const hold = (): void => {
      release()
      if (field()) messageBox()?.focus()
      const box = renderer.currentFocusedEditor ?? editor
      if (box && !box.isDestroyed) {
        const { down } = mouseHandlers(box)
        box.showCursor = false
        box.onMouseDown = (event) => {
          down?.call(box, event)
          compose()
        }
        release = () => {
          release = () => {}
          if (box.isDestroyed) return
          box.showCursor = true
          box.onMouseDown = down
        }
      }
      editor = box
    }

    const leave = (): void => {
      hold()
      if (chat?.isDestroyed) cursor = undefined
      wide = 0
      show({ ev: "read" })
    }

    // ── The chat and its text ───────────────────────────────────────
    const inRightPane = (node: Renderable | null): boolean => {
      for (let at = node; at; at = at.parent) if (isRightPane(at)) return true
      return false
    }
    const findChat = (): ScrollBoxRenderable | undefined => {
      if (chat && !chat.isDestroyed && chat.visible && inside(renderer.root, chat)) return chat
      let widest: ScrollBoxRenderable | undefined
      for (const node of visible(renderer.root)) {
        if (!(node instanceof ScrollBoxRenderable) || inRightPane(node)) continue
        const area = node.viewport.width * node.viewport.height
        if (!widest || area > widest.viewport.width * widest.viewport.height) widest = node
      }
      chat = widest
      cursor = undefined
      return widest
    }
    const bounds = () => {
      const view = chat?.viewport
      return view && { top: view.y, bottom: Math.min(view.y + view.height, renderer.height) - 1, left: view.x, right: view.x + view.width - 1 }
    }

    /** Keeps the text of the chat and drops what is beside it; a cursor's `y` counts from the top of the window. */
    const read = (buffer: OptimizedBuffer): void => {
      const area = bounds()
      if (!area) return
      const { cyan, info } = palette()
      const found: Spot[] = []
      rows = buffer.getSpanLines().map((line, y) => {
        const row: string[] = []
        if (y < area.top || y > area.bottom) return row
        let linked = false
        for (const span of line.spans) {
          // The TUI only colours a file name it opens
          const colored = /[./]\w/.test(span.text) && (span.fg.equals(cyan) || span.fg.equals(info))
          const link = isText(span.text.trim()[0]) && ((span.attributes & TextAttributes.UNDERLINE) !== 0 || colored)
          if (link && !linked) found.push({ x: row.length + span.text.length - span.text.trimStart().length, y })
          linked = link
          for (const char of characters(span.text)) row.push(char, ...(Bun.stringWidth(char) === 2 ? [""] : []))
        }
        return row.map((char, x) => (x < area.left || x > area.right ? " " : char))
      })
      links = found
    }

    const leafAt = (at: Spot): Leaf | undefined => {
      const box = findChat()
      if (!box) return undefined
      let found: Leaf | undefined
      for (const node of visible(box)) if (isLeaf(node) && holds(node, at)) found = node
      return found
    }

    const afterFrame = (run: () => void): void => {
      next.push(run)
      renderer.requestRender()
    }

    // ── Moving ──────────────────────────────────────────────────────
    const place = (to: Spot, keepColumn = false): void => {
      cursor = to
      if (!keepColumn) column = to.x
      if (screen.ev === "select") select()
      renderer.requestRender()
    }

    /** Scrolls, and keeps the cursor on its text; false at the end. */
    const scroll = (by: number): boolean => {
      const box = findChat()
      if (!box) return false
      const before = box.scrollTop
      box.scrollBy(by)
      return box.scrollTop !== before
    }

    const go = (key: Motion, tries = MAX_SEEK): void => {
      const area = bounds()
      if (!cursor || !area) return
      const vertical = key === "j" || key === "k"
      const to = move(rows, cursor, key, column)
      const down = !(key === "k" || key === "b" || key === "{")
      if (!to) {
        // Past what is on screen: a few rows more, then again
        if (tries > 0 && scroll(down ? 3 : -3)) afterFrame(() => go(key, tries - 1))
        return
      }
      place(to, vertical)
      const over = down ? to.y - (area.bottom - MARGIN) : to.y - (area.top + MARGIN)
      if (down ? over > 0 : over < 0) scroll(over)
    }

    const page = (part: number): void => {
      const area = bounds()
      if (!cursor || !area) return
      const by = Math.max(1, Math.floor((area.bottom - area.top + 1) / 2)) * part
      const { x, y } = cursor
      const moved = scroll(by)
      afterFrame(() => {
        // The same place on screen; at the end of the chat, the end of the screen
        const to = nearestText(rows, moved ? { x, y } : { x, y: Math.min(Math.max(y + by, area.top), area.bottom) })
        if (to) place(to, true)
      })
    }

    /** Older messages load on the way up, so the cursor waits for the chat to settle. */
    const end = (bottom: boolean): void => {
      ctx.keymap.dispatch(bottom ? "session.last" : "session.first")
      const settle = (frames: number, still = 0, seen = -1): void =>
        afterFrame(() => {
          const area = bounds()
          if (!area || !chat || frames === 0 || still === STILL) return
          const to = nearestText(rows, { x: 0, y: bottom ? area.bottom : area.top })
          if (to) place(to)
          settle(frames - 1, chat.scrollTop === seen ? still + 1 : 0, chat.scrollTop)
        })
      settle(MAX_SETTLE)
    }

    // ── Folding ─────────────────────────────────────────────────────
    const deepestAt = (at: Spot): Renderable | undefined => {
      let deepest: Renderable | undefined
      for (const node of visible(findChat() ?? renderer.root)) if (holds(node, at)) deepest = node
      return deepest
    }
    const boxesAt = (at: Spot): Renderable[] => {
      const boxes: Renderable[] = []
      for (let node = deepestAt(at) ?? null; node && node !== chat; node = node.parent) boxes.push(node)
      return boxes
    }
    /** The rows of the chat; the first of a message has its id, others may have it in theirs. */
    const chatRows = (): { readonly node: Renderable; readonly message?: string }[] =>
      (findChat()?.getChildren() ?? []).map((child) => ({ node: child as Renderable, message: /^(?:session-part:)?(msg_[^:]+)/.exec(child.id)?.[1] }))

    /** Once the chat has settled, the cursor goes to the start of what was folded. */
    const followFold = (start: () => Renderable | undefined): void => {
      const settle = (frames: number, still = 0, seen = NaN): void =>
        afterFrame(() => {
          const node = start()
          const area = bounds()
          if (!area) return
          if (frames > 0 && still < FOLD_STILL) return settle(frames - 1, node && node.y === seen ? still + 1 : 0, node?.y)
          if (!node) return
          const over = node.y < area.top ? node.y - area.top - MARGIN : Math.max(0, node.y - area.bottom + MARGIN)
          const land = (): void => {
            const to = nearestText(rows, { x: 0, y: node.y })
            if (to) place(to)
          }
          if (over && scroll(over)) afterFrame(land)
          else land()
        })
      settle(MAX_FOLD_SETTLE)
    }

    /** Folds the step the cursor is in, or else its whole reply, or all replies. */
    const fold = (op: FoldOp, all = false): void => {
      const route = ctx.ui.router.current()
      const folds = (globalThis as { [FOLDS]?: TerminalFolds })[FOLDS]
      if (!cursor || route.type !== "session") return
      const at = cursor
      const here = chatRows().filter(({ node, message }) => message && node.y <= at.y).pop()
      if (!folds) return toast("Folding needs the Tool Output UI plugin")
      if (!all) {
        const deepest = deepestAt(at)
        const step = deepest && folds.step(deepest, op)
        if (step) return followFold(() => (step.isDestroyed ? undefined : step))
      }
      const turn = here?.message && folds.turn(route.sessionID, here.message, op, all)
      if (!turn) return toast("Replies fold only with tool cards on: /tools-cards")
      const after = ctx.data.session.message.get(route.sessionID, turn)?.type === "user" ? 1 : 0
      followFold(() => {
        const found = chatRows()
        const start = found.findIndex(({ message }) => message === turn)
        return start < 0 ? undefined : found[start + after]?.node
      })
    }

    // ── Selecting and copying ───────────────────────────────────────
    const selectBetween = (from: { node: Renderable; at: Spot }, to: { node: Renderable; at: Spot }): void => {
      renderer.clearSelection()
      renderer.startSelection(from.node, from.at.x, from.at.y)
      // Each update takes in one more of the boxes around where it began
      let around: Renderable | null = from.node
      do {
        renderer.updateSelection(to.node, to.at.x, to.at.y)
        around = around.parent
      } while (around && !inside(around, to.node))
      renderer.updateSelection(to.node, to.at.x, to.at.y)
    }

    const select = (): void => {
      if (screen.ev !== "select" || !cursor) return
      const node = leafAt(cursor) ?? chat
      if (!node) return
      if (screen.node.isDestroyed) return show({ ev: "read" })
      let from: Spot = { x: screen.node.x + screen.from.x, y: screen.node.y + screen.from.y }
      let to = cursor
      const forward = to.y > from.y || (to.y === from.y && to.x >= from.x)
      if (screen.lines) {
        const width = renderer.width
        from = { x: forward ? 0 : width, y: from.y }
        to = { x: forward ? width : 0, y: to.y }
      } else if (forward) to = { x: to.x + 1, y: to.y }
      else from = { x: from.x + 1, y: from.y }
      selectBetween({ node: screen.node, at: from }, { node, at: to })
    }

    const startSelecting = (lines: boolean): void => {
      if (screen.ev === "select") return screen.lines === lines ? show({ ev: "read" }) : (show({ ...screen, lines }), select())
      const node = cursor && leafAt(cursor)
      if (!node || !cursor) return
      show({ ev: "select", lines, node, from: { x: cursor.x - node.x, y: cursor.y - node.y } })
      select()
    }

    const otherEnd = (): void => {
      if (screen.ev !== "select" || !cursor) return
      const node = leafAt(cursor)
      const area = bounds()
      if (!node || !area) return
      const to = { x: screen.node.x + screen.from.x, y: screen.node.y + screen.from.y }
      show({ ...screen, node, from: { x: cursor.x - node.x, y: cursor.y - node.y } })
      place(to)
      const over = to.y < area.top ? to.y - area.top - MARGIN : Math.max(0, to.y - area.bottom + MARGIN)
      if (over) scroll(over)
    }

    const copy = (text: string): void => {
      const trimmed = text.replace(/[ \t]+$/gm, "").replace(/^\n+|\n+$/g, "")
      if (!trimmed) return
      toast(copyToClipboard(trimmed) ? `Copied ${trimmed.length.toLocaleString("en")} characters` : "Couldn't copy")
    }
    const copyLeaf = (leaf: Leaf): void => {
      if (leaf.plainText !== undefined) return copy(leaf.plainText)
      selectBetween({ node: leaf, at: { x: leaf.x, y: leaf.y } }, { node: leaf, at: { x: leaf.x + leaf.width, y: leaf.y + leaf.height - 1 } })
      copy(leaf.getSelectedText())
      renderer.clearSelection()
    }
    const yank = (): void => {
      if (screen.ev === "select") {
        copy(renderer.getSelection()?.getSelectedText() ?? "")
        return show({ ev: "read" })
      }
      const leaf = cursor && leafAt(cursor)
      if (leaf) copyLeaf(leaf)
    }

    /** As the mouse would, so that everything that can be clicked can be clicked this way. */
    const click = ({ x, y }: Spot): void => {
      for (const last of ["M", "m"]) renderer.stdin.emit("data", Buffer.from(`\x1b[<0;${x + 1};${y + 1}${last}`))
    }

    // ── Letters on what is on screen ────────────────────────────────
    const places = (pick: Pick): { at: Spot; run: () => void }[] => {
      const box = findChat()
      const area = bounds()
      if (!box || !area) return []
      const found = new Map<string, { at: Spot; run: () => void }>()
      const add = (at: Spot, run: () => void): void => {
        const key = `${at.x}:${at.y}`
        if (!found.has(key)) found.set(key, { at, run })
      }
      const start = (node: Renderable): Spot | undefined => {
        for (let y = Math.max(node.y, area.top); y <= Math.min(node.y + node.height - 1, area.bottom); y++) {
          const x = rows[y]?.findIndex((char, at) => at >= node.x && at < node.x + node.width && isText(char)) ?? -1
          if (x >= 0) return { x, y }
        }
        return undefined
      }
      if (pick === "press") for (const at of links) add(at, () => click(at))
      for (const node of visible(box)) {
        if (pick === "press" ? isLeaf(node) || node === box || node instanceof MarkdownRenderable || !clickable(node) : !isLeaf(node)) continue
        const at = start(node)
        if (!at) continue
        if (pick === "press") add(at, () => click(at))
        else if (pick === "copy") add(at, () => copyLeaf(node as Leaf))
        else add(at, () => place(at))
      }
      return [...found.values()].sort((a, b) => a.at.y - b.at.y || a.at.x - b.at.x)
    }
    const hint = (pick: Pick): void => {
      const found = places(pick)
      if (!found.length) return toast("Nothing here to choose")
      const names = labels(found.length)
      show({ ev: "hints", pick, typed: "", hints: found.slice(0, names.length).map((place, i) => ({ ...place, label: names[i] })) })
    }
    const chooseHint = (key: string): void => {
      if (screen.ev !== "hints") return
      const so = key === "backspace" ? screen.typed.slice(0, -1) : screen.typed + key.toLowerCase()
      const left = screen.hints.filter((h) => h.label.startsWith(so))
      if (!left.length) return show({ ev: "read" })
      if (left.length > 1 || left[0].label !== so) return show({ ...screen, typed: so })
      show({ ev: "read" })
      left[0].run()
    }

    // ── Shortcuts after Space ───────────────────────────────────────
    const run = (id: string, types: boolean): void => {
      if (types) compose()
      else show({ ev: "read" })
      ctx.keymap.dispatch(id)
    }
    /** The commands that can run now. */
    const titles = (): Map<string, string> => {
      const found = new Map<string, string>()
      for (const { id, title, enabled } of ctx.keymap.commands()) {
        if (id && (typeof enabled === "function" ? enabled() : enabled !== false)) found.set(id, title ?? id)
      }
      return found
    }
    const canRun = (id: string): boolean => titles().has(id)
    const startLeader = (): void => {
      show({ ev: "leader", all: choices(LEADER, titles()) })
    }
    /** What the keys of `FOLD` do. */
    const OWN: Readonly<Record<string, (() => void) | undefined>> = {
      "fold.toggle": () => fold("toggle"),
      "fold.open": () => fold("open"),
      "fold.close": () => fold("close"),
      "fold.open-all": () => fold("open", true),
      "fold.close-all": () => fold("close", true),
    }
    const follow = (key: string): void => {
      if (screen.ev !== "leader") return
      const { all, group } = screen
      if (key === "backspace") return show(group && !group.alone ? { ev: "leader", all } : { ev: "read" })
      const chosen = choose(group?.items ?? all, key)
      // Another key leaves the list open to look again
      if (!chosen) return
      if ("items" in chosen) return show({ ev: "leader", all, group: chosen })
      const own = OWN[chosen.id]
      if (own) {
        show({ ev: "read" })
        return own()
      }
      run(chosen.id, chosen.types)
      if (chosen.twice) ctx.keymap.dispatch(chosen.id)
    }

    // ── The mouse beside the message box ────────────────────────────
    let pressed: Spot | undefined
    let turned = -Infinity
    /** A click opened something in front of the chat, such as a message's actions: normal mode comes once that is closed. */
    let quits = false
    const isBeside = (at: Spot, box: Renderable | undefined): boolean => box !== undefined && !holds(box, at)
    const quit = (at?: Spot): void => {
      quits = screen.ev === "insert" && hasModes() && !ready()
      if (!ready()) return
      const typing = field()
      if (typing && (!at || holds(typing, at))) return
      if (screen.ev === "insert" && (typing ?? composer())) leave()
      else if (typing) hold()
    }
    /** OpenCode keeps the keyboard in the message box for a click or a scroll, and passes neither on. */
    const onMouse = (data: Buffer | string): void => {
      for (const [, code, column, line, end] of data.toString().matchAll(/\x1b\[<(\d+);(\d+);(\d+)([Mm])/g)) {
        const button = Number(code) & ~0b11100
        const at = { x: Number(column) - 1, y: Number(line) - 1 }
        if (button >= 64 && button < 68) {
          const before = turned
          turned = performance.now()
          if (turned - before > SCROLL_PAUSE && screen.ev === "insert" && ready() && isBeside(at, composer())) quit()
        } else if (button === 0 && end === "M") pressed = ready() && isBeside(at, field() ?? (screen.ev === "insert" ? composer() : undefined)) ? at : undefined
        else if (button === 0 && pressed) {
          const from = pressed
          pressed = undefined
          // What was clicked may take the keyboard first
          setTimeout(() => quit(from), 0)
        }
      }
    }

    // ── Keys ────────────────────────────────────────────────────────
    const press = (key: string): void => {
      const twice = first && key === "g"
      first = false
      if (screen.ev === "help") return show({ ev: "read" })
      if (key === "escape") return show({ ev: "read" })
      if (screen.ev === "hints") return chooseHint(key)
      if (screen.ev === "leader") return follow(key)
      if (key === "space") return startLeader()
      if (!inSession() && !/^[ia:?]$/.test(key)) return
      if (isMotion(key)) return go(key)
      switch (key) {
        case "left":
          return go("h")
        case "down":
          return go("j")
        case "up":
          return go("k")
        case "right":
          return go("l")
        case "d":
          return page(1)
        case "u":
          return page(-1)
        case "g":
          if (twice) end(false)
          else first = true
          return
        case "z":
          return screen.ev === "read" ? show({ ev: "leader", all: FOLD.items, group: FOLD }) : undefined
        case "G":
          return end(true)
        case "v":
          return startSelecting(false)
        case "V":
          return startSelecting(true)
        case "y":
          return yank()
        case "o":
          return otherEnd()
        case "return":
          if (cursor && screen.ev === "read") click(cursor)
          return
        case "f":
          return hint("press")
        case "s":
          return hint("cursor")
        case "Y":
          return hint("copy")
        case ":":
          return run("command.palette.show", false)
        case "?":
          return show({ ev: "help" })
        case "i":
        case "a":
          return compose()
      }
    }

    const KEEP = new Set(["escape", "left", "down", "up", "right", "return", "backspace", "delete", "space"])
    const onKey = (event: KeyEvent): void => {
      if (event.defaultPrevented || event.eventType === "release") return
      const take = (): void => {
        event.preventDefault()
        event.stopPropagation()
      }
      // A terminal pane keeps every key but the leader from OpenCode, and there is no leader any more
      if (event.ctrl && !event.shift && !event.meta && !renderer.currentFocusedEditor && ctx.keymap.shortcuts("pane.focus.left").includes(`ctrl+${event.name}`) && canRun("pane.focus.left")) {
        take()
        return ctx.keymap.dispatch("pane.focus.left")
      }
      if (!ready() || inRightPane(renderer.currentFocusedRenderable)) return
      const typing = screen.ev === "insert" ? undefined : field()
      if (typing) {
        if (event.name !== "escape") return
        take()
        return hold()
      }
      const out = event.name === "escape" || (event.ctrl && event.name === "[")
      if (screen.ev === "insert") {
        // Escape also ends shell mode, and the message box can lose the keyboard to something else
        if (!out || shell || !renderer.currentFocusedEditor) return
        leave()
        // OpenCode's own stop key is Escape until the user moves it
        if (event.ctrl || !ctx.keymap.shortcuts("session.interrupt").some((key) => /^esc/i.test(key))) take()
        return
      }
      if (out) {
        if (screen.ev === "read" && !event.ctrl && ctx.keymap.shortcuts("session.interrupt").some((key) => /^esc/i.test(key))) return
        take()
        return press("escape")
      }
      if (event.ctrl && (event.name === "d" || event.name === "u")) {
        take()
        return press(event.name)
      }
      if (event.ctrl || event.meta || event.option || event.super || ctx.keymap.pending().length > 0) return
      const key = typed(event)
      if (key.length !== 1 && !KEEP.has(key)) return
      take()
      press(key)
    }

    // ── Drawing ─────────────────────────────────────────────────────
    /** Everything on screen but the chat, or only what is around the message box while nothing is in front of it. */
    function* aroundChat(): Generator<Renderable> {
      const roots: Renderable[] = []
      if (ctx.keymap.mode.current() !== "base") roots.push(renderer.root)
      else {
        roots.push(...composers())
      }
      while (roots.length) {
        const node = roots.pop()
        if (!node?.visible || node === chat) continue
        yield node
        for (const child of node.getChildren()) roots.push(child as Renderable)
      }
    }
    const showKeys = (): void => {
      let changed = false
      for (const node of aroundChat()) {
        if (node instanceof TextRenderable && relabel(node, (id) => ctx.keymap.shortcuts(id)[0])) changed = true
      }
      if (changed) renderer.requestRender()
    }

    const paint = (buffer: OptimizedBuffer): void => {
      showKeys()
      if (card && card.visible !== ready()) card.visible = ready()
      if (quits && ready()) setTimeout(quit, 0)
      if (screen.ev === "insert" || !ready()) return
      // Another session or the start page has a message box of its own
      if (renderer.currentFocusedEditor && renderer.currentFocusedEditor !== editor && !field()) {
        hold()
        renderer.requestRender()
      }
      if (inSession()) paintChat(buffer)
    }

    const paintChat = (buffer: OptimizedBuffer): void => {
      const box = findChat()
      const area = bounds()
      if (!box || !area) return
      read(buffer)
      // The cursor stays with its text as the chat scrolls or grows
      if (cursor) cursor = { x: cursor.x, y: cursor.y - (box.scrollTop - scrolled) }
      scrolled = box.scrollTop
      if (!cursor) {
        cursor = nearestText(rows, { x: 0, y: area.bottom })
        column = cursor?.x ?? 0
      } else if (!card && next.length === 0 && (cursor.y < area.top || cursor.y > area.bottom || lineStart(rows[cursor.y]) === undefined)) {
        cursor = nearestText(rows, { x: column, y: Math.min(Math.max(cursor.y, area.top), area.bottom) })
      }
      if (box.viewport.width !== wide) {
        const boxes = wide ? around?.boxes : undefined
        wide = box.viewport.width
        if (boxes) followFold(() => boxes.find((node) => !node.isDestroyed))
      } else if (cursor && next.length === 0) {
        const at = `${cursor.x}:${cursor.y + box.scrollTop}`
        if (at !== around?.at) around = { at, boxes: boxesAt(cursor) }
      }
      const waiting = next
      next = []
      for (const run of waiting) run()
      if (next.length) renderer.requestRender()

      const { accent, bg, warning, text, raisedHigh } = palette()
      if (screen.ev === "hints") {
        for (const { label, at } of screen.hints) {
          if (!label.startsWith(screen.typed)) continue
          const left = label.slice(screen.typed.length).toUpperCase()
          // Before a text, so that its first letters stay readable
          const x = Math.max(area.left, at.x - left.length - 1)
          buffer.drawText(left, x, at.y, bg, warning, TextAttributes.BOLD)
        }
        const what = ` ${WHAT[screen.pick]} `
        buffer.drawText(what, Math.max(0, Math.floor((buffer.width - what.length) / 2)), area.top, text, raisedHigh)
        return
      }
      if (!cursor || (card && holds(card, cursor)) || cursor.y < area.top || cursor.y > area.bottom) return
      buffer.drawText(rows[cursor.y]?.[cursor.x] || " ", cursor.x, cursor.y, bg, accent)
    }

    renderer.addPostProcessFn(paint)
    renderer.keyInput.prependListener("keypress", onKey)
    renderer.on("resize", openCard)
    renderer.stdin.on("data", onMouse)

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-keys.toggle",
          title: "Vim keys: Turn on or off",
          description: "Escape leaves the message box; ? there shows all keys",
          group: "Keys",
          palette: true,
          slash: { name: "vim" },
          run: async () => {
            const on = prefs.on === false
            if (!on) compose()
            await updatePrefs((draft) => {
              draft.on = on
            })
            show(screen)
            toast(on ? "Vim keys are on. Escape leaves the message box, ? shows all keys" : "Vim keys are off")
          },
        },
      ],
    }))

    // Only so that the command palette shows these shortcuts: the mode never comes on, `follow` runs them.
    // They need the command's own keybind in cli.json to be "none".
    ctx.keymap.layer(() => ({
      mode: "opencode-keys.shown",
      commands: prefs.on === false ? [] : shortcuts().map((shortcut) => ({ ...shortcut, run: () => false as const })),
    }))

    return () => {
      loaded[LOADED] = false
      renderer.removePostProcessFn(paint)
      renderer.keyInput.off("keypress", onKey)
      renderer.off("resize", openCard)
      renderer.stdin.off("data", onMouse)
      card?.destroyRecursively()
      if (screen.ev !== "insert") compose()
    }
  },
})
