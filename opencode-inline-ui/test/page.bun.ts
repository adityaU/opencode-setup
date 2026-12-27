// Draws renderables of the TUI plugins to an HTML page, to look at them without a terminal.
// @ts-nocheck
import { SyntaxStyle } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { resolvePalette } from "../tui/theme.ts"

const css = (c) => `rgb(${c.toInts().slice(0, 3).join(",")})`
const escape = (s) => s.replace(/[&<>]/g, (c) => `&#${c.charCodeAt(0)};`)
// Fonts often lack the corner characters, which the terminal draws itself
const SHAPE = {
  "\uE0B6": "border-radius:10px 0 0 10px", "\uE0B4": "border-radius:0 10px 10px 0",
  "\u{1FB42}": "clip-path:polygon(50% 0,100% 0,100% 100%,0 100%,0 33%)", "\u{1FB4D}": "clip-path:polygon(0 0,50% 0,100% 33%,100% 100%,0 100%)",
  "\u{1FB53}": "clip-path:polygon(0 0,100% 0,100% 100%,50% 100%,0 67%)", "\u{1FB5E}": "clip-path:polygon(0 0,100% 0,100% 67%,50% 100%,0 100%)",
}
const glyphs = (text, color) => [...text].map((c) => (SHAPE[c] ? `<i style="background:${color};${SHAPE[c]}"></i>` : escape(c))).join("")

function lineHtml(line, page) {
  const spans = line.spans.map((s) => {
    const [fg, bg] = [css(s.fg), s.bg.a ? css(s.bg) : css(page)]
    return `<span style="color:${fg};background:${bg};${s.attributes & 1 ? "font-weight:700" : ""}">${glyphs(s.text, fg)}</span>`
  })
  return `<div>${spans.join("")}</div>`
}

/** `items` are [name, draw]; `draw` gets what every plugin's renderer needs and returns a renderable. */
export async function writePage(out, width, items) {
  let html = ""
  for (const [name, draw] of items) {
    const { renderer, renderOnce, captureSpans } = await createTestRenderer({ width: Number(width), height: 120 })
    const palette = resolvePalette(undefined, "dark")
    renderer.setBackgroundColor(palette.bg)
    try {
      renderer.root.add(draw({ ctx: { renderer, themeMode: "dark" }, palette, syntaxStyle: SyntaxStyle.create(renderer.nativeScene), openTarget() {}, copyText() {} }))
      for (let n = 0; n < 4; n++) {
        await renderOnce()
        await Bun.sleep(20)
      }
      const lines = captureSpans().lines.map((l) => lineHtml(l, palette.bg))
      while (lines.length && !/<i |[^\s]/.test(lines.at(-1).replace(/<(?!i )[^>]*>/g, ""))) lines.pop()
      html += `<div class="t">${name}</div><pre>${lines.join("")}</pre>`
    } catch (e) {
      html += `<div class="t">${name}: ${escape(String(e.stack))}</div>`
    }
  }
  const style =
    "body{background:#111318;margin:16px;columns:2}pre{font:13px/20px Menlo,monospace;margin:0 0 14px;break-inside:avoid;color:#ddd}" +
    "pre div{height:20px}span{display:inline-block;height:20px;vertical-align:top}i{display:inline-block;width:1ch;height:20px;vertical-align:top}.t{color:#777;font:11px sans-serif}"
  await Bun.write(out, `<meta charset="utf-8"><style>${style}</style>${html}`)
}
