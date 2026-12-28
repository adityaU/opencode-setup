// Rounded corners for what is taller than a row, and for everything OpenCode draws itself: messages, the
// message box, menus, dialogs, notices.
//
// Plugins can't change how OpenCode's own boxes are built, so this paints over the finished screen. The boxes
// say where a corner may be, and the screen whether there is one: a corner covered by something else, or one
// where two boxes of the same colour meet, is left alone.
//
// OpenCode tells its boxes apart by a coloured bar down their left side. Those are taken out, and a box gets a
// touch of its bar's colour instead: your messages that of the agent, an error red. The message box stays plain,
// as it names the agent itself.
//
// Pictures get round corners as well, and those attached to a message their own shape: OpenCode cuts them square.
// They go beside a short message, and the empty first and last row of these boxes are drawn half as high.
//
// A corner is a picture of one cell where the terminal shows those, with the same curve as the round ends of
// a button, and otherwise the character that comes closest.

import { BoxRenderable, type CliRenderer, ImageRenderable, NativeImage, type OptimizedBuffer, type Renderable, resolveImageRenderProtocol, RGBA, TextRenderable } from "@opentui/core"
import { EDGES, mix, painter } from "./panel.ts"
import type { TuiPalette } from "./theme.ts"

const SPACE = 0x20
/** A bar as part of a box: heavy, light, or along the edge. */
const BARS: ReadonlySet<number> = new Set([0x2503, 0x2502, 0x258e])
/** The message box ends in half a row: a short bar, then upper halves. */
const BAR_END = 0x2579
const HALF = 0x2580
const [LOWER, UPPER] = ["▄", "▀"]
const SLIM_EDGES: Record<keyof typeof EDGES, string> = { ...EDGES, topLeft: "▗", topRight: "▖", bottomLeft: "▝", bottomRight: "▘" }
/** How the cells of a picture start. */
const PICTURE = 0x4
/** How much of its bar's colour a box takes. */
const TINT = 0.08

interface Rect {
  readonly left: number
  readonly right: number
  readonly top: number
  readonly bottom: number
}
/** A box as it grows with what belongs to it. */
interface Shape {
  left: number
  right: number
  top: number
  bottom: number
  /** Its colour when its first and last row are empty, and shown half as high. */
  slim?: RGBA
  /** What the boxes around it let show. */
  readonly clip: Rect
  /** How far to the front it is, and whether it hides what is behind. */
  readonly layer: number
  readonly solid: boolean
  /** The filled box it is in. */
  readonly around: Rect | undefined
  /** The columns beside it that hold a bar made of text. */
  readonly bars: readonly number[]
}

const rect = (node: Renderable): Rect => ({ left: node.x, right: node.x + node.width - 1, top: node.y, bottom: node.y + node.height - 1 })
const holds = ({ left, right, top, bottom }: Rect, x: number, y: number): boolean => x >= left && x <= right && y >= top && y <= bottom
const isBar = (node: unknown): node is TextRenderable => node instanceof TextRenderable && node.width === 1 && node.plainText === "┃"

/** Whether a box has lines at its sides only. */
const isBarred = ({ border }: BoxRenderable): boolean => Array.isArray(border) && border.includes("left") && !border.includes("top") && !border.includes("bottom")

/** Where a box shows on screen, or nothing when it doesn't. */
function shapeOf(box: BoxRenderable, screen: Rect): Shape | undefined {
  if (box.isDestroyed || !box.visible || box.width < 3) return undefined
  const own = rect(box)
  if (own.bottom < 0 || own.top > screen.bottom) return undefined
  // A picture fills its box, and would lose its corners
  if (box.getChildren().some((child) => child instanceof ImageRenderable)) return undefined
  let clip = screen
  let around: Rect | undefined
  let layer = box.zIndex
  for (let node = box.parent; node; node = node.parent) {
    if (!node.visible) return undefined
    layer = Math.max(layer, node.zIndex)
    if (!around && node instanceof BoxRenderable && node.backgroundColor.a > 0 && !(node.x === box.x && node.y === box.y && node.width === box.width && node.height === box.height)) around = rect(node)
    if (node.overflow === "visible") continue
    const { left, right, top, bottom } = rect(node)
    clip = { left: Math.max(clip.left, left), right: Math.min(clip.right, right), top: Math.max(clip.top, top), bottom: Math.min(clip.bottom, bottom) }
  }
  if (own.bottom < clip.top || own.top > clip.bottom) return undefined
  const bars = box.parent?.getChildren().filter(isBar).map((bar) => bar.x) ?? []
  return { ...own, clip, layer, solid: box.backgroundColor.a === 1, around, bars }
}

/** Tells of each box with a fill or a line: OpenCode sets theirs after making them, so by the property, and `round` of ours. */
const PATCHED = Symbol.for("opencode-inline-ui.boxes")
/** The same for each picture, by its source. */
const PATCHED_IMAGES = Symbol.for("opencode-inline-ui.images")

function onFill(found: (node: BoxRenderable | ImageRenderable) => void): () => void {
  const shared = globalThis as { [PATCHED]?: boolean; [PATCHED_IMAGES]?: boolean }
  const source = Object.getOwnPropertyDescriptor(ImageRenderable.prototype, "source")
  if (!shared[PATCHED_IMAGES] && source?.set) {
    const { set } = source
    Object.defineProperty(ImageRenderable.prototype, "source", {
      ...source,
      set(this: ImageRenderable, value: unknown) {
        set.call(this, value)
        painter().found?.(this)
      },
    })
    shared[PATCHED_IMAGES] = true
  }
  if (!shared[PATCHED]) {
    for (const name of ["backgroundColor", "border"] as const) {
      const own = Object.getOwnPropertyDescriptor(BoxRenderable.prototype, name)
      if (!own?.set) continue
      const { set } = own
      Object.defineProperty(BoxRenderable.prototype, name, {
        ...own,
        set(this: BoxRenderable, value: unknown) {
          set.call(this, value)
          painter().found?.(this)
        },
      })
    }
    shared[PATCHED] = true
  }
  const current = painter()
  current.found = found
  return () => {
    if (current.found === found) current.found = undefined
  }
}

type Corner = "topLeft" | "topRight" | "bottomLeft" | "bottomRight"
/** Pictures kept, one for each corner and pair of colours, before starting over. */
const MAX_PICTURES = 96
/** Samples along each side of a pixel on the curve. */
const SAMPLES = 4
/** Some terminals count in points, which are two or more pixels; the picture is made at least this wide. */
const MIN_WIDTH = 16

/** Cells of a box with a round corner. They hold the box's colour too, as nothing shows under a picture. */
class Pictures {
  private readonly made = new Map<string, NativeImage>()
  constructor(private readonly renderer: CliRenderer) {}

  /** One cell in pixels, or nothing when the terminal shows no pictures. */
  private cell(): { width: number; height: number } | undefined {
    const { resolution, capabilities, terminalWidth, terminalHeight } = this.renderer
    if (!resolution || resolveImageRenderProtocol("auto", capabilities, true) !== "kitty") return undefined
    const [width, height] = [Math.round(resolution.width / terminalWidth), Math.round(resolution.height / terminalHeight)]
    if (width < 4 || height < width || height > 128) return undefined
    const scale = Math.ceil(MIN_WIDTH / width)
    return { width: width * scale, height: height * scale }
  }

  /** Without a fill the corner lets through what is under it. */
  of(corner: Corner, fill: RGBA | undefined, page: RGBA, slim = false): NativeImage | undefined {
    const cell = this.cell()
    if (!cell) return undefined
    const [inner, outer] = [fill?.toInts(), page.toInts()]
    const key = `${corner}${slim ? " slim" : ""} ${inner} ${outer} ${cell.width}x${cell.height}`
    const known = this.made.get(key)
    if (known) return known
    const { width, height } = cell
    const pixels = new Uint8Array(width * height * 4)
    // A quarter circle as wide as the cell, which is what the round ends have
    const start = slim ? height / 2 : 0
    const cutAt = (x: number, row: number): boolean => {
      const y = row - start
      return y < 0 || (y < width && (width - x) ** 2 + (width - y) ** 2 > width ** 2)
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        let cut = 0
        for (let n = 0; n < SAMPLES ** 2; n++) if (cutAt(x + ((n % SAMPLES) + 0.5) / SAMPLES, y + (Math.floor(n / SAMPLES) + 0.5) / SAMPLES)) cut++
        const [toX, toY] = [corner.endsWith("Left") ? x : width - 1 - x, corner.startsWith("top") ? y : height - 1 - y]
        const at = (toY * width + toX) * 4
        for (let c = 0; c < 3; c++) pixels[at + c] = inner ? Math.round(inner[c] + ((outer[c] - inner[c]) * cut) / SAMPLES ** 2) : outer[c]
        pixels[at + 3] = inner ? 255 : Math.round((255 * cut) / SAMPLES ** 2)
      }
    }
    const picture = NativeImage.fromRgba(pixels, width, height, width * 4, { owner: this.renderer.nativeScene.resourceContext })
    this.made.set(key, picture)
    return picture
  }

  /** Between frames, as a frame may still show any of them. */
  trim(): void {
    if (this.made.size > MAX_PICTURES) this.clear()
  }

  clear(): void {
    for (const picture of this.made.values()) picture.dispose()
    this.made.clear()
  }
}

/** The cells of a finished screen. */
class Screen {
  private readonly planes: OptimizedBuffer["buffers"]
  private readonly stride: number
  constructor(
    private readonly buffer: OptimizedBuffer,
    readonly width: number,
    readonly height: number,
    private readonly pictures: Pictures,
  ) {
    this.planes = buffer.buffers
    this.stride = this.planes.bg.length / this.planes.char.length
  }
  has(x: number, y: number): boolean {
    return x >= 0 && y >= 0 && x < this.width && y < this.height
  }
  char(x: number, y: number): number {
    return this.has(x, y) ? this.planes.char[y * this.width + x] : -1
  }
  private color(plane: Uint16Array, x: number, y: number): RGBA {
    const at = (y * this.width + x) * this.stride
    return RGBA.fromArray(plane.slice(at, at + this.stride))
  }
  fg(x: number, y: number): RGBA {
    return this.color(this.planes.fg, x, y)
  }
  bg(x: number, y: number): RGBA {
    return this.color(this.planes.bg, x, y)
  }
  set(x: number, y: number, char: string, fg: RGBA, bg: RGBA): void {
    this.buffer.setCell(x, y, char, fg, bg)
  }
  /** Gives every cell of an area that has the first colour the second. */
  recolor({ left, right, top, bottom }: Rect, from: RGBA, to: RGBA): void {
    const { bg } = this.planes
    const { stride, width } = this
    const [old, fresh] = [from.buffer, to.buffer]
    for (let y = top; y <= bottom; y++) {
      for (let at = (y * width + left) * stride, end = (y * width + right) * stride; at <= end; at += stride) {
        let i = 0
        while (i < stride && bg[at + i] === old[i]) i++
        if (i === stride) for (i = 0; i < stride; i++) bg[at + i] = fresh[i]
      }
    }
  }
  corner(x: number, y: number, name: keyof typeof EDGES, fill: RGBA, page: RGBA, slim = false): void {
    const picture = name === "endLeft" || name === "endRight" ? undefined : this.pictures.of(name, fill, page, slim)
    if (!picture) return this.set(x, y, slim ? SLIM_EDGES[name] : EDGES[name], fill, page)
    this.buffer.drawImage(picture, x, y, 1, 1)
  }
  /** Whether a cell shows part of a picture, with nothing over it. */
  isPicture(x: number, y: number): boolean {
    return this.char(x, y) >>> 28 === PICTURE
  }
  /** Takes a corner off a picture. */
  cutPicture(x: number, y: number, name: Corner, page: RGBA): void {
    const picture = this.pictures.of(name, undefined, page)
    if (picture) this.buffer.drawImage(picture, x, y, 1, 1)
  }
}

const NEAR = 0.012
const same = (a: RGBA, b: RGBA): boolean =>
  Math.abs(a.r - b.r) < NEAR && Math.abs(a.g - b.g) < NEAR && Math.abs(a.b - b.b) < NEAR && Math.abs(a.a - b.a) < NEAR

/** The part of a box that OpenCode colours under the mouse, as in your messages. It leaves out the bar and pictures. */
function hovered(box: BoxRenderable): BoxRenderable | undefined {
  const listens = (node: Renderable): boolean => Boolean((node as unknown as { _mouseListeners?: { over?: unknown } })._mouseListeners?.over)
  for (const child of box.getChildren()) if (child instanceof BoxRenderable && child.backgroundColor.a > 0 && listens(child)) return child
  return undefined
}

/** Turns the bar of a box into a touch of its colour, and takes in the half row under the message box. */
function unbar(screen: Screen, box: BoxRenderable, shape: Shape, page: RGBA): void {
  const { left, right, clip } = shape
  const area = { left: Math.max(left, clip.left), right: Math.min(right, clip.right), top: Math.max(shape.top, clip.top), bottom: Math.min(shape.bottom, clip.bottom) }
  let first = area.top
  while (first <= area.bottom && !BARS.has(screen.char(left, first))) first++
  if (first > area.bottom || area.left > left || area.right <= left) return
  const bar = screen.fg(left, first)
  const fill = screen.bg(left + 1, first)

  const y = shape.bottom + 1
  const isMessageBox = screen.char(left, y) === BAR_END && screen.char(right, y) === HALF && same(screen.fg(right, y), fill)
  let color = fill
  if (!isMessageBox) {
    const part = hovered(box)
    const under = part ? screen.bg(Math.min(Math.max(part.x, left + 1), right), Math.min(Math.max(part.y, area.top), area.bottom)) : fill
    color = mix(under.a > 0 ? under : page, bar, TINT)
    screen.recolor(area, fill, color)
    screen.recolor(area, under, color)
  }
  for (const [x, from] of [[left, left + 1], [right, right - 1]] as const) {
    for (let y = area.top; y <= area.bottom; y++) if (BARS.has(screen.char(x, y))) screen.set(x, y, " ", screen.bg(from, y), screen.bg(from, y))
  }
  if (!isMessageBox) {
    // What has another colour is over the box, such as a menu
    const isEmpty = (y: number): boolean => {
      for (let x = area.left; x <= area.right; x++) if (screen.char(x, y) !== SPACE && same(screen.bg(x, y), color)) return false
      return true
    }
    if (shape.bottom - shape.top > 1 && [shape.top, shape.bottom].every((y) => y < area.top || y > area.bottom || isEmpty(y))) shape.slim = color
    return
  }
  for (let x = left; x <= right; x++) screen.set(x, y, " ", fill, fill)
  shape.bottom = y
}

/** Takes in the bars beside a box that isn't inside the lines itself, as beside the rows of a menu. */
function join(screen: Screen, shape: Shape): void {
  const { top, bottom, clip } = shape
  for (const [side, by] of [["left", -1], ["right", 1]] as const) {
    const [x, from] = [shape[side] + by, shape[side]]
    let bars = 0
    for (let y = Math.max(top, clip.top); y <= Math.min(bottom, clip.bottom); y++) {
      if (!shape.bars.includes(x) && !BARS.has(screen.char(x, y))) continue
      const fill = screen.bg(from, y)
      screen.set(x, y, " ", fill, fill)
      bars++
    }
    if (bars > 0) shape[side] = x
  }
}

/** Draws the first and last row of a box half as high, with round corners. */
function slimEnds(screen: Screen, { left, right, top, bottom, clip }: Shape, fill: RGBA, page: RGBA, cuts: (() => void)[]): void {
  for (const [y, char, end] of [[top, LOWER, "top"], [bottom, UPPER, "bottom"]] as const) {
    if (!holds(clip, left, y)) continue
    const beside = screen.has(left - 1, y) ? screen.bg(left - 1, y) : page
    const behind = beside.a > 0 ? beside : page
    cuts.push(() => {
      for (let x = left; x <= right; x++) {
        if (screen.char(x, y) !== SPACE || !same(screen.bg(x, y), fill)) continue
        if (x === left) screen.corner(x, y, `${end}Left`, fill, behind, true)
        else if (x === right) screen.corner(x, y, `${end}Right`, fill, behind, true)
        else screen.set(x, y, char, fill, behind)
      }
    })
  }
}

/** Adds the corners of a box to `cuts`; they are drawn last, as a corner here would look like an edge to the next box. */
function corners(screen: Screen, shape: Shape, page: RGBA, over: readonly Shape[], cuts: (() => void)[]): void {
  const { left, right, top, bottom, clip, around } = shape
  const free = (x: number, y: number): boolean => holds(clip, x, y) && screen.char(x, y) === SPACE && !over.some((box) => holds(box, x, y))
  /** What is above or below, when it isn't more of the box. */
  const beyond = (x: number, y: number, by: number): RGBA | undefined => {
    if (!screen.has(x, y + by)) return undefined
    const other = screen.bg(x, y + by)
    return same(other, screen.bg(x, y)) ? undefined : other
  }
  const paint = (x: number, y: number, name: keyof typeof EDGES, behind: RGBA): void => {
    const fill = screen.bg(x, y)
    cuts.push(() => screen.corner(x, y, name, fill, behind.a > 0 ? behind : page))
  }
  for (const [x, out, name] of [[left, left - 1, "Left"], [right, right + 1, "Right"]] as const) {
    const above = free(x, top) ? beyond(x, top, -1) : undefined
    const below = free(x, bottom) ? beyond(x, bottom, 1) : undefined
    if (top === bottom) {
      if (above && below && same(above, below)) paint(x, top, `end${name}`, above)
      // The first or last row of a menu, whose rows are boxes of their own; the next one may be marked
      else if (above && screen.has(out, top) && same(above, screen.bg(out, top))) paint(x, top, `top${name}`, above)
      else if (below && screen.has(out, top) && same(below, screen.bg(out, top))) paint(x, top, `bottom${name}`, below)
      continue
    }
    const goesOn = (y: number): boolean => screen.has(out, y) && same(screen.bg(out, y), screen.bg(x, y))
    // A box along the side of the one it is in, such as the last part of a dialog, only shares its corners
    const flush = around !== undefined && x === (name === "Left" ? around.left : around.right)
    if (above && !goesOn(top) && !(flush && top !== around.top)) paint(x, top, `top${name}`, above)
    if (below && !goesOn(bottom) && !(flush && bottom !== around.bottom)) paint(x, bottom, `bottom${name}`, below)
  }
}

/** The most rows and columns of a picture attached to a message, and columns when there are more of them. */
const THUMB = { rows: 5, cols: 32, colsOfMany: 18 }
/** The columns a message needs to go beside its pictures. */
const MIN_TEXT = 24

const boxesIn = (node: Renderable): BoxRenderable[] => node.getChildren().filter((child): child is BoxRenderable => child instanceof BoxRenderable)
const hasPicture = (node: Renderable): boolean => node.getChildren().some((child) => child instanceof ImageRenderable)

/**
 * Gives a thumbnail the shape of its picture. OpenCode's are twice as wide as high in cells, with the rest cut off.
 * It goes by the window and the picture only, not by the size the thumbnail has: that may be one from here.
 */
function fitThumb(image: ImageRenderable, windowRows: number): void {
  const tile = image.parent
  const row = tile?.parent
  if (image.fit !== "cover" || !(tile instanceof BoxRenderable) || !row) return
  const rows = Math.max(2, Math.min(THUMB.rows, Math.floor(windowRows / 4)))
  const tiles = boxesIn(row)
  // What isn't a picture, such as "+2 more", is as high as they may be
  for (const other of tiles) if (other.height > rows && !hasPicture(other)) other.height = rows
  const picture = image.image
  if (!picture || picture.width < 1 || picture.height < 1) {
    if (tile.height > rows) tile.height = rows
    return
  }
  const around = row.parent?.parent?.width || 80
  const shape = (picture.width / picture.height) * image.cellAspectRatio
  const cols = Math.max(4, tiles.length > 1 ? Math.min(THUMB.colsOfMany, Math.floor((around - 5) / tiles.length) - 1) : Math.min(THUMB.cols, Math.floor(around * 0.45)))
  const height = Math.max(1, Math.floor(Math.min(rows, cols / shape)))
  const width = Math.min(cols, Math.max(2, Math.round(height * shape)))
  if (tile.width !== width) tile.width = width
  if (tile.height !== height) tile.height = height
}

/** The chip under a message that names a picture, which is there to see already. */
const PICTURE_CHIP = /^ file\s.*\.(png|jpe?g|gif|webp)\s*$/is
/** How each message with pictures is laid out now. */
const layouts = new WeakMap<BoxRenderable, "beside" | "above">()

/** The rows a text takes in so many columns. */
function rowsOf(node: Renderable, cols: number): number {
  if (!node.visible) return 0
  const { plainText, content } = node as unknown as { plainText?: unknown; content?: unknown }
  const text = typeof plainText === "string" ? plainText : typeof content === "string" ? content : undefined
  if (text !== undefined) return text.trim() ? text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / cols)), 0) : 0
  return node.getChildren().reduce((sum, child) => sum + rowsOf(child as Renderable, cols), 0)
}

/** Puts the pictures of a message beside its text when that is short, else right above it. */
function layOut(image: ImageRenderable): void {
  const row = image.parent?.parent
  const strip = row?.parent
  const message = strip?.parent
  if (!row || !(strip instanceof BoxRenderable) || !(message instanceof BoxRenderable) || !isBarred(message) || !image.image) return
  const body = hovered(message)
  if (!body || body === strip) return
  for (const list of boxesIn(body)) {
    const chips = list.getChildren()
    for (const chip of chips) if (chip instanceof TextRenderable && chip.visible && PICTURE_CHIP.test(chip.plainText)) chip.visible = false
    if (list.visible && chips.length > 0 && chips.some((chip) => chip instanceof TextRenderable) && !chips.some((chip) => chip instanceof TextRenderable && chip.visible)) list.visible = false
  }
  const tiles = boxesIn(row)
  const taken = tiles.reduce((sum, tile) => sum + tile.width + 1, -1)
  const cols = message.width - taken - 6
  const tallest = Math.max(...tiles.map((tile) => tile.height))
  const layout = cols >= MIN_TEXT && rowsOf(body, cols) <= Math.max(3, tallest + 1) ? "beside" : "above"
  if (layouts.get(message) === layout) return
  layouts.set(message, layout)
  const beside = layout === "beside"
  message.flexDirection = beside ? "row" : "column"
  strip.paddingRight = beside ? 0 : 2
  strip.paddingBottom = beside ? 1 : 0
  body.flexGrow = beside ? 1 : 0
  body.flexShrink = beside ? 1 : 0
  body.flexBasis = beside ? 0 : "auto"
}

/** Rounds a picture, where it isn't covered or scrolled away. */
function roundPicture(screen: Screen, image: ImageRenderable, page: RGBA, cuts: (() => void)[]): void {
  if (!image.image) return
  const { width, height } = image.fit === "cover" ? image : image.getFittedSize(image.width, image.height)
  if (width < 3 || height < 2) return
  const left = image.x + Math.floor((image.width - width) / 2)
  const top = image.y + Math.floor((image.height - height) / 2)
  const [right, bottom] = [left + width - 1, top + height - 1]
  for (const [x, out, side] of [[left, left - 1, "Left"], [right, right + 1, "Right"]] as const) {
    for (const [y, end] of [[top, "top"], [bottom, "bottom"]] as const) {
      if (!screen.isPicture(x, y)) continue
      const behind = screen.has(out, y) ? screen.bg(out, y) : page
      cuts.push(() => screen.cutPicture(x, y, `${end}${side}`, behind.a > 0 ? behind : page))
    }
  }
}

const isShown = (node: Renderable): boolean => {
  for (let at: Renderable | null = node; at; at = at.parent) if (!at.visible) return false
  return true
}

export function roundScreen(renderer: CliRenderer, palette: () => TuiPalette): () => void {
  const boxes = new Set<BoxRenderable>()
  const images = new Set<ImageRenderable>()
  const pictures = new Pictures(renderer)
  const add = (box: BoxRenderable | ImageRenderable): void => {
    if (box instanceof ImageRenderable) images.add(box)
    else if (box.backgroundColor.a > 0 || isBarred(box)) boxes.add(box)
  }
  const off = onFill(add)
  const walk = (node: Renderable): void => {
    if (node instanceof BoxRenderable || node instanceof ImageRenderable) add(node)
    for (const child of node.getChildren()) walk(child as Renderable)
  }
  walk(renderer.root)

  const paint = (buffer: OptimizedBuffer): void => {
    const { width, height } = buffer
    const all: Rect = { left: 0, right: width - 1, top: 0, bottom: height - 1 }
    const shapes: Shape[] = []
    const barred: [BoxRenderable, Shape][] = []
    for (const box of boxes) {
      if (box.isDestroyed) boxes.delete(box)
      const bars = isBarred(box)
      if (!bars && box.backgroundColor.a === 0) continue
      const shape = shapeOf(box, all)
      // As tall as the screen, a line is between two halves of it
      if (!shape || (bars && box.height >= height)) continue
      shapes.push(shape)
      if (bars) barred.push([box, shape])
    }
    pictures.trim()
    const shown: ImageRenderable[] = []
    for (const image of images) {
      if (image.isDestroyed) images.delete(image)
      else if (isShown(image)) shown.push(image)
    }
    if (shapes.length === 0 && shown.length === 0) return
    const screen = new Screen(buffer, width, height, pictures)
    const page = palette().bg
    for (const [box, shape] of barred) unbar(screen, box, shape, page)
    for (const shape of shapes) join(screen, shape)
    const cuts: (() => void)[] = []
    const slim = shapes.filter((shape) => shape.slim)
    // Such as a dialog
    const front = shapes.filter((shape) => shape.solid && shape.layer > 0)
    for (const shape of shapes) {
      if (shape.slim) slimEnds(screen, shape, shape.slim, page, cuts)
      // What reaches the end of such a box has its corners
      else if (!slim.some((box) => holds(box, shape.left, shape.top) && holds(box, shape.right, shape.bottom) && (shape.top === box.top || shape.bottom === box.bottom))) corners(screen, shape, page, front.filter((box) => box.layer > shape.layer), cuts)
    }
    for (const image of shown) {
      fitThumb(image, height)
      layOut(image)
      roundPicture(screen, image, page, cuts)
    }
    for (const draw of cuts) draw()
  }
  renderer.addPostProcessFn(paint)
  renderer.requestRender()
  return () => {
    off()
    renderer.removePostProcessFn(paint)
    pictures.clear()
    renderer.requestRender()
  }
}
