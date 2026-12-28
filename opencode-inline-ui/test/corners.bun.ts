// Corners painted on boxes that aren't this plugin's, laid out as OpenCode does. Run with: npm run test:tui
// @ts-nocheck
import { BoxRenderable, ImageRenderable, NativeImage, TextRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { expect, test } from "bun:test"
import { roundScreen } from "../tui/corners.ts"

const PAGE = "#0a0a0a"
const FILL = "#212121"
const BARS = { topLeft: "", topRight: "", bottomLeft: "╹", bottomRight: "", horizontal: " ", vertical: "┃", topT: "", bottomT: "", leftT: "", rightT: "", cross: "" }

/** The fills in each row of the last screen drawn. */
let fills: string[][] = []

async function draw(build: (box: (options?: object, children?: unknown[]) => BoxRenderable, text: (content: string) => TextRenderable) => BoxRenderable[], height = 8) {
  const { renderer, renderOnce, captureCharFrame, captureSpans } = await createTestRenderer({ width: 14, height })
  renderer.setBackgroundColor(PAGE)
  // OpenCode's boxes get their properties after they are made
  const box = (options = {}, children = []) => {
    const made = Object.assign(new BoxRenderable(renderer, {}), options)
    for (const child of children) made.add(child)
    return made
  }
  const off = roundScreen(renderer, () => ({ bg: renderer.backgroundColor }))
  renderer.root.add(box({ width: 12, marginLeft: 1, marginTop: 1 }, build(box, (content) => new TextRenderable(renderer, { content, wrapMode: "none" }))))
  await renderOnce()
  await renderOnce()
  const frame = captureCharFrame().split("\n").map((line) => line.trimEnd())
  fills = captureSpans().lines.slice(1).map((line) => line.spans.map((span) => span.bg.toInts().slice(0, 3).join(",")))
  off()
  renderer.destroy()
  return frame.slice(1)
}

test("the bar beside a message becomes part of it", async () => {
  const frame = await draw((box, text) => [
    box({ border: ["left"], customBorderChars: BARS }, [box({ backgroundColor: FILL, paddingTop: 1, paddingBottom: 1, paddingLeft: 1 }, [text("hi")])]),
  ])
  expect(frame.slice(0, 3)).toEqual([" ▗▄▄▄▄▄▄▄▄▄▄▖", "   hi", " ▝▀▀▀▀▀▀▀▀▀▀▘"])
})

test("the message box takes in the half row under it", async () => {
  const frame = await draw((box, text) => [
    box({ border: ["left"], customBorderChars: BARS }, [box({ backgroundColor: FILL, paddingTop: 1, paddingLeft: 1 }, [text("hi")])]),
    box({ height: 1, border: ["left"], customBorderChars: { ...BARS, vertical: "╹" } }, [
      box({ height: 1, border: ["bottom"], borderColor: FILL, customBorderChars: { ...BARS, horizontal: "▀" } }),
    ]),
  ])
  expect(frame.slice(0, 3)).toEqual([" \u{1FB42}          \u{1FB4D}", "   hi", " \u{1FB53}          \u{1FB5E}"])
})

test("rows of a menu are one box, and the marked one has round ends", async () => {
  const rows = (marked: number) =>
    draw((box, text) => [
      box({ overflow: "hidden", height: 3 }, [0, 1, 2, 3].map((i) =>
        box({ flexDirection: "row", flexShrink: 0 }, [text("┃"), box({ backgroundColor: i === marked ? "#3a2823" : FILL, flexGrow: 1, paddingLeft: 1 }, [text(`row${i}`)]), text("┃")]),
      )),
    ])
  expect((await rows(1)).slice(0, 4)).toEqual([" \u{1FB42} row0     \u{1FB4D}", " \uE0B6 row1     \uE0B4", " \u{1FB53} row2     \u{1FB5E}", ""])
  expect((await rows(0)).slice(0, 4)).toEqual([" \u{1FB42} row0     \u{1FB4D}", "   row1", " \u{1FB53} row2     \u{1FB5E}", ""])
})

test("the last part of a dialog only shares its lower corners", async () => {
  const frame = await draw((box, text) => [
    box({ backgroundColor: "#151515", paddingTop: 1 }, [text("  a"), box({ backgroundColor: FILL, height: 2 })]),
  ])
  expect(frame.slice(0, 4)).toEqual([" \u{1FB42}          \u{1FB4D}", "   a", "", " \u{1FB53}          \u{1FB5E}"])
})

test("corners are pictures where the terminal shows them", async () => {
  const { renderer, renderOnce, captureCharFrame } = await createTestRenderer({ width: 10, height: 5 })
  Object.defineProperty(renderer, "resolution", { value: { width: 190, height: 300 } })
  Object.defineProperty(renderer, "capabilities", { value: { kitty_graphics: true, multiplexer: "none" } })
  const off = roundScreen(renderer, () => ({ bg: renderer.backgroundColor }))
  const drawn: string[] = []
  const box = new BoxRenderable(renderer, { width: 6, height: 3, marginLeft: 1, marginTop: 1 })
  box.backgroundColor = FILL
  renderer.root.add(box)
  const buffers = renderer.nextRenderBuffer.constructor.prototype
  const { drawImage } = buffers
  buffers.drawImage = function (image, x, y, ...rest) {
    drawn.push(`${x},${y}`)
    return drawImage.call(this, image, x, y, ...rest)
  }
  await renderOnce()
  buffers.drawImage = drawImage
  expect(drawn.sort()).toEqual(["1,1", "1,3", "6,1", "6,3"])
  expect(captureCharFrame()).not.toMatch(/[\u{1FB00}-\u{1FBFF}]/u)
  off()
  renderer.destroy()
})

test("a message takes a touch of its bar's colour, the message box doesn't", async () => {
  const body = (box, text) => box({ backgroundColor: FILL, paddingTop: 1, paddingLeft: 1 }, [text("hi")])
  await draw((box, text) => [box({ border: ["left"], borderColor: "#ff0000", customBorderChars: BARS }, [body(box, text)])])
  expect(fills[1]).toContain("51,30,30")
  await draw((box, text) => [
    box({ border: ["left"], borderColor: "#ff0000", customBorderChars: BARS }, [body(box, text)]),
    box({ height: 1, border: ["left"], customBorderChars: { ...BARS, vertical: "╹" } }, [
      box({ height: 1, border: ["bottom"], borderColor: FILL, customBorderChars: { ...BARS, horizontal: "▀" } }),
    ]),
  ])
  expect(new Set(fills[1])).toEqual(new Set(["33,33,33", "10,10,10"]))
})

test("a box with a bar and no fill gets one", async () => {
  const frame = await draw((box, text) => [box({ border: ["left"], borderColor: "#ff0000", paddingLeft: 1 }, [text("a"), text("b")])])
  expect(frame.slice(0, 2)).toEqual([" \u{1FB42} a        \u{1FB4D}", " \u{1FB53} b        \u{1FB5E}"])
})

/** Thumbnails of pictures of these sizes, as OpenCode lays them out, and where their corners were cut. */
async function thumbs(...sizes: [number, number][]) {
  const { renderer, renderOnce } = await createTestRenderer({ width: 60, height: 24 })
  Object.defineProperty(renderer, "resolution", { value: { width: 600, height: 480 } })
  Object.defineProperty(renderer, "capabilities", { value: { kitty_graphics: true, multiplexer: "none" } })
  const off = roundScreen(renderer, () => ({ bg: renderer.backgroundColor }))
  const row = new BoxRenderable(renderer, { flexDirection: "row", flexShrink: 0, gap: 1, marginLeft: 1, marginTop: 1 })
  const tiles = sizes.map(([width, height]) => {
    const tile = new BoxRenderable(renderer, { width: 16, height: 8, flexShrink: 0, backgroundColor: FILL })
    const source = NativeImage.fromRgba(new Uint8Array(width * height * 4).fill(200), width, height, width * 4, { owner: renderer.nativeScene.resourceContext })
    tile.add(new ImageRenderable(renderer, { source, fit: "cover", width: "100%", height: "100%" }))
    row.add(tile)
    return tile
  })
  renderer.root.add(row)
  for (let i = 0; i < 4; i++) {
    await renderOnce()
    await Bun.sleep(5)
  }
  const drawn: string[] = []
  const buffers = renderer.nextRenderBuffer.constructor.prototype
  const { drawImage } = buffers
  buffers.drawImage = function (image, x, y, width, height, ...rest) {
    if (width === 1 && height === 1) drawn.push(`${x},${y}`)
    return drawImage.call(this, image, x, y, width, height, ...rest)
  }
  await renderOnce()
  buffers.drawImage = drawImage
  const shapes = tiles.map(({ width, height }) => `${width}x${height}`)
  // The window got another size
  for (const tile of tiles) tile.height = 8
  for (let i = 0; i < 3; i++) await renderOnce()
  expect(tiles.map(({ width, height }) => `${width}x${height}`)).toEqual(shapes)
  off()
  renderer.destroy()
  return { shapes, drawn: drawn.sort() }
}

test("an attached picture keeps its own shape and gets round corners", async () => {
  expect(await thumbs([160, 100])).toEqual({ shapes: ["16x5"], drawn: ["1,1", "1,5", "16,1", "16,5"] })
  expect((await thumbs([70, 100])).shapes).toEqual(["7x5"])
  expect((await thumbs([400, 40])).shapes).toEqual(["20x1"])
  expect((await thumbs([200, 100], [70, 100])).shapes).toEqual(["16x4", "7x5"])
})

/** A message with a picture, as OpenCode builds it. */
async function message(text: string, width = 60) {
  const { renderer, renderOnce, captureCharFrame } = await createTestRenderer({ width, height: 24 })
  Object.defineProperty(renderer, "resolution", { value: { width: width * 10, height: 480 } })
  Object.defineProperty(renderer, "capabilities", { value: { kitty_graphics: true, multiplexer: "none" } })
  const off = roundScreen(renderer, () => ({ bg: renderer.backgroundColor }))
  const box = (options, ...children) => {
    const made = Object.assign(new BoxRenderable(renderer, {}), options)
    for (const child of children) made.add(child)
    return made
  }
  const label = (content) => new TextRenderable(renderer, { content })
  const source = NativeImage.fromRgba(new Uint8Array(160 * 100 * 4).fill(200), 160, 100, 640, { owner: renderer.nativeScene.resourceContext })
  const tile = box({ width: 16, height: 8, flexShrink: 0, backgroundColor: FILL }, new ImageRenderable(renderer, { source, fit: "cover", width: "100%", height: "100%" }))
  const strip = box({ flexShrink: 0, paddingTop: 1, paddingRight: 2, paddingBottom: 1, paddingLeft: 2 }, box({ flexDirection: "row", flexShrink: 0, gap: 1 }, tile))
  const chips = box({ flexDirection: "row", paddingTop: 1, gap: 1, flexWrap: "wrap" }, label(" file  a picture.png "), label(" file  notes.txt "))
  const body = box({ paddingTop: 1, paddingBottom: 1, paddingLeft: 2, paddingRight: 2, flexShrink: 0, backgroundColor: FILL, onMouseOver: () => {} }, label(text), chips)
  const card = box({ border: ["left"], customBorderChars: BARS, backgroundColor: FILL }, strip, body)
  renderer.root.add(box({}, card))
  for (let i = 0; i < 6; i++) {
    await renderOnce()
    await Bun.sleep(5)
  }
  const frame = captureCharFrame()
  const result = { height: card.height, tile: `${tile.width}x${tile.height}`, beside: body.x > tile.x, frame }
  off()
  renderer.destroy()
  return result
}

test("a picture goes beside a short message and above a long one", async () => {
  const short = await message("too small now")
  expect(short).toMatchObject({ height: 7, tile: "16x5", beside: true })
  expect(short.frame).toContain("too small now")
  expect(short.frame).toContain("notes.txt")
  expect(short.frame).not.toContain("a picture.png")
  expect(await message("many words ".repeat(40))).toMatchObject({ beside: false })
  expect(await message("too small now", 40)).toMatchObject({ beside: false })
})

test("a box behind a dialog doesn't show through it", async () => {
  const frame = await draw((box, text) => [
    text(""),
    box({ backgroundColor: FILL, width: 8 }, [text("  under")]),
    box({ position: "absolute", zIndex: 10, left: 0, top: 0, width: 12, height: 3, backgroundColor: "#151515" }, [
      box({ backgroundColor: FILL, height: 1, marginTop: 0 }),
      box({ height: 1 }),
      box({ backgroundColor: FILL, height: 1 }),
    ]),
  ])
  expect(frame[1]).toBe("")
})
