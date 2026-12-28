// What the details pane shows of a tool call, as sections: what went in, what came out, and the file or
// changes it is about. Only decides what there is and how to colour it; `details.ts` draws it.

import {
  classifyFilePath,
  classifyTool,
  codeRunInput,
  extractEditDiff,
  extractReadContent,
  extractShellOutput,
  filePathFromInput,
  homePrefix,
  isSafeUrl,
  mcpCallOf,
  normalizedToolName,
  parseAcpStatusEnvelope,
  parseDelimited,
  parseSearchToolOutput,
  parseWebToolOutput,
  scriptCalls,
  strVal,
  tryParseJson,
  unwrapJsonString,
  type ToolRecord,
  type WebSearchResultItem,
} from "../gui/classify.ts"
import { isProxyPreviewableFile, isRasterImageFile } from "../../opencode-inline-ui/tui/files.ts"
import { normalizeTerminalText, stripAnsi } from "../../opencode-inline-ui/tui/format.ts"

export interface FileMatches {
  readonly path: string
  readonly lines: readonly { readonly number?: number; readonly text: string }[]
}

export type Body =
  /** `path` or `language` says how to colour it. */
  | { readonly kind: "code"; readonly text: string; readonly path?: string; readonly language?: string; readonly firstLine?: number }
  | { readonly kind: "diff"; readonly patch: string; readonly path: string }
  /** Has colour codes of its own. */
  | { readonly kind: "terminal"; readonly raw: string }
  /** Plain output, where only some words get a colour. */
  | { readonly kind: "log"; readonly text: string }
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "table"; readonly headers: readonly string[]; readonly rows: readonly (readonly string[])[] }
  | { readonly kind: "fields"; readonly fields: readonly (readonly [string, string])[] }
  | { readonly kind: "matches"; readonly files: readonly FileMatches[] }
  | { readonly kind: "paths"; readonly paths: readonly string[] }
  | { readonly kind: "links"; readonly items: readonly WebSearchResultItem[] }
  | { readonly kind: "checklist"; readonly items: readonly { readonly text: string; readonly state: "done" | "active" | "failed" | "open" }[] }
  | { readonly kind: "image"; readonly source: string }
  | { readonly kind: "preview"; readonly path: string }
  | { readonly kind: "note"; readonly text: string }

export interface Section {
  /** The same each time the step is read, so that only what changed is drawn again. */
  readonly id: string
  readonly role: "input" | "output" | "error"
  readonly title: string
  readonly meta?: string
  readonly body: Body
  /** The same as text, where `body` is a preview of it. */
  readonly source?: Body
  readonly copy?: string
  /** A file, with its line, or an address. */
  readonly open?: string
  readonly live?: boolean
  readonly additions?: number
  readonly deletions?: number
}

/** Lines of a section that are drawn; more would slow the terminal down. */
export const MAX_LINES = 3000
const MAX_FILES = 60
/** A longer value of an input gets a section of its own. */
const LONG_VALUE = 200

const lineCount = (text: string): number => (text ? text.split("\n").length : 0)
const plural = (n: number, one: string, many = `${one}s`): string => `${n.toLocaleString("en")} ${n === 1 ? one : many}`

/** The end of a log is what matters, the start of anything else. */
function clip(text: string, end: boolean): { readonly text: string; readonly note?: string } {
  const lines = text.split("\n")
  if (lines.length <= MAX_LINES) return { text }
  const kept = end ? lines.slice(-MAX_LINES) : lines.slice(0, MAX_LINES)
  return { text: kept.join("\n"), note: `${end ? "last" : "first"} ${MAX_LINES.toLocaleString("en")} of ${plural(lines.length, "line")}` }
}

const hasColors = (raw: string): boolean => /\x1b\[[0-9;]*m/.test(raw)

// ── Changes ─────────────────────────────────────────────────────────

export interface FileChange {
  readonly path: string
  readonly patch: string
  readonly additions: number
  readonly deletions: number
}

/** A patch the terminal's diff view accepts: whole headers, and hunks with the right counts. */
function toPatch(path: string, body: readonly string[]): FileChange {
  const name = path.replace(/^\/+/, "") || "file"
  const out = [`--- a/${name}`, `+++ b/${name}`]
  let additions = 0
  let deletions = 0
  let hunk: string[] = []
  let [oldStart, newStart] = [1, 1]
  const close = (): void => {
    const added = hunk.filter((line) => line.startsWith("+")).length
    const removed = hunk.filter((line) => line.startsWith("-")).length
    const same = hunk.filter((line) => line.startsWith(" ")).length
    if (added + removed + same > 0) out.push(`@@ -${oldStart},${removed + same} +${newStart},${added + same} @@`, ...hunk)
    additions += added
    deletions += removed
    oldStart += removed + same
    newStart += added + same
    hunk = []
  }
  for (const line of body) {
    if (line.startsWith("@@")) {
      close()
      const at = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (at) [oldStart, newStart] = [Number(at[1]), Number(at[2])]
    } else hunk.push(/^[-+ \\]/.test(line) ? line : ` ${line}`)
  }
  close()
  return { path, patch: out.join("\n"), additions, deletions }
}

/**
 * The files of a diff, and the text around them, such as the message `git show` starts with. In what Git
 * prints, a line that can't belong to a change ends it; elsewhere it is a line without its leading space.
 */
export function splitDiff(text: string, path = ""): { readonly text: string; readonly files: readonly FileChange[] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const around: string[] = []
  const files: { path: string; body: string[] }[] = []
  let file = undefined as { path: string; body: string[] } | undefined
  let git = false
  let header = false
  const start = (name: string) => {
    const next = { path: name.trim(), body: [] as string[] }
    files.push(next)
    return next
  }
  for (const [i, line] of lines.entries()) {
    const named = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/.exec(line)
    const isGit = /^diff --(?:git a\/.+ b\/(.+)|(?:cc|combined) (.+))$/.exec(line)
    const isPlain = !header && line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ") && lines[i + 2]?.startsWith("@@")
    if (named || isGit || isPlain) {
      const plain = /^(?:b\/)?([^\t]+)/.exec(lines[i + 1]?.slice(4) ?? "")?.[1] ?? ""
      git = !named
      header = !named
      file = start(named?.[1] ?? isGit?.[1] ?? isGit?.[2] ?? (plain === "/dev/null" ? line.slice(4).replace(/^a\//, "") : plain))
    } else if (/^\*\*\* (?:Begin Patch|End Patch|Move to:|End of File)/.test(line) || (/^(?:Index: |={20,}$)/.test(line) && !git)) {
      if (line === "*** End Patch") file = undefined
    } else if (header && !line.startsWith("@@")) {
      // Of a file without changes to its text, such as a picture, only this is left
      if (/^(?:Binary files|rename |new file|deleted file)/.test(line)) around.push(`${file?.path}: ${line}`)
    } else if (file && (!git || /^(?:[-+ \\]|@@)/.test(line))) {
      header = false
      file.body.push(line)
    } else if (file && git && !line && !/^(?:commit |diff )/.test(lines[i + 1] ?? "")) {
      // An empty line at the end of the output, or one whose space got lost
      if (i < lines.length - 1) file.body.push("")
    } else if (!file && path && (/^(?:@@|[-+])/.test(line) || files.length)) {
      file = start(path)
      file.body.push(line)
    } else {
      file = undefined
      around.push(line)
    }
  }
  return {
    text: around.join("\n").trim(),
    // The line break at its end isn't a line
    files: files.map(({ path: name, body }) => toPatch(name, body[body.length - 1] === "" ? body.slice(0, -1) : body)).filter(({ additions, deletions }) => additions + deletions > 0),
  }
}

const isDiff = (text: string): boolean => /^diff --git a\//m.test(text) || /^--- .+\n\+\+\+ .+\n@@ /m.test(text)

function changeSections(files: readonly FileChange[], role: Section["role"], title: string): Section[] {
  return files.slice(0, MAX_FILES).map((file, i) => ({
    id: `${title}:${i}`,
    role,
    title: files.length > 1 && file.path ? homePrefix(file.path) : title,
    body: { kind: "diff", patch: file.patch, path: file.path },
    copy: file.patch,
    additions: file.additions,
    deletions: file.deletions,
    ...(file.path && { open: file.path }),
  }))
}

// ── Text of any kind ────────────────────────────────────────────────

const LANGUAGE_OF_KEY: Readonly<Record<string, string>> = {
  html: "html", css: "css", code: "javascript", script: "javascript", javascript: "javascript", command: "bash", cmd: "bash", json: "json", yaml: "yaml", python: "python",
}
const looksLikeHtml = (text: string): boolean => /^\s*<(?:!doctype|html|head|body|div|section|svg|style|main)\b/i.test(text)
const looksLikeMarkdown = (text: string): boolean => text.includes("\n") && /^(?:#{1,4} \S|\*\*\S|```|\|.+\|$)/m.test(text)

const jsonBody = (value: unknown): Body => ({ kind: "code", text: JSON.stringify(value, null, 2), language: "json" })

/** How to show a text nothing is known about. */
function textBody(raw: string): Body {
  if (hasColors(raw)) return { kind: "terminal", raw }
  const text = stripAnsi(normalizeTerminalText(raw))
  const parsed = /^\s*[[{]/.test(text) ? tryParseJson(text.trim()) : undefined
  if (parsed !== undefined && typeof parsed === "object") return jsonBody(parsed)
  if (looksLikeHtml(text)) return { kind: "code", text, language: "html" }
  if (looksLikeMarkdown(text)) return { kind: "markdown", text }
  return { kind: "log", text }
}

function outputSections(raw: string, title = "Output", live = false): Section[] {
  const { text, note } = clip(raw.replace(/\s+$/, ""), true)
  if (!text) return [{ id: title, role: "output", title, live, body: { kind: "note", text: live ? "Running…" : "No output" } }]
  if (!live && isDiff(stripAnsi(text))) {
    const diff = splitDiff(stripAnsi(normalizeTerminalText(text)))
    const before: Section[] = diff.text ? [{ id: title, role: "output", title, body: { kind: "log", text: diff.text }, copy: diff.text }] : []
    if (diff.files.length) return [...before, ...changeSections(diff.files, "output", "Changes")]
  }
  const body: Body = live && !hasColors(text) ? { kind: "log", text: normalizeTerminalText(text) } : textBody(text)
  return [{ id: title, role: "output", title, live, meta: note ?? plural(lineCount(text), "line"), body, copy: stripAnsi(raw), ...(body.kind === "markdown" && { source: { kind: "code", text: body.text, language: "markdown" } }) }]
}

/** The one file a command only prints, so that its output can be coloured as that file. */
export function printedFile(command: string): { readonly path: string; readonly numbered: boolean } | undefined {
  const text = command.trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&|]+)\s*(?:&&|;)\s*/, "").replace(/\s+2>(?:&1|\/dev\/null)$/, "")
  if (/[|;&<>`\n]|\$\(/.test(text.replace(/'[^']*'|"[^"]*"/g, ""))) return undefined
  const words = text.match(/"[^"]*"|'[^']*'|\S+/g)?.map((word) => word.replace(/^(["'])(.*)\1$/, "$2")) ?? []
  const [name, ...rest] = words
  if (!name || !["cat", "head", "tail", "sed", "bat", "nl"].includes(name)) return undefined
  if (name === "sed" && !(rest[0] === "-n" && /^\d+(?:,(?:\d+|\$))?p$/.test(rest[1] ?? ""))) return undefined
  const files = rest.slice(name === "sed" ? 2 : 0).filter((word, i, all) => !word.startsWith("-") && !(/^-[nc]$/.test(all[i - 1] ?? "") && /^\d+$/.test(word)))
  return files.length === 1 ? { path: files[0], numbered: name === "nl" || (name === "cat" && rest.includes("-n")) } : undefined
}

// ── Inputs ──────────────────────────────────────────────────────────

const shown = (value: unknown): string =>
  typeof value === "string" ? value : value === null || value === undefined ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value)

/** Short values as a list; each long text, and whatever has parts, in a section of its own. */
function inputSections(input: Readonly<Record<string, unknown>>, title = "Input"): Section[] {
  const fields: [string, string][] = []
  const own: Section[] = []
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === "") continue
    const text = shown(value)
    if (text.length <= LONG_VALUE && !text.includes("\n")) {
      fields.push([key, text])
      continue
    }
    const whole = typeof value === "string" ? value : JSON.stringify(value, null, 2)
    const { text: part, note } = clip(whole, false)
    const language = typeof value === "string" ? LANGUAGE_OF_KEY[key.toLowerCase()] : "json"
    const body: Body = language ? { kind: "code", text: part, language } : textBody(part)
    own.push({ id: `in:${key}`, role: "input", title: key, meta: note ?? plural(lineCount(whole), "line"), body, copy: whole })
  }
  const list: Section[] = fields.length
    ? [{ id: "in", role: "input", title, body: { kind: "fields", fields }, copy: fields.length === 1 ? fields[0][1] : fields.map(([key, value]) => `${key}: ${value}`).join("\n") }]
    : []
  return [...list, ...own]
}

function fileSection(path: string, text: string, title: string, firstLine: number, meta: string | undefined): Section {
  const { ext, previewKind } = classifyFilePath(path)
  const open = path && (firstLine > 1 ? `${path}:${firstLine}` : path)
  const section = { id: "file", role: "output" as const, title, ...(open && { open }) }
  if (path && isRasterImageFile(path)) return { ...section, body: { kind: "image", source: path } }
  const visual = path !== "" && isProxyPreviewableFile(path)
  if (!text) return { ...section, body: visual ? { kind: "preview", path } : { kind: "note", text: "Empty, or not a text file" } }
  const clipped = clip(text, false)
  const source: Body = { kind: "code", text: clipped.text, path, firstLine }
  const about = { ...section, meta: clipped.note ?? meta ?? plural(lineCount(text.replace(/\n$/, "")), "line"), copy: text }
  if (visual) return { ...about, body: { kind: "preview", path }, source }
  if (previewKind === "markdown") return { ...about, body: { kind: "markdown", text: clipped.text }, source }
  if (previewKind === "csv") {
    const { headers, rows } = parseDelimited(clipped.text, ext === "tsv" ? "\t" : ",")
    return { ...about, meta: plural(rows.length, "row"), body: { kind: "table", headers, rows: rows.slice(0, 500) }, source }
  }
  if (previewKind === "log") return { ...about, body: hasColors(text) ? { kind: "terminal", raw: clipped.text } : { kind: "log", text: clipped.text } }
  return { ...about, body: source }
}

// ── Each tool ───────────────────────────────────────────────────────

function shellSections(rec: ToolRecord): Section[] {
  const command = strVal(rec.input, "CommandLine", "command", "cmd") || rec.rawInput || ""
  const folder = strVal(rec.input, "workdir", "Cwd", "cwd")
  const out = extractShellOutput(rec)
  const live = out.streaming || rec.status === "running" || rec.status === "streaming"
  const input: Section = {
    id: "command",
    role: "input",
    title: "Command",
    ...(folder && { meta: homePrefix(folder) }),
    body: { kind: "code", text: command || "…", language: "bash" },
    copy: command,
  }
  const file = !live && !out.exitCode ? printedFile(command) : undefined
  const { previewKind, language } = classifyFilePath(file?.path ?? "")
  if (file && out.text.trim() && !hasColors(out.text) && (language || previewKind === "markdown")) {
    const { text, note } = clip(out.text.replace(/\s+$/, ""), false)
    const body: Body = file.numbered ? { kind: "log", text } : { kind: "code", text, path: file.path }
    return [input, { id: "Output", role: "output", title: "Output", meta: note ?? plural(lineCount(text), "line"), body, copy: out.text }]
  }
  return [input, ...outputSections(out.text, "Output", live)]
}

function editSections(rec: ToolRecord): Section[] {
  const diff = extractEditDiff(rec)
  const path = diff.filePath || filePathFromInput(rec.input) || ""
  const { files } = splitDiff(diff.lines.join("\n"), path)
  const said = unwrapJsonString(rec.textOutput || "").trim()
  const parsed = tryParseJson(said)
  const status = parsed !== undefined && parseAcpStatusEnvelope(parsed)
  const input: Section[] = path ? [{ id: "in", role: "input", title: "File", body: { kind: "paths", paths: [path] }, copy: path, open: path }] : []
  const changes: Section[] = files.length ? changeSections(files, "output", "Changes") : [{ id: "Changes", role: "output", title: "Changes", body: { kind: "note", text: rec.status === "completed" ? "No changes were reported" : "Waiting for the changes…" } }]
  // One line only says that it worked
  return [...(files.length > 1 ? [] : input), ...changes, ...(!status && said.includes("\n") ? outputSections(said) : [])]
}

function fileSections(rec: ToolRecord, writes: boolean): Section[] {
  if (writes) {
    const path = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const text = strVal(rec.input, "Content", "content", "CodeContent")
    return [{ id: "in", role: "input", title: "File", body: { kind: "paths", paths: [path] }, copy: path, open: path }, fileSection(path, text, "Written", 1, undefined)]
  }
  const read = extractReadContent(rec)
  const { filePath: path, startLine, endLine, totalLines } = read
  const range = read.isPartial && endLine ? `lines ${startLine}–${endLine}${totalLines ? ` of ${totalLines.toLocaleString("en")}` : ""}` : undefined
  const preview: Section = rec.status === "running" || rec.status === "streaming" ? { id: "file", role: "output", title: "Preview", body: { kind: "note", text: "Reading…" } } : fileSection(path, read.text.replace(/\n$/, ""), "Preview", startLine, range)
  return [{ id: "in", role: "input", title: "File", ...(range && { meta: range }), body: { kind: "paths", paths: [path] }, copy: path, open: startLine > 1 ? `${path}:${startLine}` : path }, preview]
}

function searchSections(rec: ToolRecord): Section[] {
  const input = inputSections(rec.input, "Search")
  const { entries, totalCount, statusMessage, note } = parseSearchToolOutput(rec)
  const about = { id: "results", role: "output" as const, title: "Results" }
  if (!entries.length) return [...input, { ...about, body: { kind: "note", text: statusMessage || (rec.status === "running" ? "Searching…" : "No matches") } }]
  const meta = [plural(totalCount ?? entries.length, "result"), note].filter(Boolean).join(" · ")
  const copy = unwrapJsonString(rec.textOutput)
  if (entries.every((entry) => entry.filePath && !entry.snippet && entry.line === undefined)) {
    return [...input, { ...about, meta, body: { kind: "paths", paths: entries.map((entry) => entry.filePath ?? "") }, copy }]
  }
  if (!entries.some((entry) => entry.filePath)) return [...input, { ...about, meta, body: { kind: "log", text: entries.map((entry) => entry.text ?? "").join("\n") }, copy }]
  const files = new Map<string, FileMatches["lines"][number][]>()
  for (const { filePath = "", line, snippet, text } of entries) {
    const lines = files.get(filePath) ?? []
    files.set(filePath, lines)
    if (snippet !== undefined || !filePath) lines.push({ number: line, text: snippet ?? text ?? "" })
  }
  return [...input, { ...about, meta, body: { kind: "matches", files: [...files].slice(0, MAX_FILES).map(([path, lines]) => ({ path, lines })) }, copy }]
}

function webSections(rec: ToolRecord): Section[] {
  const input = inputSections(rec.input)
  const url = strVal(rec.input, "url", "Url")
  const opened = url && isSafeUrl(url) ? input.map((section) => (section.id === "in" ? { ...section, open: url } : section)) : input
  const web = parseWebToolOutput(rec)
  if (web.kind === "results") {
    const summary: Section[] = web.summary ? [{ id: "summary", role: "output", title: "Summary", body: { kind: "markdown", text: web.summary }, copy: web.summary }] : []
    return [...opened, ...summary, { id: "results", role: "output", title: "Results", meta: plural(web.items.length, "page"), body: { kind: "links", items: web.items }, copy: web.items.map(({ title, url: at }) => `- ${title} (${at})`).join("\n") }]
  }
  if (web.kind === "json") return [...opened, { id: "Output", role: "output", title: "Output", meta: web.summary, body: { kind: "code", text: clip(web.formatted, false).text, language: "json" }, copy: web.formatted }]
  if (web.kind === "markdown") {
    const { text, note } = clip(web.text, false)
    return [...opened, { id: "Output", role: "output", title: "Page", ...(note && { meta: note }), body: { kind: "markdown", text }, source: { kind: "code", text, language: "markdown" }, copy: web.text }]
  }
  return [...opened, { id: "Output", role: "output", title: "Output", body: { kind: "note", text: rec.status === "running" ? "Loading…" : web.kind === "status" ? "Done; the results went to the model" : "No output" } }]
}

const PYTHON_RUNS = new Set(["code_interpreter", "code_interpreter_call", "code_execution", "run_workflow", "acp_run_workflow"])

function codeSections(rec: ToolRecord): Section[] {
  const code = strVal(codeRunInput(rec) ?? rec.input, "code", "script", "Script")
  const calls = scriptCalls(rec)
  const script: Section = {
    id: "script",
    role: "input",
    title: "Script",
    meta: plural(lineCount(code), "line"),
    body: { kind: "code", text: clip(code, false).text || "…", language: PYTHON_RUNS.has(normalizedToolName(rec.name)) ? "python" : "javascript" },
    copy: code,
  }
  const total = calls.reduce((sum, call) => sum + call.count, 0)
  const made: Section[] = total
    ? [{ id: "calls", role: "input", title: "Tools it used", meta: plural(total, "call"), body: { kind: "log", text: calls.map(({ namespace, name, count, summary }) => `${namespace ? `${namespace}.` : ""}${name}${count > 1 ? ` ×${count}` : ""}${summary ? `  ${summary}` : ""}`).join("\n") } }]
    : []
  return [script, ...made, ...outputSections(settled(rec), "Output", rec.status === "running")]
}

/** The output, without a note that only says how the call went. */
function settled(rec: ToolRecord): string {
  const raw = unwrapJsonString(rec.textOutput || "")
  const parsed = tryParseJson(raw.trim())
  return parsed !== undefined && parseAcpStatusEnvelope(parsed) ? "" : raw
}

function stepSections(rec: ToolRecord): Section[] {
  const raw = [rec.input.steps, rec.input.todos, rec.input.plan].find(Array.isArray) ?? []
  const items = (raw as unknown[]).map((item) => {
    const step = (item && typeof item === "object" ? item : {}) as Record<string, unknown>
    const status = String(step.status ?? "").toLowerCase()
    const state = /^(?:completed|done)$/.test(status) ? "done" : /^(?:in_progress|active)$/.test(status) ? "active" : /^(?:error|failed)$/.test(status) ? "failed" : "open"
    return { text: String(step.title ?? step.step ?? step.content ?? step.label ?? ""), state } as const
  })
  return [{ id: "steps", role: "input", title: "Steps", meta: `${items.filter(({ state }) => state === "done").length} of ${items.length} done`, body: { kind: "checklist", items } }]
}

function otherSections(rec: ToolRecord): Section[] {
  const input = inputSections(mcpCallOf(rec)?.args ?? rec.input)
  if (normalizedToolName(rec.name) === "skill") {
    const said = unwrapJsonString(rec.textOutput || "").trim()
    const text = (/^<skill_content\b[^>]*>\n?([\s\S]*?)(?:\n?<\/skill_content>)?\s*$/i.exec(said)?.[1] ?? said).trim()
    if (text) return [...input, { id: "Output", role: "output", title: "Skill", meta: plural(lineCount(text), "line"), body: { kind: "markdown", text: clip(text, false).text }, source: { kind: "code", text: clip(text, false).text, language: "markdown" }, copy: text }]
  }
  if (rec.metadata.fromExecute) return [...input, { id: "Output", role: "output", title: "Output", body: { kind: "note", text: "Ran inside a script; only the script's own result is kept" } }]
  return [...input, ...outputSections(settled(rec), "Output", rec.status === "running" || rec.status === "streaming")]
}

function bodySections(rec: ToolRecord): Section[] {
  switch (classifyTool(rec).category) {
    case "shell": return shellSections(rec)
    case "edit": return editSections(rec)
    case "read": return fileSections(rec, false)
    case "write": return fileSections(rec, true)
    case "search": return searchSections(rec)
    case "web": return webSections(rec)
    case "code": return codeSections(rec)
    case "steps": return stepSections(rec)
    case "mcp":
    case "generic": return otherSections(rec)
  }
}

export function sectionsOf(rec: ToolRecord): Section[] {
  const sections = bodySections(rec)
  const files = rec.files.flatMap(({ uri, name, mime }, i): Section[] => {
    const path = uri.startsWith("file://") ? decodeURIComponent(uri.slice(7)) : uri
    const about = { id: `attached:${i}`, role: "output" as const, title: name || "File", ...(!uri.startsWith("data:") && { open: path }) }
    if (mime?.startsWith("image/") || isRasterImageFile(path)) return sections.some(({ body }) => body.kind === "image") ? [] : [{ ...about, body: { kind: "image", source: uri } }]
    return [{ ...about, body: path.startsWith("/") && isProxyPreviewableFile(path) ? { kind: "preview", path } : { kind: "paths", paths: [path] } }]
  })
  const error = stripAnsi(rec.errorMessage ?? "").trim()
  // Often the output says the same
  const told = error && sections.some(({ copy, role }) => role === "output" && copy?.includes(error))
  const failed: Section[] = error && !told ? [{ id: "error", role: "error", title: "Error", body: { kind: "log", text: error }, copy: error }] : []
  const empty = (section: Section): boolean => failed.length > 0 && section.role === "output" && section.body.kind === "note"
  const inputs = sections.filter(({ role }) => role === "input")
  return [...inputs, ...failed, ...sections.filter((section) => section.role !== "input" && !empty(section)), ...files]
}

/** All there is of a call, as JSON. */
export const rawOf = (rec: ToolRecord): string =>
  JSON.stringify({ id: rec.id, name: rec.name, status: rec.status, input: rec.input, metadata: rec.metadata, error: rec.errorMessage, output: rec.textOutput }, null, 2)

// ── Colours in plain output ─────────────────────────────────────────

export type Tone = "plain" | "faint" | "path" | "link" | "good" | "bad" | "warn" | "number"
const TOKEN = new RegExp(
  [
    /(?<link>https?:\/\/[^\s"'<>)\]]+)/,
    /(?<time>\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?Z?|\b\d\d:\d\d:\d\d(?:[.,]\d+)?)/,
    /(?<none>\b0 (?:errors?|failed|failures?|warnings?)\b)/i,
    /(?<path>(?:~|\.{1,2})?\/[\w.@+-][\w.@+/-]*(?::\d+){0,2}|\b[\w@+-][\w.@+-]*(?:\/[\w.@+-]+)*\.[a-z]\w{0,4}(?::\d+){1,2}|\b[\w@.+-]+(?:\/[\w.@+-]+)+\.[a-z]\w{0,4}\b)/,
    /(?<bad>[✗✘✕✖]|\b(?:errors?|fail(?:ed|ure|ures|s)?|fatal|panic(?:ked)?|exception|denied|not found)\b)/i,
    /(?<warn>⚠|\bwarn(?:ing|ings)?\b)/i,
    /(?<good>[✓✔]|\b(?:ok|pass(?:ed|es)?|success(?:ful|fully)?|succeeded|finished|done)\b)/i,
    /(?<number>(?<![\w.-])\d[\d,]*(?:\.\d+)?(?:%|[kKMG]i?B|ms|s)?(?![\w-]))/,
  ]
    .map((part) => part.source)
    .join("|"),
  "gi",
)
const TONES: Readonly<Record<string, Tone>> = { link: "link", time: "faint", none: "faint", path: "path", bad: "bad", warn: "warn", good: "good", number: "number" }

/** A line of output in pieces, each with what it is. */
export function colorLine(line: string): { readonly text: string; readonly tone: Tone }[] {
  const pieces: { text: string; tone: Tone }[] = []
  let at = 0
  for (const match of line.matchAll(TOKEN)) {
    const name = Object.entries(match.groups ?? {}).find(([, value]) => value !== undefined)?.[0]
    if (match.index > at) pieces.push({ text: line.slice(at, match.index), tone: "plain" })
    pieces.push({ text: match[0], tone: TONES[name ?? ""] ?? "plain" })
    at = match.index + match[0].length
  }
  if (at < line.length || !pieces.length) pieces.push({ text: line.slice(at), tone: "plain" })
  return pieces
}
