// Size limits for what the plugin keeps. Web runs plugins in a 64 MB heap, and a long session's
// tool outputs alone can pass that: each card shows at most ~32K characters of an output, so
// records keep the start and end of longer ones, and the stores drop the oldest past a budget.

import type { ReasoningRecord, ToolFileItem, ToolRecord } from "./classify"

/** Characters of one text kept: the first part and the last part of a longer one. */
const MAX_TEXT = 64_000
const KEEP_TAIL = 16_000
/** An inline file (a `data:` URI) past this many characters is dropped; the path still opens it. */
const MAX_INLINE_FILE = 200_000

/** Where a tool's file loads from. OpenCode names the ones it keeps by their hash, which leaves
 * their bytes (screenshots of a megabyte each) out of this plugin's memory. */
export function fileUri(uri: string): string {
  const hash = /^media:([0-9a-f]{64})$/i.exec(uri)
  return hash ? `/api/experimental/media/${hash[1]}` : uri
}

/** The text, or its start and end with a note of how much was left out. */
export function capText(text: string, max = MAX_TEXT): string {
  if (text.length <= max) return text
  const tail = Math.min(KEEP_TAIL, Math.floor(max / 4))
  const head = max - tail
  return `${text.slice(0, head)}\n\n… ${text.length - head - tail} more characters not kept …\n\n${text.slice(text.length - tail)}`
}

/** An object's long string values capped, one level deep; the same object when none were long. */
function capValues(obj: Record<string, unknown>): Record<string, unknown> {
  let out: Record<string, unknown> | null = null
  for (const key of Object.keys(obj)) {
    const value = obj[key]
    if (typeof value === "string" && value.length > MAX_TEXT) {
      out ??= { ...obj }
      out[key] = capText(value)
    }
  }
  return out ?? obj
}

function capFiles(files: readonly ToolFileItem[]): readonly ToolFileItem[] {
  return files.some((f) => f.uri.length > MAX_INLINE_FILE && f.uri.startsWith("data:"))
    ? files.filter((f) => !(f.uri.length > MAX_INLINE_FILE && f.uri.startsWith("data:")))
    : files
}

/** A tool record with its long texts capped; the same record when nothing was long. */
export function capTool(rec: ToolRecord): ToolRecord {
  const textOutput = capText(rec.textOutput)
  const rawInput = rec.rawInput === undefined ? undefined : capText(rec.rawInput)
  const input = capValues(rec.input)
  const metadata = capValues(rec.metadata)
  const files = capFiles(rec.files)
  const errorMessage = rec.errorMessage === undefined ? undefined : capText(rec.errorMessage)
  if (
    textOutput === rec.textOutput &&
    rawInput === rec.rawInput &&
    input === rec.input &&
    metadata === rec.metadata &&
    files === rec.files &&
    errorMessage === rec.errorMessage
  ) {
    return rec
  }
  return { ...rec, textOutput, rawInput, input, metadata, files, errorMessage }
}

export function capReasoning(rec: ReasoningRecord): ReasoningRecord {
  const text = capText(rec.text)
  return text === rec.text ? rec : { ...rec, text }
}

/** Roughly how many characters a tool record holds. */
export function toolWeight(rec: ToolRecord): number {
  let n = rec.textOutput.length + (rec.rawInput?.length ?? 0) + (rec.errorMessage?.length ?? 0)
  for (const f of rec.files) n += f.uri.length
  for (const v of Object.values(rec.metadata)) if (typeof v === "string") n += v.length
  for (const v of Object.values(rec.input)) if (typeof v === "string") n += v.length
  return n
}

/**
 * A map that caps what goes in and drops its oldest entries past a count or a total weight.
 * Reading doesn't refresh an entry; setting one again does. Wraps a Map rather than extending
 * it: the plugin engine's Map doesn't take subclasses.
 */
export class BoundedMap<K, V> implements ReadonlyMap<K, V> {
  private readonly items = new Map<K, { readonly value: V; readonly weight: number }>()
  private weightTotal = 0
  private readonly maxEntries: number
  private readonly maxWeight: number
  private readonly prepare: (value: V) => V
  private readonly weigh: (value: V) => number

  constructor(maxEntries: number, maxWeight: number, prepare: (value: V) => V, weigh: (value: V) => number) {
    this.maxEntries = maxEntries
    this.maxWeight = maxWeight
    this.prepare = prepare
    this.weigh = weigh
  }

  get size(): number {
    return this.items.size
  }

  get(key: K): V | undefined {
    return this.items.get(key)?.value
  }

  has(key: K): boolean {
    return this.items.has(key)
  }

  set(key: K, value: V): this {
    this.delete(key)
    const kept = this.prepare(value)
    const weight = this.weigh(kept)
    this.items.set(key, { value: kept, weight })
    this.weightTotal += weight
    while (this.items.size > 1 && (this.items.size > this.maxEntries || this.weightTotal > this.maxWeight)) {
      const oldest = this.items.keys().next()
      if (oldest.done) break
      this.delete(oldest.value)
    }
    return this
  }

  delete(key: K): boolean {
    const item = this.items.get(key)
    if (!item) return false
    this.weightTotal -= item.weight
    return this.items.delete(key)
  }

  clear(): void {
    this.items.clear()
    this.weightTotal = 0
  }

  forEach(callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    this.items.forEach((item, key) => callback(item.value, key, this))
  }

  *entries(): MapIterator<[K, V]> {
    for (const [key, item] of this.items) yield [key, item.value]
  }

  keys(): MapIterator<K> {
    return this.items.keys()
  }

  *values(): MapIterator<V> {
    for (const item of this.items.values()) yield item.value
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries()
  }
}
