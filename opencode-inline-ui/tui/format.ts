// Pure Unicode formatting, inline Markdown + file-link parsing, ANSI SGR parsing,
// smart table sorting, log parsing, CSV parsing, and form field validation (zero OpenTUI FFI imports).

import { arr, clamp, num, rec, sf, sfOr, str, type Rec } from "../gui/parse.ts"

export type Level = "info" | "success" | "warning" | "error" | "neutral"

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉", "█"] as const
const SPARKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const

export function normalizeLevel(raw: string): Level {
  switch (raw.trim().toLowerCase()) {
    case "success":
    case "ok":
    case "done":
    case "complete":
    case "completed":
    case "tip":
    case "pass":
    case "healthy":
      return "success"
    case "warning":
    case "warn":
    case "caution":
      return "warning"
    case "error":
    case "danger":
    case "fail":
    case "failed":
    case "fatal":
    case "critical":
      return "error"
    case "info":
    case "note":
    case "active":
    case "running":
    case "in-progress":
    case "current":
    case "primary":
      return "info"
    default:
      return "neutral"
  }
}

export function barString(ratio: number, width: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(ratio) ? ratio : 0))
  const w = Math.max(1, Math.floor(width))
  const totalEighths = Math.round(clamped * w * 8)
  const full = Math.floor(totalEighths / 8)
  const rem = totalEighths % 8
  const fill = "█".repeat(full) + (rem > 0 && full < w ? EIGHTHS[rem] : "")
  const emptyCount = Math.max(0, w - full - (rem > 0 && full < w ? 1 : 0))
  return fill + "░".repeat(emptyCount)
}

export function sampleSeries(values: readonly number[], maxPoints: number): number[] {
  if (values.length <= maxPoints || maxPoints <= 0) return [...values]
  const out: number[] = []
  const step = (values.length - 1) / Math.max(1, maxPoints - 1)
  for (let i = 0; i < maxPoints; i++) {
    out.push(values[Math.round(i * step)] ?? 0)
  }
  return out
}

export function sparkString(values: readonly number[], maxWidth = 40): string {
  if (values.length === 0) return ""
  const sampled = sampleSeries(values, maxWidth)
  let min = Infinity
  let max = -Infinity
  for (const v of sampled) {
    if (v < min) min = v
    if (v > max) max = v
  }
  const span = max - min
  return sampled
    .map((v) => {
      if (span === 0) return SPARKS[3]
      const idx = Math.min(SPARKS.length - 1, Math.max(0, Math.round(((v - min) / span) * (SPARKS.length - 1))))
      return SPARKS[idx]
    })
    .join("")
}

export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0"
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(0)}K`
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  if (Number.isInteger(n)) return String(n)
  return n.toFixed(1)
}

export function trendSymbol(trend: string): { symbol: string; label: string; level: Level } {
  const raw = trend.trim()
  const t = raw.toLowerCase()
  if (t === "up") return { symbol: "▲", label: "", level: "success" }
  if (t === "down") return { symbol: "▼", label: "", level: "error" }
  if (t === "flat" || t === "neutral") return { symbol: "▸", label: "", level: "neutral" }
  if (raw.startsWith("+")) return { symbol: "▲", label: raw, level: "success" }
  if (raw.startsWith("-") || raw.startsWith("−")) return { symbol: "▼", label: raw, level: "error" }
  return { symbol: "", label: raw, level: "info" }
}

export function formatCountdown(targetIso: string, seconds: number | undefined, nowMs: number, doneText: string): string {
  let remainingSec: number | undefined
  if (targetIso) {
    const ms = Date.parse(targetIso)
    if (Number.isFinite(ms)) remainingSec = Math.floor((ms - nowMs) / 1000)
  } else if (seconds !== undefined) {
    remainingSec = Math.floor(seconds)
  }
  if (remainingSec === undefined) return doneText || "—"
  if (remainingSec <= 0) return doneText || "Done"
  const days = Math.floor(remainingSec / 86400)
  const hrs = Math.floor((remainingSec % 86400) / 3600)
  const mins = Math.floor((remainingSec % 3600) / 60)
  const secs = remainingSec % 60
  const parts: string[] = []
  if (days > 0) parts.push(`${days}d`)
  if (hrs > 0 || days > 0) parts.push(`${hrs}h`)
  if (mins > 0 || hrs > 0 || days > 0) parts.push(`${mins}m`)
  parts.push(`${secs}s`)
  return parts.join(" ")
}

export function resolveImageSource(url: string): string | undefined {
  const u = url.trim()
  if (!u) return undefined
  if (u.startsWith("file://")) {
    try {
      return decodeURIComponent(u.slice(7).replace(/^localhost/, ""))
    } catch {
      return undefined
    }
  }
  if (u.startsWith("/") || u.startsWith("http://") || u.startsWith("https://") || u.startsWith("data:image/")) {
    return u
  }
  return undefined
}

// ── File Path Detection (1-to-1 with src/fileLinks.tsx) ────────────

export function isWebUrl(url: string): boolean {
  return /^(https?:|mailto:)/i.test(url.trim())
}

export function looksLikeFilePath(value: string, bareNames = false): boolean {
  const v = value.trim().replace(/(?::\d+(?::\d+)?)?(?:#L\d+(?:-L?\d+)?)?$/, "")
  if (!v || v.length > 1024 || /[\n\r\t]/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
  if (/^(?:\/|~\/|\.{1,2}\/)/.test(v)) return !v.endsWith("/")
  if (!/^[\w.@-][\w.@ /-]*\.[A-Za-z0-9]{1,10}$/.test(v)) return false
  return bareNames || v.includes("/")
}

export function stripFilePosition(raw: string): { readonly path: string; readonly line?: number } {
  let cleaned = raw.trim()
  if (cleaned.startsWith("file://")) {
    try {
      cleaned = decodeURIComponent(cleaned.slice(7).replace(/^localhost/, ""))
    } catch {
      // keep raw
    }
  }
  const hashLine = /#L(\d+)(?:-L?\d+)?$/i.exec(cleaned)
  if (hashLine) {
    return { path: cleaned.slice(0, hashLine.index), line: Number(hashLine[1]) }
  }
  const colonLine = /:(\d+)(?::\d+)?$/.exec(cleaned)
  if (colonLine) {
    return { path: cleaned.slice(0, colonLine.index), line: Number(colonLine[1]) }
  }
  return { path: cleaned }
}

// ── Inline Rich Markdown + File Link Tokenizer ─────────────────────

export interface RichToken {
  readonly text: string
  readonly bold?: boolean
  readonly italic?: boolean
  readonly code?: boolean
  readonly strike?: boolean
  readonly url?: string
  readonly filePath?: string
}

// A path may not start in the middle of a word, so "Code/Diff" and "---/+++" are read whole, as text.
const INLINE_RE =
  /\[([^\]]+)\]\(([^)\s]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|~~([^~\n]+)~~|\*([^*\n]+)\*|(https?:\/\/[^\s)<>`|]+)|(?<![\w.@/~+-])((?:(?:~|\.{1,2})?\/[\w.@+-]|[\w@.-]+\/[\w.@+-])[\w.@/+-]*(?::\d+(?::\d+)?)?)/g

/** Top-level folders that make an absolute path a file path rather than a route or a slash command. */
const PATH_ROOTS = new Set([
  "Applications", "Library", "System", "Users", "Volumes", "bin", "boot", "dev", "etc", "home", "media", "mnt", "nix",
  "opt", "private", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var",
])

/** Stricter than `looksLikeFilePath`: whether text nobody marked as a link should become one. */
export function isLinkablePath(value: string): boolean {
  const { path: v } = stripFilePosition(value)
  if (!looksLikeFilePath(v) || /\s-/.test(v) || !/\w/.test(v)) return false
  if (/^(?:~|\.{1,2})\//.test(v)) return true
  const segments = v.split("/").filter(Boolean)
  const first = segments[0] ?? ""
  const last = segments.at(-1) ?? ""
  const hasExtension = /\.(?:[A-Za-z][A-Za-z0-9]{1,9}|[cdhmr])$/.test(last)
  if (v.startsWith("/")) return hasExtension || (segments.length > 1 && PATH_ROOTS.has(first))
  // "github.com/a/b.ts" is a site and "a.md/b.md" two names; a space means a command, not a path
  return hasExtension && !/\s/.test(v) && !/^[\w-]+(?:\.[\w-]+)+$/.test(first)
}

export function parseInlineRich(source: string): RichToken[] {
  if (!source) return []
  const tokens: RichToken[] = []
  const styledTokens = (inner: string, style: Partial<RichToken>): void => {
    for (const token of parseInlineRich(inner)) tokens.push({ ...token, ...style })
  }
  let last = 0
  for (const m of source.matchAll(INLINE_RE)) {
    if (m.index > last) tokens.push({ text: source.slice(last, m.index) })
    last = m.index + m[0].length
    if (m[1] !== undefined && m[2] !== undefined) {
      const target = m[2].trim()
      if (!isWebUrl(target) && (target.startsWith("file://") || looksLikeFilePath(target, true))) {
        tokens.push({ text: m[1], filePath: target })
      } else {
        tokens.push({ text: m[1], url: target })
      }
    } else if (m[3] !== undefined) {
      const code = m[3]
      if (isWebUrl(code) && !/\s/.test(code)) tokens.push({ text: code, code: true, url: code })
      else if (isLinkablePath(code)) tokens.push({ text: code, code: true, filePath: code })
      else tokens.push({ text: code, code: true })
    } else if (m[4] !== undefined) {
      styledTokens(m[4], { bold: true })
    } else if (m[5] !== undefined) {
      styledTokens(m[5], { strike: true })
    } else if (m[6] !== undefined) {
      styledTokens(m[6], { italic: true })
    } else {
      // The sentence's own punctuation isn't part of the link
      const text = m[0].replace(/[.,;:!?'"]+$/, "")
      last = m.index + text.length
      if (m[7] !== undefined) tokens.push({ text, url: text })
      else tokens.push(isLinkablePath(text) ? { text, filePath: text } : { text })
    }
  }
  if (last < source.length) tokens.push({ text: source.slice(last) })
  return tokens
}

// ── ANSI SGR Parser (16 / 256 / 24-bit RGB + \r normalization) ─────

export type AnsiColorRef =
  | { readonly kind: "semantic"; readonly name: "faint" | "error" | "success" | "warning" | "info" | "purple" | "cyan" | "strong" }
  | { readonly kind: "hex"; readonly hex: string }

export interface AnsiSpan {
  readonly text: string
  readonly fg?: AnsiColorRef
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
}

const ANSI_STRIP_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export function stripAnsi(text: string): string {
  return typeof text === "string" ? text.replace(ANSI_STRIP_RE, "") : ""
}

export function normalizeTerminalText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n")
  if (!normalized.includes("\r")) return normalized
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line
      const segs = line.split("\r")
      let active = ""
      for (const seg of segs) {
        if (seg.length > 0) active = seg
      }
      return active
    })
    .join("\n")
}

function ansi16Ref(code: number): AnsiColorRef | undefined {
  const base = code >= 90 ? code - 60 : code
  switch (base) {
    case 30: return { kind: "semantic", name: "faint" }
    case 31: return { kind: "semantic", name: "error" }
    case 32: return { kind: "semantic", name: "success" }
    case 33: return { kind: "semantic", name: "warning" }
    case 34: return { kind: "semantic", name: "info" }
    case 35: return { kind: "semantic", name: "purple" }
    case 36: return { kind: "semantic", name: "cyan" }
    case 37: return { kind: "semantic", name: "strong" }
    default: return undefined
  }
}

function hex2(v: number): string {
  return clamp(Math.round(v), 0, 255).toString(16).padStart(2, "0")
}

function ansi256Ref(n: number): AnsiColorRef | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 8) return ansi16Ref(30 + n)
  if (n < 16) return ansi16Ref(82 + n)
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return { kind: "hex", hex: `#${hex2(v)}${hex2(v)}${hex2(v)}` }
  }
  const idx = n - 16
  const ch = (c: number) => (c === 0 ? 0 : 55 + c * 40)
  return { kind: "hex", hex: `#${hex2(ch(Math.floor(idx / 36)))}${hex2(ch(Math.floor((idx % 36) / 6)))}${hex2(ch(idx % 6))}` }
}

interface SgrState {
  fg?: AnsiColorRef
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
}

function applySgr(cur: SgrState, params: string): SgrState {
  const codes = params ? params.split(";").map((p) => Number.parseInt(p || "0", 10)) : [0]
  let st: SgrState = { ...cur }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (Number.isNaN(c) || c === 0) st = {}
    else if (c === 1) st.bold = true
    else if (c === 2) st.dim = true
    else if (c === 3) st.italic = true
    else if (c === 4) st.underline = true
    else if (c === 9) st.strike = true
    else if (c === 22) {
      st.bold = false
      st.dim = false
    } else if (c === 23) st.italic = false
    else if (c === 24) st.underline = false
    else if (c === 29) st.strike = false
    else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) st.fg = ansi16Ref(c)
    else if (c === 39) st.fg = undefined
    else if (c === 38 || c === 48) {
      const mode = codes[i + 1]
      if (mode === 5 && i + 2 < codes.length) {
        if (c === 38) st.fg = ansi256Ref(codes[i + 2])
        i += 2
      } else if (mode === 2 && i + 4 < codes.length) {
        if (c === 38) {
          st.fg = { kind: "hex", hex: `#${hex2(codes[i + 2] || 0)}${hex2(codes[i + 3] || 0)}${hex2(codes[i + 4] || 0)}` }
        }
        i += 4
      }
    }
  }
  return st
}

export function parseAnsiLines(raw: string): AnsiSpan[][] {
  const cleaned = normalizeTerminalText(raw)
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, "")
  const out: AnsiSpan[][] = [[]]
  let st: SgrState = {}

  const push = (text: string): void => {
    const parts = stripAnsi(text).split("\n")
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) out.push([])
      if (!parts[i]) continue
      out[out.length - 1].push({
        text: parts[i],
        fg: st.fg,
        bold: st.bold || undefined,
        dim: st.dim || undefined,
        italic: st.italic || undefined,
        underline: st.underline || undefined,
        strike: st.strike || undefined,
      })
    }
  }

  const re = /\x1b\[([0-9;]*)m/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(cleaned)) !== null) {
    if (m.index > last) push(cleaned.slice(last, m.index))
    st = applySgr(st, m[1] || "")
    last = re.lastIndex
  }
  if (last < cleaned.length) push(cleaned.slice(last))
  while (out.length > 1 && !out[out.length - 1].some((s) => /\S/.test(s.text))) out.pop()
  return out
}

// ── Smart Table Sorting (1-to-1 with gui/render.ts) ────────────────

const DURATION_UNITS: Record<string, number> = { ms: 0.001, s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400 }
const SIZE_UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 }

export function sortValue(cell: string): number | string | undefined {
  const t = cell.trim()
  if (!t || t === "—" || t === "-") return undefined
  const dur = /^(\d+(?:\.\d+)?)\s*(ms|sec|min|hr|s|m|h|d)(?:\s+(\d+(?:\.\d+)?)\s*(ms|sec|min|s|m|h))?$/i.exec(t)
  if (dur) {
    const first = Number(dur[1]) * (DURATION_UNITS[dur[2].toLowerCase()] || 1)
    return first + (dur[3] ? Number(dur[3]) * (DURATION_UNITS[(dur[4] || "").toLowerCase()] || 1) : 0)
  }
  const size = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|kib|mib|gib)$/i.exec(t)
  if (size) return Number(size[1]) * (SIZE_UNITS[size[2].toLowerCase()] || 1)
  const n = /^[^\d+\-−]{0,3}([+\-−]?\d[\d,]*(?:\.\d+)?)\s*(%|[a-z]{0,3})?$/i.exec(t)
  if (n) return Number(n[1].replace(/,/g, "").replace("−", "-"))
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    const time = Date.parse(t)
    if (Number.isFinite(time)) return time
  }
  return t.toLowerCase()
}

export function compareCells(a: string, b: string): number {
  const va = sortValue(a)
  const vb = sortValue(b)
  if (va === undefined || vb === undefined) return va === vb ? 0 : va === undefined ? 1 : -1
  if (typeof va === "number" && typeof vb === "number") return va - vb
  if (typeof va === "number") return -1
  if (typeof vb === "number") return 1
  return va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" })
}

// ── Log Parsing (1-to-1 with gui/structured.ts) ────────────────────

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const
const LEVEL_ALIAS: Record<string, string> = {
  warning: "warn",
  err: "error",
  critical: "fatal",
  crit: "fatal",
  dbg: "debug",
  inf: "info",
  notice: "info",
}

export interface LogLine {
  readonly time: string
  readonly level: string
  readonly source: string
  readonly message: string
}

function normLogLevel(raw: string): string {
  const l = raw.trim().toLowerCase()
  const a = LEVEL_ALIAS[l] || l
  return (LOG_LEVELS as readonly string[]).includes(a) ? a : ""
}

export function parseRawLogLine(line: string): LogLine {
  const m =
    /^\s*(\[?\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\]?|\[?\d{2}:\d{2}:\d{2}(?:\.\d+)?\]?)?\s*\[?(trace|debug|info|warn(?:ing)?|error|err|fatal|critical)\]?:?\s*(.*)$/i.exec(
      line,
    )
  if (m) return { time: (m[1] || "").replace(/[[\]]/g, ""), level: normLogLevel(m[2]), source: "", message: m[3] }
  return { time: "", level: "", source: "", message: line }
}

export function readLogLines(d: Rec): LogLine[] {
  const out: LogLine[] = []
  for (const raw of arr(d.lines)) {
    if (typeof raw === "string") {
      out.push(parseRawLogLine(raw))
      continue
    }
    const r = rec(raw)
    out.push({
      time: sfOr(r, "time", "timestamp", "ts"),
      level: normLogLevel(sf(r, "level")),
      source: sf(r, "source"),
      message: sfOr(r, "message", "text", "msg"),
    })
  }
  if (!out.length) {
    for (const line of stripAnsi(sfOr(d, "content", "text")).split("\n")) {
      if (line.trim()) out.push(parseRawLogLine(line))
    }
  }
  return out.slice(-1000)
}

// ── Form / Wizard Fields (1-to-1 with gui/inputs.ts) ───────────────

export type FieldValue = string | boolean

export interface FieldOption {
  readonly value: string
  readonly label: string
}

export interface InputField {
  readonly key: string
  readonly name: string
  readonly label: string
  readonly type: string
  readonly placeholder: string
  readonly description: string
  readonly required: boolean
  readonly options: readonly FieldOption[]
  readonly min: string
  readonly max: string
  readonly step: string
  readonly unit: string
  readonly initial: unknown
}

const TYPE_ALIASES: Record<string, string> = {
  "datetime-local": "datetime",
  "date-time": "datetime",
  slider: "range",
  radios: "radio",
  "radio-group": "radio",
  dropdown: "select",
  multiline: "textarea",
  bool: "checkbox",
  boolean: "checkbox",
  string: "text",
}

const TEXT_TYPES = new Set(["text", "textarea", "number", "email", "password", "url", "tel", "search", "date", "time", "datetime"])
const DATE_HINT: Record<string, string> = { date: "YYYY-MM-DD", time: "HH:MM", datetime: "YYYY-MM-DD HH:MM" }
const DATE_RE: Record<string, RegExp> = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{1,2}:\d{2}(:\d{2})?$/,
  datetime: /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(:\d{2})?$/,
}

function humanizeName(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim()
  return words ? words[0].toUpperCase() + words.slice(1) : name
}

function parseOptions(raw: unknown): FieldOption[] {
  const out: FieldOption[] = []
  for (const o of arr(raw)) {
    if (typeof o === "string" || typeof o === "number") {
      out.push({ value: String(o), label: String(o) })
      continue
    }
    const r = rec(o)
    const value = str(r.value) || str(r.label)
    if (value) out.push({ value, label: sfOr(r, "label", "text") || value })
  }
  return out
}

export function parseFields(raw: unknown, keyPrefix = ""): InputField[] {
  const seen = new Set<string>()
  const out: InputField[] = []
  arr(raw).forEach((item, i) => {
    const f = rec(item)
    const name = typeof item === "string" ? item : sfOr(f, "name", "id", "key")
    if (!name) return
    const rawType = sf(f, "type").trim().toLowerCase() || "text"
    let type = TYPE_ALIASES[rawType] || rawType
    const options = parseOptions(f.options)
    if ((type === "select" || type === "radio") && !options.length) type = "text"
    if (!TEXT_TYPES.has(type) && type !== "select" && type !== "radio" && type !== "checkbox" && type !== "range") type = "text"
    let key = `${keyPrefix}${name}`
    if (seen.has(key)) key = `${key}#${i}`
    seen.add(key)
    out.push({
      key,
      name,
      label: sfOr(f, "label", "title") || humanizeName(name),
      type,
      placeholder: sf(f, "placeholder"),
      description: sfOr(f, "description", "hint", "help"),
      required: f.required === true || f.required === "true",
      options,
      min: str(f.min),
      max: str(f.max),
      step: str(f.step),
      unit: sf(f, "unit"),
      initial: f.default !== undefined ? f.default : f.value,
    })
  })
  return out
}

export function initialFieldValue(field: InputField): FieldValue {
  const raw = field.initial
  if (field.type === "checkbox") return raw === true || raw === "true"
  if (field.type === "range") {
    const lo = num(field.min) ?? 0
    const hi = num(field.max) ?? 100
    return String(clamp(num(raw) ?? lo, Math.min(lo, hi), Math.max(lo, hi)))
  }
  const v = str(raw)
  if (field.type === "select") return field.options.some((o) => o.value === v) ? v : (field.options[0]?.value ?? "")
  if (field.type === "radio") return field.options.some((o) => o.value === v) ? v : ""
  return v
}

export function validateField(field: InputField, value: FieldValue | undefined): string | undefined {
  if (field.type === "checkbox") return field.required && value !== true ? "Tick this to continue." : undefined
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) {
    if (!field.required) return undefined
    return field.type === "select" || field.type === "radio" ? "Choose an option." : "This field is required."
  }
  if (DATE_RE[field.type] && !DATE_RE[field.type].test(v)) return `Use the format ${DATE_HINT[field.type]}.`
  if (DATE_RE[field.type]) {
    if (field.min && v < field.min) return `Must be ${field.min} or later.`
    if (field.max && v > field.max) return `Must be ${field.max} or earlier.`
  }
  if (field.type === "number" || field.type === "range") {
    const n = num(v)
    if (n === undefined) return "Enter a number."
    const min = num(field.min)
    const max = num(field.max)
    const u = field.unit ? ` ${field.unit}` : ""
    if (min !== undefined && n < min) return `Must be at least ${min}${u}.`
    if (max !== undefined && n > max) return `Must be at most ${max}${u}.`
  }
  return undefined
}

export function replyFieldValue(field: InputField, value: FieldValue | undefined): FieldValue {
  if (field.type === "checkbox") return value === true
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) return ""
  if (field.type === "select" || field.type === "radio") {
    const opt = field.options.find((o) => o.value === v)
    return opt ? opt.label : v
  }
  if ((field.type === "range" || field.type === "number") && field.unit) return `${v} ${field.unit}`
  return v
}

// ── CSV / TSV Parser (for TUI file preview) ────────────────────────

export function parseDelimited(text: string, delimiter: "," | "\t"): { headers: string[]; rows: string[][] } {
  const lines: string[][] = []
  let row: string[] = []
  let cell = ""
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"'
        i++
      } else if (ch === '"') {
        inQuotes = false
      } else {
        cell += ch
      }
    } else if (ch === '"') {
      inQuotes = true
    } else if (ch === delimiter) {
      row.push(cell)
      cell = ""
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++
      row.push(cell)
      cell = ""
      if (row.some((c) => c.length > 0)) lines.push(row)
      row = []
      if (lines.length >= 201) break
    } else {
      cell += ch
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell)
    if (row.some((c) => c.length > 0)) lines.push(row)
  }
  const [headers = [], ...rows] = lines
  return { headers, rows }
}

/**
 * Normalizes diff lines (which may have stripped `---`/`+++` headers, synthetic `@@ edit N @@`
 * markers, or truncated line counts) into a valid unified patch for OpenTUI's DiffRenderable.
 */
export function buildValidUnifiedDiff(rawLines: readonly string[], filePath?: string): string {
  const name = (filePath || "file").replace(/^\/+/, "")
  const hunks: { oldStart: number; newStart: number; body: string[] }[] = []
  let current: { oldStart: number; newStart: number; body: string[] } | null = null
  let nextStart = 1

  for (const line of rawLines) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("Index: ") ||
      line.startsWith("index ") ||
      line.startsWith("===") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("*** ")
    ) {
      continue
    }
    if (line.startsWith("@@")) {
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(line)
      const oldStart = m ? Number.parseInt(m[1], 10) : nextStart
      const newStart = m ? Number.parseInt(m[2], 10) : nextStart
      current = { oldStart, newStart, body: [] }
      hunks.push(current)
      continue
    }
    if (!current) {
      current = { oldStart: nextStart, newStart: nextStart, body: [] }
      hunks.push(current)
    }
    if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ") || line.startsWith("\\")) {
      current.body.push(line)
    } else {
      current.body.push(` ${line}`)
    }
    if (!line.startsWith("-")) nextStart++
  }

  const out: string[] = [`--- a/${name}`, `+++ b/${name}`]
  for (const h of hunks) {
    if (h.body.length === 0) continue
    let oldCount = 0
    let newCount = 0
    for (const l of h.body) {
      if (l.startsWith("\\")) continue
      if (l.startsWith("-")) oldCount++
      else if (l.startsWith("+")) newCount++
      else {
        oldCount++
        newCount++
      }
    }
    out.push(`@@ -${h.oldStart},${oldCount} +${h.newStart},${newCount} @@`)
    out.push(...h.body)
  }
  return out.length > 2 ? `${out.join("\n")}\n` : ""
}
