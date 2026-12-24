import assert from "node:assert/strict"
import { test } from "node:test"
import { isLong, savedFile, shorten } from "../src/commandOutput.ts"

const NOTE = /\n\n\[(\d+) KB left out here\. Full output: \/tmp\/out [^\]]*\]\n\n/

test("short output is left alone", () => {
  const text = "x".repeat(8_500)
  assert.ok(!isLong(text))
  assert.equal(shorten(text, "/tmp/out"), text)
})

test("keeps whole lines from the start and the end", () => {
  const lines = Array.from({ length: 5_000 }, (_, i) => `line ${i}`)
  const out = shorten(lines.join("\n"), "/tmp/out")
  const [first, , last] = out.split(NOTE)
  assert.ok(first && last && Buffer.byteLength(out) < 7_300)
  const kept = [...first.split("\n"), ...last.split("\n")]
  assert.equal(kept[0], "line 0")
  assert.equal(kept.at(-1), "line 4999")
  assert.ok(kept.every((line) => lines.includes(line)))
})

test("one endless line is cut between characters", () => {
  for (const char of ["x", "é", "→", "😀"]) {
    const out = shorten("a" + char.repeat(20_000), "/tmp/out")
    assert.match(out, NOTE)
    assert.ok(!out.includes("\ufffd"), char)
    assert.ok(Buffer.byteLength(out) < 7_300)
  }
})

test("an output OpenCode already cut points to OpenCode's own file", () => {
  const rows = "row\n".repeat(3_000)
  const text = `${rows}\n[lines 1001-8001 of 9001 cut (62 KB); full output saved to /data/my shell/sh_1.out]\n\n${rows}`
  assert.equal(savedFile(text), "/data/my shell/sh_1.out")
  assert.equal(savedFile(rows), undefined)
  assert.match(shorten(text, "/tmp/out", 80 * 1024), /\[73 KB left out here/)
})
