import { createSignal } from "solid-js"

export type ToolStatus = "streaming" | "running" | "completed" | "error"

export interface ToolFileItem {
  readonly uri: string
  readonly mime?: string
  readonly name?: string
}

export interface ToolRecord {
  readonly id: string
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
  readonly text: string
  readonly status: "streaming" | "completed"
  readonly createdAt?: number
  readonly completedAt?: number
}

const records = new Map<string, ToolRecord>()
const reasoningRecords = new Map<string, ReasoningRecord>()
// From OpenCode's "shell finished" messages, which name the command and its shell.
const shellIdsByCommand = new Map<string, string>()
const [storeVersion, setStoreVersion] = createSignal(0)

// Authenticated file-read support (works in both Web via captured API auth & Desktop via server client)
type LocalFileReader = (absPath: string) => Promise<Uint8Array | undefined>
let desktopFileReader: LocalFileReader | undefined
let capturedApiOrigin = ""
let capturedAuthHeader = ""
let capturedWorkspaceDir = ""
let nativeFetch: typeof window.fetch | undefined
const fileBytesCache = new Map<string, Promise<Uint8Array | undefined>>()

export function setWorkspaceDirectory(dir: string | undefined): void {
  const clean = dir?.trim()
  if (clean && clean.startsWith("/")) {
    capturedWorkspaceDir = clean
  }
}

export function getWorkspaceDirectory(): string | undefined {
  if (capturedWorkspaceDir) return capturedWorkspaceDir
  // Fallback: infer from any tool record input path if available
  for (const rec of records.values()) {
    const p = rec.input.Path ?? rec.input.filePath ?? rec.input.path ?? rec.input.file_path
    if (typeof p === "string" && p.startsWith("/")) {
      const idx = p.lastIndexOf("/")
      if (idx > 0) return p.slice(0, idx)
    }
  }
  return undefined
}

export function getCapturedAuthHeader(): string {
  return capturedAuthHeader
}

function bump(): void {
  setStoreVersion((v) => v + 1)
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function extractContent(rawContent: unknown): { text: string; files: ToolFileItem[] } {
  if (!Array.isArray(rawContent)) {
    if (typeof rawContent === "string") return { text: rawContent, files: [] }
    return { text: "", files: [] }
  }
  const texts: string[] = []
  const files: ToolFileItem[] = []
  for (const item of rawContent) {
    if (!item || typeof item !== "object") continue
    const obj = item as Record<string, unknown>
    if (obj.type === "text" && typeof obj.text === "string") {
      texts.push(obj.text)
    } else if (obj.type === "file" && typeof obj.uri === "string") {
      files.push({
        uri: obj.uri,
        mime: typeof obj.mime === "string" ? obj.mime : undefined,
        name: typeof obj.name === "string" ? obj.name : undefined,
      })
    }
  }
  return { text: texts.join("\n"), files }
}

function upsertFromMessagePart(part: Record<string, unknown>): boolean {
  if (part.type !== "tool") return false
  const id = typeof part.id === "string" ? part.id : ""
  if (!id) return false
  const name = typeof part.name === "string" ? part.name : records.get(id)?.name ?? "tool"
  const state = asObj(part.state)
  const rawStatus = typeof state.status === "string" ? state.status : "running"
  const status: ToolStatus =
    rawStatus === "streaming" || rawStatus === "running" || rawStatus === "completed" || rawStatus === "error"
      ? rawStatus
      : "completed"

  const prev = records.get(id)
  const rawInput = typeof state.input === "string" ? state.input : prev?.rawInput
  let input: Record<string, unknown> = prev?.input ?? {}
  if (state.input && typeof state.input === "object" && !Array.isArray(state.input)) {
    input = state.input as Record<string, unknown>
  } else if (typeof state.input === "string") {
    try {
      const parsed = JSON.parse(state.input)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        input = parsed as Record<string, unknown>
      }
    } catch {
      // Partial streaming JSON
    }
  }

  const content = extractContent(state.content)
  const metadata = { ...(prev?.metadata ?? {}), ...asObj(state.metadata) }
  const errObj = asObj(state.error)
  const errorMessage =
    typeof errObj.message === "string"
      ? errObj.message
      : typeof state.error === "string"
        ? state.error
        : prev?.errorMessage

  const time = asObj(part.time)
  records.set(id, {
    id,
    name,
    status,
    input,
    rawInput,
    textOutput: content.text || prev?.textOutput || "",
    files: content.files.length > 0 ? content.files : prev?.files ?? [],
    metadata,
    errorMessage,
    createdAt: typeof time.created === "number" ? time.created : prev?.createdAt,
    startedAt: typeof time.ran === "number" ? time.ran : prev?.startedAt,
    completedAt: typeof time.completed === "number" ? time.completed : prev?.completedAt,
    executed: typeof part.executed === "boolean" ? part.executed : prev?.executed,
  })
  return true
}

export function ingestMessages(messages: unknown): void {
  const list = Array.isArray(messages)
    ? messages
    : Array.isArray((messages as { data?: unknown })?.data)
      ? (messages as { data: unknown[] }).data
      : []
  let changed = false
  for (const msg of list) {
    if (!msg || typeof msg !== "object") continue
    const obj = msg as Record<string, unknown>
    const msgId = typeof obj.id === "string" ? obj.id : ""
    const meta = asObj(obj.metadata)
    if (meta.source === "shell" && typeof meta.shellID === "string" && typeof obj.description === "string") {
      shellIdsByCommand.set(obj.description.trim(), meta.shellID)
      changed = true
    }
    const content = Array.isArray(obj.content) ? obj.content : Array.isArray(obj.parts) ? obj.parts : []
    let reasoningOrdinal = 0
    for (const part of content) {
      if (!part || typeof part !== "object") continue
      const p = part as Record<string, unknown>
      if (p.type === "tool") {
        if (upsertFromMessagePart(p)) changed = true
      } else if (p.type === "reasoning" && msgId) {
        const rid = `${msgId}:reasoning:${reasoningOrdinal++}`
        const text = typeof p.text === "string" ? p.text : ""
        const time = asObj(p.time)
        const prev = reasoningRecords.get(rid)
        const completedAt = typeof time.completed === "number" ? time.completed : prev?.completedAt
        reasoningRecords.set(rid, {
          id: rid,
          text: text || prev?.text || "",
          status: completedAt ? "completed" : prev?.status ?? "completed",
          createdAt: typeof time.created === "number" ? time.created : prev?.createdAt,
          completedAt,
        })
        changed = true
      }
    }
  }
  if (changed) bump()
}

export function ingestEvent(raw: unknown): void {
  if (!raw || typeof raw !== "object") return
  const evt = raw as Record<string, unknown>
  const inner = evt.details && typeof evt.details === "object" ? (evt.details as Record<string, unknown>) : evt
  const type = typeof inner.type === "string" ? inner.type : ""
  const data = asObj(inner.data)
  const now = typeof inner.created === "number" ? inner.created : Date.now()

  // Reasoning streaming lifecycle
  if (type.startsWith("session.reasoning.")) {
    const msgId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
    const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
    if (!msgId) return
    const rid = `${msgId}:reasoning:${ordinal}`
    const prev = reasoningRecords.get(rid)
    if (type === "session.reasoning.started") {
      reasoningRecords.set(rid, {
        id: rid,
        text: prev?.text ?? "",
        status: "streaming",
        createdAt: prev?.createdAt ?? now,
      })
      bump()
    } else if (type === "session.reasoning.delta") {
      const delta = typeof data.delta === "string" ? data.delta : ""
      reasoningRecords.set(rid, {
        id: rid,
        text: (prev?.text ?? "") + delta,
        status: "streaming",
        createdAt: prev?.createdAt ?? now,
      })
      bump()
    } else if (type === "session.reasoning.ended") {
      const text = typeof data.text === "string" ? data.text : prev?.text ?? ""
      reasoningRecords.set(rid, {
        id: rid,
        text,
        status: "completed",
        createdAt: prev?.createdAt ?? now,
        completedAt: now,
      })
      bump()
    }
    return
  }

  if (!type.startsWith("session.tool.")) return
  const id = typeof data.id === "string" ? data.id : ""
  if (!id) return
  const prev = records.get(id)

  if (type === "session.tool.input.started") {
    records.set(id, {
      id,
      name: typeof data.name === "string" ? data.name : prev?.name ?? "tool",
      status: "streaming",
      input: prev?.input ?? {},
      rawInput: prev?.rawInput ?? "",
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: prev?.metadata ?? {},
      createdAt: prev?.createdAt ?? now,
    })
    bump()
    return
  }

  if (type === "session.tool.input.delta") {
    const delta = typeof data.delta === "string" ? data.delta : ""
    const rawInput = (prev?.rawInput ?? "") + delta
    let input = prev?.input ?? {}
    try {
      const parsed = JSON.parse(rawInput)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        input = parsed as Record<string, unknown>
      }
    } catch {
      // Partial streaming JSON
    }
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: prev?.status ?? "streaming",
      input,
      rawInput,
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: prev?.metadata ?? {},
      createdAt: prev?.createdAt ?? now,
    })
    bump()
    return
  }

  if (type === "session.tool.input.ended") {
    const text = typeof data.text === "string" ? data.text : prev?.rawInput ?? ""
    let input = prev?.input ?? {}
    try {
      const parsed = JSON.parse(text)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        input = parsed as Record<string, unknown>
      }
    } catch {
      // Keep previous
    }
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: prev?.status ?? "running",
      input,
      rawInput: text,
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: prev?.metadata ?? {},
      createdAt: prev?.createdAt ?? now,
    })
    bump()
    return
  }

  if (type === "session.tool.called") {
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: "running",
      input: asObj(data.input),
      rawInput: prev?.rawInput,
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: prev?.metadata ?? {},
      createdAt: prev?.createdAt ?? now,
      startedAt: now,
      executed: typeof data.executed === "boolean" ? data.executed : prev?.executed,
    })
    bump()
    return
  }

  if (type === "session.tool.progress") {
    const meta = asObj(data.metadata)
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: "running",
      input: prev?.input ?? {},
      rawInput: prev?.rawInput,
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: { ...(prev?.metadata ?? {}), ...meta },
      createdAt: prev?.createdAt ?? now,
      startedAt: prev?.startedAt ?? now,
      executed: prev?.executed,
    })
    bump()
    return
  }

  if (type === "session.tool.durable") {
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: prev?.status ?? "running",
      input: prev?.input ?? {},
      rawInput: prev?.rawInput,
      textOutput: prev?.textOutput ?? "",
      files: prev?.files ?? [],
      metadata: { ...(prev?.metadata ?? {}), durable: data.data },
      createdAt: prev?.createdAt ?? now,
      startedAt: prev?.startedAt ?? now,
      executed: prev?.executed,
    })
    bump()
    return
  }

  if (type === "session.tool.success") {
    const content = extractContent(data.content)
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: "completed",
      input: prev?.input ?? {},
      rawInput: prev?.rawInput,
      textOutput: content.text || prev?.textOutput || "",
      files: content.files.length > 0 ? content.files : prev?.files ?? [],
      metadata: { ...(prev?.metadata ?? {}), ...asObj(data.metadata) },
      createdAt: prev?.createdAt ?? now,
      startedAt: prev?.startedAt,
      completedAt: now,
      executed: typeof data.executed === "boolean" ? data.executed : prev?.executed,
    })
    bump()
    return
  }

  if (type === "session.tool.failed") {
    const content = extractContent(data.content)
    const errObj = asObj(data.error)
    const errorMessage =
      typeof errObj.message === "string"
        ? errObj.message
        : typeof data.error === "string"
          ? data.error
          : "Tool execution failed"
    records.set(id, {
      id,
      name: prev?.name ?? "tool",
      status: "error",
      input: prev?.input ?? {},
      rawInput: prev?.rawInput,
      textOutput: content.text || prev?.textOutput || "",
      files: content.files.length > 0 ? content.files : prev?.files ?? [],
      metadata: { ...(prev?.metadata ?? {}), ...asObj(data.metadata) },
      errorMessage,
      createdAt: prev?.createdAt ?? now,
      startedAt: prev?.startedAt,
      completedAt: now,
      executed: typeof data.executed === "boolean" ? data.executed : prev?.executed,
    })
    bump()
  }
}

export function getToolRecord(id: string): ToolRecord | undefined {
  storeVersion()
  return peekToolRecord(id)
}

export function peekToolRecord(id: string): ToolRecord | undefined {
  return records.get(id) ?? scriptCallRecord(id)
}

const SCRIPT_CALL_ID = /^(.*):call:(\d+)$/

// Mirrors how OpenCode names a Code Mode script's calls when it lists them as separate timeline rows.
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

interface ScriptCallRow {
  readonly tool: string
  readonly input: Record<string, unknown>
  status: unknown
  count: number
}

// OpenCode merges consecutive identical calls into one row, so count rows the same way.
function scriptCallRows(parent: ToolRecord | undefined): ScriptCallRow[] {
  const calls = parent?.metadata.toolCalls
  if (!Array.isArray(calls)) return []
  const rows: ScriptCallRow[] = []
  let lastKey = ""
  for (const raw of calls) {
    const call = normalizeScriptCall(asObj(raw))
    if (!call) continue
    const status = asObj(raw).status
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
  return rows
}

/** Ids of the calls a Code Mode script made, one per row as OpenCode counts them (`<script id>:call:<n>`). */
export function scriptCallIds(parentId: string): string[] {
  storeVersion()
  return scriptCallRows(records.get(parentId)).map((_, index) => `${parentId}:call:${index}`)
}

/** One call inside an `execute` script, built from the script's `metadata.toolCalls`; no part of its own exists. */
function scriptCallRecord(id: string): ToolRecord | undefined {
  const match = SCRIPT_CALL_ID.exec(id)
  const parent = match ? records.get(match[1]) : undefined
  const row = parent ? scriptCallRows(parent)[Number(match![2])] : undefined
  if (!parent || !row) return undefined

  const status: ToolStatus = row.status === "running" || row.status === "error" ? row.status : "completed"
  return {
    id,
    name: row.tool,
    status,
    input: row.input,
    textOutput: "",
    files: [],
    metadata: { fromExecute: true, sourceCallID: parent.id, ...(row.count > 1 ? { repeatCount: row.count } : {}) },
  }
}

export function getReasoningRecord(id: string): ReasoningRecord | undefined {
  storeVersion()
  return reasoningRecords.get(id)
}

export function peekReasoningRecord(id: string): ReasoningRecord | undefined {
  return reasoningRecords.get(id)
}

export function toolStoreVersion(): number {
  return storeVersion()
}

export function registerDesktopFileReader(reader: LocalFileReader | undefined): void {
  desktopFileReader = reader
}

function splitDirBase(absPath: string): { dir: string; base: string } | undefined {
  const clean = absPath.trim()
  const idx = clean.lastIndexOf("/")
  if (idx <= 0 || idx === clean.length - 1) return undefined
  return { dir: clean.slice(0, idx), base: clean.slice(idx + 1) }
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  json: "application/json; charset=utf-8",
  csv: "text/csv; charset=utf-8",
}

export function guessMime(path: string): string {
  const ext = path.split(".").pop()?.toLowerCase() ?? ""
  return MIME_BY_EXT[ext] ?? "application/octet-stream"
}

export async function fetchLocalFileBytes(absPath: string): Promise<Uint8Array | undefined> {
  const key = absPath.trim()
  if (!key || !key.startsWith("/")) return undefined
  const cached = fileBytesCache.get(key)
  if (cached) return cached

  const p = (async (): Promise<Uint8Array | undefined> => {
    // 1. Desktop client file reader (preferred in Electron)
    if (desktopFileReader) {
      try {
        const bytes = await desktopFileReader(key)
        if (bytes && bytes.byteLength > 0) return bytes
      } catch {
        // Fall through to HTTP reader
      }
    }

    // 2. OpenCode authenticated /api/fs/read/{base}?location[directory]={dir}
    const split = splitDirBase(key)
    const fetcher = nativeFetch ?? (typeof window !== "undefined" ? window.fetch.bind(window) : undefined)
    if (!split || !fetcher) return undefined
    const origin = capturedApiOrigin || (typeof location !== "undefined" ? location.origin : "")
    if (!origin) return undefined

    const url = `${origin}/api/fs/read/${encodeURIComponent(split.base)}?location%5Bdirectory%5D=${encodeURIComponent(split.dir)}`
    const headers: Record<string, string> = {}
    if (capturedAuthHeader) headers.Authorization = capturedAuthHeader
    try {
      const res = await fetcher(url, { headers })
      if (!res.ok) return undefined
      const buf = await res.arrayBuffer()
      return buf.byteLength > 0 ? new Uint8Array(buf) : undefined
    } catch {
      return undefined
    }
  })()

  fileBytesCache.set(key, p)
  // Cap cache size to 60 entries so memory stays bounded
  if (fileBytesCache.size > 60) {
    const firstKey = fileBytesCache.keys().next().value
    if (firstKey) fileBytesCache.delete(firstKey)
  }
  const result = await p
  if (!result) fileBytesCache.delete(key)
  return result
}

/** The latest shell ID OpenCode reported for a tool call that ran `command`. */
export function findShellId(command: string): string | undefined {
  const wanted = command.trim()
  let found = shellIdsByCommand.get(wanted)
  for (const rec of records.values()) {
    const id = rec.metadata.shellID
    const cmd = rec.input.command ?? rec.input.CommandLine
    if (typeof id === "string" && typeof cmd === "string" && cmd.trim() === wanted) found = id
  }
  return found
}

export interface ShellOutputPage {
  readonly output: string
  readonly cursor: number
}

type ShellOutputReader = (id: string, directory: string | undefined, cursor: number) => Promise<ShellOutputPage | undefined>
let desktopShellReader: ShellOutputReader | undefined

export function registerDesktopShellReader(reader: ShellOutputReader | undefined): void {
  desktopShellReader = reader
}

/** Read a running shell's output from `cursor` (a byte offset), as OpenCode's own shell view does. */
export async function fetchShellOutput(id: string, cursor: number): Promise<ShellOutputPage | undefined> {
  const directory = capturedWorkspaceDir || undefined
  if (desktopShellReader) {
    try {
      const page = await desktopShellReader(id, directory, cursor)
      if (page) return page
    } catch {
      // Fall through to HTTP reader
    }
  }
  const fetcher = nativeFetch ?? (typeof window !== "undefined" ? window.fetch.bind(window) : undefined)
  const origin = capturedApiOrigin || (typeof location !== "undefined" ? location.origin : "")
  if (!fetcher || !origin) return undefined
  const params = new URLSearchParams({ cursor: String(cursor) })
  if (directory) params.set("location[directory]", directory)
  const headers: Record<string, string> = {}
  if (capturedAuthHeader) headers.Authorization = capturedAuthHeader
  try {
    const res = await fetcher(`${origin}/api/shell/${encodeURIComponent(id)}/output?${params}`, { headers })
    if (!res.ok) return undefined
    const data = asObj(asObj(await res.json()).data)
    return typeof data.output === "string" && typeof data.cursor === "number"
      ? { output: data.output, cursor: data.cursor }
      : undefined
  } catch {
    return undefined
  }
}

export async function fetchLocalFileBlobUrl(absPath: string): Promise<string | undefined> {
  const bytes = await fetchLocalFileBytes(absPath)
  if (!bytes) return undefined
  const copy = new ArrayBuffer(bytes.byteLength)
  new Uint8Array(copy).set(bytes)
  return URL.createObjectURL(new Blob([copy], { type: guessMime(absPath) }))
}

export async function fetchLocalFileText(absPath: string): Promise<string | undefined> {
  const bytes = await fetchLocalFileBytes(absPath)
  if (!bytes || bytes.byteLength > 1_500_000) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes)
  } catch {
    return undefined
  }
}

async function consumeSseStream(stream: ReadableStream<Uint8Array>): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const chunks = buf.split(/\r?\n\r?\n/)
      buf = chunks.pop() ?? ""
      for (const chunk of chunks) {
        const dataLines: string[] = []
        for (const line of chunk.split(/\r?\n/)) {
          if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
        if (!dataLines.length) continue
        const payload = dataLines.join("\n").trim()
        if (!payload || payload === "[DONE]") continue
        try {
          ingestEvent(JSON.parse(payload))
        } catch {
          // Ignore non-JSON SSE heartbeat/comments
        }
      }
    }
  } catch {
    // Stream closed or aborted
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // Ignore
    }
  }
}

function captureAuthFromFetchArgs(url: string, input: RequestInfo | URL, init?: RequestInit): void {
  if (!/\/api\//.test(url)) return
  try {
    const parsed = new URL(url, location.href)
    capturedApiOrigin = parsed.origin
    const dir =
      parsed.searchParams.get("location[directory]") ??
      parsed.searchParams.get("directory") ??
      parsed.searchParams.get("dir")
    if (dir && dir.startsWith("/")) {
      capturedWorkspaceDir = dir
    }
  } catch {
    // Ignore
  }
  const readHeader = (h: HeadersInit | undefined): string | null => {
    if (!h) return null
    if (h instanceof Headers) return h.get("authorization")
    if (Array.isArray(h)) {
      const pair = h.find(([k]) => k.toLowerCase() === "authorization")
      return pair ? pair[1] : null
    }
    for (const [k, v] of Object.entries(h)) {
      if (k.toLowerCase() === "authorization") return v
    }
    return null
  }
  const auth =
    readHeader(init?.headers) ?? (input instanceof Request ? input.headers.get("authorization") : null)
  if (auth) capturedAuthHeader = auth
}

let fetchTapInstalled = false

/**
 * Non-invasively tap OpenCode's own authenticated `fetch` responses for
 * `/api/session/.../message` and `/api/event` SSE streams, plus capture the
 * in-memory Authorization header for authenticated `/api/fs/read` file previews.
 */
export function installWebFetchTap(): void {
  if (fetchTapInstalled || typeof window === "undefined" || typeof window.fetch !== "function") return
  fetchTapInstalled = true
  const origFetch = window.fetch.bind(window)
  nativeFetch = origFetch

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    try {
      captureAuthFromFetchArgs(url, input, init)
    } catch {
      // Never block fetch
    }
    const res = await origFetch(input, init)
    try {
      if (res.ok) {
        const ct = (res.headers.get("content-type") ?? "").toLowerCase()
        if (/\/api\/session\/[^/]+\/message(?:\?|$)/.test(url) && ct.includes("application/json")) {
          void res
            .clone()
            .json()
            .then((json) => ingestMessages(json))
            .catch(() => {})
        } else if (/\/api\/session\/[^/]+(?:\?|$)/.test(url) && ct.includes("application/json")) {
          void res
            .clone()
            .json()
            .then((json: Record<string, unknown>) => {
              const dir =
                (typeof json?.directory === "string" && json.directory) ||
                (typeof (json?.location as Record<string, unknown> | undefined)?.directory === "string" &&
                  ((json.location as Record<string, unknown>).directory as string))
              if (dir) setWorkspaceDirectory(dir)
            })
            .catch(() => {})
        } else if (/\/api\/event(?:\?|$)/.test(url) && ct.includes("text/event-stream")) {
          const cloned = res.clone()
          if (cloned.body) {
            void consumeSseStream(cloned.body)
          }
        }
      }
    } catch {
      // Never interfere with OpenCode's own fetch calls
    }
    return res
  }
}
