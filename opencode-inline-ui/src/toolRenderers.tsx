import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js"
import { hasAnsiCodes, parseFullAnsi } from "./ansi.js"
import { UniversalFilePreview } from "./filePreview.js"
import { getUniversalPreviewSpec } from "./filePreviewFormats.js"
import { classifyFilePath, parseDelimited, tokenizeCodeLine, type FileTypeInfo } from "./syntax.js"
import {
  fetchLocalFileBlobUrl,
  fetchLocalFileText,
  fetchShellOutput,
  type ToolRecord,
} from "./toolStore.js"
import { FileLink, filePathFromInput, looksLikeFilePath } from "./fileLinks.js"
import { isSafeUrl, isWebUrl } from "./types.js"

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
  /** The file the title and detail name; the header links to it. */
  readonly file?: string
}

function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

function numVal(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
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

export function shortenPath(fullPath: string): { base: string; dir: string } {
  const clean = fullPath.trim()
  if (!clean) return { base: "", dir: "" }
  const parts = clean.split("/")
  const base = parts.pop() || clean
  const dir = parts.join("/").replace(/^\/(?:Users|home)\/[^/]+/, "~")
  // Keep only the last 2 directory segments for calm scanning
  const segs = dir.split("/").filter(Boolean)
  const compactDir = segs.length > 2 ? `…/${segs.slice(-2).join("/")}` : dir
  return { base, dir: compactDir }
}

function unwrapJsonString(raw: string): string {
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

function tryParseJson(raw: string): unknown | undefined {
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

function parseAcpStatusEnvelope(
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
  let clean = title.trim()
  clean = clean.replace(/\s+on\s+Web$/i, "").trim()
  if (clean.length >= 2 && clean.startsWith('"') && clean.endsWith('"')) {
    clean = clean.slice(1, -1).replace(/\\"/g, '"').trim()
  }
  return clean
}

function safeHostname(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "")
  } catch {
    return ""
  }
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
      if (typeof el === "string" && isWebUrl(el)) {
        push({ url: el })
      } else if (el && typeof el === "object" && !Array.isArray(el)) {
        push(el as Record<string, unknown>)
      }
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
    if (items.length === 0 && typeof obj.url === "string" && isWebUrl(obj.url)) {
      push(obj)
    }
  }
  return items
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

    if (items.length > 0) {
      return { kind: "results", items, summary: summary || undefined }
    }
    if (summary) {
      return { kind: "markdown", text: summary }
    }
    if (action) {
      const actionQuery = strVal(action, "query", "url") || query
      const actionStatus = strVal(obj ?? {}, "status") || rec.status
      return {
        kind: "status",
        status: actionStatus,
        query: actionQuery,
        domain: domain || undefined,
      }
    }

    const jsonSummary = Array.isArray(parsed)
      ? `${parsed.length} items`
      : `${Object.keys(parsed as Record<string, unknown>).length} keys`
    return {
      kind: "json",
      formatted: JSON.stringify(parsed, null, 2),
      summary: jsonSummary,
    }
  }

  const n = normalizedToolName(rec.name)
  if (!n.includes("fetch") && n !== "open_url") {
    const items = parseMarkdownSearchResults(unwrapped)
    if (items.length > 0) return { kind: "results", items }
  }
  return { kind: "markdown", text: unwrapped }
}

/** OpenCode's websearch prints one "## [Title](url)" section per result, with an optional "Published:" line. */
function parseMarkdownSearchResults(text: string): WebSearchResultItem[] {
  // Titles can hold brackets of their own ("[[Temp ROOT] Fire TV …]"), so the title ends at "](http".
  const heading = /^##\s+\[(.+?)\]\((https?:\/\/[^)\s]+)\)\s*$/gm
  const marks = [...text.matchAll(heading)]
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
  // Trailing notes like "(Results are truncated: showing first 25 results. ...)" aren't results.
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

    // OpenCode grouped grep: "  Line 274:   const series = ..."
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

    // Standard ripgrep / grep: "path/to/file.ts:42:code..."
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

    // Grouped file header: "/abs/path/to/file.ts:"
    if (t.endsWith(":") && looksLikeFilePath(t.slice(0, -1))) {
      currentFile = t.slice(0, -1)
      // Look ahead: if next non-empty line is "  Line N:", skip emitting a duplicate header row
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

/** Unwrap ACP JSON shell envelopes and boilerplate headers while extracting real exit code. */
export function extractShellOutput(rec: ToolRecord): {
  readonly text: string
  readonly exitCode?: number
  readonly streaming: boolean
} {
  const meta = rec.metadata
  const metaExit = numVal(meta, "exit", "exitCode", "exit_code")
  // The plugin keeps the coloured output here and gives the model a plain copy.
  let raw = strVal(meta, "ansiOutput") || rec.textOutput

  if (rec.status === "running" || !raw) {
    const liveOut = strVal(meta, "output", "stdout", "text")
    const liveErr = strVal(meta, "stderr")
    if (liveOut || liveErr) {
      raw = [liveOut, liveErr].filter(Boolean).join("\n")
    }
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
      if (exitCode === undefined) {
        exitCode = numVal(parsed, "exit_code", "exitCode", "exit")
      }
    } catch {
      // Keep raw
    }
  }

  // Strip optional "Duration: Xs\n" + "Command exited with code N.\n...Command output:\n"
  const boiler = /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\.\s*\n(?:\n?There were sandbox errors[^\n]*\n)?(?:\n?Command output:\n)?/i.exec(
    text,
  )
  if (boiler) {
    if (exitCode === undefined) exitCode = Number.parseInt(boiler[1], 10)
    text = text.slice(boiler[0].length)
  }

  return {
    text,
    exitCode,
    streaming: rec.status === "running" || rec.status === "streaming",
  }
}

export function extractReadContent(rec: ToolRecord): {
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
  let isPartial = Boolean(
    numVal(rec.input, "StartLine", "EndLine", "offset", "limit") !== undefined,
  )

  const pathTag = /<path>([\s\S]*?)<\/path>/.exec(text)
  const reportedPath = pathTag?.[1].trim()
  if (reportedPath && (!filePath || (!filePath.startsWith("/") && reportedPath.startsWith("/")))) {
    filePath = reportedPath
  }
  const contentTag = /<content>([\s\S]*?)<\/content>/.exec(text)
  if (contentTag) {
    text = contentTag[1].replace(/^\n/, "")
  } else {
    const contentOpen = /<content>\n?([\s\S]*)$/.exec(text)
    if (contentOpen) text = contentOpen[1]
  }

  if (/^Showing binary file of type\s+/i.test(text.trim())) {
    return {
      filePath,
      text: "",
      startLine: 1,
      isBinaryPlaceholder: true,
      isPartial: false,
    }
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

  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const nonEmpty = lines.filter((l) => l.length > 0)
  if (nonEmpty.length > 0) {
    const colonCount = nonEmpty.filter((l) => /^\s*\d+:\s?/.test(l)).length
    const pipeCount = nonEmpty.filter((l) => /^\s*\d+\|\s?/.test(l)).length
    const colonPrefixed = colonCount / nonEmpty.length >= 0.6
    const pipePrefixed = !colonPrefixed && pipeCount / nonEmpty.length >= 0.6
    if (colonPrefixed || pipePrefixed) {
      const firstPrefixed = nonEmpty.find((l) =>
        colonPrefixed ? /^\s*\d+:\s?/.test(l) : /^\s*\d+\|\s?/.test(l),
      )
      const firstMatch = firstPrefixed ? /^\s*(\d+)[:|]/.exec(firstPrefixed) : null
      if (firstMatch) startLine = Number.parseInt(firstMatch[1], 10)
      const re = colonPrefixed ? /^\s*\d+:\s?/ : /^\s*\d+\|\s?/
      text = lines.map((l) => l.replace(re, "")).join("\n")
    }
  }

  text = text.replace(/\n?\(End of file[^)]*\)\s*$/, "")
  // OpenCode V2 ends a cut-off read with "[Output truncated. Continue reading with offset: N]".
  const truncated = /\n*[[(](?:Output truncated|File has more lines)[^\])]*[\])]\s*$/.exec(text)
  if (truncated) {
    text = text.slice(0, truncated.index)
    isPartial = true
  }
  const endLine = text ? startLine + text.replace(/\n$/, "").split("\n").length - 1 : undefined
  return { filePath, text, startLine, endLine, totalLines, isBinaryPlaceholder: false, isPartial }
}

/**
 * Drops the Index/====/---/+++ lines that open each file in a unified diff, since the pane bar
 * already names the file. A diff touching several files keeps one linked file row per file.
 */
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
    for (const [idx, ed] of edits.entries()) {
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

function normalizedToolName(name: string): string {
  return name.toLowerCase().replace(/^(?:functions[.:]+|oc:)/, "")
}

export function classifyTool(rec: ToolRecord): ToolSummaryInfo {
  const n = normalizedToolName(rec.name)
  const duration = formatDuration(rec)

  if (
    n === "bash" ||
    n === "shell" ||
    n === "run_command" ||
    n === "acp_run_command" ||
    n === "execute_command" ||
    n === "exec_command" ||
    n === "bash_code_execution" ||
    n === "terminal"
  ) {
    const cmd = strVal(rec.input, "CommandLine", "command", "cmd")
    const summary = strVal(rec.input, "toolSummary", "description")
    const shell = extractShellOutput(rec)
    const firstCmd = cmd.split("\n")[0]?.slice(0, 80) ?? ""
    const isLive = rec.status === "running" || rec.status === "streaming"
    const failedExit = !isLive && shell.exitCode !== undefined && shell.exitCode !== 0

    // Every provider names the command; only some add a summary, so it goes in the muted detail.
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
    // Prefer the lines the tool actually returned, which every provider reports the same way.
    const read = rec.textOutput ? extractReadContent(rec) : undefined
    const range =
      read?.endLine !== undefined
        ? read.isPartial
          ? `L${read.startLine}–${read.endLine}`
          : undefined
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

  if (
    n === "execute" ||
    n === "oc_execute" ||
    n === "code_interpreter" ||
    n === "code_interpreter_call" ||
    n === "code_execution" ||
    n === "run_workflow" ||
    n === "acp_run_workflow"
  ) {
    const code = strVal(rec.input, "code", "script", "Script", "Description")
    // Name what the script called (its MCP servers and tools) and how many calls it made.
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

  if (n === "skill") {
    const id = strVal(rec.input, "id", "name", "skill") || strVal(rec.metadata, "name")
    return {
      category: "generic",
      verb: "Skill",
      title: id || "Load skill",
      duration,
    }
  }

  if (n === "question" || n === "ask_question" || n === "acp_ask_question" || n === "askuserquestion") {
    const qs = Array.isArray(rec.input.questions) ? (rec.input.questions as Array<Record<string, unknown>>) : []
    const first = qs[0]
    const label = first ? strVal(first, "header", "question") : strVal(rec.input, "question")
    return {
      category: "generic",
      verb: "Question",
      title: label || (qs.length ? `${qs.length} questions` : "Ask user"),
      cue: qs.length > 1 ? `${qs.length}` : undefined,
      cueTone: "muted",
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

  // Code Mode's own helpers, when a script calls them.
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
  // Any other tool that works on a file names it the way the file tools do.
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

/** "×3" when a Code Mode loop made the same call several times in a row. */
function repeatCue(rec: ToolRecord): string | undefined {
  const count = numVal(rec.metadata, "repeatCount")
  return count && count > 1 ? `×${count}` : undefined
}

// Code Mode namespaces that belong to OpenCode itself rather than to an MCP server.
const BUILTIN_NAMESPACES = new Set(["opencode", "automation"])

/**
 * An MCP call, drawn the same way wherever it ran: from a Code Mode script (`server.tool`) or directly by a provider
 * (Antigravity's `call_mcp_tool`).
 */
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

// ── Shared inline controls & sub-views ────────────────────────────

const homePrefix = (path: string): string => path.replace(/^\/(?:Users|home)\/[^/]+/, "~")

/** A pane's file path, linked to the file viewer when there is one. */
function PanePath(props: { readonly path: string; readonly fallback: string }): JSX.Element {
  return (
    <Show when={props.path} fallback={<span class="octc-pane-path">{props.fallback}</span>}>
      {(path) => (
        <FileLink path={path()} class="octc-pane-path">
          {homePrefix(path())}
        </FileLink>
      )}
    </Show>
  )
}

function TextActionBtn(props: {
  readonly label: string
  readonly active?: boolean
  readonly onClick: (ev: MouseEvent) => void
}): JSX.Element {
  return (
    <button
      type="button"
      class="octc-action"
      data-active={props.active ? "true" : undefined}
      onClick={props.onClick}
    >
      {props.label}
    </button>
  )
}

function CopyAction(props: { readonly text: string }): JSX.Element {
  const [copied, setCopied] = createSignal(false)
  const onCopy = (ev: MouseEvent) => {
    ev.stopPropagation()
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }
  return <TextActionBtn label={copied() ? "Copied" : "Copy"} onClick={onCopy} />
}

function AnsiOutput(props: { readonly text: string; readonly live?: boolean }): JSX.Element {
  let preRef: HTMLPreElement | undefined
  const spans = createMemo(() => parseFullAnsi(props.text))

  createEffect(() => {
    const _len = props.text.length
    if (props.live && preRef && _len >= 0) {
      preRef.scrollTop = preRef.scrollHeight
    }
  })

  return (
    <pre
      ref={(el) => {
        preRef = el
      }}
      class="octc-term-out"
    >
      <For each={spans()}>
        {(s) => {
          const style: JSX.CSSProperties = {}
          if (s.fg) style.color = s.fg
          if (s.bg) style.background = s.bg
          if (s.bold) style["font-weight"] = "600"
          if (s.dim) style.opacity = "0.65"
          if (s.italic) style["font-style"] = "italic"
          if (s.underline || s.strike) {
            style["text-decoration"] = [s.underline ? "underline" : "", s.strike ? "line-through" : ""]
              .filter(Boolean)
              .join(" ")
          }
          const hasStyle = Object.keys(style).length > 0
          return hasStyle ? <span style={style}>{s.text}</span> : s.text
        }}
      </For>
      <Show when={props.live}>
        <span class="octc-cursor" aria-hidden="true">
          ▌
        </span>
      </Show>
    </pre>
  )
}

function SyntaxCodeView(props: {
  readonly code: string
  readonly language: string
  readonly startLine?: number
}): JSX.Element {
  const start = () => props.startLine ?? 1
  const lines = createMemo(() => {
    const all = props.code.replace(/\r\n/g, "\n").split("\n")
    return all.length > 500 ? all.slice(0, 500) : all
  })
  const truncated = () => props.code.replace(/\r\n/g, "\n").split("\n").length > 500

  return (
    <div class="octc-code-scroll">
      <table class="octc-code-table">
        <tbody>
          <For each={lines()}>
            {(line, idx) => {
              const toks = tokenizeCodeLine(line, props.language)
              return (
                <tr>
                  <td class="octc-ln">{start() + idx()}</td>
                  <td class="octc-code-line">
                    <For each={toks}>
                      {(tok) =>
                        tok.kind === "color" && tok.swatch ? (
                          <span class="octc-tok-color">
                            <span class="octc-swatch" style={{ background: tok.swatch }} />
                            {tok.text}
                          </span>
                        ) : tok.kind === "plain" ? (
                          tok.text
                        ) : (
                          <span class={`octc-tok-${tok.kind}`}>{tok.text}</span>
                        )
                      }
                    </For>
                  </td>
                </tr>
              )
            }}
          </For>
        </tbody>
      </table>
      <Show when={truncated()}>
        <div class="octc-trunc-note">Showing first 500 lines</div>
      </Show>
    </div>
  )
}

function InlineMdText(props: { readonly text: string }): JSX.Element {
  const parts = createMemo(() => {
    const src = props.text
    const out: JSX.Element[] = []
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[([^[\]]+)\]\(([^)]+)\))/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out.push(src.slice(last, m.index))
      const tok = m[0]
      if (tok.startsWith("**") && tok.endsWith("**")) {
        out.push(<strong>{tok.slice(2, -2)}</strong>)
      } else if (tok.startsWith("`") && tok.endsWith("`")) {
        out.push(<code class="octc-inline-code">{tok.slice(1, -1)}</code>)
      } else if (tok.startsWith("*") && tok.endsWith("*")) {
        out.push(<em>{tok.slice(1, -1)}</em>)
      } else if (m[2] && m[3] && isSafeUrl(m[3])) {
        out.push(
          <a
            class="octc-md-link"
            href={m[3]}
            target={isWebUrl(m[3]) ? "_blank" : undefined}
            rel="noopener noreferrer"
          >
            {m[2]}
          </a>,
        )
      } else {
        out.push(tok)
      }
      last = re.lastIndex
    }
    if (last < src.length) out.push(src.slice(last))
    return out
  })
  return <>{parts()}</>
}

export function MarkdownFilePreview(props: { readonly text: string }): JSX.Element {
  const preview = createMemo(() => {
    const source = props.text.slice(0, 64_000)
    const lines = source.replace(/\r\n/g, "\n").split("\n")
    return {
      lines: lines.slice(0, 500),
      truncated: source.length < props.text.length || lines.length > 500,
    }
  })
  const blocks = createMemo(() => {
    const { lines } = preview()
    const out: JSX.Element[] = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) {
        i++
        continue
      }
      const fence = /^```(\w*)/.exec(line.trim())
      if (fence) {
        const lang = fence[1] || "text"
        const codeLines: string[] = []
        i++
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i])
          i++
        }
        i++
        out.push(
          <div class="octc-md-code">
            <SyntaxCodeView code={codeLines.join("\n")} language={lang} />
          </div>,
        )
        continue
      }
      // Markdown pipe tables
      if (
        line.trim().startsWith("|") &&
        i + 1 < lines.length &&
        /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())
      ) {
        const splitCells = (row: string) =>
          row
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim())
        const headers = splitCells(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(splitCells(lines[i]))
          i++
        }
        out.push(
          <div class="octc-md-table-wrap">
            <table class="octc-csv-table">
              <thead>
                <tr>
                  <For each={headers}>{(h) => <th><InlineMdText text={h} /></th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={rows}>
                  {(r) => (
                    <tr>
                      <For each={r}>{(cell) => <td><InlineMdText text={cell} /></td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>,
        )
        continue
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(line)
      if (h) {
        const lvl = h[1].length
        out.push(
          <div class={`octc-md-h octc-md-h${lvl}`}>
            <InlineMdText text={h[2]} />
          </div>,
        )
        i++
        continue
      }
      if (/^>\s?/.test(line)) {
        const q: string[] = []
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          q.push(lines[i].replace(/^>\s?/, ""))
          i++
        }
        out.push(
          <blockquote class="octc-md-quote">
            <InlineMdText text={q.join(" ")} />
          </blockquote>,
        )
        continue
      }
      if (/^[-*]\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^[-*]\s+/, ""))
          i++
        }
        out.push(
          <ul class="octc-md-list">
            <For each={items}>{(it) => <li><InlineMdText text={it} /></li>}</For>
          </ul>,
        )
        continue
      }
      // A line that looks like a block but didn't match one is literal text.
      const para = [line]
      i++
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s+|[-*]\s+|>\s?|```|\|)/.test(lines[i].trim())
      ) {
        para.push(lines[i])
        i++
      }
      out.push(
        <p class="octc-md-p">
          <InlineMdText text={para.join(" ")} />
        </p>,
      )
    }
    return out
  })
  return (
    <div class="octc-md-preview">
      {blocks()}
      <Show when={preview().truncated}>
        <div class="octc-trunc-note">Preview limited to 500 lines or 64,000 characters</div>
      </Show>
    </div>
  )
}

function SvgFilePreview(props: { readonly svgText: string }): JSX.Element {
  let hostEl: HTMLDivElement | undefined
  const [valid, setValid] = createSignal(false)

  createEffect(() => {
    setValid(false)
    if (!hostEl) return
    try {
      const parsed = new DOMParser().parseFromString(props.svgText, "image/svg+xml")
      const el = parsed.documentElement
      if (el && el.tagName.toLowerCase() === "svg" && !parsed.querySelector("parsererror")) {
        for (const s of el.querySelectorAll("script")) s.remove()
        hostEl.replaceChildren(document.importNode(el, true))
        setValid(true)
      }
    } catch {
      setValid(false)
    }
  })

  return (
    <div class="octc-svg-stage">
      <div
        ref={(el) => {
          hostEl = el
        }}
        class="octc-svg-canvas"
      />
      <Show when={!valid()}>
        <div class="octc-empty">Could not render SVG preview</div>
      </Show>
    </div>
  )
}

function CsvFilePreview(props: { readonly text: string; readonly tsv?: boolean }): JSX.Element {
  const parsed = createMemo(() => parseDelimited(props.text, props.tsv ? "\t" : ","))
  return (
    <Show
      when={parsed().headers.length > 0}
      fallback={<SyntaxCodeView code={props.text} language="text" />}
    >
      <div class="octc-table-wrap">
        <table class="octc-csv-table">
          <thead>
            <tr>
              <For each={parsed().headers}>{(h) => <th>{h}</th>}</For>
            </tr>
          </thead>
          <tbody>
            <For each={parsed().rows}>
              {(row) => (
                <tr>
                  <For each={row}>{(cell) => <td>{cell}</td>}</For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  )
}

function PdfDataPreview(props: { readonly uri: string }): JSX.Element {
  const [blobUrl, setBlobUrl] = createSignal<string | undefined>(undefined)

  createEffect(() => {
    let owned: string | undefined
    const u = props.uri.trim()
    if (u.toLowerCase().startsWith("data:application/pdf")) {
      const comma = u.indexOf(",")
      if (comma > 0) {
        try {
          const bin = atob(u.slice(comma + 1).replace(/\s+/g, ""))
          const buf = new ArrayBuffer(bin.length)
          const bytes = new Uint8Array(buf)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          owned = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }))
          setBlobUrl(owned)
        } catch {
          setBlobUrl(undefined)
        }
      }
    } else if (isSafeUrl(u)) {
      setBlobUrl(u)
    }
    onCleanup(() => {
      if (owned) URL.revokeObjectURL(owned)
    })
  })

  return (
    <Show when={blobUrl()} fallback={<div class="octc-empty">PDF binary attached</div>}>
      {(src) => <iframe class="octc-pdf-preview" src={src()} title="PDF preview" />}
    </Show>
  )
}

interface RawControlProps {
  readonly showRaw: boolean
  readonly onToggleRaw: (ev: MouseEvent) => void
}

function FilePreviewRenderer(
  props: {
    readonly filePath: string
    readonly text: string
    readonly startLine: number
    readonly files: ToolRecord["files"]
    readonly isBinaryPlaceholder?: boolean
    readonly isPartial?: boolean
  } & RawControlProps,
): JSX.Element {
  const info = createMemo<FileTypeInfo>(() => classifyFilePath(props.filePath))
  const isMediaKind = () => {
    const k = info().previewKind
    return k === "image" || k === "pdf" || k === "video" || k === "audio"
  }
  const hasRichPreview = () =>
    info().previewKind === "markdown" ||
    info().previewKind === "csv" ||
    info().previewKind === "svg" ||
    info().previewKind === "html" ||
    info().previewKind === "json"

  const [mode, setMode] = createSignal<"preview" | "source">("preview")
  const [fetchedBlobUrl, setFetchedBlobUrl] = createSignal<string | undefined>(undefined)
  const [fetchedFullText, setFetchedFullText] = createSignal<string | undefined>(undefined)
  const [loadingFile, setLoadingFile] = createSignal(false)
  const [imgDims, setImgDims] = createSignal<string | undefined>(undefined)

  const inlineImage = createMemo(() =>
    props.files.find((f) => f.mime?.startsWith("image/") || f.uri.startsWith("data:image/")),
  )
  const inlinePdf = createMemo(() =>
    props.files.find((f) => f.mime === "application/pdf" || f.uri.startsWith("data:application/pdf")),
  )

  // Fetch real file bytes via OpenCode /api/fs/read for binary/media previews or partial rich-preview files
  createEffect(() => {
    const fp = props.filePath.trim()
    const kind = info().previewKind
    let cancelled = false
    let ownedBlob: string | undefined

    setFetchedBlobUrl(undefined)
    setFetchedFullText(undefined)
    setImgDims(undefined)

    if (!fp.startsWith("/")) return

    const needsMediaBlob =
      (kind === "image" && !inlineImage()) ||
      (kind === "pdf" && !inlinePdf()) ||
      kind === "video" ||
      kind === "audio"

    const needsFullText =
      !needsMediaBlob &&
      (props.isBinaryPlaceholder ||
        !props.text ||
        (hasRichPreview() && props.isPartial))

    if (needsMediaBlob) {
      setLoadingFile(true)
      void fetchLocalFileBlobUrl(fp).then((url) => {
        if (cancelled) {
          if (url) URL.revokeObjectURL(url)
          return
        }
        ownedBlob = url
        setFetchedBlobUrl(url)
        setLoadingFile(false)
      })
    } else if (needsFullText) {
      setLoadingFile(true)
      void fetchLocalFileText(fp).then((txt) => {
        if (cancelled) return
        if (txt !== undefined) setFetchedFullText(txt)
        setLoadingFile(false)
      })
    }

    onCleanup(() => {
      cancelled = true
      if (ownedBlob) URL.revokeObjectURL(ownedBlob)
    })
  })

  const effectiveText = () => fetchedFullText() ?? props.text
  const effectiveStartLine = () => (fetchedFullText() !== undefined ? 1 : props.startLine)

  const prettyJson = createMemo(() => {
    if (info().previewKind !== "json") return undefined
    try {
      const parsed = JSON.parse(effectiveText()) as unknown
      const summary = Array.isArray(parsed)
        ? `${parsed.length} items`
        : parsed && typeof parsed === "object"
          ? `${Object.keys(parsed).length} keys`
          : typeof parsed
      return { formatted: JSON.stringify(parsed, null, 2), summary }
    } catch {
      return undefined
    }
  })

  const imageSrc = () => inlineImage()?.uri ?? (info().previewKind === "image" ? fetchedBlobUrl() : undefined)
  const pdfSrc = () => inlinePdf()?.uri ?? (info().previewKind === "pdf" ? fetchedBlobUrl() : undefined)
  const videoSrc = () => (info().previewKind === "video" ? fetchedBlobUrl() : undefined)
  const audioSrc = () => (info().previewKind === "audio" ? fetchedBlobUrl() : undefined)

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <PanePath path={props.filePath} fallback="file" />
        <div class="octc-pane-actions">
          <Show when={imgDims()}>
            {(dims) => <span class="octc-pane-meta">{dims()}</span>}
          </Show>
          <Show when={prettyJson()?.summary}>
            {(sum) => <span class="octc-pane-meta">{sum()}</span>}
          </Show>
          <Show when={hasRichPreview()}>
            <TextActionBtn
              label="Preview"
              active={mode() === "preview"}
              onClick={() => setMode("preview")}
            />
            <TextActionBtn
              label="Source"
              active={mode() === "source"}
              onClick={() => setMode("source")}
            />
          </Show>
          <Show when={imageSrc() || pdfSrc()}>
            {(href) => (
              <a class="octc-action" href={href()} target="_blank" rel="noopener noreferrer">
                Open
              </a>
            )}
          </Show>
          <Show when={!isMediaKind() && effectiveText()}>
            <CopyAction text={effectiveText()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>

      <Show when={imageSrc()}>
        {(src) => (
          <div class="octc-img-stage">
            <img
              class="octc-img-preview"
              src={src()}
              alt={props.filePath}
              onLoad={(ev) => {
                const el = ev.currentTarget
                if (el.naturalWidth > 0) setImgDims(`${el.naturalWidth} × ${el.naturalHeight}`)
              }}
            />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && pdfSrc()}>
        {(src) => <PdfDataPreview uri={src()} />}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && videoSrc()}>
        {(src) => (
          <div class="octc-media-stage">
            <video class="octc-video-preview" controls src={src()} />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && !videoSrc() && audioSrc()}>
        {(src) => (
          <div class="octc-media-stage">
            <audio class="octc-audio-preview" controls src={src()} />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && !videoSrc() && !audioSrc()}>
        <Show
          when={Boolean(props.filePath && getUniversalPreviewSpec(props.filePath) && mode() === "preview")}
          fallback={
            <Show
              when={!loadingFile()}
              fallback={<div class="octc-empty">Loading file preview…</div>}
            >
              <Show
                when={effectiveText().length > 0}
                fallback={<div class="octc-empty">Binary or unreadable file</div>}
              >
                {mode() === "preview" && info().previewKind === "markdown" ? (
                  <MarkdownFilePreview text={effectiveText()} />
                ) : mode() === "preview" && info().previewKind === "csv" ? (
                  <CsvFilePreview text={effectiveText()} tsv={info().ext === "tsv"} />
                ) : mode() === "preview" && info().previewKind === "svg" ? (
                  <SvgFilePreview svgText={effectiveText()} />
                ) : mode() === "preview" && info().previewKind === "html" ? (
                  <iframe class="octc-html-preview" sandbox="" srcdoc={effectiveText()} title={props.filePath} />
                ) : mode() === "preview" && info().previewKind === "json" && prettyJson() ? (
                  <SyntaxCodeView code={prettyJson()!.formatted} language="json" startLine={1} />
                ) : info().previewKind === "log" && hasAnsiCodes(effectiveText()) ? (
                  <AnsiOutput text={effectiveText()} />
                ) : (
                  <SyntaxCodeView
                    code={effectiveText()}
                    language={info().language}
                    startLine={effectiveStartLine()}
                  />
                )}
              </Show>
            </Show>
          }
        >
          <UniversalFilePreview path={props.filePath} compact />
        </Show>
      </Show>
    </div>
  )
}

/** Output of a shell event row ("Finished 1 shell"), read from OpenCode's shell output endpoint. */
export function ShellOutputPanel(props: { readonly shellId: string }): JSX.Element {
  const [text, setText] = createSignal("")
  const [state, setState] = createSignal<"loading" | "ready" | "unavailable">("loading")

  createEffect(() => {
    const id = props.shellId
    let cursor = 0
    let output = ""
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      const page = await fetchShellOutput(id, cursor)
      if (stopped) return
      if (page && page.cursor >= cursor) {
        output += page.output
        cursor = page.cursor
        setText(output)
        setState("ready")
      } else if (state() === "loading") {
        setState("unavailable")
      }
      // Keep following while open, in case the shell is still running.
      timer = window.setTimeout(() => void poll(), 1000)
    }
    void poll()
    onCleanup(() => {
      stopped = true
      window.clearTimeout(timer)
    })
  })

  return (
    <div class="octc-item octc-item-nested octc-event-output">
      <Show when={state() !== "loading"} fallback={<div class="octc-empty">Loading output…</div>}>
        <Show
          when={text()}
          fallback={<div class="octc-empty">{state() === "unavailable" ? "Output unavailable" : "No output"}</div>}
        >
          <AnsiOutput text={text()} />
        </Show>
      </Show>
    </div>
  )
}

function ShellToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const cmd = () => strVal(props.rec.input, "CommandLine", "command", "cmd")
  const shell = createMemo(() => extractShellOutput(props.rec))
  const shellId = () => strVal(props.rec.metadata, "shellID")
  const live = () => props.rec.status === "running"
  const [streamed, setStreamed] = createSignal("")

  // Tool events carry no output while a shell runs; OpenCode streams it from the shell output endpoint.
  createEffect(() => {
    const id = shellId()
    if (!id || !live()) return
    let cursor = 0
    let text = ""
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      const page = await fetchShellOutput(id, cursor)
      if (stopped) return
      if (page && page.cursor >= cursor) {
        text += page.output
        cursor = page.cursor
        setStreamed(text)
      }
      timer = window.setTimeout(() => void poll(), 500)
    }
    void poll()
    onCleanup(() => {
      stopped = true
      window.clearTimeout(timer)
    })
  })

  const output = () => (live() && streamed() ? streamed() : shell().text)

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar octc-shell-bar">
        <span class="octc-shell-prompt">$</span>
        <code class="octc-shell-cmd">{cmd() || props.rec.rawInput || "…"}</code>
        <div class="octc-pane-actions">
          <Show when={cmd()}>
            <CopyAction text={cmd()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show
        when={output().length > 0 || shell().streaming}
        fallback={<div class="octc-empty">No output</div>}
      >
        <AnsiOutput text={output()} live={shell().streaming} />
      </Show>
    </div>
  )
}

function EditDiffView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const diff = createMemo(() => extractEditDiff(props.rec))
  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <PanePath path={diff().filePath} fallback="patch" />
        <div class="octc-pane-actions">
          <Show when={diff().additions > 0}>
            <span class="octc-delta-add">{`+${diff().additions}`}</span>
          </Show>
          <Show when={diff().deletions > 0}>
            <span class="octc-delta-del">{`−${diff().deletions}`}</span>
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show
        when={diff().lines.length > 0}
        fallback={
          <div class="octc-empty">
            {(() => {
              const t = unwrapJsonString(props.rec.textOutput || "").trim()
              const parsed = tryParseJson(t)
              if (!t || (parsed !== undefined && parseAcpStatusEnvelope(parsed))) return "Patch applied"
              return t
            })()}
          </div>
        }
      >
        <pre class="octc-diff-pre">
          <For each={diff().lines.slice(0, 400)}>
            {(line, idx) => {
              const cls =
                line.startsWith("+") && !line.startsWith("+++")
                  ? "octc-diff-line octc-diff-add"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "octc-diff-line octc-diff-del"
                    : line.startsWith("@@") || line.startsWith("***")
                      ? "octc-diff-line octc-diff-hunk"
                      : "octc-diff-line octc-diff-ctx"
              // Patch file headers name each file the patch touches; link the path in place.
              const header = /^(\*\*\* (?:Update|Add|Delete) File:\s*|\*\*\* Move to:\s*)(.+)$/.exec(line)
              return (
                <span class={cls}>
                  <span class="octc-diff-ln">{idx() + 1}</span>
                  <Show when={header} fallback={line}>
                    {(h) => (
                      <>
                        {h()[1]}
                        <FileLink path={h()[2].trim()}>{h()[2]}</FileLink>
                      </>
                    )}
                  </Show>
                </span>
              )
            }}
          </For>
        </pre>
      </Show>
    </div>
  )
}

function SearchResultsView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  // Directory listings print names relative to a folder (and folders themselves), so only search
  // and find results link their lines.
  const listsFiles = () => !/(?:^|_)(?:ls|list_dir|list)$/.test(normalizedToolName(props.rec.name))
  const parsed = createMemo(() => parseSearchToolOutput(props.rec))
  const countLabel = () => {
    const n = parsed().totalCount ?? parsed().entries.length
    return `${n} ${n === 1 ? "result" : "results"}`
  }

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{countLabel()}</span>
        <div class="octc-pane-actions">
          <Show when={props.rec.textOutput}>
            <CopyAction text={unwrapJsonString(props.rec.textOutput)} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show
        when={parsed().entries.length > 0}
        fallback={<div class="octc-empty">{parsed().statusMessage || "No matches"}</div>}
      >
        <ul class="octc-search-list">
          <For each={parsed().entries}>
            {(entry) => {
              if (entry.filePath && entry.line !== undefined) {
                const { base, dir } = shortenPath(entry.filePath)
                return (
                  <li class="octc-search-row">
                    <FileLink path={entry.filePath} class="octc-search-file">
                      {dir ? `${dir}/` : ""}
                      <strong>{base}</strong>:{entry.line}
                    </FileLink>
                    <Show when={entry.snippet}>
                      {(snip) => <code class="octc-search-snip">{snip()}</code>}
                    </Show>
                  </li>
                )
              }
              if (entry.filePath && entry.snippet) {
                const { base, dir } = shortenPath(entry.filePath)
                return (
                  <li class="octc-search-row">
                    <FileLink path={entry.filePath} class="octc-search-file">
                      {dir ? `${dir}/` : ""}
                      <strong>{base}</strong>
                    </FileLink>
                    <code class="octc-search-snip">{entry.snippet}</code>
                  </li>
                )
              }
              const display = entry.text ?? entry.filePath ?? ""
              return (
                <li class="octc-search-row">
                  <Show
                    when={listsFiles() && entry.filePath}
                    fallback={<span class="octc-search-file">{homePrefix(display)}</span>}
                  >
                    {(fp) => (
                      <FileLink path={fp()} class="octc-search-file">
                        {homePrefix(display)}
                      </FileLink>
                    )}
                  </Show>
                </li>
              )
            }}
          </For>
        </ul>
      </Show>
      <Show when={parsed().note}>
        {(note) => <div class="octc-trunc-note">{note()}</div>}
      </Show>
    </div>
  )
}

function StepsToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const items = createMemo(() => {
    const raw = Array.isArray(props.rec.input.steps)
      ? props.rec.input.steps
      : Array.isArray(props.rec.input.todos)
        ? props.rec.input.todos
        : Array.isArray(props.rec.input.plan)
          ? props.rec.input.plan
          : []
    return raw.map((it) => {
      const o = (it ?? {}) as Record<string, unknown>
      const st = String(o.status ?? "pending").toLowerCase()
      return {
        title: String(o.title ?? o.step ?? o.content ?? o.label ?? ""),
        status: st === "completed" ? "done" : st === "in_progress" ? "active" : st,
      }
    })
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">Checklist</span>
        <div class="octc-pane-actions">
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <ul class="octc-steps-list">
        <For each={items()}>
          {(item) => (
            <li class="octc-step-row" data-status={item.status}>
              <span class="octc-step-mark">
                {item.status === "done"
                  ? "✓"
                  : item.status === "active"
                    ? "●"
                    : item.status === "error" || item.status === "failed"
                      ? "✕"
                      : "○"}
              </span>
              <span>{item.title}</span>
            </li>
          )}
        </For>
      </ul>
    </div>
  )
}

function WebToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const parsed = createMemo(() => parseWebToolOutput(props.rec))
  const url = () => strVal(props.rec.input, "url", "Url")
  const query = () => strVal(props.rec.input, "query", "Query", "q")
  const domain = () => strVal(props.rec.input, "domain", "Domain", "site")

  const copyPayload = () => {
    const p = parsed()
    if (p.kind === "results") {
      const links = p.items.map((it) => `- ${it.title} (${it.url})`).join("\n")
      return p.summary ? `${p.summary}\n\n${links}` : links
    }
    if (p.kind === "markdown") return p.text
    if (p.kind === "json") return p.formatted
    if (p.kind === "status") return p.query
    return props.rec.textOutput
  }

  const headerMeta = () => {
    const p = parsed()
    if (p.kind === "results") return `${p.items.length} ${p.items.length === 1 ? "source" : "sources"}`
    if (p.kind === "json") return p.summary
    if (p.kind === "status") {
      return p.status === "completed" ? "Completed" : p.status
    }
    return undefined
  }

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <Show
          when={url()}
          fallback={
            <span class="octc-pane-path">
              {query() || (parsed().kind === "status" ? (parsed() as { query: string }).query : "") || "Web"}
            </span>
          }
        >
          {(u) => (
            <a
              class="octc-md-link octc-pane-path"
              href={isSafeUrl(u()) ? u() : undefined}
              target="_blank"
              rel="noopener noreferrer"
            >
              {u()}
            </a>
          )}
        </Show>
        <div class="octc-pane-actions">
          <Show when={headerMeta()}>
            {(m) => <span class="octc-pane-meta">{m()}</span>}
          </Show>
          <Show when={copyPayload()}>
            {(txt) => <CopyAction text={txt()} />}
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>

      {(() => {
        const p = parsed()
        if (p.kind === "empty") {
          return (
            <div class="octc-empty">
              {props.rec.metadata.fromExecute
                ? "This request ran inside a Code Mode script. OpenCode keeps only the script's result, not each response."
                : props.rec.status === "completed" || props.rec.status === "error"
                  ? "No output"
                  : "Searching…"}
            </div>
          )
        }
        if (p.kind === "status") {
          return (
            <div class="octc-web-status">
              <div class="octc-web-status-query">{p.query || "Web search"}</div>
              <div class="octc-web-status-meta">
                <Show when={p.domain || domain()}>
                  {(d) => <span class="octc-web-domain">{d()}</span>}
                </Show>
                <span>
                  {p.status === "error"
                    ? "Search did not complete."
                    : "Search completed — results were returned directly to the model."}
                </span>
              </div>
            </div>
          )
        }
        if (p.kind === "results") {
          return (
            <>
              <Show when={p.summary}>
                {(sum) => (
                  <div class="octc-web-summary">
                    <MarkdownFilePreview text={sum().slice(0, 8000)} />
                  </div>
                )}
              </Show>
              <ul class="octc-web-results">
                <For each={p.items.slice(0, 50)}>
                  {(item) => (
                    <li class="octc-web-result">
                      <div class="octc-web-result-head">
                        <Show
                          when={isSafeUrl(item.url)}
                          fallback={<span class="octc-web-result-title">{item.title}</span>}
                        >
                          <a
                            class="octc-web-result-title"
                            href={item.url}
                            target="_blank"
                            rel="noopener noreferrer"
                          >
                            {item.title}
                          </a>
                        </Show>
                        <Show when={item.host || item.meta}>
                          <span class="octc-web-result-meta">
                            {[item.host, item.meta].filter(Boolean).join(" · ")}
                          </span>
                        </Show>
                      </div>
                      <Show when={item.snippet}>
                        {(snip) => <div class="octc-web-result-snippet">{snip()}</div>}
                      </Show>
                    </li>
                  )}
                </For>
              </ul>
            </>
          )
        }
        if (p.kind === "json") {
          return <SyntaxCodeView code={p.formatted} language="json" startLine={1} />
        }
        return <MarkdownFilePreview text={p.text.slice(0, 12000)} />
      })()}
    </div>
  )
}

export interface ScriptCall {
  /** The MCP server or tool namespace, e.g. `chrome-devtools` for `chrome-devtools.list_pages`. */
  readonly namespace?: string
  readonly name: string
  readonly status: "running" | "completed" | "error"
  readonly input: Record<string, unknown>
  readonly summary: string
  /** Consecutive identical calls (a loop) collapse into one row. */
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

/** The tools a Code Mode script called, in order, from OpenCode's `metadata.toolCalls`. */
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
    const input =
      call.input && typeof call.input === "object" && !Array.isArray(call.input)
        ? (call.input as Record<string, unknown>)
        : {}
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

function CodeToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const code = () => strVal(props.rec.input, "code", "script", "Script")
  const calls = createMemo(() => scriptCalls(props.rec))
  const callTotal = () => calls().reduce((sum, call) => sum + call.count, 0)
  const lang = () =>
    ["code_interpreter", "code_interpreter_call", "code_execution", "run_workflow", "acp_run_workflow"].includes(
      normalizedToolName(props.rec.name),
    )
      ? "python"
      : "js"
  const outputView = createMemo(() => {
    const raw = unwrapJsonString(props.rec.textOutput || "")
    const trimmed = raw.trim()
    if (!trimmed) return { kind: "empty" as const, text: "" }
    if (props.rec.status !== "running") {
      const parsed = tryParseJson(trimmed)
      if (parsed !== undefined) {
        const env = parseAcpStatusEnvelope(parsed)
        if (env) return { kind: "empty" as const, text: "" }
        return { kind: "json" as const, text: JSON.stringify(parsed, null, 2) }
      }
    }
    return { kind: "ansi" as const, text: raw }
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">
          {callTotal() ? `Execute · ${callTotal()} ${callTotal() === 1 ? "call" : "calls"}` : "Execute"}
        </span>
        <div class="octc-pane-actions">
          <Show when={outputView().text || code()}>
            <CopyAction text={outputView().text || code()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={code()}>
        {(src) => <SyntaxCodeView code={src()} language={lang()} />}
      </Show>
      <Show when={outputView().kind === "json"}>
        <div class="octc-code-out">
          <SyntaxCodeView code={outputView().text} language="json" />
        </div>
      </Show>
      <Show when={outputView().kind === "ansi"}>
        <div class="octc-code-out">
          <AnsiOutput text={outputView().text} live={props.rec.status === "running"} />
        </div>
      </Show>
    </div>
  )
}

function SkillToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const skillName = () => strVal(props.rec.input, "id", "name", "skill") || strVal(props.rec.metadata, "name") || "skill"
  const body = createMemo(() => {
    let text = unwrapJsonString(props.rec.textOutput || "").trim()
    const tag = /^<skill_content\b[^>]*>\n?([\s\S]*?)(?:\n?<\/skill_content>)?\s*$/i.exec(text)
    if (tag) text = tag[1].trim()
    return text
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{skillName()}</span>
        <div class="octc-pane-actions">
          <Show when={body()}>
            <CopyAction text={body()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={body()} fallback={<div class="octc-empty">Skill loaded</div>}>
        <MarkdownFilePreview text={body().slice(0, 12000)} />
      </Show>
    </div>
  )
}

function QuestionToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const questions = createMemo(() => {
    const raw = Array.isArray(props.rec.input.questions) ? props.rec.input.questions : []
    return raw
      .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
      .map((q) => {
        const opts = Array.isArray(q.options)
          ? q.options
              .map((o) =>
                typeof o === "string"
                  ? o
                  : o && typeof o === "object"
                    ? strVal(o as Record<string, unknown>, "label", "title", "value")
                    : "",
              )
              .filter(Boolean)
          : []
        return {
          header: strVal(q, "header"),
          prompt: strVal(q, "question", "prompt", "text"),
          options: opts,
        }
      })
  })

  const answerText = createMemo(() => {
    const raw = unwrapJsonString(props.rec.textOutput || "").trim()
    const parsed = tryParseJson(raw)
    if (parsed !== undefined && parseAcpStatusEnvelope(parsed)) return ""
    return raw.replace(/^User has answered your questions:\s*/i, "").replace(/\.\s*You can now continue[\s\S]*$/i, "").trim()
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">
          {questions().length === 1 ? "1 question" : `${questions().length || 1} questions`}
        </span>
        <div class="octc-pane-actions">
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <div class="octc-qa-list">
        <For each={questions()}>
          {(q) => (
            <div class="octc-qa-item">
              <div class="octc-qa-prompt">{q.prompt || q.header}</div>
              <Show when={q.options.length > 0}>
                <div class="octc-qa-options">
                  <For each={q.options}>
                    {(opt) => <span class="octc-qa-opt">{opt}</span>}
                  </For>
                </div>
              </Show>
            </div>
          )}
        </For>
        <Show when={answerText()}>
          {(ans) => (
            <div class="octc-qa-answer">
              <span class="octc-qa-answer-label">Answer</span>
              <span>{ans()}</span>
            </div>
          )}
        </Show>
      </div>
    </div>
  )
}

function SubagentToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const role = () => strVal(props.rec.input, "agent", "TypeName", "Role", "subagent_type") || "subagent"
  const prompt = () => strVal(props.rec.input, "prompt", "Prompt")
  const output = createMemo(() => {
    const raw = unwrapJsonString(props.rec.textOutput || "").trim()
    const parsed = tryParseJson(raw)
    if (parsed !== undefined) {
      const env = parseAcpStatusEnvelope(parsed)
      if (env) return env.title || ""
    }
    return raw
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{role()}</span>
        <div class="octc-pane-actions">
          <Show when={output() || prompt()}>
            <CopyAction text={output() || prompt()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={prompt()}>
        {(p) => (
          <div class="octc-subagent-prompt">
            {p().length > 320 ? `${p().slice(0, 319)}…` : p()}
          </div>
        )}
      </Show>
      <Show when={output()} fallback={<div class="octc-empty">Running in background</div>}>
        {(out) => <MarkdownFilePreview text={out().slice(0, 12000)} />}
      </Show>
    </div>
  )
}

function formatInputValue(v: unknown): string {
  if (typeof v === "string") return v.length > 260 ? `${v.slice(0, 259)}…` : v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  if (v === null || v === undefined) return "—"
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]"
    if (v.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
      const joined = v.map(String).join(", ")
      return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined
    }
    return `${v.length} ${v.length === 1 ? "item" : "items"}`
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
    if (entries.length === 0) return "{}"
    if (
      entries.length <= 4 &&
      entries.every(([, val]) => typeof val === "string" || typeof val === "number" || typeof val === "boolean")
    ) {
      return entries.map(([k, val]) => `${k}: ${String(val)}`).join(" · ").slice(0, 240)
    }
    return `${entries.length} fields`
  }
  return String(v)
}

function isFlatPrimitiveObject(v: unknown): v is Record<string, string | number | boolean | null> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length === 0 || entries.length > 12) return false
  return entries.every(
    ([, val]) => val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean",
  )
}

function GenericToolView(
  props: {
    readonly rec: ToolRecord
    /** Overrides for tools whose real arguments sit inside their input, as an MCP call's do. */
    readonly label?: string
    readonly args?: Record<string, unknown>
  } & RawControlProps,
): JSX.Element {
  const entries = createMemo(() => Object.entries(props.args ?? props.rec.input))
  const formattedOut = createMemo(() => {
    const raw = unwrapJsonString(props.rec.textOutput || "")
    const t = raw.trim()
    if (!t) return { kind: "empty" as const, text: "" }
    const parsed = tryParseJson(t)
    if (parsed !== undefined) {
      const env = parseAcpStatusEnvelope(parsed)
      if (env) {
        if (env.empty) return { kind: "empty" as const, text: "" }
        const label = env.status === "completed" ? "Completed" : env.status || env.title || "Completed"
        return { kind: "status" as const, text: label }
      }
      if (isFlatPrimitiveObject(parsed)) {
        return {
          kind: "kv" as const,
          text: JSON.stringify(parsed, null, 2),
          pairs: Object.entries(parsed),
        }
      }
      return { kind: "json" as const, text: JSON.stringify(parsed, null, 2) }
    }
    if (hasAnsiCodes(t)) return { kind: "ansi" as const, text: raw }
    if (/^(?:#{1,4}\s+|[-*]\s+|\*\*)/m.test(t) && t.includes("\n")) {
      return { kind: "markdown" as const, text: raw }
    }
    return { kind: "text" as const, text: raw }
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{props.label ?? props.rec.name}</span>
        <div class="octc-pane-actions">
          <Show when={formattedOut().text}>
            <CopyAction text={formattedOut().text} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={entries().length > 0}>
        <div class="octc-kv-list">
          <For each={entries()}>
            {([k, v]) => (
              <div class="octc-kv-row">
                <span class="octc-kv-k">{k}</span>
                <span class="octc-kv-v">{formatInputValue(v)}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={formattedOut().kind === "status"}>
        <div class="octc-empty">{formattedOut().text}</div>
      </Show>
      <Show when={formattedOut().kind === "empty" && props.rec.metadata.fromExecute}>
        <div class="octc-empty">
          This call ran inside a Code Mode script. OpenCode keeps only the script's result, not each call's.
        </div>
      </Show>
      <Show when={formattedOut().kind === "kv"}>
        <div class="octc-kv-list octc-kv-output">
          <For each={(formattedOut() as { pairs: [string, unknown][] }).pairs}>
            {([k, v]) => (
              <div class="octc-kv-row">
                <span class="octc-kv-k">{k}</span>
                <span class="octc-kv-v">{formatInputValue(v)}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={formattedOut().kind === "json"}>
        <SyntaxCodeView code={formattedOut().text} language="json" />
      </Show>
      <Show when={formattedOut().kind === "ansi"}>
        <AnsiOutput text={formattedOut().text} />
      </Show>
      <Show when={formattedOut().kind === "markdown"}>
        <MarkdownFilePreview text={formattedOut().text.slice(0, 12000)} />
      </Show>
      <Show when={formattedOut().kind === "text"}>
        <pre class="octc-plain-out">{formattedOut().text.slice(0, 8000)}</pre>
      </Show>
    </div>
  )
}

export function RawToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const jsonText = createMemo(() =>
    JSON.stringify(
      {
        id: props.rec.id,
        name: props.rec.name,
        status: props.rec.status,
        input: props.rec.input,
        metadata: props.rec.metadata,
        error: props.rec.errorMessage,
        output: props.rec.textOutput.slice(0, 12000),
      },
      null,
      2,
    ),
  )
  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{`${props.rec.name} · raw`}</span>
        <div class="octc-pane-actions">
          <CopyAction text={jsonText()} />
          <TextActionBtn label="Pretty" active onClick={props.onToggleRaw} />
        </div>
      </div>
      <SyntaxCodeView code={jsonText()} language="json" />
    </div>
  )
}

export function ToolBodyView(
  props: { readonly rec: ToolRecord; readonly category: ToolCategory } & RawControlProps,
): JSX.Element {
  return (
    <>
      <Show when={props.rec.errorMessage}>
        {(err) => <div class="octc-error-bar">{err()}</div>}
      </Show>
      {props.showRaw ? (
        <RawToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "shell" ? (
        <ShellToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "read" ? (
        (() => {
          const r = extractReadContent(props.rec)
          return (
            <FilePreviewRenderer
              filePath={r.filePath}
              text={r.text}
              startLine={r.startLine}
              files={props.rec.files}
              isBinaryPlaceholder={r.isBinaryPlaceholder}
              isPartial={r.isPartial}
              showRaw={props.showRaw}
              onToggleRaw={props.onToggleRaw}
            />
          )
        })()
      ) : props.category === "write" ? (
        <FilePreviewRenderer
          filePath={strVal(props.rec.input, "Path", "filePath", "path", "file_path", "file")}
          text={(() => {
            const c = strVal(props.rec.input, "Content", "content")
            if (c) return c
            const out = unwrapJsonString(props.rec.textOutput || "").trim()
            const parsed = tryParseJson(out)
            if (parsed !== undefined && parseAcpStatusEnvelope(parsed)) return ""
            return out
          })()}
          startLine={1}
          files={props.rec.files}
          showRaw={props.showRaw}
          onToggleRaw={props.onToggleRaw}
        />
      ) : props.category === "edit" ? (
        <EditDiffView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "search" ? (
        <SearchResultsView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "steps" ? (
        <StepsToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "web" ? (
        <WebToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "code" ? (
        <CodeToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "mcp" ? (
        (() => {
          const call = mcpCallOf(props.rec)
          return (
            <GenericToolView
              rec={props.rec}
              label={call ? [call.server, call.tool].filter(Boolean).join(" · ") : undefined}
              args={call?.args}
              showRaw={props.showRaw}
              onToggleRaw={props.onToggleRaw}
            />
          )
        })()
      ) : (() => {
        const n = normalizedToolName(props.rec.name)
        if (n === "skill") {
          return <SkillToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
        }
        if (n === "question" || n === "ask_question" || n === "acp_ask_question" || n === "askuserquestion") {
          return <QuestionToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
        }
        if (n === "subagent" || n === "task" || n === "agent" || n === "invoke_subagent" || n === "acp_invoke_subagent") {
          return <SubagentToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
        }
        return <GenericToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      })()}
      <Show when={props.category !== "read" && props.category !== "write" && props.rec.files.length}>
        <ul class="octc-search-list">
          <For each={props.rec.files}>
            {(file) => {
              const label = file.name || file.mime || "Attachment"
              const href = isSafeUrl(file.uri) ? file.uri : undefined
              return (
                <li class="octc-search-row">
                  <Show when={href} fallback={<span>{label}</span>}>
                    {(url) => (
                      <a
                        class="octc-md-link"
                        href={url()}
                        download={/^(?:data|blob):/i.test(url()) ? file.name || "attachment" : undefined}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {label}
                      </a>
                    )}
                  </Show>
                </li>
              )
            }}
          </For>
        </ul>
      </Show>
    </>
  )
}
