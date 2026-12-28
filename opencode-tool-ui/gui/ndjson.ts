// Fast cached NDJSON parser for ```tool-cards blocks streamed by opencode-tool-ui/src/stream.ts
// and opencode-web-proxy/src/tool_cards.rs.
// Folds streaming thought (`r`), tool call (`tc`), tool progress (`tp`), and tool result (`tr`)
// lines by ID into ToolRecord / ReasoningRecord maps consumable directly by renderUnifiedCard.

import { asObj, type ReasoningRecord, type ToolFileItem, type ToolRecord } from "./classify"
import type { MessagePartRef } from "./store"
import { capReasoning, capTool, fileUri } from "./limits"

export interface ParsedToolCardsBlock {
  readonly blockKey: string
  readonly revision: number
  readonly refs: readonly MessagePartRef[]
  readonly tools: Map<string, ToolRecord>
  readonly reasonings: Map<string, ReasoningRecord>
}

// Parses kept: one per block (a streaming block's older revisions go), within a character budget
const MAX_CACHE = 200
const MAX_CACHE_CHARS = 2_000_000
const parseCache = new Map<string, ParsedToolCardsBlock>()
const cacheChars = new Map<string, number>()
const blockCacheKey = new Map<string, string>()
let cachedChars = 0

// A finished step's long output is kept apart from its record. Web draws every card on screen again
// whenever one changes, and a closed card needs only its records: those stay, while outputs go past
// a budget and are read again from the block's text when a step is open.
const LONG_OUTPUT = 1000
const MAX_OUTPUT_CHARS = 2_000_000
const outputs = new Map<string, { readonly chars: number; readonly byTool: ReadonlyMap<string, string> }>()
let outputChars = 0
/** The block being drawn: where its outputs can be read again. */
let source: { readonly blockKey: string; readonly code: string } | null = null

function dropOutputs(blockKey: string): void {
  outputChars -= outputs.get(blockKey)?.chars ?? 0
  outputs.delete(blockKey)
}

function keepOutputs(blockKey: string, tools: ReadonlyMap<string, ToolRecord>): ReadonlyMap<string, string> {
  const byTool = new Map<string, string>()
  let chars = 0
  tools.forEach((rec, id) => {
    if (!hasOutputApart(rec)) return
    const text = rec.textOutput
    byTool.set(id, text)
    chars += text.length
  })
  dropOutputs(blockKey)
  if (byTool.size === 0) return byTool
  outputs.set(blockKey, { chars, byTool })
  outputChars += chars
  while (outputs.size > 1 && outputChars > MAX_OUTPUT_CHARS) {
    const first = outputs.keys().next()
    if (first.done) break
    dropOutputs(first.value)
  }
  return byTool
}

const hasOutputApart = (rec: ToolRecord): boolean =>
  (rec.status === "completed" || rec.status === "error") && rec.textOutput.length > LONG_OUTPUT

function outputOf(blockKey: string, id: string): string {
  const kept = outputs.get(blockKey)?.byTool.get(id)
  if (kept !== undefined) return kept
  if (source?.blockKey !== blockKey) return ""
  const read = readLines(source.code, "", undefined)
  read.tools.forEach((rec, tid) => read.tools.set(tid, capTool(rec)))
  return keepOutputs(blockKey, read.tools).get(id) ?? ""
}

function withOutputApart(rec: ToolRecord, blockKey: string): ToolRecord {
  const { id } = rec
  return Object.defineProperty({ ...rec, textOutput: "" }, "textOutput", {
    enumerable: true,
    configurable: true,
    get: () => outputOf(blockKey, id),
  })
}

/** Where reading stopped in the blocks that grew last: a running card only gets lines added, and
 * reading all of a long one again for each took longer than a render may. */
interface Resume {
  readonly code: string
  readonly owner: string
  readonly result: ParsedToolCardsBlock
  readonly blockId: string
  readonly firstEvent: string
}
const MAX_RESUMES = 4
const resumes: Resume[] = []

/** A block as one cheap look at its text tells: enough to know whether its drawing is still right. */
export interface CardGlance {
  readonly parsed: null | ParsedToolCardsBlock
  readonly blockKey: string
  readonly revision: number
  readonly empty: boolean
  /** One of its calls hadn't finished. */
  readonly running: boolean
}
const MAX_GLANCES = 2000
const glances = new Map<string, Omit<CardGlance, "parsed">>()

const glanceId = (code: string): string => `${code.length}\0${code.slice(0, 160)}\0${code.slice(-240)}`

/** Whether `glanceToolCards` knows this text already, so it costs nothing. */
export const isGlanced = (code: string): boolean => glances.has(glanceId(code))

/** What `code` was when it was last read, without reading it again. Every change adds a line at the
 * end, so its length, start and end tell one text of a block from the next. */
export function glanceToolCards(code: string): CardGlance {
  const id = glanceId(code)
  const known = glances.get(id)
  if (known) return { ...known, parsed: null }
  const parsed = parseToolCardsNdjson(code)
  let running = false
  parsed.tools.forEach((rec) => (running ||= rec.status === "running" || rec.status === "streaming"))
  const glance = { blockKey: parsed.blockKey, revision: parsed.revision, empty: parsed.refs.length === 0, running }
  glances.set(id, glance)
  if (glances.size > MAX_GLANCES) {
    const first = glances.keys().next()
    if (!first.done) glances.delete(first.value)
  }
  return { ...glance, parsed }
}

function dropCached(key: string): void {
  cachedChars -= cacheChars.get(key) ?? 0
  cacheChars.delete(key)
  parseCache.delete(key)
}
let nextRevision = 0

function hashLine(text: string): string {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function parseFiles(raw: unknown): ToolFileItem[] {
  if (!Array.isArray(raw)) return []
  const out: ToolFileItem[] = []
  for (const item of raw) {
    const obj = asObj(item)
    if (typeof obj.uri === "string" && obj.uri) {
      out.push({
        uri: fileUri(obj.uri),
        mime: typeof obj.mime === "string" ? obj.mime : undefined,
        name: typeof obj.name === "string" ? obj.name : undefined,
      })
    }
  }
  return out
}

export function parseToolCardsNdjson(code: string, messageId?: string, blockIndex?: number): ParsedToolCardsBlock {
  const owner = messageId && blockIndex !== undefined ? JSON.stringify([messageId, blockIndex]) : ""
  const cacheKey = owner ? `${owner}\0${code}` : glanceId(code)
  const cached = parseCache.get(cacheKey)
  if (cached) {
    if (!owner) source = { blockKey: cached.blockKey, code }
    return cached
  }

  const at = resumes.findIndex((r) => r.owner === owner && code.length > r.code.length && code.startsWith(r.code))
  const from = at < 0 ? undefined : resumes.splice(at, 1)[0]
  if (from && !owner) source = { blockKey: from.result.blockKey, code }
  const { refs, tools, reasonings, blockId, firstEvent, whole } = readLines(code, owner, messageId, from)

  // Older fences have no marker. Their first complete event stays fixed while output streams.
  const blockKey = blockId ? `block:${blockId}` : `legacy:${hashLine(firstEvent)}`
  tools.forEach((rec, tid) => tools.set(tid, capTool(rec)))
  reasonings.forEach((rec, rid) => reasonings.set(rid, capReasoning(rec)))
  let held = cacheKey.length
  if (!owner) {
    source = { blockKey, code }
    const apart = keepOutputs(blockKey, tools)
    held = code.length
    apart.forEach((text, tid) => {
      const rec = tools.get(tid)
      if (rec) tools.set(tid, withOutputApart(rec, blockKey))
      held -= text.length
    })
    held = Math.max(held, 500)
  }

  const result: ParsedToolCardsBlock = { blockKey, revision: ++nextRevision, refs, tools, reasonings }

  // Whole lines only: a line still arriving is read once it is complete
  if (whole) {
    resumes.push({ code, owner, result, blockId, firstEvent })
    if (resumes.length > MAX_RESUMES) resumes.shift()
  }

  const blockOwner = `${owner}\0${result.blockKey}`
  const older = blockCacheKey.get(blockOwner)
  if (older !== undefined && older !== cacheKey) dropCached(older)
  blockCacheKey.delete(blockOwner)
  blockCacheKey.set(blockOwner, cacheKey)
  parseCache.set(cacheKey, result)
  cacheChars.set(cacheKey, held)
  cachedChars += held
  while (parseCache.size > 1 && (parseCache.size > MAX_CACHE || cachedChars > MAX_CACHE_CHARS)) {
    const first = parseCache.keys().next()
    if (first.done) break
    dropCached(first.value)
  }
  while (blockCacheKey.size > MAX_CACHE * 4) {
    const first = blockCacheKey.keys().next()
    if (first.done) break
    blockCacheKey.delete(first.value)
  }
  return result
}

/** The records in a block's lines, following on from `from` when the block only grew. */
function readLines(code: string, owner: string, messageId: string | undefined, from?: Resume) {
  const refs: MessagePartRef[] = from ? [...from.result.refs] : []
  const seen = new Set<string>(refs.map((ref) => `${ref.kind === "tool" ? "t" : "r"}:${ref.id}`))
  const tools = new Map<string, ToolRecord>(from?.result.tools)
  const reasonings = new Map<string, ReasoningRecord>(from?.result.reasonings)
  let blockId = from?.blockId ?? ""
  let firstEvent = from?.firstEvent ?? ""

  let whole = true
  const lines = (from ? code.slice(from.code.length) : code).split("\n")
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim()
    if (!trimmed || trimmed[0] !== "{") continue

    let ev: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      ev = parsed as Record<string, unknown>
    } catch {
      // Incomplete trailing line while streaming — ignore safely
      whole = false
      continue
    }

    const kind = ev.k
    const eventId = typeof ev.id === "string" ? ev.id : ""
    if (!eventId) continue
    if (kind === "block") {
      if (!firstEvent) blockId = eventId
      continue
    }
    if (kind !== "r" && kind !== "tc" && kind !== "tp" && kind !== "tr") continue
    if (!firstEvent) firstEvent = trimmed
    const id = owner ? JSON.stringify([owner, eventId]) : eventId

    if (kind === "r") {
      const prev = reasonings.get(id)
      const st = ev.st === "running" ? "streaming" : "completed"
      const text = typeof ev.text === "string" ? ev.text : prev?.text ?? ""
      const createdAt = typeof ev.t0 === "number" ? ev.t0 : prev?.createdAt
      const completedAt = typeof ev.t1 === "number" ? ev.t1 : prev?.completedAt
      reasonings.set(id, {
        id,
        messageId,
        text,
        status: st,
        createdAt,
        completedAt,
      })
      const rk = `r:${id}`
      if (!seen.has(rk)) {
        seen.add(rk)
        refs.push({ kind: "reasoning", id })
      }
    } else if (kind === "tc") {
      const prev = tools.get(id)
      const name = typeof ev.name === "string" && ev.name ? ev.name : prev?.name ?? "tool"
      const input = asObj(ev.in)
      const createdAt = typeof ev.t0 === "number" ? ev.t0 : prev?.createdAt
      const meta = { ...(prev?.metadata ?? {}), ...asObj(ev.meta) }
      tools.set(id, {
        id,
        messageId,
        name,
        status: prev ? prev.status : "running",
        input: Object.keys(input).length > 0 ? input : prev?.input ?? {},
        textOutput: prev?.textOutput ?? "",
        files: prev?.files ?? [],
        metadata: meta,
        errorMessage: prev?.errorMessage,
        createdAt,
        startedAt: createdAt,
        completedAt: prev?.completedAt,
        executed: true,
      })
      const tk = `t:${id}`
      if (!seen.has(tk)) {
        seen.add(tk)
        refs.push({ kind: "tool", id })
      }
    } else if (kind === "tp") {
      const prev = tools.get(id)
      if (!prev) continue
      const meta = { ...prev.metadata, ...asObj(ev.meta) }
      tools.set(id, {
        ...prev,
        status: prev.status === "completed" || prev.status === "error" ? prev.status : "running",
        metadata: meta,
      })
    } else if (kind === "tr") {
      const prev = tools.get(id)
      const isErr = ev.err === true || ev.st === "error"
      const out = typeof ev.out === "string" ? ev.out : prev?.textOutput ?? ""
      const completedAt = typeof ev.t1 === "number" ? ev.t1 : prev?.completedAt
      const meta: Record<string, unknown> = { ...(prev?.metadata ?? {}), ...asObj(ev.meta) }
      if (typeof ev.ec === "number" && Number.isFinite(ev.ec)) {
        meta.exit = ev.ec
      }
      if (out.includes("\x1b[") && typeof meta.ansiOutput !== "string") {
        meta.ansiOutput = out
      }
      const files = parseFiles(ev.files)
      const errMsg =
        typeof ev.errMsg === "string" && ev.errMsg
          ? ev.errMsg
          : isErr
            ? out || "Tool execution failed"
            : undefined
      tools.set(id, {
        id,
        messageId,
        name: prev?.name ?? (typeof ev.name === "string" && ev.name ? ev.name : "tool"),
        status: isErr ? "error" : "completed",
        input: prev?.input ?? {},
        textOutput: out,
        files: files.length > 0 ? files : prev?.files ?? [],
        metadata: meta,
        errorMessage: errMsg,
        createdAt: prev?.createdAt,
        startedAt: prev?.startedAt,
        completedAt,
        executed: true,
      })
      const tk = `t:${id}`
      if (!seen.has(tk)) {
        seen.add(tk)
        refs.push({ kind: "tool", id })
      }
    }
  }

  return { refs, tools, reasonings, blockId, firstEvent, whole }
}

const FENCE_RE = /```tool-cards\n([\s\S]*?)(?:```|$)/g

export type ToolCardTextPiece = { readonly kind: "prose"; readonly text: string } | { readonly kind: "cards"; readonly code: string }

/** Splits a text part into visible prose and ```tool-cards blocks, in order, so callers can break groups at replies. */
export function splitToolCardText(text: string): ToolCardTextPiece[] {
  const out: ToolCardTextPiece[] = []
  const pushProse = (s: string) => {
    if (s.trim()) out.push({ kind: "prose", text: s })
  }
  FENCE_RE.lastIndex = 0
  let last = 0
  let m: RegExpExecArray | null
  while ((m = FENCE_RE.exec(text)) !== null) {
    pushProse(text.slice(last, m.index))
    if (m[1] && m[1].trim()) out.push({ kind: "cards", code: m[1] })
    last = m.index + m[0].length
  }
  pushProse(text.slice(last))
  return out
}
