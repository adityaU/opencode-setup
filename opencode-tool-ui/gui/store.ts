// Session tool & reasoning store: ingests both OpenCode V2 and V1 message payloads,
// live SSE events (`session.tool.*`, `session.reasoning.*`, `message.*`), live shell
// output streams (`/api/shell/:id/output`), and full file text (`/api/fs/read/...`).
// Optimized for O(1) per-message footer renders with per-message version tracking.

import { BoundedMap, capReasoning, capTool, toolWeight } from "./limits"
import {
  asObj,
  classifyTool,
  isGroupableCategory,
  type ReasoningRecord,
  type ToolFileItem,
  type ToolRecord,
  type ToolStatus,
} from "./classify"
import { parseToolCardsNdjson, splitToolCardText } from "./ndjson"

export type GroupMode = "context" | "all" | "none"

export interface MessageToolEntry {
  readonly kind: "tool"
  readonly id: string
}

export interface MessageReasoningEntry {
  readonly kind: "reasoning"
  readonly id: string
}

export type MessagePartRef = (MessageToolEntry | MessageReasoningEntry) & {
  readonly embedded?: true
  /** Visible reply text sits between this ref and the previous one in the same message. */
  readonly breakBefore?: true
}

/** Splits a message's refs into runs separated by visible reply text, matching the in-place cards. */
export function splitAtReplies(refs: readonly MessagePartRef[]): MessagePartRef[][] {
  const runs: MessagePartRef[][] = []
  for (const ref of refs) {
    const current = runs[runs.length - 1]
    if (!current || ref.breakBefore) runs.push([ref])
    else current.push(ref)
  }
  return runs
}

export type GroupMember =
  | { readonly kind: "tool"; readonly item: ToolRecord }
  | { readonly kind: "reasoning"; readonly items: readonly ReasoningRecord[] }

export type GroupedEntry =
  | { readonly kind: "group"; readonly members: readonly GroupMember[] }
  | { readonly kind: "tool"; readonly item: ToolRecord }
  | { readonly kind: "reasoning"; readonly items: readonly ReasoningRecord[] }

export interface SessionSnapshot {
  readonly byMessage: Map<string, MessagePartRef[]>
  readonly allParts: MessagePartRef[]
}

export interface EventIngestResult {
  readonly changed: boolean
  readonly messageId?: string
  readonly isDelta: boolean
  readonly needsRefetch: boolean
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

function parseInput(rawInput: unknown, prevInput: Record<string, unknown>): {
  input: Record<string, unknown>
  raw?: string
} {
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    return { input: rawInput as Record<string, unknown> }
  }
  if (typeof rawInput === "string") {
    try {
      const parsed = JSON.parse(rawInput)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { input: parsed as Record<string, unknown>, raw: rawInput }
      }
    } catch {
      // Partial streaming JSON
    }
    return { input: prevInput, raw: rawInput }
  }
  return { input: prevInput }
}

function normalizeStatus(raw: unknown): ToolStatus {
  const s = typeof raw === "string" ? raw.toLowerCase() : ""
  if (s === "streaming" || s === "running" || s === "completed" || s === "error") return s
  if (s === "pending") return "running"
  return "completed"
}

/** A live event's own fields, past the wrappers servers put around them. */
export function eventData(evt: ServerEvent): Record<string, unknown> {
  const raw = asObj(evt.data)
  const inner = raw.details && typeof raw.details === "object" ? asObj(raw.details) : raw
  return asObj(inner.data ?? raw.properties ?? raw)
}

export class ToolStore {
  // Bounded: a long session's tool outputs alone can pass Web's 64 MB plugin heap. A dropped record
  // comes back when its message is read again.
  readonly tools = new BoundedMap<string, ToolRecord>(1500, 6_000_000, capTool, toolWeight)
  readonly reasonings = new BoundedMap<string, ReasoningRecord>(1500, 2_000_000, capReasoning, (r) => r.text.length)
  readonly shellStreams = new Map<string, { text: string; cursor: number; active: boolean; messageId?: string }>()
  readonly fileTexts = new Map<string, { status: "loading" | "ready" | "error"; text: string }>()
  private readonly liveOrder = new Map<string, MessagePartRef[]>()
  private readonly msgVersions = new Map<string, number>()
  private readonly snapshotCache = new Map<string, { payload: unknown; liveRev: number; snap: SessionSnapshot }>()
  private liveOrderRev = 0

  /** Changes when live part order changes, so cached snapshots know to rebuild. */
  get liveRevision(): number {
    return this.liveOrderRev
  }
  private globalLiveVersion = 0
  private latestLiveMessageId = ""
  private readonly onChange: (messageId?: string) => void

  constructor(onChange: (messageId?: string) => void) {
    this.onChange = onChange
  }

  getLatestLiveMessageId(): string {
    return this.latestLiveMessageId
  }

  getLiveRefs(messageId: string): MessagePartRef[] | undefined {
    return this.liveOrder.get(messageId)
  }

  hasRunningParts(refs: readonly MessagePartRef[]): boolean {
    for (const ref of refs) {
      if (ref.kind === "tool") {
        const t = this.tools.get(ref.id)
        if (t && (t.status === "running" || t.status === "streaming")) return true
      } else {
        const r = this.reasonings.get(ref.id)
        if (r && r.status === "streaming") return true
      }
    }
    return false
  }

  getMessageVersion(messageId: string): number {
    return this.msgVersions.get(messageId) ?? 0
  }

  getGlobalLiveVersion(): number {
    return this.globalLiveVersion
  }

  private bumpMessage(messageId?: string): void {
    this.globalLiveVersion++
    if (messageId) {
      this.msgVersions.set(messageId, (this.msgVersions.get(messageId) ?? 0) + 1)
    }
  }

  private pushLiveRef(messageId: string, ref: MessagePartRef): void {
    if (!messageId) return
    this.latestLiveMessageId = messageId
    let list = this.liveOrder.get(messageId)
    if (!list) {
      list = []
      this.liveOrder.set(messageId, list)
    }
    if (!list.some((r) => r.kind === ref.kind && r.id === ref.id)) {
      list.push(ref)
      this.liveOrderRev++
    }
  }

  /**
   * Cached ingestion of `/api/session/:id/message` JSON (V2 `{ data: [...] }` or V1 `[...]`).
   * Runs O(N) once per payload reference instead of once per message footer slot.
   */
  ingestMessages(payload: unknown, sessionId = "_"): SessionSnapshot {
    const cached = this.snapshotCache.get(sessionId)
    if (cached && cached.payload === payload && cached.liveRev === this.liveOrderRev) {
      return cached.snap
    }

    const byMessage = new Map<string, MessagePartRef[]>()
    const allParts: MessagePartRef[] = []

    const list = Array.isArray(payload)
      ? payload
      : Array.isArray((payload as { data?: unknown } | null)?.data)
        ? ((payload as { data: unknown[] }).data)
        : []

    for (const rawMsg of list) {
      if (!rawMsg || typeof rawMsg !== "object") continue
      const msg = rawMsg as Record<string, unknown>
      const info = asObj(msg.info)
      const messageId =
        (typeof msg.id === "string" && msg.id) ||
        (typeof info.id === "string" && info.id) ||
        ""

      const parts = Array.isArray(msg.content)
        ? msg.content
        : Array.isArray(msg.parts)
          ? msg.parts
          : []

      const refs: MessagePartRef[] = []
      let reasoningIdx = 0
      let embeddedBlockIndex = 0
      let replySeen = false
      const pushRef = (ref: MessagePartRef) => {
        const marked: MessagePartRef = replySeen && refs.length > 0 ? { ...ref, breakBefore: true } : ref
        replySeen = false
        refs.push(marked)
        allParts.push(marked)
      }

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue
        const p = rawPart as Record<string, unknown>

        if (p.type === "tool") {
          const id =
            (typeof p.id === "string" && p.id) ||
            (typeof p.callID === "string" && p.callID) ||
            ""
          if (!id) continue
          const prev = this.tools.get(id)
          const name =
            (typeof p.name === "string" && p.name) ||
            (typeof p.tool === "string" && p.tool) ||
            prev?.name ||
            "tool"
          const state = asObj(p.state)
          const status = normalizeStatus(state.status)
          const parsedIn = parseInput(state.input, prev?.input ?? {})
          const content = state.content !== undefined
            ? extractContent(state.content)
            : extractContent(state.output)
          const metadata = { ...(prev?.metadata ?? {}), ...asObj(state.metadata) }
          const errObj = asObj(state.error)
          const errorMessage =
            typeof errObj.message === "string"
              ? errObj.message
              : typeof state.error === "string"
                ? state.error
                : prev?.errorMessage
          const time = asObj(p.time)
          const stateTime = asObj(state.time)
          const createdAt =
            typeof time.created === "number"
              ? time.created
              : typeof stateTime.start === "number"
                ? stateTime.start
                : prev?.createdAt
          const startedAt =
            typeof time.ran === "number"
              ? time.ran
              : typeof stateTime.start === "number"
                ? stateTime.start
                : prev?.startedAt
          const completedAt =
            typeof time.completed === "number"
              ? time.completed
              : typeof stateTime.end === "number"
                ? stateTime.end
                : prev?.completedAt

          this.tools.set(id, {
            id,
            messageId: messageId || prev?.messageId,
            name,
            status,
            input: parsedIn.input,
            rawInput: parsedIn.raw ?? prev?.rawInput,
            textOutput: content.text || prev?.textOutput || "",
            files: content.files.length > 0 ? content.files : prev?.files ?? [],
            metadata,
            errorMessage,
            createdAt,
            startedAt,
            completedAt,
            executed: typeof p.executed === "boolean" ? p.executed : prev?.executed,
          })

          pushRef({ kind: "tool", id })
        } else if (p.type === "reasoning" && messageId) {
          const rid = `${messageId}:reasoning:${reasoningIdx++}`
          const text = typeof p.text === "string" ? p.text : ""
          const time = asObj(p.time)
          const prev = this.reasonings.get(rid)
          const completedAt = typeof time.completed === "number" ? time.completed : prev?.completedAt
          this.reasonings.set(rid, {
            id: rid,
            messageId,
            text: text || prev?.text || "",
            status: completedAt ? "completed" : prev?.status ?? "completed",
            createdAt: typeof time.created === "number" ? time.created : prev?.createdAt,
            completedAt,
          })
          pushRef({ kind: "reasoning", id: rid })
        } else if (p.type === "text" && typeof p.text === "string") {
          for (const piece of splitToolCardText(p.text)) {
            if (piece.kind === "prose") {
              replySeen = true
              continue
            }
            const parsed = parseToolCardsNdjson(piece.code, messageId || undefined, embeddedBlockIndex++)
            parsed.tools.forEach((t, tid) => this.tools.set(tid, t))
            parsed.reasonings.forEach((r, rid) => this.reasonings.set(rid, r))
            for (const ref of parsed.refs) pushRef({ ...ref, embedded: true })
          }
        }
      }

      if (messageId) {
        const liveRefs = this.liveOrder.get(messageId)
        if (liveRefs) {
          for (const lr of liveRefs) {
            if (!refs.some((r) => r.kind === lr.kind && r.id === lr.id)) {
              refs.push(lr)
              allParts.push(lr)
            }
          }
        }
        if (refs.length > 0) byMessage.set(messageId, refs)
      }
    }

    this.liveOrder.forEach((liveRefs, mid) => {
      if (!byMessage.has(mid) && liveRefs.length > 0) {
        byMessage.set(mid, [...liveRefs])
        for (const lr of liveRefs) allParts.push(lr)
      }
    })

    const snap: SessionSnapshot = { byMessage, allParts }
    this.snapshotCache.set(sessionId, { payload, liveRev: this.liveOrderRev, snap })
    if (this.snapshotCache.size > 12) {
      const first = this.snapshotCache.keys().next()
      if (!first.done) this.snapshotCache.delete(first.value)
    }
    return snap
  }

  /** Ingests a live `Server.OnEvent` payload without forcing full-transcript HTTP refetches on deltas. */
  ingestEvent(evt: ServerEvent): EventIngestResult {
    const raw = asObj(evt.data)
    const inner = raw.details && typeof raw.details === "object" ? asObj(raw.details) : raw
    const type = evt.type || (typeof inner.type === "string" ? inner.type : "")
    const data = eventData(evt)
    const now = typeof inner.created === "number" ? inner.created : Date.now()

    if (type.startsWith("session.reasoning.")) {
      const msgId = typeof data.assistantMessageID === "string" ? data.assistantMessageID : ""
      const ordinal = typeof data.ordinal === "number" ? data.ordinal : 0
      if (!msgId) return { changed: false, isDelta: false, needsRefetch: false }
      const rid = `${msgId}:reasoning:${ordinal}`
      const prev = this.reasonings.get(rid)
      if (type === "session.reasoning.started") {
        this.reasonings.set(rid, {
          id: rid,
          messageId: msgId,
          text: prev?.text ?? "",
          status: "streaming",
          createdAt: prev?.createdAt ?? now,
        })
      } else if (type === "session.reasoning.delta") {
        const delta = typeof data.delta === "string" ? data.delta : ""
        this.reasonings.set(rid, {
          id: rid,
          messageId: msgId,
          text: (prev?.text ?? "") + delta,
          status: "streaming",
          createdAt: prev?.createdAt ?? now,
        })
      } else if (type === "session.reasoning.ended") {
        this.reasonings.set(rid, {
          id: rid,
          messageId: msgId,
          text: typeof data.text === "string" ? data.text : prev?.text ?? "",
          status: "completed",
          createdAt: prev?.createdAt ?? now,
          completedAt: now,
        })
      } else {
        return { changed: false, isDelta: false, needsRefetch: false }
      }
      this.pushLiveRef(msgId, { kind: "reasoning", id: rid })
      this.bumpMessage(msgId)
      return { changed: true, messageId: msgId, isDelta: type === "session.reasoning.delta", needsRefetch: false }
    }

    if (type.startsWith("session.tool.")) {
      const id = typeof data.id === "string" ? data.id : ""
      if (!id) return { changed: false, isDelta: false, needsRefetch: false }
      const prev = this.tools.get(id)
      const msgId =
        (typeof data.assistantMessageID === "string" && data.assistantMessageID) ||
        (typeof data.messageID === "string" && data.messageID) ||
        prev?.messageId ||
        ""

      let isDelta = false
      if (type === "session.tool.input.started") {
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
          name: typeof data.name === "string" ? data.name : prev?.name ?? "tool",
          status: "streaming",
          input: prev?.input ?? {},
          rawInput: prev?.rawInput ?? "",
          textOutput: prev?.textOutput ?? "",
          files: prev?.files ?? [],
          metadata: prev?.metadata ?? {},
          createdAt: prev?.createdAt ?? now,
        })
      } else if (type === "session.tool.input.delta") {
        isDelta = true
        const rawIn = (prev?.rawInput ?? "") + (typeof data.delta === "string" ? data.delta : "")
        // Skip JSON.parse on every tiny delta; parse only when it looks closed
        const looksClosed = rawIn.trimEnd().endsWith("}")
        const parsed = looksClosed ? parseInput(rawIn, prev?.input ?? {}) : { input: prev?.input ?? {}, raw: rawIn }
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
          name: prev?.name ?? "tool",
          status: prev?.status ?? "streaming",
          input: parsed.input,
          rawInput: rawIn,
          textOutput: prev?.textOutput ?? "",
          files: prev?.files ?? [],
          metadata: prev?.metadata ?? {},
          createdAt: prev?.createdAt ?? now,
        })
      } else if (type === "session.tool.input.ended") {
        const text = typeof data.text === "string" ? data.text : prev?.rawInput ?? ""
        const parsed = parseInput(text, prev?.input ?? {})
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
          name: prev?.name ?? "tool",
          status: prev?.status ?? "running",
          input: parsed.input,
          rawInput: text,
          textOutput: prev?.textOutput ?? "",
          files: prev?.files ?? [],
          metadata: prev?.metadata ?? {},
          createdAt: prev?.createdAt ?? now,
        })
      } else if (type === "session.tool.called") {
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
          name: typeof data.name === "string" ? data.name : prev?.name ?? "tool",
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
      } else if (type === "session.tool.progress") {
        isDelta = true
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
          name: prev?.name ?? "tool",
          status: "running",
          input: prev?.input ?? {},
          rawInput: prev?.rawInput,
          textOutput: prev?.textOutput ?? "",
          files: prev?.files ?? [],
          metadata: { ...(prev?.metadata ?? {}), ...asObj(data.metadata) },
          createdAt: prev?.createdAt ?? now,
          startedAt: prev?.startedAt ?? now,
          executed: prev?.executed,
        })
      } else if (type === "session.tool.durable") {
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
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
      } else if (type === "session.tool.success") {
        const content = extractContent(data.content)
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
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
      } else if (type === "session.tool.failed") {
        const content = extractContent(data.content)
        const errObj = asObj(data.error)
        const errorMessage =
          typeof errObj.message === "string"
            ? errObj.message
            : typeof data.error === "string"
              ? data.error
              : "Tool execution failed"
        this.tools.set(id, {
          id,
          messageId: msgId || undefined,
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
      } else {
        return { changed: false, isDelta: false, needsRefetch: false }
      }

      if (msgId) this.pushLiveRef(msgId, { kind: "tool", id })
      this.bumpMessage(msgId || undefined)
      // Only request a background refetch if we didn't know which message this tool belongs to
      return { changed: true, messageId: msgId || undefined, isDelta, needsRefetch: !msgId }
    }

    if (type.startsWith("message.")) {
      if (type === "message.part.delta") {
        return { changed: false, isDelta: true, needsRefetch: false }
      }
      const part = asObj(data.part)
      if (part.type === "tool") {
        const id = (typeof part.id === "string" && part.id) || (typeof part.callID === "string" && part.callID) || ""
        const msgId = (typeof data.messageID === "string" && data.messageID) || (typeof part.messageID === "string" && part.messageID) || ""
        if (id) {
          const prev = this.tools.get(id)
          const state = asObj(part.state)
          const parsedIn = parseInput(state.input, prev?.input ?? {})
          const content = state.content !== undefined ? extractContent(state.content) : extractContent(state.output)
          this.tools.set(id, {
            id,
            messageId: msgId || prev?.messageId,
            name: (typeof part.name === "string" && part.name) || (typeof part.tool === "string" && part.tool) || prev?.name || "tool",
            status: normalizeStatus(state.status),
            input: parsedIn.input,
            rawInput: parsedIn.raw ?? prev?.rawInput,
            textOutput: content.text || prev?.textOutput || "",
            files: content.files.length > 0 ? content.files : prev?.files ?? [],
            metadata: { ...(prev?.metadata ?? {}), ...asObj(state.metadata) },
            errorMessage: typeof state.error === "string" ? state.error : prev?.errorMessage,
            createdAt: prev?.createdAt ?? now,
            startedAt: prev?.startedAt,
            completedAt: prev?.completedAt,
          })
          if (msgId) this.pushLiveRef(msgId, { kind: "tool", id })
          this.bumpMessage(msgId || undefined)
          return { changed: true, messageId: msgId || undefined, isDelta: false, needsRefetch: false }
        }
      }
      return { changed: false, isDelta: false, needsRefetch: type === "message.removed" }
    }

    return { changed: false, isDelta: false, needsRefetch: false }
  }

  /** Polls `/api/shell/:shellId/output` via `Server.RequestAsync` while a shell command is running. */
  ensureShellPolling(
    Server: ServerService,
    shellId: string,
    directory: string | undefined,
    isRunning: boolean,
    messageId?: string,
  ): string {
    const existing = this.shellStreams.get(shellId)
    if (!isRunning) {
      if (existing) existing.active = false
      return existing ? existing.text : ""
    }
    if (existing && existing.active) return existing.text

    const entry = existing ?? { text: "", cursor: 0, active: true, messageId }
    entry.active = true
    if (messageId) entry.messageId = messageId
    this.shellStreams.set(shellId, entry)

    task.spawn(async () => {
      let stagnant = 0
      while (entry.active && stagnant < 120) {
        try {
          const dirPart = directory ? `&location%5Bdirectory%5D=${Server.EncodeUri(directory)}` : ""
          const res = await Server.RequestAsync(
            "GET",
            `/api/shell/${Server.EncodeUri(shellId)}/output?cursor=${entry.cursor}${dirPart}`,
          )
          if (res && res.ok) {
            const payload = asObj(asObj(res.json).data ?? res.json)
            const chunk = typeof payload.output === "string" ? payload.output : ""
            const nextCursor = typeof payload.cursor === "number" ? payload.cursor : entry.cursor
            if (chunk && nextCursor >= entry.cursor) {
              // A live shell shows its latest output: keep the last part of a long one
              entry.text = entry.text.length + chunk.length > 200_000 ? (entry.text + chunk).slice(-128_000) : entry.text + chunk
              entry.cursor = nextCursor
              stagnant = 0
              this.bumpMessage(entry.messageId)
              this.onChange(entry.messageId)
            } else {
              stagnant++
            }
          } else {
            stagnant += 4
          }
        } catch {
          stagnant += 4
        }
        if (entry.active) await task.wait(0.5)
      }
      entry.active = false
    })

    return entry.text
  }

  /** Reads full UTF-8 file text via `/api/fs/read/...` (works on both Desktop and Web/WASM). */
  readFileText(
    Server: ServerService,
    absPath: string,
    messageId?: string,
  ): { status: "loading" | "ready" | "error"; text: string } | null {
    const clean = absPath.trim()
    if (!clean.startsWith("/")) return null
    const cached = this.fileTexts.get(clean)
    if (cached) return cached

    const idx = clean.lastIndexOf("/")
    if (idx <= 0 || idx === clean.length - 1) return null
    const dir = clean.slice(0, idx)
    const base = clean.slice(idx + 1)

    const entry: { status: "loading" | "ready" | "error"; text: string } = { status: "loading", text: "" }
    this.fileTexts.set(clean, entry)
    if (this.fileTexts.size > 12) {
      const first = this.fileTexts.keys().next()
      if (!first.done) this.fileTexts.delete(first.value)
    }

    task.spawn(async () => {
      try {
        const res = await Server.RequestAsync(
          "GET",
          `/api/fs/read/${Server.EncodeUri(base)}?location%5Bdirectory%5D=${Server.EncodeUri(dir)}`,
        )
        if (res && res.ok && typeof res.text === "string" && res.text.length <= 400_000) {
          entry.status = "ready"
          entry.text = res.text
        } else {
          entry.status = "error"
        }
      } catch {
        entry.status = "error"
      }
      this.bumpMessage(messageId)
      this.onChange(messageId)
    })

    return entry
  }

  /**
   * Groups consecutive tool & thought parts according to the user's grouping preference:
   * - `context`: groups consecutive Read, Search/Find, and Thought/Thinking items together (Electron parity)
   * - `all`: groups all consecutive tools and thoughts into one collapsible group
   * - `none`: keeps every tool and thought as its own row inside the unified card
   */
  groupParts(
    refs: readonly MessagePartRef[],
    includeThoughts: boolean,
    groupMode: GroupMode = "context",
  ): GroupedEntry[] {
    return groupToolAndReasoningParts(refs, this.tools, this.reasonings, includeThoughts, groupMode)
  }
}

/**
 * Standalone grouper shared by ToolStore (panel/footer) and AddCodeBlock("tool-cards") (in-place cards):
 * - `context`: groups consecutive reads, searches, code runs, and thoughts together
 * - `all`: groups all consecutive tools and thoughts into one collapsible group
 * - `none`: keeps every tool and thought as its own row inside the unified card
 */
export function groupToolAndReasoningParts(
  refs: readonly MessagePartRef[],
  tools: ReadonlyMap<string, ToolRecord>,
  reasonings: ReadonlyMap<string, ReasoningRecord>,
  includeThoughts: boolean,
  groupMode: GroupMode = "all",
): GroupedEntry[] {
  const items: GroupMember[] = []
  let pendingThought: ReasoningRecord[] | null = null
  const flushPendingThought = () => {
    if (!pendingThought) return
    items.push({ kind: "reasoning", items: pendingThought })
    pendingThought = null
  }

  for (const ref of refs) {
    if (ref.kind === "reasoning") {
      if (!includeThoughts) continue
      const r = reasonings.get(ref.id)
      if (!r || (!r.text.trim() && r.status !== "streaming")) continue
      if (!pendingThought) pendingThought = []
      pendingThought.push(r)
    } else {
      const t = tools.get(ref.id)
      if (!t) continue
      flushPendingThought()
      items.push({ kind: "tool", item: t })
    }
  }
  flushPendingThought()

  if (groupMode === "none") {
    return items
  }

  const out: GroupedEntry[] = []
  let currentGroup: GroupMember[] | null = null

  const flushGroup = () => {
    if (!currentGroup) return
    if (currentGroup.length === 1) {
      out.push(currentGroup[0])
    } else {
      out.push({ kind: "group", members: currentGroup })
    }
    currentGroup = null
  }

  for (const member of items) {
    const groupable =
      groupMode === "all" ||
      member.kind === "reasoning" ||
      isGroupableCategory(classifyTool(member.item).category)

    if (groupable) {
      if (!currentGroup) currentGroup = []
      currentGroup.push(member)
    } else {
      flushGroup()
      out.push(member)
    }
  }

  flushGroup()
  return out
}
