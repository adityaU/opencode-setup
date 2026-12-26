// Clickable links inside text, table cells and Markdown: which link, if any, is under the pointer.

import os from "node:os"
import path from "node:path"
import {
  MarkdownRenderable,
  TextAttributes,
  TextTableRenderable,
  type CliRenderer,
  type MarkdownInlineSpan,
  type MarkdownOptions,
  type MouseEvent,
  type Renderable,
  type RGBA,
  type TextChunk,
  type TextTableOptions,
} from "@opentui/core"
import { parseInlineRich } from "./format.ts"

type OpenTarget = (target: string) => void
interface Cell {
  readonly rowIdx: number
  readonly colIdx: number
}

/** A second click on the same link within this is a double click, not a second request. */
const REOPEN_MS = 600

const targets = new WeakMap<TextChunk, string>()

export function linkChunk(chunk: TextChunk, target: string): TextChunk {
  targets.set(chunk, target)
  return chunk
}

const targetOf = (chunk: TextChunk): string | undefined => targets.get(chunk) ?? chunk.link?.url

/** The target of the chunk holding `offset`, with chunks measured by `size`. */
function targetAt(chunks: readonly TextChunk[], offset: number, size: (text: string) => number): string | undefined {
  let end = 0
  for (const chunk of chunks) {
    end += size(chunk.text)
    if (offset < end) return targetOf(chunk)
  }
  return undefined
}

let lastOpened = { target: "", at: 0 }
function openOnce(open: OpenTarget, target: string): void {
  const now = Date.now()
  if (target === lastOpened.target && now - lastOpened.at < REOPEN_MS) return
  lastOpened = { target, at: now }
  open(target)
}

/** Mouse handlers that run `click` on a press and release in one place, so selecting text opens nothing. */
function clickHandlers(click: (ev: MouseEvent) => boolean): { onMouseDown: (ev: MouseEvent) => void; onMouseUp: (ev: MouseEvent) => void } {
  let down: { readonly x: number; readonly y: number } | undefined
  return {
    onMouseDown: (ev) => {
      down = ev.button === 0 ? { x: ev.x, y: ev.y } : undefined
    },
    onMouseUp: (ev) => {
      const still = down?.x === ev.x && down.y === ev.y
      down = undefined
      if (still && click(ev)) ev.stopPropagation()
    },
  }
}

const utf8 = new TextEncoder()
const byteLength = (text: string): number => utf8.encode(text).length

/** Handlers for a text renderable showing `chunks`; none when it has no links. */
export function linkHandlers(opts: {
  readonly renderer: CliRenderer
  readonly open: OpenTarget
  readonly self: () => Renderable
  readonly chunks: readonly TextChunk[]
}): Partial<ReturnType<typeof clickHandlers>> {
  const { chunks } = opts
  if (!chunks.some(targetOf)) return {}
  return clickHandlers((ev) => {
    const byte = opts.renderer.nativeScene.textByteAt(opts.self(), ev.x, ev.y)
    const target = byte === undefined ? undefined : targetAt(chunks, byte, byteLength)
    if (target) openOnce(opts.open, target)
    return target !== undefined
  })
}

/** The parts of OpenTUI's table that say what is drawn where. It has no public way to ask. */
interface TableInternals {
  getCellAtLocalPosition(x: number, y: number): Cell | null
  readonly _layout: { readonly columnOffsets: readonly number[]; readonly rowOffsets: readonly number[] }
  readonly _cells: readonly (readonly {
    readonly textBufferView: {
      setLocalSelection(anchorX: number, anchorY: number, focusX: number, focusY: number): boolean
      getSelectedText(): string
      resetLocalSelection(): void
    }
  }[])[]
}

function cellAt(table: TextTableRenderable, ev: MouseEvent): Cell | undefined {
  return (table as unknown as TableInternals).getCellAtLocalPosition(ev.x - table.x, ev.y - table.y) ?? undefined
}

function tableTargetAt(table: TextTableRenderable, cell: Cell, ev: MouseEvent): string | undefined {
  const chunks = table.content[cell.rowIdx]?.[cell.colIdx]
  if (!chunks?.some(targetOf)) return undefined
  const inner = table as unknown as TableInternals
  const view = inner._cells[cell.rowIdx]?.[cell.colIdx]?.textBufferView
  if (!view) return undefined
  const x = ev.x - table.x - ((inner._layout.columnOffsets[cell.colIdx] ?? 0) + 1 + table.cellPaddingX)
  const y = ev.y - table.y - ((inner._layout.rowOffsets[cell.rowIdx] ?? 0) + 1 + table.cellPaddingY)
  if (x < 0 || y < 0) return undefined
  // A selection knows how the cell wrapped: the text up to the pointer ends with the character under it
  view.setLocalSelection(x, y, x + 1, y)
  const onText = view.getSelectedText() !== ""
  view.setLocalSelection(0, 0, x, y)
  const before = view.getSelectedText()
  view.resetLocalSelection()
  return onText && before ? targetAt(chunks, before.length - 1, (text) => text.length) : undefined
}

/** A table whose cells' links open on a click. `onCell` gets the clicks that hit no link, and says if it used them. */
export function makeLinkedTable(
  renderer: CliRenderer,
  open: OpenTarget,
  options: TextTableOptions,
  onCell?: (cell: Cell) => boolean,
): TextTableRenderable {
  const table: TextTableRenderable = new TextTableRenderable(renderer, {
    ...options,
    ...clickHandlers((ev) => {
      const cell = cellAt(table, ev)
      if (!cell) return false
      const target = tableTargetAt(table, cell, ev)
      if (!target) return onCell?.(cell) ?? false
      openOnce(open, target)
      return true
    }),
  })
  return table
}

function fileUrl(raw: string, cwd?: string): string {
  const full = raw.startsWith("~/") ? path.join(os.homedir(), raw.slice(2)) : path.resolve(cwd ?? process.cwd(), raw)
  return `file://${encodeURI(full)}`
}

/** Markdown whose links open on a click, with file paths as links too. */
export function makeLinkedMarkdown(
  renderer: CliRenderer,
  open: OpenTarget,
  options: MarkdownOptions,
  style: { readonly color: RGBA; readonly cwd?: string },
): MarkdownRenderable {
  const linkSpan = (span: MarkdownInlineSpan): MarkdownInlineSpan[] => {
    if (span.link) return [{ ...span, target: span.link.url }]
    const tokens = parseInlineRich(span.code ? `\`${span.text}\`` : span.text)
    // Only paths are news here: Markdown has already read the rest, and its text must stay as it is
    if (!tokens.some((token) => token.filePath) || tokens.map((token) => token.text).join("") !== span.text) return [span]
    return tokens.map(({ text, filePath }) => {
      if (!filePath) return { ...span, text }
      const url = fileUrl(filePath, style.cwd)
      return { ...span, text, fg: style.color, attributes: (span.attributes ?? 0) | TextAttributes.UNDERLINE, link: { url }, target: url }
    })
  }
  const markdown: MarkdownRenderable = new MarkdownRenderable(renderer, {
    ...options,
    inlineHook: (spans) => spans.flatMap(linkSpan),
    ...clickHandlers((ev) => {
      const cell = ev.target instanceof TextTableRenderable ? cellAt(ev.target, ev) : undefined
      const target =
        ev.target instanceof TextTableRenderable ? cell && tableTargetAt(ev.target, cell, ev) : markdown.targetAt(ev.x, ev.y)
      if (target) openOnce(open, target)
      return target !== undefined
    }),
  })
  return markdown
}
