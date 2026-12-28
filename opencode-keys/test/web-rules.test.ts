import assert from "node:assert/strict"
import { test } from "node:test"
// Without a window the script only gives its rules
import "../../opencode-inline-ui/proxy/web/keys-web.js"

type Spot = [row: number, run: number, cell: number]
interface Run { node: object; block: object; whole: string; text: string; start: number; fresh: boolean; x: number; y: number; w: number; h: number }
interface Row { y: number; h: number; runs: Run[] }
interface Rules {
  step(rows: Row[], at: Spot, key: string, x: number, left: (run: Run, cell: { start: number }) => number): Spot | undefined
  between(rows: Row[], a: Spot, b: Spot, lines: boolean): object[]
  textBetween(parts: object[]): string
  labels(count: number): string[]
}
const rules = (globalThis as unknown as { ocxKeysRules: Rules }).ocxKeysRules

/** Rows 20 high, with letters 10 wide. Each text is `[x, text]`; `gap` leaves room above a row. */
const page = (...rows: { gap?: number; texts: [x: number, text: string][] }[]): Row[] => {
  let y = 0
  return rows.map(({ gap = 0, texts }) => {
    y += 20 + gap
    const runs = texts.map(([x, text]) => ({ node: {}, block: {}, whole: text, text, start: 0, fresh: true, x, y, w: text.length * 10, h: 20 }))
    return { y, h: 20, runs }
  })
}
const left = (run: Run, cell: { start: number }) => run.x + (cell.start - run.start) * 10
const go = (rows: Row[], keys: string, at: Spot = [0, 0, 0], x = 0) => {
  let now: Spot | undefined = at
  for (const key of keys) now = now && rules.step(rows, now, key, x, left)
  return now
}

test("up and down go line by line and keep their place", () => {
  const rows = page({ texts: [[0, "first line"]] }, { texts: [[0, "ab"], [100, "cell"]] }, { texts: [[0, "  "]] }, { texts: [[0, "last"]] })
  assert.deepEqual(go(rows, "j"), [1, 0, 0])
  assert.deepEqual(go(rows, "j", [0, 0, 9], 110), [1, 1, 1])
  assert.deepEqual(go(rows, "jj"), [3, 0, 0])
  assert.deepEqual(go(rows, "jjkk"), [0, 0, 0])
  assert.equal(go(rows, "k"), undefined)
})

test("words, and the ends of a line", () => {
  const rows = page({ texts: [[0, "one, two"]] }, { texts: [[0, "three"]] })
  assert.deepEqual(go(rows, "w"), [0, 0, 3])
  assert.deepEqual(go(rows, "ww"), [0, 0, 5])
  assert.deepEqual(go(rows, "www"), [1, 0, 0])
  assert.deepEqual(go(rows, "e"), [0, 0, 2])
  assert.deepEqual(go(rows, "$"), [0, 0, 7])
  assert.deepEqual(go(rows, "$0"), [0, 0, 0])
  assert.deepEqual(go(rows, "b", [1, 0, 0]), [0, 0, 5])
})

test("paragraphs start where there is room above", () => {
  const rows = page({ texts: [[0, "a"]] }, { texts: [[0, "b"]] }, { gap: 16, texts: [[0, "c"]] }, { texts: [[0, "d"]] })
  assert.deepEqual(go(rows, "}"), [2, 0, 0])
  assert.deepEqual(go(rows, "{", [3, 0, 0]), [2, 0, 0])
})

test("copies what is selected, from either end", () => {
  const rows = page({ texts: [[0, "one two"]] }, { texts: [[0, "Name"], [100, "State"]] })
  assert.equal(rules.textBetween(rules.between(rows, [0, 0, 4], [1, 1, 1], false)), "two\nName St")
  assert.equal(rules.textBetween(rules.between(rows, [1, 0, 2], [0, 0, 4], true)), "one two\nName State")
})

test("no label starts another", () => {
  const all = rules.labels(60)
  assert.equal(new Set(all).size, 60)
  assert.ok(!all.some((a) => all.some((b) => a !== b && b.startsWith(a))))
})
