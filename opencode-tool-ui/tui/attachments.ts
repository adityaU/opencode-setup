// Pictures of attached files the TUI can't draw, such as a PDF's first page. The TUI shows an attached
// image as a thumbnail that opens large (its "rich media" setting), so while it draws a message, these
// files read as images. Undo, revert and fork, which put a message's files back in the prompt, read them
// outside of drawing and get the files as they are.

import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createSignal, getListener, type Accessor } from "solid-js"

export interface AttachedFile {
  readonly mime: string
  readonly name?: string
  readonly data?: string
  readonly uri?: string
}

const MAX_BYTES = 30_000_000
const MAX_KNOWN = 60
const RENDER_MS = 10_000
const EXTENSIONS: Readonly<Record<string, string>> = {
  "application/pdf": "pdf",
  "image/svg+xml": "svg",
  "image/heic": "heic",
  "image/tiff": "tiff",
  "application/msword": "doc",
  "application/rtf": "rtf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
}

/** The extension to draw a file by, or nothing if the TUI draws it itself or there's nothing to draw. */
export function previewExtension(file: AttachedFile): string | undefined {
  const known = EXTENSIONS[file.mime.toLowerCase()]
  if (known || file.mime !== "application/octet-stream") return known
  const extension = path.extname(file.name ?? "").slice(1).toLowerCase()
  return Object.values(EXTENSIONS).includes(extension) ? extension : undefined
}

function run(command: string, args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: RENDER_MS, killSignal: "SIGKILL" }, (error) => (error ? reject(error) : resolve()))
  })
}

/** The first page as a PNG, in base64. */
async function drawFirstPage(bytes: Uint8Array, extension: string): Promise<string | undefined> {
  if (bytes.length > MAX_BYTES) return undefined
  const folder = await mkdtemp(path.join(tmpdir(), "opencode-attachment-"))
  try {
    const source = path.join(folder, `file.${extension}`)
    await writeFile(source, bytes, { mode: 0o600 })
    if (process.platform === "darwin") await run("/usr/bin/qlmanage", ["-t", "-s", "1600", "-o", folder, source])
    else if (extension === "pdf") await run("pdftoppm", ["-png", "-singlefile", "-scale-to", "1600", source, path.join(folder, "page")])
    const png = (await readdir(folder)).find((name) => name.endsWith(".png"))
    return png && (await readFile(path.join(folder, png))).toString("base64")
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
}

export interface AttachmentPreviews {
  /** The message, with `files` reading as images where one is ready. */
  readonly wrap: <T extends object>(message: T) => T
}

/** `readMedia` gets a file the server keeps, by its hash. */
export function createAttachmentPreviews(readMedia: (hash: string) => Promise<Uint8Array>, draw: typeof drawFirstPage = drawFirstPage): AttachmentPreviews {
  const pages = new Map<string, Accessor<string | undefined>>()
  const wrapped = new WeakMap<object, object>()

  const bytesOf = async (file: AttachedFile): Promise<Uint8Array> => {
    const hash = /^media:([0-9a-f]{64})$/.exec(file.uri ?? "")?.[1]
    if (hash) return readMedia(hash)
    const base64 = file.data ?? /^data:[^,]*;base64,(.*)$/s.exec(file.uri ?? "")?.[1]
    if (!base64) throw new Error("The file isn't in the message")
    return Buffer.from(base64, "base64")
  }
  const page = (file: AttachedFile): string | undefined => {
    const extension = previewExtension(file)
    const source = file.uri ?? file.data
    if (!extension || !source) return undefined
    const key = source.length < 200 ? source : createHash("sha1").update(source).digest("base64")
    let ready = pages.get(key)
    if (!ready) {
      const [read, set] = createSignal<string>()
      ready = read
      pages.set(key, ready)
      const oldest = pages.size > MAX_KNOWN ? pages.keys().next().value : undefined
      if (oldest) pages.delete(oldest)
      // Without a picture the file stays the name it is now
      bytesOf(file).then((bytes) => draw(bytes, extension)).then(set, () => {})
    }
    return ready()
  }
  const files = (stored: unknown): unknown => {
    if (!Array.isArray(stored) || !getListener()) return stored
    const drawn = (stored as AttachedFile[]).map((file) => {
      const data = page(file)
      return data ? { mime: "image/png", name: file.name, source: { type: "inline" }, data } : file
    })
    return drawn.some((file, i) => file !== stored[i]) ? drawn : stored
  }

  return {
    wrap(message) {
      const { type, files: stored } = message as { type?: unknown; files?: unknown }
      if (type !== "user" || !Array.isArray(stored) || !stored.some(previewExtension)) return message
      const known = wrapped.get(message)
      if (known) return known as typeof message
      const proxy = new Proxy(message, {
        get: (target, prop) => (prop === "files" ? files(Reflect.get(target, prop)) : Reflect.get(target, prop)),
      })
      wrapped.set(message, proxy)
      return proxy
    },
  }
}
