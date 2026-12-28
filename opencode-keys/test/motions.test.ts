import assert from "node:assert/strict"
import { test } from "node:test"
import { labels, lineEnd, lineStart, move, nearestText, typed, wordsOf, type Row } from "../tui/motions.ts"

const rows = (...lines: string[]): Row[] => lines.map((line) => [...line])
const screen = rows("  one two", "", "  │ three.four", "  end")

test("lines, blocks and icons aren't text", () => {
  assert.equal(lineStart(screen[2]), 4)
  assert.equal(lineEnd(screen[2]), 13)
  assert.equal(lineStart([..."╰──╯"]), undefined)
  assert.equal(lineStart([..."\u{1FB42} \uF489 Shell"]), 4)
})

test("words, with punctuation apart and wide characters whole", () => {
  assert.deepEqual(wordsOf(screen[2]), [{ start: 4, end: 8 }, { start: 9, end: 9 }, { start: 10, end: 13 }])
  assert.deepEqual(wordsOf(["日", "", "本", "", " ", "a"]), [{ start: 0, end: 3 }, { start: 5, end: 5 }])
})

test("h l stay on the line, j k go to the next text and keep their column", () => {
  assert.deepEqual(move(screen, { x: 2, y: 0 }, "h", 2), { x: 2, y: 0 })
  assert.deepEqual(move(screen, { x: 8, y: 0 }, "l", 8), { x: 8, y: 0 })
  assert.deepEqual(move(screen, { x: 8, y: 0 }, "j", 12), { x: 12, y: 2 })
  assert.deepEqual(move(screen, { x: 12, y: 2 }, "j", 12), { x: 4, y: 3 })
  assert.deepEqual(move(screen, { x: 12, y: 2 }, "k", 12), { x: 8, y: 0 })
  assert.equal(move(screen, { x: 2, y: 3 }, "j", 2), undefined)
})

test("w b e go on to the next line", () => {
  assert.deepEqual(move(screen, { x: 2, y: 0 }, "w", 0), { x: 6, y: 0 })
  assert.deepEqual(move(screen, { x: 6, y: 0 }, "w", 0), { x: 4, y: 2 })
  assert.deepEqual(move(screen, { x: 4, y: 2 }, "b", 0), { x: 6, y: 0 })
  assert.deepEqual(move(screen, { x: 2, y: 0 }, "e", 0), { x: 4, y: 0 })
  assert.equal(move(screen, { x: 2, y: 0 }, "b", 0), undefined)
})

test("{ } go between paragraphs", () => {
  assert.deepEqual(move(screen, { x: 2, y: 0 }, "}", 0), { x: 4, y: 2 })
  assert.deepEqual(move(screen, { x: 2, y: 3 }, "{", 0), { x: 4, y: 2 })
  assert.equal(move(screen, { x: 4, y: 2 }, "}", 0), undefined)
})

test("the nearest text, labels and shifted keys", () => {
  assert.deepEqual(nearestText(screen, { x: 0, y: 1 }), { x: 4, y: 2 })
  assert.equal(nearestText(rows("", ""), { x: 0, y: 1 }), undefined)
  const many = labels(60)
  assert.equal(new Set(many).size, 60)
  assert.ok(many.every((label) => label.length === 2))
  assert.deepEqual(labels(2), ["a", "s"])
  assert.equal(typed({ name: "4", shift: true }), "$")
  assert.equal(typed({ name: ";", shift: true }), ":")
  assert.equal(typed({ name: "g", shift: true }), "G")
  assert.equal(typed({ name: "escape", shift: true }), "escape")
})
