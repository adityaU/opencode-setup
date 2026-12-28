// The same cards for models whose tools OpenCode runs itself (Claude, GPT…). Antigravity's activity
// arrives as a ```tool-cards block; everyone else's as tool and thought parts, which the TUI draws
// its own way and gives plugins no hook for.
//
// So the messages the TUI draws from are wrapped: each run of tool and thought parts shows as one text
// part holding a small ```tool-cards reference, which this plugin's block renderer looks up. The TUI
// lists a message's rows with `content.forEach` and looks a row's part up with `content.find`, so only
// those two answer differently; anything else reading a message gets it as stored. A user's message only
// differs in its files; see attachments.ts. A command that ran in the background reports back in a message
// of its own: its output goes on the step that started it, and the message shows nothing.

import type { Plugin } from "@opencode/plugin/tui"
import { createMemo, createRoot, createSignal, mapArray, untrack } from "solid-js"
import { unwrap } from "solid-js/store"
import type { ReasoningRecord, ToolRecord } from "../gui/classify.ts"
import { ToolStore, type MessagePartRef } from "../gui/store.ts"
import type { FoldOp } from "../gui/fold-line.ts"
import { createAttachmentPreviews, type AttachmentPreviews } from "./attachments.ts"
import { changeFolds, foldBlock, foldTurn, isClosed, NO_FOLDS, restOf, turnsOf, type Rest, type SessionFolds, type Turn, type TurnPart } from "./folds.ts"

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
const TEXT_EVENTS = new Set(["session.text.delta", "session.text.ended"])

/** What a command that ran in the background left when it ended. */
interface ShellResult {
  readonly shell: string
  readonly command: string
  readonly output: string
  readonly exit?: number
  readonly failed: boolean
  readonly at?: number
}

/** The shell a message or an event tells the end of. */
function endedShell(source: unknown): string | undefined {
  const { source: from, shellID } = rec(rec(source).metadata)
  return from === "shell" && typeof shellID === "string" ? shellID : undefined
}

function readShellResult(message: unknown): ShellResult | undefined {
  const shell = endedShell(message)
  if (!shell) return undefined
  const m = rec(message)
  const { exit, state } = rec(m.metadata)
  const said = text(m.text)
  const from = said.indexOf("\n") + 1
  const to = said.lastIndexOf("</background-result>")
  const at = rec(m.time).created
  return {
    shell,
    command: text(m.description),
    output: from ? said.slice(from, to < from ? undefined : to).trimEnd() : "",
    ...(typeof exit === "number" && { exit }),
    failed: state !== "completed" || (typeof exit === "number" && exit !== 0),
    ...(typeof at === "number" && { at }),
  }
}

/** The step that started a command, with how it ended. One whose start isn't loaded is a step by itself. */
function settle(start: unknown, { shell, command, output, exit, failed, at }: ShellResult): unknown {
  const step = rec(start ?? { type: "tool", id: `bg:${shell}`, name: "shell", state: { input: { command } }, time: { created: at } })
  const state = rec(step.state)
  return {
    ...step,
    state: {
      ...state,
      status: failed ? "error" : "completed",
      content: [{ type: "text", text: output }],
      metadata: { ...rec(state.metadata), shellID: shell, output, ...(exit !== undefined && { exit }) },
    },
    time: { ...rec(step.time), ...(at !== undefined && { completed: at }) },
  }
}

const shellOf = (part: unknown): string => {
  const p = rec(part)
  return p.type === "tool" ? text(rec(rec(p.state).metadata).shellID) : ""
}

/** Messages with the end of each background command on the step that started it, as the cards have it. */
export function settleAll(messages: readonly unknown[]): readonly unknown[] {
  const ends = new Map(messages.flatMap((message) => {
    const result = readShellResult(message)
    return result ? [[result.shell, result] as const] : []
  }))
  if (!ends.size) return messages
  return messages.map((message) => {
    const content = list(rec(message).content)
    if (!content.some((part) => ends.has(shellOf(part)))) return message
    return {
      ...rec(message),
      content: content.map((part) => {
        const end = ends.get(shellOf(part))
        return end ? settle(part, end) : part
      }),
    }
  })
}

/**
 * One letter per part of a message: `c` goes in a card, `x` shows as itself, `-` shows nothing and
 * `d` is left out. A final `|` means no card carries on past this message. The end of a background
 * command is `h` when the step that started it has it, else `s`.
 */
export type Shape = string

export function messageShape(message: unknown, showThoughts: boolean, asking?: ReadonlySet<string>, started?: ReadonlySet<string>): Shape {
  const m = rec(message)
  const ended = m.type === "synthetic" ? endedShell(m) : undefined
  if (ended) return started?.has(ended) ? "h" : "s"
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
  /** -1 for a message that is a step itself. */
  readonly part: number
}
/** What a part shows as: itself (null), nothing (""), or the card of the run with this key. */
type Cell = string | null
export interface Plan {
  readonly runs: ReadonlyMap<string, readonly PartAt[]>
  /** Per message, a cell for each part; null when the message is unchanged. */
  readonly cells: readonly (readonly Cell[] | null)[]
  /** The messages a card has, so the TUI shows nothing for them. */
  readonly joined: ReadonlySet<number>
}

/** Runs carry on over messages, since these models start a new one for every step. */
export function planRuns(messages: readonly { readonly id: string; readonly shape: Shape }[]): Plan {
  const runs = new Map<string, PartAt[]>()
  const joined = new Set<number>()
  let run: PartAt[] | undefined
  const cells = messages.map(({ id, shape }, message) => {
    if (shape === "h" || (shape === "s" && run)) {
      joined.add(message)
      if (shape === "s") run?.push({ message, part: -1 })
      return null
    }
    if (shape === "s") return null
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
  return { runs, cells, joined }
}

/** What a cell of a folded turn shows: its line, a text or what is left of one, or both. */
interface FoldCell {
  readonly turn?: Turn
  readonly rest?: Rest
}
interface FoldedPlan extends Plan {
  readonly folds: ReadonlyMap<string, FoldCell>
}

/** Puts folded turns in a plan. Only a turn that has ended is read for its texts, as those stay. */
function planFolds(plan: Plan, messages: readonly unknown[], shapes: readonly Shape[], turns: readonly Turn[], isWaiting: (part: Rec) => boolean): FoldedPlan {
  const folds = new Map<string, FoldCell>()
  const cells = [...plan.cells]
  const partAt = ({ message, part }: PartAt): Rec => rec(list(rec(messages[message]).content)[part])
  for (const turn of turns) {
    const parts: TurnPart[] = []
    for (let message = turn.from; message < turn.to; message++) {
      if (rec(messages[message]).type !== "assistant") continue
      for (const [part, letter] of [...shapes[message].replace("|", "")].entries()) {
        const native = letter === "x" ? partAt({ message, part }) : undefined
        const kind = letter === "c" ? "step" : !native ? "none" : native.type !== "tool" ? "text" : isWaiting(native) ? "waits" : "step"
        parts.push({ message, part, kind })
      }
    }
    const shown = foldTurn(parts, turn.state, (at) => text(partAt(at).text))
    const first = parts.find((part) => part.kind !== "waits")
    if (!shown || !first) continue
    const rows = new Map<number, Cell[]>()
    for (const { message, kind } of parts) rows.set(message, [...(rows.get(message) ?? []), kind === "waits" ? null : ""])
    const put = (at: PartAt, name: string, cell: FoldCell): void => {
      const row = rows.get(at.message)
      if (!row) return
      row[at.part] = name
      folds.set(name, cell)
    }
    const isFirst = (rest: Rest): boolean => rest.message === first.message && rest.part === first.part
    put(first, `fold:${turn.key}`, { turn, rest: shown.find(isFirst) })
    // Also a whole text: the TUI numbers the texts it is shown, so the hidden ones would shift it
    for (const rest of shown) if (!isFirst(rest)) put(rest, `rest:${text(rec(messages[rest.message]).id)}:${rest.part}`, { rest })
    for (const [message, row] of rows) cells[message] = row.some((cell) => cell !== null) ? row : null
  }
  return { ...plan, cells, folds }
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
const JOINED = "joined"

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
  /** The key of the turn a message is in. */
  readonly turnOf: (id: string) => string | undefined
  /** Whether a step has the end of this background command. */
  readonly hasStart: (shell: string) => boolean
  /** Whether the running turn is folded, so nothing it does shows. */
  readonly isWorkingFolded: () => boolean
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
  folds: () => SessionFolds,
  running: () => boolean,
): WrappedSession {
  const cards = new Map<string, unknown>()
  const shown = new WeakMap<object, { readonly key: string; readonly message: unknown }>()

  return createRoot((dispose) => {
    // A memo per message, so text streaming into one leaves the others alone
    const starts = mapArray(original, (message) => createMemo(() => (rec(message).type === "assistant" ? list(rec(message).content).map(shellOf).filter(Boolean).join() : "")))
    const started = createMemo(() => starts().map((ids) => ids()).filter(Boolean).join())
    const shells = createMemo(() => new Set(started().split(",")))
    const results = createMemo(() => new Map(original().flatMap((message) => (rec(message).type === "synthetic" ? [[endedShell(message) ?? "", message] as const] : []))))
    const shapes = mapArray(original, (message) => createMemo(() => messageShape(message, showThoughts(), asking(), shells())))
    const signature = createMemo(() => {
      const messages = original()
      return shapes().map((shape, i) => ({ id: text(rec(messages[i]).id), shape: shape() }))
    }, [], { equals: (a, b) => a.length === b.length && a.every((x, i) => x.id === b[i]?.id && x.shape === b[i]?.shape) })
    const turns = createMemo(() => turnsOf(original(), running()))
    const plan = createMemo((): FoldedPlan => {
      const plain = planRuns(signature())
      const closed = turns().filter((turn) => isClosed(folds(), turn.key))
      if (closed.length === 0) return { ...plain, folds: new Map() }
      // A question or an approval shows what it is about
      const isWaiting = (part: Rec): boolean =>
        asking().has(text(part.id)) || (text(part.name).toLowerCase() === "question" && !["completed", "error"].includes(text(rec(part.state).status)))
      return planFolds(plain, original(), signature().map(({ shape }) => shape), closed, isWaiting)
    })

    const partsOf = (run: string) => {
      const messages = original()
      return (plan().runs.get(run) ?? []).map(({ message: at, part: index }) => {
        const message = messages[at]
        const part = index < 0 ? undefined : list(rec(message).content)[index]
        const end = index < 0 ? message : results().get(shellOf(part) || "-")
        return { message, part, end }
      })
    }
    const foldText = ({ turn, rest }: FoldCell): string => {
      const messages = original()
      const line = turn ? foldBlock(messages.slice(turn.from, turn.to), turn) : ""
      const said = rest ? restOf(text(rec(list(rec(messages[rest.message]).content)[rest.part]).text), rest.of) : ""
      return line && said ? `${line}\n\n${said}` : line || said
    }
    const card = (run: string): unknown => {
      let part = cards.get(run)
      if (!part) {
        part = {
          type: "text",
          get text() {
            const fold = plan().folds.get(run)
            if (fold) return foldText(fold)
            const version = hash(partsOf(run).map(({ part, end }) => (end ? `e${text(rec(end).id)}` : partVersion(part))).join())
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
        if (plan().joined.has(i)) {
          // Without a description the TUI has no row for it
          const before = shown.get(message)
          if (before?.key === JOINED) return before.message
          const hidden = new Proxy(message, { get: (target, prop) => (prop === "description" ? "" : Reflect.get(target, prop)) })
          shown.set(message, { key: JOINED, message: hidden })
          return hidden
        }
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
      turnOf: (id) => {
        const at = untrack(original).findIndex((message) => rec(message).id === id)
        return untrack(turns).find(({ from, to }) => at >= from && at < to)?.key
      },
      hasStart: (shell) => shells().has(shell),
      isWorkingFolded: () => {
        const last = turns()[turns().length - 1]
        return last?.state === "working" && isClosed(folds(), last.key)
      },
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
          for (const { message, part, end } of partsOf(run)) {
            const parts = byMessage.get(message)
            const result = readShellResult(unwrap(end))
            const step = result ? settle(unwrap(part), result) : unwrap(part)
            if (parts) parts.push(step)
            else byMessage.set(message, [step])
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
  /** `TerminalFolds.turn`. */
  readonly fold: (sessionID: string, message: string, op: FoldOp, every?: boolean) => string | undefined
  readonly dispose: () => void
}

export function installNativeCards(ctx: Plugin.Context, options: { readonly enabled: () => boolean; readonly showThoughts: () => boolean }): NativeCards {
  const data: { on: typeof ctx.data.on } = ctx.data
  const api = ctx.data.session.message
  const original = { list: api.list, get: api.get, on: data.on }
  const stored = (sessionID: string): readonly unknown[] => original.list.call(api, sessionID)
  const sessions = new Map<string, WrappedSession>()
  const [folds, setFolds] = createSignal<ReadonlyMap<string, SessionFolds>>(new Map())
  const foldsOf = (sessionID: string): SessionFolds => folds().get(sessionID) ?? NO_FOLDS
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
      const session = wrapSession(sessionID, () => stored(sessionID), options.showThoughts, () => asking(sessionID), attachments, () => foldsOf(sessionID), () => ctx.data.session.status(sessionID) === "running")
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
      const data = rec(rec(event).data)
      const adds = ROW_EVENTS.has(type)
      const ended = type === "session.inbox.enqueued" ? endedShell(rec(data.item).payload) : type === "session.synthetic" ? endedShell(data) : undefined
      const session = adds || ended || TEXT_EVENTS.has(type) ? untrack(() => wrapped(text(data.sessionID))) : undefined
      const hidden = session && (ended ? untrack(() => session.hasStart(ended)) : (adds && !isTuiTool(data.name)) || untrack(session.isWorkingFolded))
      if (!hidden) (handler as (event: unknown) => void)(event)
    })
  api.list = listCards
  api.get = getCards
  data.on = onCards

  return {
    messages: stored,
    records: (ref) => sessions.get(ref.session)?.records(ref.run) ?? null,
    compaction: (ref) => sessions.get(ref.session)?.compaction(ref.run) ?? null,
    fold(sessionID, message, op, every = false) {
      const turn = wrapped(sessionID)?.turnOf(message)
      if (turn === undefined) return undefined
      setFolds((before) => new Map(before).set(sessionID, changeFolds(before.get(sessionID) ?? NO_FOLDS, every ? undefined : turn, op)))
      return turn
    },
    dispose() {
      if (api.list === listCards) api.list = original.list
      if (api.get === getCards) api.get = original.get
      if (data.on === onCards) data.on = original.on
      for (const session of sessions.values()) session.dispose()
      sessions.clear()
    },
  }
}
