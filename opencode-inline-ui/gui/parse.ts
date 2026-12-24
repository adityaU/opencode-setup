// Payload parsing for ```ui blocks: the two JSON shapes (single block and envelope), a bare array of
// blocks, and the partial source of a block that is still streaming.

export type Rec = Record<string, unknown>

export interface UIBlock {
  readonly type: string
  readonly data: Rec
}

export interface UIPayload {
  readonly title?: string
  readonly blocks: readonly UIBlock[]
}

export type Parsed =
  | { readonly kind: "ok"; readonly payload: UIPayload }
  /** Not JSON at all: the app's native indented outline syntax. */
  | { readonly kind: "outline" }
  /** Looks like JSON but does not parse (yet), or parses to something that is not a widget. */
  | { readonly kind: "invalid" }

export function rec(v: unknown): Rec {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {}
}

export function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

export function str(v: unknown): string {
  if (typeof v === "string") return v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  return ""
}

export function sf(d: Rec, key: string): string {
  return str(d[key])
}

export function sfOr(d: Rec, ...keys: string[]): string {
  for (const k of keys) {
    const v = d[k]
    if (typeof v === "string" && v.length > 0) return v
    if (typeof v === "number") return String(v)
  }
  return ""
}

export function num(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v !== "string") return undefined
  const cleaned = v.trim().replace(/,/g, "").replace(/%$/, "")
  if (!cleaned || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(cleaned)) return undefined
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : undefined
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

/** A raw object as a block: `{type, data}` or the flat `{type, ...rest}`. */
export function normalizeBlock(raw: unknown): UIBlock | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Rec
  if (typeof obj.type !== "string" || !obj.type.trim()) return undefined
  const type = obj.type.trim().toLowerCase()
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return { type, data: obj.data as Rec }
  }
  const rest: Rec = {}
  for (const k of Object.keys(obj)) {
    if (k !== "type") rest[k] = obj[k]
  }
  return { type, data: rest }
}

export function childBlocks(data: Rec, key = "blocks"): UIBlock[] {
  const out: UIBlock[] = []
  for (const raw of arr(data[key])) {
    const b = normalizeBlock(raw)
    if (b) out.push(b)
  }
  return out
}

function payloadFrom(parsed: unknown): UIPayload | undefined {
  if (Array.isArray(parsed)) {
    const blocks = parsed.map(normalizeBlock).filter((b): b is UIBlock => b !== undefined)
    return blocks.length > 0 ? { blocks } : undefined
  }
  if (!parsed || typeof parsed !== "object") return undefined
  const obj = parsed as Rec
  if (Array.isArray(obj.blocks) && typeof obj.type !== "string") {
    const blocks = obj.blocks.map(normalizeBlock).filter((b): b is UIBlock => b !== undefined)
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined
    return blocks.length > 0 ? { title, blocks } : undefined
  }
  const single = normalizeBlock(obj)
  return single ? { blocks: [single] } : undefined
}

/** Whether the text starts like JSON rather than the native outline syntax. */
export function looksLikeJson(source: string): boolean {
  const m = /^\s*([{[])\s*(\S?)/.exec(source)
  if (!m) return false
  if (m[1] === "{") return true
  // `[` alone could start an outline line; JSON arrays of widgets start with `{`, `"`, `]` or nothing yet.
  return m[2] === "" || m[2] === "{" || m[2] === "]" || m[2] === '"'
}

export function parseSource(source: string): Parsed {
  if (!looksLikeJson(source)) return { kind: "outline" }
  let parsed: unknown
  try {
    parsed = JSON.parse(source.trim())
  } catch {
    return { kind: "invalid" }
  }
  const payload = payloadFrom(parsed)
  return payload ? { kind: "ok", payload } : { kind: "invalid" }
}

/** FNV-1a over the UTF-16 code units, with the length: a cheap memo version for a code string. */
export function hashText(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${s.length.toString(36)}-${(h >>> 0).toString(36)}`
}

// ── Streaming ──────────────────────────────────────────────────────

export interface StreamItem {
  /** The widget's `type`, once its string has fully arrived. */
  readonly type: string | undefined
  /** The widget's complete block, once its closing brace has arrived and it parses. */
  readonly block: UIBlock | undefined
}

export interface StreamShape {
  readonly title: string | undefined
  readonly items: readonly StreamItem[]
  readonly closed: boolean
}

type Role = "root" | "blocks" | "item" | "other"

interface Frame {
  readonly kind: "obj" | "arr"
  readonly role: Role
  readonly item: number
  key: string | undefined
  expectKey: boolean
}

interface MutableItem {
  readonly start: number
  type: string | undefined
  source: string | undefined
}

function decodeString(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

function blockOf(source: string | undefined): UIBlock | undefined {
  if (source === undefined) return undefined
  try {
    return normalizeBlock(JSON.parse(source))
  } catch {
    return undefined
  }
}

/**
 * Reads the partial source of a streaming block (all three payload forms) and reports which widgets
 * are coming and which are complete. Returns undefined when the text is not JSON.
 */
export function scanPartial(source: string): StreamShape | undefined {
  const start = source.search(/\S/)
  if (start < 0) return { title: undefined, items: [], closed: false }
  const first = source[start]
  if (first !== "{" && first !== "[") return undefined

  const stack: Frame[] = []
  const items: MutableItem[] = []
  let title: string | undefined
  let rootType: string | undefined
  let rootClosed = false
  let inString = false
  let escaped = false
  let stringStart = 0
  const top = (): Frame | undefined => stack[stack.length - 1]

  const onString = (value: string): void => {
    const t = top()
    if (!t || t.kind !== "obj") return
    if (t.expectKey) {
      t.key = value
      return
    }
    if (t.role === "item" && t.key === "type") {
      const item = items[t.item]
      if (item && item.type === undefined) item.type = value.trim().toLowerCase()
    } else if (t.role === "root" && t.key === "title") {
      title = value
    } else if (t.role === "root" && t.key === "type") {
      rootType = value.trim().toLowerCase()
    }
  }

  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') {
        inString = false
        const value = decodeString(source.slice(stringStart, i + 1))
        if (value !== undefined) onString(value)
      }
      continue
    }
    if (ch === '"') {
      inString = true
      stringStart = i
    } else if (ch === "{" || ch === "[") {
      const parent = top()
      if (parent && parent.kind === "obj") parent.expectKey = false
      let role: Role = "other"
      let item = -1
      if (!parent) role = "root"
      else if (ch === "{" && (parent.role === "blocks" || (parent.role === "root" && parent.kind === "arr"))) {
        role = "item"
        item = items.push({ start: i, type: undefined, source: undefined }) - 1
      } else if (ch === "[" && parent.role === "root" && parent.kind === "obj" && parent.key === "blocks") {
        role = "blocks"
      }
      stack.push({ kind: ch === "{" ? "obj" : "arr", role, item, key: undefined, expectKey: ch === "{" })
    } else if (ch === "}" || ch === "]") {
      const frame = stack.pop()
      if (frame && frame.role === "item") {
        const item = items[frame.item]
        if (item) item.source = source.slice(item.start, i + 1)
      }
      if (stack.length === 0) rootClosed = true
    } else if (ch === ":") {
      const t = top()
      if (t && t.kind === "obj") t.expectKey = false
    } else if (ch === ",") {
      const t = top()
      if (t && t.kind === "obj") {
        t.expectKey = true
        t.key = undefined
      }
    }
    if (rootClosed) break
  }

  if (rootType !== undefined) {
    return {
      title: undefined,
      items: [{ type: rootType, block: rootClosed ? blockOf(source.slice(start).trim()) : undefined }],
      closed: rootClosed,
    }
  }
  return {
    title,
    items: items.map((it) => ({ type: it.type, block: blockOf(it.source) })),
    closed: rootClosed,
  }
}
