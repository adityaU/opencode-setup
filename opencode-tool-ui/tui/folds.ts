// Folding in the terminal, as Vim does it with za, zo and zc. The keys are `opencode-keys`; this plugin has
// what they fold. The rules for a whole reply are those of `proxy/src/folds.rs`, which does it for Desktop
// and Web: a line for its steps and the text after the last of them; while it runs, only the line.

import type { Renderable } from "@opentui/core"
import { parseToolCardsNdjson, splitToolCardText } from "../gui/ndjson.ts"
import type { FoldLine, FoldOp } from "../gui/fold-line.ts"

interface Foldable {
  readonly isOpen: () => boolean
  readonly toggle: () => void
}
const foldables = new WeakMap<Renderable, Foldable>()

/** Lets the keys open and close what `box` shows. */
export const setFoldable = (box: Renderable, foldable: Foldable): void => void foldables.set(box, foldable)

export function foldStep(at: Renderable, op: FoldOp): Renderable | undefined {
  for (let box: Renderable | null = at; box; box = box.parent) {
    const step = foldables.get(box)
    if (!step) continue
    const open = step.isOpen()
    if (op === "close" && !open) continue
    if (op === "toggle" || open !== (op === "open")) step.toggle()
    return box
  }
  return undefined
}

/** Which turns of a session are folded: all or none, except these. */
export interface SessionFolds {
  readonly all: boolean
  readonly except: ReadonlySet<string>
}
export const NO_FOLDS: SessionFolds = { all: false, except: new Set() }
export const isClosed = ({ all, except }: SessionFolds, turn: string): boolean => all !== except.has(turn)

export function changeFolds(folds: SessionFolds, turn: string | undefined, op: FoldOp): SessionFolds {
  const closed = op === "toggle" ? !(turn === undefined ? folds.all : isClosed(folds, turn)) : op === "close"
  if (turn === undefined) return { all: closed, except: new Set() }
  const except = new Set(folds.except)
  if (closed === folds.all) except.delete(turn)
  else except.add(turn)
  return { all: folds.all, except }
}

type Rec = Record<string, unknown>
const rec = (value: unknown): Rec => (value && typeof value === "object" ? (value as Rec) : {})
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined)

/** Everything between two prompts. */
export interface Turn {
  /** The prompt's id, or the first message's where the prompt isn't known. */
  readonly key: string
  /** Its messages, from and up to these places. */
  readonly from: number
  readonly to: number
  readonly state: FoldLine["state"]
}

export function turnsOf(messages: readonly unknown[], running: boolean): Turn[] {
  const turns: { key: string; from: number; to: number; state: FoldLine["state"] }[] = []
  let ended = false
  messages.forEach((raw, at) => {
    const { id, type, outcome } = rec(raw)
    if (type === "user" || turns.length === 0) {
      turns.push({ key: String(id), from: at, to: at, state: "done" })
      ended = false
    }
    const turn = turns[turns.length - 1]
    turn.to = at + 1
    if (type === "assistant") ended = false
    if (type !== "idle") return
    ended = true
    turn.state = outcome === "failed" ? "failed" : outcome === "interrupted" ? "stopped" : "done"
  })
  const last = turns[turns.length - 1]
  if (last && !ended && running) last.state = "working"
  return turns
}

/** One part of a turn. `waits` for an answer, so it always shows. */
export interface TurnPart {
  readonly message: number
  readonly part: number
  readonly kind: "text" | "step" | "none" | "waits"
}
/** What is left of a text: all of it, or what is around the tool cards some providers write into it. */
export interface Rest {
  readonly message: number
  readonly part: number
  readonly of: "all" | "after" | "last"
}

const cardless = (text: string): boolean => !text.includes("```tool-cards")

export function restOf(text: string, of: Rest["of"]): string {
  if (of === "all") return text
  const pieces = splitToolCardText(text)
  if (of === "last") return pieces.flatMap((piece) => (piece.kind === "prose" ? [piece.text] : [])).pop() ?? ""
  const last = pieces[pieces.length - 1]
  return last?.kind === "prose" ? last.text : ""
}

/** The texts a folded turn still shows, or null when folding would hide nothing. */
export function foldTurn(parts: readonly TurnPart[], state: Turn["state"], textAt: (part: TurnPart) => string): readonly Rest[] | null {
  if (state === "working") return []
  const rest = ({ message, part }: TurnPart, of: Rest["of"]): Rest => ({ message, part, of })
  const shown: Rest[] = []
  let hides = false
  // From its end back to its last step
  for (const part of [...parts].reverse()) {
    if (part.kind === "step") {
      hides = true
      break
    }
    if (part.kind !== "text") continue
    const text = textAt(part)
    if (cardless(text)) {
      shown.unshift(rest(part, "all"))
      continue
    }
    hides = true
    if (restOf(text, "after").trim()) shown.unshift(rest(part, "after"))
    break
  }
  if (!hides) return null
  if (shown.length) return shown
  // It ended on a step, so the last thing said before that
  for (const part of [...parts].reverse()) {
    if (part.kind !== "text") continue
    const of = cardless(textAt(part)) ? "all" : "last"
    if (restOf(textAt(part), of).trim()) return [rest(part, of)]
  }
  return []
}

/** The ```turn-fold block for a turn. `messages` are those of the turn, prompt included. */
export function foldBlock(messages: readonly unknown[], { key, state }: Turn): string {
  const calls = new Set<string>()
  let end: number | undefined
  for (const message of messages.map(rec)) {
    if (message.type !== "assistant") continue
    end = number(rec(message.time).completed) ?? end
    for (const part of list(message.content).map(rec)) {
      if (part.type === "tool") calls.add(String(part.id))
      else if (part.type === "text" && typeof part.text === "string" && !cardless(part.text)) {
        for (const piece of splitToolCardText(part.text)) if (piece.kind === "cards") for (const id of parseToolCardsNdjson(piece.code).tools.keys()) calls.add(id)
      }
    }
  }
  const line = { id: key, st: state, tools: calls.size, t0: number(rec(rec(messages[0]).time).created), t1: state === "working" ? undefined : end }
  return `\`\`\`turn-fold\n${JSON.stringify(line)}\n\`\`\``
}
