// Clicks on links in rendered widgets. OpenTUI needs Bun, so this runs apart from the node tests: npm run test:tui
// @ts-nocheck
import { SyntaxStyle } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import { expect, test } from "bun:test"
import { renderSingleBlock } from "../tui/render.ts"
import { resolvePalette } from "../tui/theme.ts"

async function show(type: string, data: unknown, width = 70) {
  const setup = await createTestRenderer({ width, height: 40 })
  const { renderer, mockMouse, renderOnce, captureCharFrame } = setup
  const opened: string[] = []
  const env = {
    ctx: { renderer }, palette: resolvePalette(undefined, "dark"), syntaxStyle: SyntaxStyle.create(renderer.nativeScene), state: new Map(),
    answers: { get: () => undefined }, key: "k", cwd: "/work", sendReply() {}, copyText() {},
    openTarget: (target: string) => opened.push(target),
  }
  env.renderBlock = (block, path, depth) => renderSingleBlock(env, block, path, depth)
  renderer.root.add(renderSingleBlock(env, { type, data }, "0", 0))
  for (let i = 0; i < 3; i++) await renderOnce()
  const find = (text: string) => {
    const rows = captureCharFrame().split("\n")
    const y = rows.findIndex((row) => row.includes(text))
    if (y < 0) throw new Error(`"${text}" isn't shown:\n${rows.join("\n")}`)
    return { x: Bun.stringWidth(rows[y].slice(0, rows[y].indexOf(text))) + 1, y }
  }
  return {
    opened, find, frame: captureCharFrame,
    async click(text: string) {
      const { x, y } = find(text)
      await mockMouse.click(x, y)
      await renderOnce()
      return opened.splice(0)
    },
    async drag(from: string, dx: number) {
      const { x, y } = find(from)
      await mockMouse.drag(x, y, x + dx, y)
      return opened.splice(0)
    },
  }
}

test("each link in a table cell opens its own target", async () => {
  const ui = await show("table", { columns: ["Name", "File"], rows: [
    ["zeta", "first /tmp/one/a.ts:4 then https://b.dev/x and Code/Diff"],
    ["alpha", "`/Users/me/a/very/long/folder/name/that/has/to/wrap/around/render.ts`"],
  ] })
  expect(await ui.click("/tmp/one")).toEqual(["/tmp/one/a.ts:4"])
  expect(await ui.click("https://b.dev")).toEqual(["https://b.dev/x"])
  expect(await ui.click("first")).toEqual([])
  expect(await ui.click("Diff")).toEqual([])
  expect(await ui.click("render.ts")).toEqual(["/Users/me/a/very/long/folder/name/that/has/to/wrap/around/render.ts"])
  expect(await ui.drag("/tmp/one", 5)).toEqual([])
  await ui.click("Name")
  expect(ui.find("alpha").y).toBeLessThan(ui.find("zeta").y)
})

test("links open from kv, text and lists", async () => {
  const kv = await show("kv", { items: [{ key: "Path", value: "/tmp/k/v.ts" }] })
  expect(await kv.click("/tmp/k")).toEqual(["/tmp/k/v.ts"])
  const callout = await show("callout", { body: "日本 one /tmp/a/1.ts two ~/b/2.ts end" })
  expect(await callout.click("~/b")).toEqual(["~/b/2.ts"])
  expect(await callout.click("/tmp/a")).toEqual(["/tmp/a/1.ts"])
  expect(await callout.click("end")).toEqual([])
  const list = await show("list", { items: ["see src/x.ts:9"] })
  expect(await list.click("src/x")).toEqual(["src/x.ts:9"])
})

test("links open from markdown, in prose and in tables", async () => {
  const ui = await show("markdown", { content: "Read [docs](https://d.dev) in `/tmp/m/d.ts:3` or read/write\n\n| A | B |\n|---|---|\n| x | src/t.ts |\n" })
  expect(await ui.click("docs")).toEqual(["https://d.dev"])
  expect(await ui.click("/tmp/m")).toEqual(["file:///tmp/m/d.ts:3"])
  expect(await ui.click("read/write")).toEqual([])
  expect(await ui.click("src/t")).toEqual(["file:///work/src/t.ts"])
})
