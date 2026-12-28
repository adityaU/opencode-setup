// The details pane: what it shows of each step, and how the rows in the chat drive it. Needs Bun: npm run test:tui
// @ts-nocheck
import net from "node:net"
import { expect, test } from "bun:test"
import { SyntaxStyle } from "@opentui/core"
import { createTestRenderer } from "../../opencode-inline-ui/node_modules/@opentui/core/testing"
import { createRoot, createSignal } from "solid-js"
import { resolvePalette } from "../../opencode-inline-ui/tui/theme.ts"
import { createDetails, stepKey } from "../tui/details.ts"
import { runPane } from "../tui/pane/pane.ts"
import { settleAll } from "../tui/native.ts"
import { renderGroupedToolCards } from "../tui/render.ts"
import { colorLine, printedFile, sectionsOf, splitDiff } from "../tui/sections.ts"
import { changed, INITIAL } from "../tui/settings.ts"

export const step = (id, name, input, textOutput = "", more = {}) => ({ id, name, status: "completed", input, textOutput, files: [], metadata: {}, createdAt: 1000, completedAt: 2400, ...more })
const outline = (rec) => sectionsOf(rec).map(({ role, title, body }) => `${role} ${title}: ${body.kind}`)

test("a command shows apart from its output", () => {
  expect(outline(step("a", "shell", { command: "ls -la" }, "x\ny"))).toEqual(["input Command: code", "output Output: log"])
  expect(sectionsOf(step("a", "shell", { command: "ls" }, ""))[1].body).toEqual({ kind: "note", text: "No output" })
  expect(outline(step("a", "shell", { command: "ls --color" }, "\x1b[31mred\x1b[0m"))[1]).toBe("output Output: terminal")
  expect(sectionsOf(step("a", "shell", { command: "make" }, "one", { status: "running", completedAt: undefined }))[1].live).toBe(true)
})

test("output that is a file or a diff is coloured as one", () => {
  expect(printedFile("cd /work && sed -n '1,20p' src/a.ts")).toEqual({ path: "src/a.ts", numbered: false })
  expect(printedFile("cat a.ts | grep x")).toBe(undefined)
  expect(printedFile("cat a.ts b.ts")).toBe(undefined)
  expect(sectionsOf(step("a", "shell", { command: "cat a.rs" }, "fn main() {}"))[1].body).toMatchObject({ kind: "code", path: "a.rs" })
  const diff = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n same\n-old\n+new\n"
  const [, changes] = sectionsOf(step("a", "shell", { command: "git diff" }, diff))
  expect(changes).toMatchObject({ title: "Changes", additions: 1, deletions: 1, open: "x.ts", body: { kind: "diff", path: "x.ts" } })
})

test("a diff keeps the text around it, and wrong counts are put right", () => {
  const { text, files } = splitDiff("commit abc\n\n    Message\n\ndiff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,9 +1,9 @@ fn\n a\n-b\n+c\n+d\n\ncommit def\n    Next")
  expect(text).toContain("Message")
  expect(text).toContain("Next")
  expect(files).toHaveLength(1)
  expect(files[0].patch).toBe("--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,3 @@\n a\n-b\n+c\n+d")
  const patch = splitDiff("*** Begin Patch\n*** Update File: b.py\n@@\n-x\n+y\n*** Add File: c.py\n+z\n*** End Patch")
  expect(patch.files.map(({ path, additions, deletions }) => [path, additions, deletions])).toEqual([["b.py", 1, 1], ["c.py", 1, 0]])
})

test("edits, files, searches and other tools", () => {
  expect(outline(step("a", "edit", { path: "/w/a.ts", oldString: "a", newString: "b" }, "Edited"))).toEqual(["input File: paths", "output Changes: diff"])
  expect(sectionsOf(step("a", "read", { path: "/w/a.ts", offset: 5 }, "5: const a = 1\n6: const b = 2"))[1].body).toMatchObject({ kind: "code", firstLine: 5, text: "const a = 1\nconst b = 2" })
  expect(outline(step("a", "read", { path: "/w/a.md" }, "# Hi\n\ntext"))[1]).toBe("output Preview: markdown")
  expect(outline(step("a", "read", { path: "/w/a.png" }, ""))[1]).toBe("output Preview: image")
  expect(outline(step("a", "grep", { pattern: "x" }, "/w/a.ts\n  Line 3: x"))).toEqual(["input Search: fields", "output Results: matches"])
  expect(outline(step("a", "execute", { code: "return 1" }, '{"a":1}'))).toEqual(["input Script: code", "output Output: code"])
  expect(outline(step("a", "linear_get", { id: 4, body: "long\ntext" }, "ok"))).toEqual(["input Input: fields", "input body: log", "output Output: log"])
})

test("an error comes before the output, once", () => {
  expect(outline(step("a", "shell", { command: "x" }, "", { status: "error", errorMessage: "No such command" }))).toEqual(["input Command: code", "error Error: log"])
  expect(outline(step("a", "shell", { command: "x" }, "a\nboom", { status: "error", errorMessage: "boom" }))).toEqual(["input Command: code", "output Output: log"])
})

test("words in plain output get their colour, and no text is lost", () => {
  const line = "src/a.ts:12:3 error: 0 warnings, 3 failed in 12ms https://x.dev/a ✓"
  const pieces = colorLine(line)
  expect(pieces.map(({ text }) => text).join("")).toBe(line)
  expect(pieces.filter(({ tone }) => tone !== "plain").map(({ text, tone }) => `${tone} ${text}`)).toEqual(["path src/a.ts:12:3", "bad error", "faint 0 warnings", "number 3", "bad failed", "number 12ms", "link https://x.dev/a", "good ✓"])
})

test("a step is the same one in a card and in the session's list", () => {
  const listed = JSON.stringify([JSON.stringify(["msg_1", 0]), "tc_9"])
  expect(stepKey(listed)).toBe("tc_9")
  expect(stepKey(`${listed}:call:2`)).toBe("tc_9:call:2")
  expect(stepKey("toolu_1")).toBe("toolu_1")
})

test("the list has the end of a background command on its step", () => {
  const start = { id: "a", type: "assistant", content: [{ type: "tool", id: "t", name: "shell", state: { status: "completed", metadata: { shellID: "s1" }, content: [] } }] }
  const end = { id: "e", type: "synthetic", description: "run", metadata: { source: "shell", shellID: "s1", state: "completed", exit: 0 }, text: "<background-result>\ndone\n</background-result>" }
  expect(settleAll([start, end])[0].content[0].state.metadata.output).toBe("done")
  expect(settleAll([start])).toEqual([start])
})

test("settings change one at a time", () => {
  expect(INITIAL.detailsPane).toBe(false)
  expect(changed(INITIAL, "detailsPane")).toEqual({ ...INITIAL, detailsPane: true })
  expect(changed({ ...INITIAL, groupMode: "none" }, "groupMode").groupMode).toBe("all")
})

/** Both ends: the plugin's, and the pane's program on a test screen instead of in Rex. */
export async function openPane(records, { width = 90, height = 40, shell = undefined, start = undefined } = {}) {
  const { renderer, renderOnce, captureCharFrame, captureSpans, mockInput } = await createTestRenderer({ width, height })
  const opened = []
  const copied = []
  const toasts = []
  const panes = { started: 0, open: 0 }
  const ctx = {
    renderer,
    themeMode: "dark",
    location: { directory: "/w" },
    data: { shell: { get: () => shell } },
    client: { shell: { output: async ({ cursor }) => ({ data: { output: "printed\n".slice(cursor), cursor: 8 } }) } },
    ui: { router: { current: () => ({ type: "session", sessionID: "s" }) }, toast: { show: ({ message }) => toasts.push(message) } },
  }
  const palette = resolvePalette(undefined, "dark")
  const syntaxStyle = SyntaxStyle.create(renderer.nativeScene)
  const details = createDetails(ctx, {
    steps: () => records,
    openTarget: (target) => opened.push(target),
    copyText: (text) => copied.push(text),
    start: start ?? (async (socket) => {
      panes.started++
      panes.open++
      runPane(renderer, net.connect(socket), { zoom() {}, quit: () => (panes.open = 0) })
      return true
    }),
  })
  details.offer(records, syntaxStyle)
  const draw = async () => {
    for (let i = 0; i < 8; i++) {
      await renderOnce()
      await Bun.sleep(10)
    }
    return captureCharFrame()
  }
  const press = async (key, modifiers) => {
    mockInput.pressKey(key, modifiers)
    return draw()
  }
  return { ctx, details, draw, press, palette, syntaxStyle, panes, opened, copied, toasts, renderer, captureSpans }
}

const long = Array.from({ length: 200 }, (_, i) => `line ${i + 1}`).join("\n")

test("the pane has the input above the output, which scrolls by itself", async () => {
  const steps = [step("a", "shell", { command: "npm test" }, long), step("b", "shell", { command: "ls" }, "file")]
  const { details, draw, press, copied, panes } = await openPane(steps)
  details.toggle(steps[0])
  const first = await draw()
  expect(first.indexOf("Command")).toBeLessThan(first.indexOf("Output"))
  expect(first).toContain("line 1 ")
  const end = await press("G", { shift: true })
  expect(end).toContain("line 200")
  expect(end).toContain("npm test")
  await press("y")
  expect(copied).toEqual([long])
  expect(await press("n")).toContain("file")
  expect(details.isShown("b")).toBe(true)
  await press("q")
  expect([panes.open, details.isShown("b")]).toEqual([0, false])
})

test("a long input leaves room for the output, and Tab goes to it", async () => {
  const steps = [step("a", "execute", { code: long }, '{"a":1}')]
  const { details, draw, press } = await openPane(steps)
  details.toggle(steps[0])
  const first = await draw()
  expect(first).toContain('"a": 1')
  expect(first).toContain("line 5")
  await press("\t")
  const end = await press("G", { shift: true })
  expect(end).toContain("line 200")
  expect(end).toContain('"a": 1')
})

test("a running step grows in the pane, at its end", async () => {
  const running = (text) => step("a", "shell", { command: "make" }, text, { status: "running", completedAt: undefined })
  const { details, draw, syntaxStyle } = await openPane([running("line 1")])
  details.toggle(running("line 1"))
  await draw()
  details.offer([running(long)], syntaxStyle)
  expect(await draw()).toContain("line 200")
  details.offer([step("a", "shell", { command: "make" }, `${long}\nthe end`)], syntaxStyle)
  expect(await draw()).toContain("Output")
})

test("a running command shows what it printed so far, also one in the background", async () => {
  const start = step("a", "shell", { command: "make" }, "Started in the background", { metadata: { shellID: "sh1" } })
  const { details, draw } = await openPane([start], { shell: { status: "running" } })
  details.toggle(start)
  await draw()
  const frame = await draw()
  expect(frame).toContain("printed")
  expect(frame).toContain("Running")
  expect(frame).not.toContain("Started")
  details.dispose()
})

test("a click on a step shows it, marks it, and a second click closes the pane", async () => {
  const steps = [step("a", "shell", { command: "ls" }, "file")]
  const { ctx, details, draw, palette, syntaxStyle, panes } = await openPane(steps)
  const env = { ctx, palette, syntaxStyle, expanded: new Map(), uiState: new Map(), scope: "s", openTarget() {}, copyText() {}, pane: details }
  const card = renderGroupedToolCards(env, [{ kind: "tool", item: steps[0] }])
  const row = () => card.getChildren()[0].getChildren()
  const click = () => row()[0].processMouseEvent?.({ type: "up", stopPropagation() {}, propagationStopped: false })
  expect(row()).toHaveLength(1)
  details.toggle(steps[0])
  expect(details.isShown("a")).toBe(true)
  // The same pane goes on to another step
  details.toggle(step("b", "shell", { command: "pwd" }, "/w"))
  expect([details.isShown("a"), details.isShown("b")]).toEqual([false, true])
  await draw()
  details.open(steps[0])
  await draw()
  expect(panes).toEqual({ started: 1, open: 1 })
  // What it did isn't under the row too
  expect(row()).toHaveLength(1)
  expect(row()[0].backgroundColor.a).toBe(1)
  details.toggle(steps[0])
  expect(details.isShown("a")).toBe(false)
  expect(row()[0].backgroundColor.a).toBe(0)
  await draw()
  expect(panes.open).toBe(0)
})

test("a pane that can't start says so, and marks no step", async () => {
  const steps = [step("a", "shell", { command: "ls" }, "file")]
  const { details, draw, toasts } = await openPane(steps, { start: async () => false })
  details.open(steps[0])
  await draw()
  expect(details.isShown("a")).toBe(false)
  expect(toasts).toEqual(["The details pane didn't open"])
})
