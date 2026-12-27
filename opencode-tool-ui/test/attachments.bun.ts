// Attached files the TUI can't draw read as images while a message is drawn. Needs Bun: npm run test:tui
// @ts-nocheck
import { expect, test } from "bun:test"
import { createMemo, createRoot } from "solid-js"
import { createAttachmentPreviews, previewExtension } from "../tui/attachments.ts"

const pdf = { mime: "application/pdf", name: "a.pdf", data: "JVBERg==", source: { type: "inline" } }
const png = { mime: "image/png", name: "a.png", data: "iVBORw0=", source: { type: "inline" } }
const none = () => Promise.reject(new Error("no media"))
const message = (files) => ({ id: "m", type: "user", text: "hi", files })

test("a PDF is drawn as its first page once that's ready, and stays a PDF for anything else", async () => {
  const drawn = []
  const { wrap } = createAttachmentPreviews(none, async (bytes, extension) => (drawn.push([String(Buffer.from(bytes)), extension]), "UEFHRQ=="))
  const shown = wrap(message([png, pdf]))
  await createRoot(async (dispose) => {
    const files = createMemo(() => shown.files)
    expect(files()).toEqual([png, pdf])
    await Bun.sleep(1)
    expect(files()[0]).toBe(png)
    expect(files()[1]).toEqual({ mime: "image/png", name: "a.pdf", data: "UEFHRQ==", source: { type: "inline" } })
    dispose()
  })
  expect(shown.files).toEqual([png, pdf])
  expect(drawn).toEqual([["%PDF", "pdf"]])
})

test("a file that can't be drawn keeps its name", async () => {
  const { wrap } = createAttachmentPreviews(none, () => Promise.reject(new Error("no")))
  const shown = wrap(message([pdf]))
  await createRoot(async (dispose) => {
    const files = createMemo(() => shown.files)
    files()
    await Bun.sleep(1)
    expect(files()).toEqual([pdf])
    dispose()
  })
})

test("a file the server keeps is read by its hash", async () => {
  const hash = "ab".repeat(32)
  const read = []
  const { wrap } = createAttachmentPreviews(async (h) => (read.push(h), new Uint8Array(1)), async () => "UEFHRQ==")
  const shown = wrap(message([{ mime: "application/pdf", name: "a.pdf", uri: `media:${hash}` }]))
  await createRoot(async (dispose) => {
    const files = createMemo(() => shown.files)
    await Bun.sleep(1)
    expect(files()[0].mime).toBe("image/png")
    dispose()
  })
  expect(read).toEqual([hash])
})

test("messages without such files are left alone", () => {
  const { wrap } = createAttachmentPreviews(none)
  for (const m of [message([png]), message(undefined), { type: "assistant", content: [] }]) expect(wrap(m)).toBe(m)
  const shown = message([pdf])
  expect(wrap(shown)).toBe(wrap(shown))
  expect(previewExtension({ mime: "text/plain", name: "a.md" })).toBeUndefined()
  expect(previewExtension({ mime: "application/octet-stream", name: "a.HEIC" })).toBe("heic")
})
