// Long command output, shortened for the model: its start and end, and where the rest is. A few
// long outputs make up most of what commands cost, and they're sent again with every request.

/** About 2,000 tokens at the 3.5 bytes a token that command output averages. */
const KEEP_BYTES = 7_000
/** Shortening something barely longer isn't worth a second look at the file. */
const LIMIT_BYTES = 8_500

export const isLong = (text: string): boolean => Buffer.byteLength(text) > LIMIT_BYTES

/** The first `bytes` of `text` at most, up to a line's end when one is near, never inside a character. */
function head(text: Buffer, bytes: number): string {
  let end = bytes
  const line = text.lastIndexOf(10, end - 1)
  if (line >= bytes / 2) end = line
  else while (end > 0 && ((text[end] ?? 0) & 0xc0) === 0x80) end--
  return text.toString("utf8", 0, end)
}

/** The last `bytes` of `text` at most, from a line's start when one is near. */
function tail(text: Buffer, bytes: number): string {
  let start = text.length - bytes
  const line = text.indexOf(10, start)
  if (line >= 0 && line < text.length - bytes / 2) start = line + 1
  else while (start < text.length && ((text[start] ?? 0) & 0xc0) === 0x80) start++
  return text.toString("utf8", start)
}

/** The file OpenCode kept all of an output in, when it already cut the middle of a very long one. */
export function savedFile(text: string): string | undefined {
  return /^\[.* cut \(.*\); full output saved to (.+)\]$/m.exec(text)?.[1]
}

/** `text` with its middle left out. `file` holds all of it: `size` bytes, when `text` isn't all there was. */
export function shorten(text: string, file: string, size = 0): string {
  const all = Buffer.from(text)
  if (all.length <= LIMIT_BYTES) return text
  const first = head(all, KEEP_BYTES / 2)
  const last = tail(all, KEEP_BYTES / 2)
  const left = Math.max(size, all.length) - Buffer.byteLength(first) - Buffer.byteLength(last)
  return `${first}\n\n[${Math.max(1, Math.round(left / 1024))} KB left out here. Full output: ${file} (search it with grep, or read the part you need)]\n\n${last}`
}
