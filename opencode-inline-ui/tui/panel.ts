// Filled panels with rounded corners, in place of boxes drawn with lines: a line takes a whole row above and
// below, and its left edge sits half a cell away from everything that is filled.

import { RGBA, type BoxOptions, BoxRenderable, type ImageRenderable, type OptimizedBuffer, type Renderable, type RenderContext, TextAttributes, type TextChunk, TextRenderable } from "@opentui/core"
import { bold, chunk, styled, type TuiPalette } from "./theme.ts"

/** The columns between a panel's edge and its text. Everything in the chat keeps to it, so text lines up. */
export const INSET = 2

/**
 * The round ends of a box of one row, and the corners of a taller one. No character has a quarter circle that
 * fills its cell, so the corners are cut off straight where `corners.ts` can't draw pictures of round ones.
 */
export const EDGES = {
  endLeft: "\uE0B6",
  endRight: "\uE0B4",
  topLeft: "\u{1FB42}",
  topRight: "\u{1FB4D}",
  bottomLeft: "\u{1FB53}",
  bottomRight: "\u{1FB5E}",
} as const

/** Children that `clearChildren` keeps, such as a panel's title. */
const fixed = new WeakSet<Renderable>()

export function clearChildren(parent: BoxRenderable): void {
  for (const child of [...parent.getChildren()]) {
    if (fixed.has(child)) continue
    parent.remove(child)
    child.destroyRecursively()
  }
}

export function mix(base: RGBA, over: RGBA, amount: number): RGBA {
  const part = (a: number, b: number): number => a + (b - a) * amount
  return RGBA.fromValues(part(base.r, over.r), part(base.g, over.g), part(base.b, over.b), 1)
}

/** What is behind a box: the nearest filled box around it. */
function behind(box: Renderable, page: RGBA): RGBA {
  for (let around = box.parent; around; around = around.parent) {
    const fill = around instanceof BoxRenderable ? around.backgroundColor : undefined
    if (fill && fill.a > 0) return fill
  }
  return page
}

/** Set while `corners.ts` paints corners over the finished screen. Shared by all plugins, which load this file separately. */
const PAINTER = Symbol.for("opencode-inline-ui.corners")
export type Painter = { found?: (node: BoxRenderable | ImageRenderable) => void }
export const painter = (): Painter => ((globalThis as { [PAINTER]?: Painter })[PAINTER] ??= {})

/** Rounds the corners of a filled box. It needs an empty column on both sides. */
export function round<T extends BoxRenderable>(box: T, palette: TuiPalette): T {
  painter().found?.(box)
  box.renderAfter = (buffer: OptimizedBuffer): void => {
    const fill = box.backgroundColor
    const { width, height } = box
    if (!fill || fill.a === 0 || width < 2 || height < 1 || (height > 1 && painter().found)) return
    const page = behind(box, palette.bg)
    const [left, right, bottom] = [box.x, box.x + width - 1, box.y + height - 1]
    if (height === 1) {
      buffer.setCell(left, box.y, EDGES.endLeft, fill, page)
      buffer.setCell(right, box.y, EDGES.endRight, fill, page)
      return
    }
    buffer.setCell(left, box.y, EDGES.topLeft, fill, page)
    buffer.setCell(right, box.y, EDGES.topRight, fill, page)
    buffer.setCell(left, bottom, EDGES.bottomLeft, fill, page)
    buffer.setCell(right, bottom, EDGES.bottomRight, fill, page)
  }
  return box
}

/** A label with its own fill inside a line of text. */
export const pill = (label: string, fg: RGBA, fill: RGBA): TextChunk[] => [
  chunk(EDGES.endLeft, { fg: fill }),
  chunk(label, { fg, bg: fill, attributes: TextAttributes.BOLD }),
  chunk(EDGES.endRight, { fg: fill }),
]

/** Moves a block of the chat left, so the text in its panels starts where the chat's own text does. */
export function outdent<T extends Renderable>(block: T): T {
  block.marginLeft = -INSET
  block.width = "auto"
  return block
}

/** How many panels are around the ones being made now, so a panel in a panel can be told from it. */
let nesting = 0
const inside = new WeakMap<Renderable, number>()

/** Runs `add`, which puts widgets in `panel`; it may be long after the panel was made. */
export function nested(panel: Renderable, add: () => void): void {
  const before = nesting
  nesting = inside.get(panel) ?? before
  try {
    add()
  } finally {
    nesting = before
  }
}

export interface PanelOptions extends BoxOptions {
  readonly title?: string
  readonly titleColor?: RGBA
}

export function makePanel(renderer: RenderContext, palette: TuiPalette, options: PanelOptions = {}): BoxRenderable {
  const { title, titleColor, ...rest } = options
  const panel = round(
    new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      paddingX: INSET,
      backgroundColor: nesting % 2 === 0 ? palette.raised : palette.raisedHigh,
      ...rest,
    }),
    palette,
  )
  inside.set(panel, nesting + 1)
  if (title) {
    const heading = new TextRenderable(renderer, { content: styled([bold(title, titleColor ?? palette.text)]), wrapMode: "none", truncate: true })
    fixed.add(heading)
    panel.add(heading)
  }
  return panel
}

/** For plain content such as a list: a panel in the chat, so its text lines up with the rest, and nothing in a panel. */
export function makeInset(renderer: RenderContext, palette: TuiPalette): BoxRenderable {
  return nesting === 0 ? makePanel(renderer, palette) : new BoxRenderable(renderer, { flexDirection: "column", width: "100%" })
}

/** Colours a row while the mouse is on it, or the whole panel where the row is all there is of it. */
export function highlight(row: BoxRenderable, fill: RGBA): void {
  let restore = (): void => {}
  row.onMouseOver = () => {
    restore()
    let target = row
    for (let around = row.parent; around && around.y === row.y && around.height === row.height; around = around.parent) {
      if (around instanceof BoxRenderable && around.backgroundColor.a > 0) target = around
    }
    const before = target === row ? undefined : target.backgroundColor
    target.backgroundColor = fill
    restore = () => {
      restore = () => {}
      if (!target.isDestroyed) target.backgroundColor = before
    }
  }
  row.onMouseOut = () => restore()
  // A click can replace the row, which then hears no more of the mouse
  row.once("destroyed", () => restore())
}
