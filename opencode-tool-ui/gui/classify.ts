// Tool & file classification, provider normalization, and output parsers.
// Exact parity with the Electron SolidJS version (opencode-inline-ui/src/toolRenderers.tsx + syntax.ts).

export type ToolStatus = "streaming" | "running" | "completed" | "error"

export interface ToolFileItem {
  readonly uri: string
  readonly mime?: string
  readonly name?: string
}

export interface ToolRecord {
  readonly id: string
  readonly messageId?: string
  readonly name: string
  readonly status: ToolStatus
  readonly input: Record<string, unknown>
  readonly rawInput?: string
  readonly textOutput: string
  readonly files: readonly ToolFileItem[]
  readonly metadata: Record<string, unknown>
  readonly errorMessage?: string
  readonly createdAt?: number
  readonly startedAt?: number
  readonly completedAt?: number
  readonly executed?: boolean
}

export interface ReasoningRecord {
  readonly id: string
  readonly messageId?: string
  readonly text: string
  readonly status: "streaming" | "completed"
  readonly createdAt?: number
  readonly completedAt?: number
}

export type ToolCategory =
  | "shell"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "steps"
  | "web"
  | "code"
  | "mcp"
  | "generic"

export interface ToolSummaryInfo {
  readonly category: ToolCategory
  readonly verb: string
  readonly title: string
  readonly detail?: string
  readonly cue?: string
  readonly cueTone?: "muted" | "info" | "error"
  readonly additions?: number
  readonly deletions?: number
  readonly duration?: string
  readonly exitCode?: number
  readonly file?: string
}

export type FilePreviewKind =
  | "markdown"
  | "json"
  | "csv"
  | "svg"
  | "html"
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "css"
  | "code"
  | "log"
  | "text"

export interface FileTypeInfo {
  readonly ext: string
  readonly badge: string
  readonly language: string
  readonly previewKind: FilePreviewKind
}

const EXT_MAP: Readonly<Record<string, Omit<FileTypeInfo, "ext">>> = {
  ts: { badge: "TS", language: "ts", previewKind: "code" },
  tsx: { badge: "TSX", language: "tsx", previewKind: "code" },
  js: { badge: "JS", language: "js", previewKind: "code" },
  jsx: { badge: "JSX", language: "jsx", previewKind: "code" },
  mjs: { badge: "MJS", language: "js", previewKind: "code" },
  cjs: { badge: "CJS", language: "js", previewKind: "code" },
  rs: { badge: "RS", language: "rust", previewKind: "code" },
  py: { badge: "PY", language: "python", previewKind: "code" },
  go: { badge: "GO", language: "go", previewKind: "code" },
  sh: { badge: "SH", language: "shell", previewKind: "code" },
  bash: { badge: "BASH", language: "shell", previewKind: "code" },
  zsh: { badge: "ZSH", language: "shell", previewKind: "code" },
  md: { badge: "MD", language: "markdown", previewKind: "markdown" },
  mdx: { badge: "MDX", language: "markdown", previewKind: "markdown" },
  markdown: { badge: "MD", language: "markdown", previewKind: "markdown" },
  json: { badge: "JSON", language: "json", previewKind: "json" },
  jsonc: { badge: "JSONC", language: "json", previewKind: "json" },
  yaml: { badge: "YAML", language: "yaml", previewKind: "code" },
  yml: { badge: "YML", language: "yaml", previewKind: "code" },
  toml: { badge: "TOML", language: "toml", previewKind: "code" },
  css: { badge: "CSS", language: "css", previewKind: "css" },
  scss: { badge: "SCSS", language: "css", previewKind: "css" },
  less: { badge: "LESS", language: "css", previewKind: "css" },
  html: { badge: "HTML", language: "html", previewKind: "html" },
  htm: { badge: "HTML", language: "html", previewKind: "html" },
  svg: { badge: "SVG", language: "xml", previewKind: "svg" },
  xml: { badge: "XML", language: "xml", previewKind: "code" },
  csv: { badge: "CSV", language: "csv", previewKind: "csv" },
  tsv: { badge: "TSV", language: "csv", previewKind: "csv" },
  sql: { badge: "SQL", language: "sql", previewKind: "code" },
  c: { badge: "C", language: "c", previewKind: "code" },
  h: { badge: "H", language: "c", previewKind: "code" },
  cpp: { badge: "C++", language: "cpp", previewKind: "code" },
  hpp: { badge: "HPP", language: "cpp", previewKind: "code" },
  java: { badge: "JAVA", language: "java", previewKind: "code" },
  swift: { badge: "SWIFT", language: "swift", previewKind: "code" },
  kt: { badge: "KT", language: "kotlin", previewKind: "code" },
  rb: { badge: "RB", language: "ruby", previewKind: "code" },
  png: { badge: "PNG", language: "image", previewKind: "image" },
  jpg: { badge: "JPG", language: "image", previewKind: "image" },
  jpeg: { badge: "JPEG", language: "image", previewKind: "image" },
  gif: { badge: "GIF", language: "image", previewKind: "image" },
  webp: { badge: "WEBP", language: "image", previewKind: "image" },
  bmp: { badge: "BMP", language: "image", previewKind: "image" },
  ico: { badge: "ICO", language: "image", previewKind: "image" },
  mp4: { badge: "MP4", language: "video", previewKind: "video" },
  webm: { badge: "WEBM", language: "video", previewKind: "video" },
  mov: { badge: "MOV", language: "video", previewKind: "video" },
  mp3: { badge: "MP3", language: "audio", previewKind: "audio" },
  wav: { badge: "WAV", language: "audio", previewKind: "audio" },
  ogg: { badge: "OGG", language: "audio", previewKind: "audio" },
  m4a: { badge: "M4A", language: "audio", previewKind: "audio" },
  pdf: { badge: "PDF", language: "pdf", previewKind: "pdf" },
  log: { badge: "LOG", language: "log", previewKind: "log" },
  txt: { badge: "TXT", language: "text", previewKind: "text" },
  env: { badge: "ENV", language: "shell", previewKind: "code" },
}

export function classifyFilePath(filePath: string): FileTypeInfo {
  const clean = filePath.trim()
  const base = clean.split("/").pop() ?? clean
  const lower = base.toLowerCase()
  if (lower === "dockerfile" || lower.startsWith("dockerfile.")) {
    return { ext: "dockerfile", badge: "DOCKER", language: "shell", previewKind: "code" }
  }
  if (lower === "makefile") {
    return { ext: "makefile", badge: "MAKE", language: "shell", previewKind: "code" }
  }
  if (lower === "cargo.lock") {
    return { ext: "toml", badge: "LOCK", language: "toml", previewKind: "code" }
  }
  const dot = lower.lastIndexOf(".")
  const ext = dot > 0 ? lower.slice(dot + 1) : ""
  const hit = EXT_MAP[ext]
  if (hit) return { ext, ...hit }
  return {
    ext,
    badge: ext ? ext.slice(0, 5).toUpperCase() : "FILE",
    language: ext || "text",
    previewKind: "text",
  }
}

export function parseDelimited(text: string, delimiter: "," | "\t"): { headers: string[]; rows: string[][] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n").filter((l) => l.trim().length > 0)
  if (!lines.length) return { headers: [], rows: [] }
  const parseRow = (line: string): string[] => {
    const out: string[] = []
    let cur = ""
    let inQuotes = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"'
          i++
        } else if (ch === '"') {
          inQuotes = false
        } else {
          cur += ch
        }
      } else if (ch === '"') {
        inQuotes = true
      } else if (ch === delimiter) {
        out.push(cur.trim())
        cur = ""
      } else {
        cur += ch
      }
    }
    out.push(cur.trim())
    return out
  }
  return { headers: parseRow(lines[0]), rows: lines.slice(1, 201).map(parseRow) }
}

export function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

export function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

export function numVal(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url.trim())
}

export function isSafeUrl(url: string): boolean {
  const u = url.trim()
  return /^(?:https?:|mailto:|data:image\/|data:application\/pdf)/i.test(u)
}

export function looksLikeFilePath(value: string, bareNames = false): boolean {
  const v = value.trim()
  if (!v || v.length > 1024 || /[\n\r\t]/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
  if (/^(?:\/|~\/|\.{1,2}\/)/.test(v)) return !v.endsWith("/")
  if (!/^[\w.@-][\w.@ /-]*\.[A-Za-z0-9]{1,10}$/.test(v)) return false
  return bareNames || v.includes("/")
}

const PATH_KEYS = [
  "filePath",
  "file_path",
  "path",
  "Path",
  "AbsolutePath",
  "absolute_path",
  "TargetFile",
  "target_file",
  "notebook_path",
  "file",
  "filename",
] as const

export function filePathFromInput(input: Record<string, unknown>): string | undefined {
  for (const key of PATH_KEYS) {
    const value = input[key]
    if (typeof value === "string" && looksLikeFilePath(value, true)) return value.trim()
  }
  return undefined
}

export function homePrefix(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+/, "~")
}

export function shortenPath(fullPath: string): { base: string; dir: string } {
  const clean = fullPath.trim()
  if (!clean) return { base: "", dir: "" }
  const parts = clean.split("/")
  const base = parts.pop() || clean
  const dir = homePrefix(parts.join("/"))
  const segs = dir.split("/").filter(Boolean)
  const compactDir = segs.length > 2 ? `…/${segs.slice(-2).join("/")}` : dir
  return { base, dir: compactDir }
}

export function formatDuration(rec: ToolRecord): string | undefined {
  const start = rec.startedAt ?? rec.createdAt
  if (!start) return undefined
  const end = rec.completedAt
  if (!end || end < start) return undefined
  const ms = end - start
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function formatReasoningDuration(records: readonly ReasoningRecord[]): string | undefined {
  if (!records.length) return undefined
  let ms = 0
  for (const { createdAt, completedAt } of records) {
    if (createdAt === undefined || completedAt === undefined || completedAt < createdAt) return undefined
    ms += completedAt - createdAt
  }
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

export function thoughtSummary(text: string): string {
  const clean = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim())
    .find((l) => l.length > 0)
  if (!clean) return ""
  return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean
}

export function unwrapJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === "string") return parsed
    } catch {
      // Not a JSON-encoded string
    }
  }
  return raw
}

export function tryParseJson(raw: string): unknown | undefined {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed) as unknown
    } catch {
      return undefined
    }
  }
  return undefined
}

export function parseAcpStatusEnvelope(
  parsed: unknown,
): { readonly status?: string; readonly title?: string; readonly empty: boolean } | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
  const obj = parsed as Record<string, unknown>
  const keys = Object.keys(obj)
  if (keys.length === 0) return { empty: true }
  const statusOnlyKeys = new Set(["status", "title", "kind", "toolCallId", "id"])
  if (!keys.every((k) => statusOnlyKeys.has(k))) return undefined
  const status = typeof obj.status === "string" ? obj.status : undefined
  const title = typeof obj.title === "string" ? obj.title : undefined
  if (!status && !title) return undefined
  return { status, title, empty: false }
}

function cleanAcpSearchTitle(title: string): string {
  let clean = title.trim().replace(/\s+on\s+Web$/i, "").trim()
  if (clean.length >= 2 && clean.startsWith('"') && clean.endsWith('"')) {
    clean = clean.slice(1, -1).replace(/\\"/g, '"').trim()
  }
  return clean
}

export function safeHostname(url: string): string {
  const m = /^https?:\/\/(?:www\.)?([^/:?#]+)/i.exec(url.trim())
  return m ? m[1] : ""
}

export function normalizedToolName(name: string): string {
  return name.toLowerCase().replace(/^(?:functions[.:]+|oc:)/, "")
}

export interface WebSearchResultItem {
  readonly title: string
  readonly url: string
  readonly host: string
  readonly snippet?: string
  readonly meta?: string
}

export type ParsedWebOutput =
  | { readonly kind: "empty" }
  | { readonly kind: "results"; readonly items: readonly WebSearchResultItem[]; readonly summary?: string }
  | { readonly kind: "status"; readonly status: string; readonly query: string; readonly domain?: string }
  | { readonly kind: "json"; readonly formatted: string; readonly summary: string }
  | { readonly kind: "markdown"; readonly text: string }

function collectWebResults(raw: unknown): WebSearchResultItem[] {
  const items: WebSearchResultItem[] = []
  const seen = new Set<string>()
  const push = (entry: Record<string, unknown>) => {
    const url = strVal(entry, "url", "uri", "href", "link")
    if (!url || seen.has(url)) return
    seen.add(url)
    const host = safeHostname(url)
    const title = strVal(entry, "title", "name", "page_title") || host || url
    const snippet = strVal(entry, "snippet", "description", "summary", "excerpt", "content", "text")
    const meta = strVal(entry, "page_age", "age", "date", "published", "publishedDate", "published_date")
    items.push({
      title,
      url,
      host,
      snippet: snippet ? snippet.slice(0, 280) : undefined,
      meta: meta || undefined,
    })
  }
  const visitList = (list: unknown) => {
    if (!Array.isArray(list)) return
    for (const el of list) {
      if (typeof el === "string" && isWebUrl(el)) push({ url: el })
      else if (el && typeof el === "object" && !Array.isArray(el)) push(el as Record<string, unknown>)
    }
  }
  if (Array.isArray(raw)) {
    visitList(raw)
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>
    visitList(obj.results)
    visitList(obj.sources)
    visitList(obj.citations)
    visitList(obj.items)
    visitList(obj.urls)
    visitList(obj.links)
    visitList(obj.chunks)
    if (obj.action && typeof obj.action === "object" && !Array.isArray(obj.action)) {
      const action = obj.action as Record<string, unknown>
      visitList(action.sources)
      visitList(action.results)
      if (typeof action.url === "string" && isWebUrl(action.url)) {
        push({ url: action.url, title: action.title })
      }
    }
    if (items.length === 0 && typeof obj.url === "string" && isWebUrl(obj.url)) push(obj)
  }
  return items
}

function parseMarkdownSearchResults(text: string): WebSearchResultItem[] {
  const heading = /^##\s+\[(.+?)\]\((https?:\/\/[^)\s]+)\)\s*$/gm
  const marks: RegExpExecArray[] = []
  let hit: RegExpExecArray | null
  while ((hit = heading.exec(text)) !== null) marks.push(hit)
  if (marks.length === 0 || text.slice(0, marks[0].index).trim()) return []
  return marks.map((m, i) => {
    const body = text.slice(m.index + m[0].length, marks[i + 1]?.index ?? text.length)
    const published = /^Published:\s*(\S+)/m.exec(body)?.[1]
    const snippet = body
      .replace(/^Published:.*$/m, "")
      .replace(/```[\s\S]*?(?:```|$)/g, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|>\s*|\|.*\|\s*$)/gm, "")
      .replace(/[*_`]+/g, "")
      .replace(/\s+/g, " ")
      .trim()
    return {
      title: m[1].trim(),
      url: m[2],
      host: safeHostname(m[2]),
      snippet: snippet ? snippet.slice(0, 280) : undefined,
      meta: published ? published.slice(0, 10) : undefined,
    }
  })
}

export function parseWebToolOutput(rec: ToolRecord): ParsedWebOutput {
  const unwrapped = unwrapJsonString(rec.textOutput || "")
  const trimmed = unwrapped.trim()
  if (!trimmed) return { kind: "empty" }

  const query = strVal(rec.input, "query", "Query", "q")
  const domain = strVal(rec.input, "domain", "Domain", "site")
  const parsed = tryParseJson(trimmed)

  if (parsed !== undefined) {
    const env = parseAcpStatusEnvelope(parsed)
    if (env) {
      const envQuery = env.title ? cleanAcpSearchTitle(env.title) : ""
      return {
        kind: "status",
        status: env.status || (rec.status === "error" ? "error" : "completed"),
        query: query || envQuery,
        domain: domain || undefined,
      }
    }
    const items = collectWebResults(parsed)
    const obj = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
    const summary = obj ? strVal(obj, "summary", "answer", "response", "markdown", "body", "text") : ""
    const action = obj?.action && typeof obj.action === "object" && !Array.isArray(obj.action)
      ? (obj.action as Record<string, unknown>)
      : undefined
    if (items.length > 0) return { kind: "results", items, summary: summary || undefined }
    if (summary) return { kind: "markdown", text: summary }
    if (action) {
      return {
        kind: "status",
        status: strVal(obj ?? {}, "status") || rec.status,
        query: strVal(action, "query", "url") || query,
        domain: domain || undefined,
      }
    }
    const jsonSummary = Array.isArray(parsed)
      ? `${parsed.length} items`
      : `${Object.keys(parsed as Record<string, unknown>).length} keys`
    return { kind: "json", formatted: JSON.stringify(parsed, null, 2), summary: jsonSummary }
  }

  const n = normalizedToolName(rec.name)
  if (!n.includes("fetch") && n !== "open_url") {
    const items = parseMarkdownSearchResults(unwrapped)
    if (items.length > 0) return { kind: "results", items }
  }
  return { kind: "markdown", text: unwrapped }
}

export interface SearchEntry {
  readonly filePath?: string
  readonly line?: number
  readonly snippet?: string
  readonly text?: string
  readonly isGroupHeader?: boolean
}

export function parseSearchToolOutput(rec: ToolRecord): {
  readonly entries: readonly SearchEntry[]
  readonly totalCount?: number
  readonly statusMessage?: string
  readonly note?: string
} {
  const unwrapped = unwrapJsonString(rec.textOutput || "")
  const trimmed = unwrapped.trim()
  if (!trimmed) return { entries: [] }
  const metaCount = numVal(rec.metadata, "matches", "count", "total")

  const parsed = tryParseJson(trimmed)
  if (parsed !== undefined) {
    const env = parseAcpStatusEnvelope(parsed)
    if (env) {
      return {
        entries: [],
        statusMessage: env.title || (env.status ? `Search ${env.status}` : "Completed"),
      }
    }
    const obj = !Array.isArray(parsed) && typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : undefined
    const rawList = Array.isArray(parsed)
      ? parsed
      : obj
        ? (Array.isArray(obj.matches)
            ? obj.matches
            : Array.isArray(obj.results)
              ? obj.results
              : Array.isArray(obj.files)
                ? obj.files
                : Array.isArray(obj.entries)
                  ? obj.entries
                  : Array.isArray(obj.items)
                    ? obj.items
                    : undefined)
        : undefined
    if (rawList) {
      const entries: SearchEntry[] = []
      for (const item of rawList.slice(0, 200)) {
        if (typeof item === "string") {
          entries.push({ filePath: looksLikeFilePath(item) ? item : undefined, text: item })
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const it = item as Record<string, unknown>
          const fp = strVal(it, "path", "file", "filePath", "file_path", "filename", "name")
          const ln = numVal(it, "line", "lineNumber", "line_number")
          const snip = strVal(it, "text", "content", "snippet", "lineContent", "match", "preview")
          entries.push({
            filePath: fp || undefined,
            line: ln,
            snippet: snip || undefined,
            text: !fp && !snip ? JSON.stringify(it) : undefined,
          })
        }
      }
      return { entries, totalCount: metaCount ?? rawList.length }
    }
  }

  if (/^No (?:files|matches|results)(?: found)?\.?$/i.test(trimmed)) {
    return { entries: [], totalCount: 0, statusMessage: trimmed }
  }

  const rawLines = unwrapped.replace(/\r\n/g, "\n").split("\n")
  let note: string | undefined
  while (rawLines.length > 0 && !rawLines[rawLines.length - 1].trim()) rawLines.pop()
  const last = rawLines[rawLines.length - 1]?.trim() ?? ""
  if (/^\((?:Results are truncated|Results truncated|Some paths were inaccessible)[^)]*\)$/i.test(last)) {
    note = last.slice(1, -1)
    rawLines.pop()
  }
  let parsedHeaderCount: number | undefined
  let startIdx = 0
  if (rawLines.length > 0) {
    const hm = /^Found\s+(\d+)\s+match(?:es)?(?:\b|$)/i.exec(rawLines[0].trim())
    if (hm) {
      parsedHeaderCount = Number.parseInt(hm[1], 10)
      startIdx = 1
    }
  }

  const entries: SearchEntry[] = []
  let currentFile: string | undefined
  let matchCount = 0

  for (let i = startIdx; i < rawLines.length && entries.length < 200; i++) {
    const line = rawLines[i]
    const t = line.trim()
    if (!t) continue

    const groupedLine = /^\s+Line\s+(\d+):\s*(.*)$/i.exec(line)
    if (groupedLine && currentFile) {
      matchCount++
      entries.push({
        filePath: currentFile,
        line: Number.parseInt(groupedLine[1], 10),
        snippet: groupedLine[2].trim(),
      })
      continue
    }

    const rg = /^([^:\s][^:]*):(\d+):(.*)$/.exec(line)
    if (rg && (rg[1].includes("/") || rg[1].includes("."))) {
      currentFile = rg[1]
      matchCount++
      entries.push({
        filePath: rg[1],
        line: Number.parseInt(rg[2], 10),
        snippet: rg[3].trim(),
      })
      continue
    }

    if (t.endsWith(":") && looksLikeFilePath(t.slice(0, -1))) {
      currentFile = t.slice(0, -1)
      let nextNonEmpty = ""
      for (let j = i + 1; j < rawLines.length; j++) {
        if (rawLines[j].trim()) {
          nextNonEmpty = rawLines[j]
          break
        }
      }
      if (/^\s+Line\s+\d+:/i.test(nextNonEmpty)) continue
      entries.push({ filePath: currentFile, text: currentFile, isGroupHeader: true })
      continue
    }

    currentFile = undefined
    const candidate = t.replace(/:$/, "")
    entries.push({
      filePath: looksLikeFilePath(candidate) ? candidate : undefined,
      text: line,
    })
  }

  return {
    entries,
    totalCount: metaCount ?? parsedHeaderCount ?? (matchCount > 0 ? matchCount : entries.length),
    note,
  }
}

export function extractShellOutput(rec: ToolRecord): {
  readonly text: string
  readonly exitCode?: number
  readonly streaming: boolean
} {
  const meta = rec.metadata
  const metaExit = numVal(meta, "exit", "exitCode", "exit_code")
  let raw = strVal(meta, "ansiOutput") || rec.textOutput

  if (rec.status === "running" || !raw) {
    const liveOut = strVal(meta, "output", "stdout", "text")
    const liveErr = strVal(meta, "stderr")
    if (liveOut || liveErr) raw = [liveOut, liveErr].filter(Boolean).join("\n")
  }

  let text = unwrapJsonString(raw)
  let exitCode = metaExit

  const trimmed = text.trim()
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof parsed.output === "string") {
        text = parsed.output
      } else if (typeof parsed.stdout === "string" || typeof parsed.stderr === "string") {
        text = [parsed.stdout, parsed.stderr].filter((s) => typeof s === "string" && s).join("\n")
      } else if (parseAcpStatusEnvelope(parsed)) {
        text = ""
      }
      if (exitCode === undefined) exitCode = numVal(parsed, "exit_code", "exitCode", "exit")
    } catch {
      // Keep raw
    }
  }

  const boiler = /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\.\s*\n(?:\n?There were sandbox errors[^\n]*\n)?(?:\n?Command output:\n)?/i.exec(text)
  if (boiler) {
    if (exitCode === undefined) exitCode = Number.parseInt(boiler[1], 10)
    text = text.slice(boiler[0].length)
  } else if (exitCode === undefined && rec.textOutput) {
    const plainBoiler = /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\./i.exec(unwrapJsonString(rec.textOutput))
    if (plainBoiler) exitCode = Number.parseInt(plainBoiler[1], 10)
  }

  return {
    text,
    exitCode,
    streaming: rec.status === "running" || rec.status === "streaming",
  }
}

/** `withText: false` leaves the text as it came, for a caller that wants only where it starts and ends. */
export function extractReadContent(rec: ToolRecord, withText = true): {
  readonly filePath: string
  readonly text: string
  readonly startLine: number
  readonly endLine?: number
  readonly totalLines?: number
  readonly isBinaryPlaceholder: boolean
  readonly isPartial: boolean
} {
  let filePath = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
  let startLine = numVal(rec.input, "StartLine", "offset", "start_line") ?? 1
  let text = unwrapJsonString(rec.textOutput || "")
  const parsedObj = tryParseJson(text)
  if (parsedObj && typeof parsedObj === "object" && !Array.isArray(parsedObj)) {
    const obj = parsedObj as Record<string, unknown>
    const inner = strVal(obj, "content", "text", "output")
    if (inner) text = inner
    else if (parseAcpStatusEnvelope(obj)) text = ""
  }
  let totalLines: number | undefined
  let isPartial = numVal(rec.input, "StartLine", "EndLine", "offset", "limit") !== undefined

  // Plain searches first: the app's script engine is slow with a pattern over a whole file, and
  // every read in a long session is looked at as its card is first drawn
  const between = (open: string, close: string): string | undefined => {
    const from = text.indexOf(open)
    const to = from < 0 ? -1 : text.indexOf(close, from + open.length)
    return to < 0 ? undefined : text.slice(from + open.length, to)
  }
  const reportedPath = between("<path>", "</path>")?.trim()
  if (reportedPath && (!filePath || (!filePath.startsWith("/") && reportedPath.startsWith("/")))) {
    filePath = reportedPath
  }
  const content = between("<content>", "</content>")
  const contentOpen = text.indexOf("<content>")
  if (content !== undefined) text = content.replace(/^\n/, "")
  else if (contentOpen >= 0) text = text.slice(contentOpen + 9).replace(/^\n/, "")

  if (/^\s*Showing binary file of type\s+/i.test(text.slice(0, 200))) {
    return { filePath, text: "", startLine: 1, isBinaryPlaceholder: true, isPartial: false }
  }

  const partialMatch = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)[^\n]*\n/.exec(text)
  if (partialMatch) {
    startLine = Number.parseInt(partialMatch[1], 10)
    totalLines = Number.parseInt(partialMatch[3], 10)
    isPartial = true
    text = text.slice(partialMatch[0].length)
  } else {
    const showingMatch = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(text)
    if (showingMatch) {
      startLine = Number.parseInt(showingMatch[1], 10)
      const endLine = Number.parseInt(showingMatch[2], 10)
      totalLines = Number.parseInt(showingMatch[3], 10)
      if (startLine > 1 || endLine < totalLines) isPartial = true
      text = text.slice(showingMatch[0].length)
    } else {
      const readFileMatch = /^Read file [^\n]+?(?:,\s*lines (\d+)-(\d+))?\n/.exec(text)
      if (readFileMatch) {
        if (readFileMatch[1]) {
          startLine = Number.parseInt(readFileMatch[1], 10)
          isPartial = true
        }
        text = text.slice(readFileMatch[0].length)
      }
    }
  }

  // Notes after the file's own lines
  const tailAt = Math.max(0, text.length - 600)
  let tail = text.slice(tailAt).replace(/\n?\(End of file[^)]*\)\s*$/, "")
  const truncated = /\n*[[(](?:Output truncated|File has more lines)[^\])]*[\])]\s*$/.exec(tail)
  if (truncated) {
    tail = tail.slice(0, truncated.index)
    isPartial = true
  }
  text = text.slice(0, tailAt) + tail

  const lines = (text.includes("\r\n") ? text.replace(/\r\n/g, "\n") : text).split("\n")
  // Its first lines tell whether they are numbered, and how
  const sample = lines.slice(0, 80).filter((l) => l.length > 0)
  const numbered = (re: RegExp): boolean => sample.length > 0 && sample.filter((l) => re.test(l)).length / sample.length >= 0.6
  const prefix = [/^\s*(\d+):\s?/, /^\s*(\d+)\|\s?/].find(numbered)
  if (prefix) {
    const first = sample.map((l) => prefix.exec(l)).find(Boolean)
    if (first) startLine = Number.parseInt(first[1], 10)
    if (withText) text = lines.map((l) => l.replace(prefix, "")).join("\n")
  }
  const count = lines.length - (lines[lines.length - 1] === "" ? 1 : 0)
  const endLine = text ? startLine + Math.max(1, count) - 1 : undefined
  return { filePath, text, startLine, endLine, totalLines, isBinaryPlaceholder: false, isPartial }
}

function stripDiffFileHeaders(lines: readonly string[]): string[] {
  const starts = (i: number) =>
    /^(?:Index:\s|diff --git\s)/.test(lines[i]) ||
    (lines[i].startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && lines[i + 2]?.startsWith("@@"))
  const out: string[] = []
  const fileRows = new Set<number>()
  let file: string | undefined
  let inHeader = false
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]
    if (!inHeader && starts(i)) inHeader = true
    if (inHeader) {
      if (!l.startsWith("@@")) {
        const named = /^Index:\s+(.+)$/.exec(l) ?? /^\+\+\+ (?:b\/)?([^\t]+)/.exec(l)
        if (named && !file) file = named[1].trim()
        continue
      }
      inHeader = false
      if (file) {
        fileRows.add(out.length)
        out.push(`*** Update File: ${file}`)
      }
      file = undefined
    }
    out.push(l)
  }
  return fileRows.size > 1 ? out : out.filter((_, i) => !fileRows.has(i))
}

export function extractEditDiff(rec: ToolRecord): {
  readonly filePath: string
  readonly lines: readonly string[]
  readonly additions: number
  readonly deletions: number
} {
  let filePath = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
  let metaDiff = strVal(rec.metadata, "diff")
  if (!metaDiff && Array.isArray(rec.metadata.files)) {
    const patches = (rec.metadata.files as Array<Record<string, unknown>>)
      .map((f) => {
        if (!filePath && typeof f?.file === "string" && f.file.trim()) filePath = f.file.trim()
        return typeof f?.patch === "string" ? f.patch : typeof f?.diff === "string" ? f.diff : ""
      })
      .filter(Boolean)
    if (patches.length > 0) metaDiff = patches.join("\n")
  }
  const patchText = strVal(rec.input, "patchText", "patch", "diff")

  let lines: string[] = []
  if (metaDiff) {
    lines = stripDiffFileHeaders(metaDiff.replace(/\r\n/g, "\n").split("\n"))
  } else if (patchText) {
    lines = patchText.replace(/\r\n/g, "\n").split("\n")
    if (!filePath) {
      const fm = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m.exec(patchText)
      if (fm) filePath = fm[1].trim()
    }
  } else {
    const editList = rec.input.Edits ?? rec.input.edits
    const edits = Array.isArray(editList)
      ? (editList as Array<Record<string, unknown>>)
      : [
          {
            Target: rec.input.Target ?? rec.input.oldString ?? rec.input.old_string ?? "",
            Replacement: rec.input.Replacement ?? rec.input.newString ?? rec.input.new_string ?? "",
          },
        ]
    for (let idx = 0; idx < edits.length; idx++) {
      const ed = edits[idx]
      const oldTxt = ed?.Target ?? ed?.oldString ?? ed?.old_string
      const newTxt = ed?.Replacement ?? ed?.newString ?? ed?.new_string
      if (!oldTxt && !newTxt) continue
      lines.push(`@@ edit ${idx + 1} @@`)
      if (typeof oldTxt === "string" && oldTxt) {
        for (const l of oldTxt.replace(/\r\n/g, "\n").split("\n")) lines.push(`-${l}`)
      }
      if (typeof newTxt === "string" && newTxt) {
        for (const l of newTxt.replace(/\r\n/g, "\n").split("\n")) lines.push(`+${l}`)
      }
    }
  }

  let additions = 0
  let deletions = 0
  for (const l of lines) {
    if (l.startsWith("+") && !l.startsWith("+++")) additions++
    else if (l.startsWith("-") && !l.startsWith("---")) deletions++
  }

  return { filePath, lines, additions, deletions }
}

const BUILTIN_NAMESPACES = new Set(["opencode", "automation"])

export function mcpCallOf(
  rec: ToolRecord,
): { server: string; tool: string; args: Record<string, unknown>; builtin: boolean } | undefined {
  const n = normalizedToolName(rec.name)
  if (n === "acp_call_mcp_tool" || n === "call_mcp_tool") {
    const args = rec.input.Arguments ?? rec.input.arguments ?? rec.input.args
    return {
      server: strVal(rec.input, "ServerName", "server", "serverName"),
      tool: strVal(rec.input, "ToolName", "tool", "toolName"),
      args: args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {},
      builtin: false,
    }
  }
  const name = rec.name.replace(/^(?:functions[.:]+|oc:)/i, "")
  const dot = name.indexOf(".")
  if (dot <= 0 || dot === name.length - 1) return undefined
  const server = name.slice(0, dot)
  return { server, tool: name.slice(dot + 1), args: rec.input, builtin: BUILTIN_NAMESPACES.has(server) }
}

const NATIVE_CODE_RUNS = new Set([
  "execute", "oc_execute", "code_interpreter", "code_interpreter_call",
  "code_execution", "run_workflow", "acp_run_workflow",
])

export function codeRunInput(rec: ToolRecord): Record<string, unknown> | undefined {
  const name = normalizedToolName(rec.name)
  if (NATIVE_CODE_RUNS.has(name)) return rec.input
  if (name !== "acp_call_mcp_tool" && name !== "call_mcp_tool") return undefined
  const call = mcpCallOf(rec)
  if (call && (call.server === "oc" || call.server === "opencode") && NATIVE_CODE_RUNS.has(normalizedToolName(call.tool))) {
    return call.args
  }
  return undefined
}

export interface ScriptCall {
  readonly namespace?: string
  readonly name: string
  readonly status: "running" | "completed" | "error"
  readonly input: Record<string, unknown>
  readonly summary: string
  readonly count: number
}

function scriptCallSummary(tool: string, input: Record<string, unknown>): string {
  if (tool === "fetch") return [strVal(input, "method"), strVal(input, "url")].filter(Boolean).join(" ")
  const primary = strVal(input, "url", "path", "filePath", "query", "command", "pattern", "directory", "name", "id")
  if (primary) return primary
  return Object.entries(input)
    .map(([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join("  ")
    .replace(/\s+/g, " ")
}

export function scriptCalls(rec: ToolRecord): ScriptCall[] {
  const raw = rec.metadata.toolCalls
  if (!Array.isArray(raw)) return []
  const calls: ScriptCall[] = []
  let lastKey = ""
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const call = item as Record<string, unknown>
    const tool = typeof call.tool === "string" ? call.tool.trim() : ""
    if (!tool) continue
    const input = asObj(call.input)
    const status = call.status === "running" || call.status === "error" ? call.status : "completed"
    const key = `${tool}:${JSON.stringify(input)}`
    const last = calls[calls.length - 1]
    if (last && key === lastKey) {
      calls[calls.length - 1] = {
        ...last,
        count: last.count + 1,
        status: last.status === "error" || status === "error" ? "error" : status,
      }
      continue
    }
    lastKey = key
    const dot = tool.lastIndexOf(".")
    calls.push({
      namespace: dot > 0 ? tool.slice(0, dot) : undefined,
      name: dot > 0 ? tool.slice(dot + 1) : tool,
      status,
      input,
      summary: scriptCallSummary(tool, input),
      count: 1,
    })
  }
  return calls
}

function normalizeScriptCall(call: Record<string, unknown>): { tool: string; input: Record<string, unknown> } | undefined {
  if (typeof call.tool !== "string") return undefined
  const input = asObj(call.input)
  const pick = (...keys: string[]) => Object.fromEntries(keys.filter((key) => key in input).map((key) => [key, input[key]]))
  if (call.tool === "fetch") return { tool: "webfetch", input: pick("url", "method") }
  if (call.tool === "Bun") {
    if (input.method === "file") return { tool: "read", input: pick("path") }
    if (input.method === "write") return { tool: "write", input: pick("path") }
  }
  return { tool: call.tool, input }
}

/** Synthesizes nested `ToolRecord`s from a Code Mode script's `metadata.toolCalls`, matching Electron. */
export function nestedScriptRecords(parent: ToolRecord): ToolRecord[] {
  const calls = parent.metadata.toolCalls
  if (!Array.isArray(calls)) return []
  const rows: { tool: string; input: Record<string, unknown>; status: unknown; count: number }[] = []
  let lastKey = ""
  for (const raw of calls) {
    const obj = asObj(raw)
    const call = normalizeScriptCall(obj)
    if (!call) continue
    const status = obj.status
    const key = `${call.tool}:${JSON.stringify(call.input)}`
    const last = rows[rows.length - 1]
    if (last && key === lastKey) {
      last.count += 1
      last.status = last.status === "error" || status === "error" ? "error" : status
      continue
    }
    lastKey = key
    rows.push({ ...call, status, count: 1 })
  }
  return rows.map((row, idx): ToolRecord => ({
    id: `${parent.id}:call:${idx}`,
    messageId: parent.messageId,
    name: row.tool,
    status: row.status === "running" || row.status === "error" ? row.status : "completed",
    input: row.input,
    textOutput: "",
    files: [],
    metadata: {
      fromExecute: true,
      sourceCallID: parent.id,
      ...(row.count > 1 ? { repeatCount: row.count } : {}),
    },
  }))
}

function repeatCue(rec: ToolRecord): string | undefined {
  const count = numVal(rec.metadata, "repeatCount")
  return count && count > 1 ? `×${count}` : undefined
}

export function isGroupableCategory(cat: ToolCategory): boolean {
  return cat === "read" || cat === "search" || cat === "code"
}

export function isShellToolName(name: string): boolean {
  const n = normalizedToolName(name)
  return (
    n === "bash" ||
    n === "shell" ||
    n === "run_command" ||
    n === "acp_run_command" ||
    n === "execute_command" ||
    n === "exec_command" ||
    n === "bash_code_execution" ||
    n === "terminal"
  )
}

const classifyCache = new WeakMap<ToolRecord, ToolSummaryInfo>()

// ── Questions the model asks ──────────────────────────────────────

const QUESTION_TOOLS: readonly string[] = ["question", "ask_question", "acp_ask_question", "askuserquestion"]

export interface AskedQuestion {
  readonly prompt: string
  readonly answers: readonly string[]
}

export function isQuestion(rec: ToolRecord): boolean {
  return QUESTION_TOOLS.includes(normalizedToolName(rec.name))
}

/** Closed by the reader without an answer: a choice, not a failure. */
export function isDismissed(rec: ToolRecord): boolean {
  return rec.status === "error" && isQuestion(rec) && /\bdismissed\b/i.test(rec.errorMessage ?? "")
}

/** The questions of one call, each with the reader's answers: from its metadata, else from its result's text. */
export function questionsOf(rec: ToolRecord): AskedQuestion[] {
  const raw = Array.isArray(rec.input.questions) ? rec.input.questions : [rec.input]
  const given = Array.isArray(rec.metadata.answers) ? rec.metadata.answers : null
  const output = unwrapJsonString(rec.textOutput || "").trim()
  const asked = raw
    .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
    .map((q) => strVal(q, "question", "prompt", "text", "header"))
  const texts = (value: unknown): string[] =>
    (Array.isArray(value) ? value : [value]).filter((a): a is string => typeof a === "string" && a.trim() !== "")
  const known = asked.map((prompt, at): AskedQuestion => {
    if (given) return { prompt, answers: texts(given[at]) }
    // `User has answered your questions: "Which one?"="This one", "How long?"="Short". You can now …`
    const start = output.indexOf(`"${prompt}"="`)
    if (!prompt || start < 0) return { prompt, answers: [] }
    const rest = output.slice(start + prompt.length + 4)
    const next = asked[at + 1]
    const ends = [next ? rest.indexOf(`", "${next}"="`) : -1, rest.lastIndexOf('". You can now'), rest.lastIndexOf('"')]
    const answer = rest.slice(0, ends.find((end) => end >= 0) ?? rest.length)
    return { prompt, answers: texts(answer === "Unanswered" ? "" : answer) }
  })
  // One question whose result is just the answer, as some agents send it
  if (known.length === 1 && !given && known[0].answers.length === 0 && rec.status === "completed") {
    const parsed = tryParseJson(output)
    if (output && !output.includes('"="') && !(parsed !== undefined && parseAcpStatusEnvelope(parsed))) return [{ prompt: known[0].prompt, answers: [output] }]
  }
  return known
}

export function classifyTool(rec: ToolRecord): ToolSummaryInfo {
  const cached = classifyCache.get(rec)
  if (cached) return cached
  const info = classifyToolUncached(rec)
  classifyCache.set(rec, info)
  return info
}

function classifyToolUncached(rec: ToolRecord): ToolSummaryInfo {
  const n = normalizedToolName(rec.name)
  const duration = formatDuration(rec)

  if (isShellToolName(rec.name)) {
    const cmd = strVal(rec.input, "CommandLine", "command", "cmd")
    const summary = strVal(rec.input, "toolSummary", "description")
    const shell = extractShellOutput(rec)
    const firstCmd = cmd.split("\n")[0]?.slice(0, 80) ?? ""
    const isLive = rec.status === "running" || rec.status === "streaming"
    const failedExit = !isLive && shell.exitCode !== undefined && shell.exitCode !== 0
    return {
      category: "shell",
      verb: "Shell",
      title: firstCmd || summary || "Run command",
      detail: firstCmd && summary ? summary : undefined,
      cue: isLive ? "Running" : failedExit ? `exit ${shell.exitCode}` : undefined,
      cueTone: isLive ? "info" : failedExit ? "error" : "muted",
      exitCode: shell.exitCode,
      duration,
    }
  }

  if (n === "read" || n === "acp_read_file" || n === "read_file" || n === "view_file" || n === "view_image") {
    const fp = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const info = classifyFilePath(fp)
    const { base, dir } = shortenPath(fp)
    const start = numVal(rec.input, "StartLine", "offset")
    const end = numVal(rec.input, "EndLine")
    const limit = numVal(rec.input, "limit")
    const read = rec.textOutput ? extractReadContent(rec, false) : undefined
    const range =
      read?.endLine !== undefined
        ? read.isPartial ? `L${read.startLine}–${read.endLine}` : undefined
        : start !== undefined && end !== undefined
          ? `L${start}–${end}`
          : start !== undefined && limit !== undefined
            ? `L${start}–${start + limit - 1}`
            : undefined
    return {
      category: "read",
      verb: n === "view_image" ? "View" : "Read",
      title: base || "file",
      detail: dir || undefined,
      file: fp || undefined,
      cue: range ?? (info.ext ? info.badge : undefined),
      cueTone: "muted",
      duration,
    }
  }

  if (
    n === "edit" ||
    n === "acp_edit_file" ||
    n === "edit_file" ||
    n === "patch" ||
    n === "apply_patch" ||
    n === "multi_edit" ||
    n === "multiedit" ||
    n === "replace_file_content" ||
    n === "multi_replace_file_content" ||
    n === "acp_replace_file_content" ||
    n === "acp_multi_replace_file_content" ||
    n === "notebookedit" ||
    n === "notebook_edit" ||
    n === "text_editor_code_execution"
  ) {
    const diff = extractEditDiff(rec)
    const { base, dir } = shortenPath(diff.filePath)
    return {
      category: "edit",
      verb: "Edit",
      title: base || "file",
      detail: dir || undefined,
      file: diff.filePath || undefined,
      additions: diff.additions,
      deletions: diff.deletions,
      duration,
    }
  }

  if (n === "write" || n === "acp_write_file" || n === "write_file" || n === "write_to_file" || n === "acp_write_to_file") {
    const fp = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const info = classifyFilePath(fp)
    const { base, dir } = shortenPath(fp)
    const content = strVal(rec.input, "Content", "content")
    const lineCount = content ? content.split("\n").length : 0
    return {
      category: "write",
      verb: "Write",
      title: base || "file",
      detail: dir || undefined,
      file: fp || undefined,
      cue: lineCount ? `${lineCount}L` : info.ext ? info.badge : undefined,
      cueTone: "muted",
      duration,
    }
  }

  if (
    n === "grep" ||
    n === "grep_search" ||
    n === "glob" ||
    n === "find" ||
    n === "find_by_name" ||
    n === "ls" ||
    n === "list" ||
    n === "list_dir" ||
    n === "file_search" ||
    n === "file_search_call" ||
    n === "acp_grep" ||
    n === "acp_grep_search" ||
    n === "acp_glob" ||
    n === "acp_find_by_name" ||
    n === "acp_list_dir"
  ) {
    const pat = strVal(rec.input, "pattern", "query", "Pattern", "Query", "path", "Path", "directory")
    const parsedSearch = parseSearchToolOutput(rec)
    const count = parsedSearch.totalCount ?? parsedSearch.entries.length
    return {
      category: "search",
      verb: n.includes("glob") || n.includes("find") || n.includes("list") || n === "ls" ? "Find" : "Search",
      title: pat || n.replace(/^acp_/, ""),
      cue: count ? `${count}` : undefined,
      cueTone: "muted",
      duration,
    }
  }

  if (
    n === "todowrite" ||
    n === "todoread" ||
    n === "acp_update_steps" ||
    n === "update_steps" ||
    n === "update_plan"
  ) {
    const list = Array.isArray(rec.input.steps)
      ? rec.input.steps
      : Array.isArray(rec.input.todos)
        ? rec.input.todos
        : Array.isArray(rec.input.plan)
          ? rec.input.plan
          : []
    const done = list.filter((it) => {
      const s = String((it as Record<string, unknown>)?.status ?? "").toLowerCase()
      return s === "done" || s === "completed"
    }).length
    return {
      category: "steps",
      verb: "Steps",
      title: list.length ? `${done} of ${list.length} complete` : "Updated steps",
      duration,
    }
  }

  if (
    n === "web_search" ||
    n === "web_search_preview" ||
    n === "web_search_call" ||
    n === "web_fetch" ||
    n === "fetch_url" ||
    n === "open_url" ||
    n.includes("websearch") ||
    n.includes("search_web") ||
    n.includes("webfetch") ||
    n.includes("web_fetch")
  ) {
    const q = strVal(rec.input, "query", "url", "Query", "Url", "q")
    const domain = strVal(rec.input, "domain", "Domain", "site")
    const isFetch = n.includes("fetch") || n === "open_url"
    const webParsed = parseWebToolOutput(rec)
    const cue = webParsed.kind === "results" ? `${webParsed.items.length}` : undefined
    return {
      category: "web",
      verb: isFetch ? "Fetch" : "Search",
      title: q || (webParsed.kind === "status" && webParsed.query ? webParsed.query : n.replace(/^acp_/, "")),
      detail: domain || (isFetch && q ? safeHostname(q) : undefined) || undefined,
      cue,
      cueTone: "muted",
      duration,
    }
  }

  const codeInput = codeRunInput(rec)
  if (codeInput) {
    const code = strVal(codeInput, "code", "script", "Script", "Description")
    const calls = scriptCalls(rec)
    const total = calls.reduce((sum, call) => sum + call.count, 0)
    const sources = [...new Set(calls.map((call) => call.namespace ?? call.name))]
    return {
      category: "code",
      verb: "Run",
      title: code.split("\n")[0]?.slice(0, 72) || "script",
      detail: sources.length ? sources.slice(0, 3).join(", ") + (sources.length > 3 ? ` +${sources.length - 3}` : "") : undefined,
      cue: total ? `${total} ${total === 1 ? "call" : "calls"}` : undefined,
      cueTone: calls.some((call) => call.status === "error") ? "error" : calls.some((call) => call.status === "running") ? "info" : "muted",
      duration,
    }
  }

  if (n === "notice") {
    return {
      category: "generic",
      verb: "Notice",
      title: strVal(rec.input, "title") || "Notice",
      detail: strVal(rec.input, "sources") || undefined,
      duration,
    }
  }

  if (n === "skill") {
    const id = strVal(rec.input, "id", "name", "skill") || strVal(rec.metadata, "name")
    return { category: "generic", verb: "Skill", title: id || "Load skill", duration }
  }

  if (QUESTION_TOOLS.includes(n)) {
    const qs = questionsOf(rec)
    const answered = qs.filter((q) => q.answers.length > 0).length
    const live = rec.status === "running" || rec.status === "streaming"
    const count = qs.length > 1 ? `${answered} of ${qs.length} answered` : answered ? "Answered" : "Not answered"
    return {
      category: "generic",
      verb: qs.length > 1 ? "Questions" : "Question",
      title: live ? `${qs.length} to answer` : isDismissed(rec) ? "Dismissed" : qs.length > 1 && answered === qs.length ? `${answered} answered` : count,
      duration,
    }
  }

  if (
    n === "subagent" ||
    n === "task" ||
    n === "agent" ||
    n === "invoke_subagent" ||
    n === "acp_invoke_subagent"
  ) {
    const desc = strVal(rec.input, "description", "Role", "agent", "TypeName", "subagent_type")
    const role = strVal(rec.input, "agent", "TypeName")
    return {
      category: "generic",
      verb: "Subagent",
      title: desc || "Background task",
      detail: role && role !== desc ? role : undefined,
      duration,
    }
  }

  const mcp = mcpCallOf(rec)
  if (mcp) {
    return {
      category: "mcp",
      verb: mcp.builtin ? "Call" : "MCP",
      title: mcp.tool || "Call tool",
      detail: mcp.server || undefined,
      cue: rec.status === "error" ? "error" : repeatCue(rec),
      cueTone: rec.status === "error" ? "error" : "muted",
      duration,
    }
  }

  if (rec.metadata.fromExecute && (n === "search" || n === "llm")) {
    return {
      category: "generic",
      verb: n === "search" ? "Find tools" : "LLM",
      title: strVal(rec.input, "query", "prompt").split("\n")[0]?.slice(0, 72) ?? "",
      cue: repeatCue(rec),
      cueTone: "muted",
      duration,
    }
  }

  const prettyName = rec.name
    .replace(/^(acp_|oc_|mcp_)/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
  const firstArg = Object.entries(rec.input).find(([, v]) => typeof v === "string" && v.trim())
  const file = filePathFromInput(rec.input)
  const filePart = file ? shortenPath(file) : undefined
  return {
    category: "generic",
    verb: prettyName,
    title: filePart?.base ?? (firstArg ? String(firstArg[1]).slice(0, 72) : ""),
    detail: filePart?.dir || undefined,
    file,
    cue: rec.status === "error" ? "error" : repeatCue(rec),
    cueTone: rec.status === "error" ? "error" : "muted",
    duration,
  }
}
