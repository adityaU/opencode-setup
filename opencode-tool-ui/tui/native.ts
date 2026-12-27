// The same cards for models whose tools OpenCode runs itself (Claude, GPT…). Antigravity's activity
// arrives as a ```tool-cards block; everyone else's as tool and thought parts, which the TUI draws
// its own way and gives plugins no hook for.
//
// So the messages the TUI draws from are wrapped: each run of tool and thought parts shows as one text
// part holding a small ```tool-cards reference, which this plugin's block renderer looks up. The TUI
// lists a message's rows with `content.forEach` and looks a row's part up with `content.find`, so only
// those two answer differently; anything else reading a message gets it as stored. A user's message only
// differs in its files; see attachments.ts.

import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createRoot, mapArray, untrack } from "solid-js"
import { unwrap } from "solid-js/store"
import type { ReasoningRecord, ToolRecord } from "../gui/classify.ts"
import { ToolStore, type MessagePartRef } from "../gui/store.ts"
import { createAttachmentPreviews, type AttachmentPreviews } from "./attachments.ts"

type Rec = Record<string, unknown>
const rec = (value: unknown): Rec => (value && typeof value === "object" ? (value as Rec) : {})
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const text = (value: unknown): string => (typeof value === "string" ? value : "")

/** Left to the TUI: it answers questions, opens subagent sessions and ticks off todos in these. */
const TUI_TOOLS = new Set(["question", "subagent", "task", "todowrite", "todoread"])
const isTuiTool = (name: unknown): boolean => TUI_TOOLS.has(text(name).toLowerCase())
/** Sessions kept wrapped, such as a session and the subagents opened from it. */
const MAX_SESSIONS = 6

/** The TUI adds rows for these as they stream in, without reading the messages. */
const ROW_EVENTS = new Set(["session.tool.input.started", "session.reasoning.delta", "session.reasoning.ended"])

/**
 * One letter per part of a message: `c` goes in a card, `x` shows as itself, `-` shows nothing and
 * `d` is left out. A final `|` means no card carries on past this message.
 */
export type Shape = string

export function messageShape(message: unknown, showThoughts: boolean, asking?: ReadonlySet<string>): Shape {
  const m = rec(message)
  if (m.type === "synthetic" && !text(m.description).trim()) return ""
  if (m.type !== "assistant") return "|"
  let shape = ""
  for (const raw of list(m.content)) {
    const part = rec(raw)
    if (part.type === "tool") shape += isTuiTool(part.name) || asking?.has(text(part.id)) ? "x" : "c"
    else if (!text(part.text).trim()) shape += "-"
    else if (part.type === "reasoning") shape += showThoughts ? "c" : "d"
    else shape += "x"
  }
  const finish = text(m.finish)
  // The TUI ends the reply with a footer line here
  return m.error || m.retry || (finish && finish !== "tool-calls" && finish !== "unknown") ? `${shape}|` : shape
}

export interface PartAt {
  readonly message: number
  readonly part: number
}
/** What a part shows as: itself (null), nothing (""), or the card of the run with this key. */
type Cell = string | null
export interface Plan {
  readonly runs: ReadonlyMap<string, readonly PartAt[]>
  /** Per message, a cell for each part; null when the message is unchanged. */
  readonly cells: readonly (readonly Cell[] | null)[]
}

/** Runs carry on over messages, since these models start a new one for every step. */
export function planRuns(messages: readonly { readonly id: string; readonly shape: Shape }[]): Plan {
  const runs = new Map<string, PartAt[]>()
  let run: PartAt[] | undefined
  const cells = messages.map(({ id, shape }, message) => {
    const row: Cell[] = []
    for (const [part, kind] of [...shape].entries()) {
      if (kind === "x" || kind === "|") run = undefined
      if (kind === "|") continue
      let cell: Cell = kind === "d" || kind === "c" ? "" : null
      if (kind === "c") {
        if (!run) {
          cell = `${id}:${part}`
          runs.set(cell, (run = []))
        }
        run.push({ message, part })
      }
      row.push(cell)
    }
    return row.some((cell) => cell !== null) ? row : null
  })
  return { runs, cells }
}

/** The TUI's own name for a part. */
function partID(content: readonly unknown[], index: number): string {
  const part = rec(content[index])
  if (part.type === "tool") return text(part.id)
  return `${text(part.type)}:${content.slice(0, index).filter((other) => rec(other).type === part.type).length}`
}

type Visit = (value: unknown, index: number, all: unknown) => unknown

/** A message's parts, with `forEach` and `find` seeing its cards. */
export function wrapContent(content: readonly unknown[], cells: readonly Cell[], card: (run: string) => unknown): unknown {
  // Listed as a tool so text and thoughts keep their numbers, and as a question since those are never grouped
  const row = (index: number) => ({ type: "tool", id: partID(content, index), name: "question", state: {} })
  const forEach = (visit: Visit): void =>
    content.forEach((part, i) => {
      const cell = cells[i] ?? null
      if (cell !== "") visit(cell === null ? part : row(i), i, content)
    })
  const find = (test: Visit): unknown => {
    const at = cells.findIndex((cell, i) => Boolean(cell) && i < content.length && Boolean(test(row(i), i, content)))
    return at < 0 ? content.find(test) : card(cells[at] as string)
  }
  return new Proxy(content, { get: (target, prop) => (prop === "forEach" ? forEach : prop === "find" ? find : Reflect.get(target, prop)) })
}

function hash(value: string): string {
  let h = 2166136261
  for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619)
  return (h >>> 0).toString(36)
}

/** Changes when a part's card row would look different. Reads as little as it can while text streams in. */
function partVersion(raw: unknown): string {
  const part = rec(raw)
  const time = rec(part.time)
  if (part.type === "reasoning") return time.completed === undefined ? `s${text(part.text).length >> 9}` : "d"
  const state = rec(part.state)
  if (state.status !== "running") return `${text(part.name)}${text(state.status)}${list(state.content).length}`
  return `r${hash(JSON.stringify([state.input, state.metadata, state.content]) ?? "")}`
}

export interface NativeRef {
  readonly session: string
  readonly run: string
}

/** The run a ```tool-cards block refers to, or null when the block holds its own activity. */
export function parseNativeRef(code: string): NativeRef | null {
  if (!code.startsWith('{"native":')) return null
  try {
    const [session, run] = list(rec(JSON.parse(code)).native)
    return typeof session === "string" && typeof run === "string" ? { session, run } : null
  } catch {
    return null
  }
}

const COMPACTION = "compaction:"

export interface CompactionRecord {
  readonly status: "running" | "completed" | "failed" | "cancelled"
  /** The summary, or why it failed. */
  readonly text: string
  readonly tokens?: { readonly before: number; readonly after: number }
}

export function readCompaction(message: unknown): CompactionRecord {
  const m = rec(message)
  const error = rec(m.error)
  const failed = m.status === "failed"
  const count = (value: unknown): number => (typeof value === "number" ? value : 0)
  const tokens = rec(m.tokens)
  const cache = rec(tokens.cache)
  const before = count(tokens.input) + count(cache.read) + count(cache.write)
  const after = count(tokens.output) + count(tokens.reasoning)
  return {
    status: failed ? (error.type === "aborted" ? "cancelled" : "failed") : m.status === "running" ? "running" : "completed",
    text: (failed ? (error.type === "aborted" ? "" : text(error.message)) : text(m.summary)).trim(),
    ...(before + after > 0 ? { tokens: { before, after } } : {}),
  }
}

export interface RunRecords {
  readonly refs: readonly MessagePartRef[]
  readonly tools: ReadonlyMap<string, ToolRecord>
  readonly reasonings: ReadonlyMap<string, ReasoningRecord>
}

/** `messages` hold only the parts to read. */
export function readRecords(messages: readonly unknown[]): RunRecords {
  const store = new ToolStore(() => undefined)
  const { allParts } = store.ingestMessages(messages)
  const reasonings = new Map<string, ReasoningRecord>()
  const live = new Set(messages.filter((m) => rec(rec(m).time).completed === undefined).map((m) => text(rec(m).id)))
  for (const ref of allParts) {
    const record = ref.kind === "reasoning" ? store.reasonings.get(ref.id) : undefined
    if (!record) continue
    const streaming = record.completedAt === undefined && live.has(record.messageId ?? "")
    reasonings.set(ref.id, streaming ? { ...record, status: "streaming" } : record)
  }
  const tools = new Map<string, ToolRecord>()
  for (const ref of allParts) {
    const record = ref.kind === "tool" ? store.tools.get(ref.id) : undefined
    if (record) tools.set(ref.id, record)
  }
  return { refs: allParts, tools, reasonings }
}

interface WrappedSession {
  readonly messages: () => unknown[]
  readonly message: (id: string) => unknown
  readonly records: (run: string) => RunRecords | null
  readonly compaction: (run: string) => CompactionRecord | null
  readonly dispose: () => void
}

function wrapSession(
  sessionID: string,
  original: () => readonly unknown[],
  showThoughts: () => boolean,
  asking: () => ReadonlySet<string>,
  attachments: AttachmentPreviews,
): WrappedSession {
  const cards = new Map<string, unknown>()
  const shown = new WeakMap<object, { readonly key: string; readonly message: unknown }>()

  return createRoot((dispose) => {
    // A memo per message, so text streaming into one leaves the others alone
    const shapes = mapArray(original, (message) => createMemo(() => messageShape(message, showThoughts(), asking())))
    const signature = createMemo(() => {
      const messages = original()
      return shapes().map((shape, i) => ({ id: text(rec(messages[i]).id), shape: shape() }))
    }, [], { equals: (a, b) => a.length === b.length && a.every((x, i) => x.id === b[i]?.id && x.shape === b[i]?.shape) })
    const plan = createMemo(() => planRuns(signature()))

    const partsOf = (run: string) => {
      const messages = original()
      return (plan().runs.get(run) ?? []).map(({ message, part }) => ({ message: messages[message], part: list(rec(messages[message]).content)[part] }))
    }
    const card = (run: string): unknown => {
      let part = cards.get(run)
      if (!part) {
        part = {
          type: "text",
          get text() {
            const version = hash(partsOf(run).map((at) => partVersion(at.part)).join())
            return `\`\`\`tool-cards\n${JSON.stringify({ native: [sessionID, run], version })}\n\`\`\``
          },
        }
        cards.set(run, part)
      }
      return part
    }

    const messages = createMemo(() => {
      const raw = original()
      return plan().cells.map((cells, i) => {
        const message = raw[i]
        if (!message || typeof message !== "object") return message
        if (!cells) return attachments.wrap(message)
        const key = JSON.stringify(cells)
        const before = shown.get(message)
        if (before?.key === key) return before.message
        const wrapped = new Proxy(message, {
          get: (target, prop) => (prop === "content" ? wrapContent(list(Reflect.get(target, prop)), cells, card) : Reflect.get(target, prop)),
        })
        shown.set(message, { key, message: wrapped })
        return wrapped
      })
    })
    // Only looked up this way: read from the list, as for copying, a compaction is as stored
    const compaction = (message: object): unknown => {
      const id = text(rec(message).id)
      const summary = () => {
        const { status, text } = readCompaction(message)
        const version = `${status}${status === "running" ? text.length >> 9 : ""}`
        return `\`\`\`tool-cards\n${JSON.stringify({ native: [sessionID, COMPACTION + id], version })}\n\`\`\``
      }
      return new Proxy(message, {
        get: (target, prop) => {
          if (prop === "summary") return summary()
          const value: unknown = Reflect.get(target, prop)
          // The TUI shows an error in place of the summary; the card shows it itself
          return prop === "status" && value === "failed" ? "completed" : value
        },
      })
    }
    const byID = createMemo(() => {
      const found = new Map<string, unknown>()
      for (const message of messages()) {
        if (rec(message).type !== "compaction") found.set(text(rec(message).id), message)
        else {
          const raw = message as object
          const known = shown.get(raw)?.message ?? compaction(raw)
          shown.set(raw, { key: COMPACTION, message: known })
          found.set(text(rec(raw).id), known)
        }
      }
      return found
    })

    return {
      messages,
      message: (id) => byID().get(id),
      compaction: (run) => {
        if (!run.startsWith(COMPACTION)) return null
        const id = run.slice(COMPACTION.length)
        const message = untrack(() => original().find((m) => rec(m).id === id))
        return message ? untrack(() => readCompaction(message)) : null
      },
      dispose,
      records: (run) =>
        untrack(() => {
          const byMessage = new Map<unknown, unknown[]>()
          for (const { message, part } of partsOf(run)) {
            const parts = byMessage.get(message)
            if (parts) parts.push(unwrap(part))
            else byMessage.set(message, [unwrap(part)])
          }
          if (byMessage.size === 0) return null
          return readRecords([...byMessage].map(([message, content]) => ({ id: rec(message).id, time: { ...rec(rec(message).time) }, content })))
        }),
    }
  })
}

export interface NativeCards {
  /** A session's messages as they're stored. */
  readonly messages: (sessionID: string) => readonly unknown[]
  readonly records: (ref: NativeRef) => RunRecords | null
  readonly compaction: (ref: NativeRef) => CompactionRecord | null
  readonly dispose: () => void
}

export function installNativeCards(ctx: Plugin.Context, options: { readonly enabled: () => boolean; readonly showThoughts: () => boolean }): NativeCards {
  const data: { on: typeof ctx.data.on } = ctx.data
  const api = ctx.data.session.message
  const original = { list: api.list, get: api.get, on: data.on }
  const stored = (sessionID: string): readonly unknown[] => original.list.call(api, sessionID)
  const sessions = new Map<string, WrappedSession>()
  const attachments = createAttachmentPreviews((hash) => ctx.client.experimental.media.get({ hash }))

  // A tool waiting for approval stays the TUI's: its prompt reads the call from the message
  const asking = (sessionID: string): ReadonlySet<string> =>
    new Set((ctx.data.session.permission.list(sessionID) ?? []).map((request) => text(rec(rec(request).source).id)))

  const onScreen = (sessionID: string): boolean => {
    const route = ctx.ui.router.current()
    return options.enabled() && route.type === "session" && route.sessionID === sessionID
  }
  const wrapped = (sessionID: string): WrappedSession | undefined => {
    if (!onScreen(sessionID)) return undefined
    return untrack(() => {
      const known = sessions.get(sessionID)
      if (known) return known
      const session = wrapSession(sessionID, () => stored(sessionID), options.showThoughts, () => asking(sessionID), attachments)
      sessions.set(sessionID, session)
      const oldest = sessions.size > MAX_SESSIONS ? [...sessions].find(([id]) => id !== sessionID) : undefined
      if (oldest) {
        sessions.delete(oldest[0])
        oldest[1].dispose()
      }
      return session
    })
  }

  const listCards: typeof api.list = (sessionID) => (wrapped(sessionID)?.messages() as ReturnType<typeof api.list>) ?? original.list.call(api, sessionID)
  const getCards: typeof api.get = (sessionID, messageID) =>
    (wrapped(sessionID)?.message(messageID) as ReturnType<typeof api.get>) ?? original.get.call(api, sessionID, messageID)
  const onCards: typeof data.on = (type, handler) =>
    original.on.call(data, type, (event) => {
      const { sessionID, name } = rec(rec(event).data)
      const carded = ROW_EVENTS.has(type) && !isTuiTool(name) && untrack(() => onScreen(text(sessionID)))
      if (!carded) (handler as (event: unknown) => void)(event)
    })
  api.list = listCards
  api.get = getCards
  data.on = onCards

  return {
    messages: stored,
    records: (ref) => sessions.get(ref.session)?.records(ref.run) ?? null,
    compaction: (ref) => sessions.get(ref.session)?.compaction(ref.run) ?? null,
    dispose() {
      if (api.list === listCards) api.list = original.list
      if (api.get === getCards) api.get = original.get
      if (data.on === onCards) data.on = original.on
      for (const session of sessions.values()) session.dispose()
      sessions.clear()
    },
  }
}
