// The line that stands for the steps of a folded turn: read from its ```turn-fold block, and in words.
// The proxy (`proxy/src/folds.rs`) writes it for Desktop and Web, `tui/native.ts` for the terminal.

import { asObj } from "./classify"

export type FoldOp = "toggle" | "open" | "close"

export interface FoldLine {
  readonly id: string
  readonly state: "working" | "done" | "failed" | "stopped"
  readonly tools: number
  readonly start?: number
  readonly end?: number
}

const STATES: readonly FoldLine["state"][] = ["working", "done", "failed", "stopped"]
const time = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined)

export function parseFoldLine(code: string): FoldLine | null {
  try {
    const raw = asObj(JSON.parse(code))
    const state = STATES.find((one) => one === raw.st)
    if (!state || typeof raw.id !== "string" || !raw.id) return null
    return { id: raw.id, state, tools: time(raw.tools) ?? 0, start: time(raw.t0), end: time(raw.t1) }
  } catch {
    return null
  }
}

/** How long a turn took: "45s", "2m 5s", "1h 3m". */
export function spanText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/** What the line of a folded turn says. The number of tool calls has a place of its own once it ended. */
export function foldText(line: FoldLine): string {
  const took = line.start !== undefined && line.end !== undefined && line.end >= line.start ? spanText(line.end - line.start) : ""
  switch (line.state) {
    // OpenCode says "Working" right under it
    case "working":
      return line.tools ? `${toolsText(line.tools)} so far` : "Steps are folded"
    case "done":
      return took ? `Worked for ${took}` : "Worked"
    case "failed":
      return took ? `Failed after ${took}` : "Failed"
    case "stopped":
      return took ? `Stopped after ${took}` : "Stopped"
  }
}

export const toolsText = (tools: number): string => (tools === 1 ? "1 tool call" : `${tools} tool calls`)
