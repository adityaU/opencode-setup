// A session as turns, with the files each one changed and what failed. The local proxy reads the
// messages and sends only this (`proxy/src/outline.rs`): a long session's messages are more than
// Web's 64 MB plugin heap can hold.

import { asObj } from "./classify"
import { proxyUrl } from "./previews"

export interface TurnFile {
  readonly path: string
  readonly add: number
  readonly del: number
  /** The messages that changed it, oldest first. */
  readonly msgs: readonly string[]
}

export interface TurnFailure {
  readonly what: string
  readonly msg: string
}

export interface Turn {
  readonly id: string
  readonly text: string
  readonly at: number
  readonly end: number | null
  /** The message the app hangs the turn's footer on. */
  readonly foot: string | null
  readonly done: boolean
  readonly ok: boolean
  readonly commands: number
  readonly files: readonly TurnFile[]
  readonly failures: readonly TurnFailure[]
}

export interface Outline {
  readonly turns: readonly Turn[]
  /** Changes with every new reading. */
  readonly version: number
  readonly status: "loading" | "ready" | "failed"
}

const EMPTY: Outline = { turns: [], version: 0, status: "loading" }
const MAX_SESSIONS = 6

const str = (v: unknown): string => (typeof v === "string" ? v : "")
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0)
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.map(asObj) : [])

function readTurn(raw: Record<string, unknown>): Turn {
  return {
    id: str(raw.id),
    text: str(raw.text),
    at: num(raw.at),
    end: typeof raw.end === "number" ? raw.end : null,
    foot: str(raw.foot) || null,
    done: raw.done === true,
    ok: raw.ok !== false,
    commands: num(raw.commands),
    files: list(raw.files).map((f) => ({
      path: str(f.path),
      add: num(f.add),
      del: num(f.del),
      msgs: Array.isArray(f.msgs) ? f.msgs.map(str).filter(Boolean) : [],
    })),
    failures: list(raw.failures).map((f) => ({ what: str(f.what), msg: str(f.msg) })),
  }
}

export interface Outlines {
  /** The session's outline as last read, reading it the first time. */
  get(sessionId: string): Outline
  /** Reads it again, such as once a turn has ended. */
  refresh(sessionId: string): void
}

export function createOutlines(http: HttpService, onChange: () => void): Outlines {
  const known = new Map<string, Outline>()
  const reading = new Map<string, "now" | "again">()

  async function read(sessionId: string): Promise<void> {
    if (reading.has(sessionId)) {
      reading.set(sessionId, "again")
      return
    }
    reading.set(sessionId, "now")
    const before = known.get(sessionId) ?? EMPTY
    let next: Outline = { ...before, status: before.status === "ready" ? "ready" : "failed" }
    try {
      const url = await proxyUrl("/_inline-ui/outline", `session=${encodeURIComponent(sessionId)}`)
      const res = await http.FetchAsync({ url, timeout: 20 })
      if (res.ok) next = { turns: list(asObj(res.json).turns).map(readTurn), version: before.version + 1, status: "ready" }
    } catch (err) {
      console.warn("[tool-ui] no session outline", String(err))
    }
    known.delete(sessionId)
    known.set(sessionId, next)
    if (known.size > MAX_SESSIONS) {
      const first = known.keys().next()
      if (!first.done) known.delete(first.value)
    }
    const again = reading.get(sessionId) === "again"
    reading.delete(sessionId)
    onChange()
    if (again) void read(sessionId)
  }

  return {
    get(sessionId) {
      const hit = known.get(sessionId)
      if (hit) return hit
      if (!reading.has(sessionId)) task.defer(() => void read(sessionId))
      return EMPTY
    },
    refresh(sessionId) {
      // Nothing has asked for it yet, so the first `get` will read it anyway
      if (known.has(sessionId)) void read(sessionId)
    },
  }
}
