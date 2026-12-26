// Cross-device synced answers for OpenCode TUI, 1-to-1 with gui/answers.ts and src/answers.ts.
// Calls `inlineui` RPC (`answers` / `answer`) through `ctx.client.rpc.call` and listens for
// `rpc.inlineui.answered` events so Desktop, Web, and TUI share interactive widget state.

import type { Plugin } from "@opencode/plugin/tui"

const RPC_ID = "inlineui"
const SESSION_RE = /^(ses[^:]*):(.+)$/s

export interface TuiAnswers {
  get(key: string): string | undefined
  set(key: string, value: string | undefined): void
  claim(key: string, value: string): Promise<boolean>
  subscribe(listener: () => void): () => void
  dispose(): void
}

function asRec(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function splitKey(key: string): { readonly session: string; readonly widget: string } | null {
  const m = SESSION_RE.exec(key)
  return m && m[1] && m[2] ? { session: m[1], widget: m[2] } : null
}

export function createTuiAnswers(ctx: Plugin.Context): TuiAnswers {
  const sessions = new Map<string, { values: Map<string, string>; saving: Map<string, number>; loaded: boolean; loading: boolean }>()
  const local = new Map<string, string>()
  const listeners = new Set<() => void>()

  const notify = (): void => {
    for (const fn of listeners) {
      try {
        fn()
      } catch {
        // ignore listener failure
      }
    }
  }

  const openSession = (sessionID: string) => {
    let entry = sessions.get(sessionID)
    if (!entry) {
      entry = { values: new Map(), saving: new Map(), loaded: false, loading: false }
      sessions.set(sessionID, entry)
    }
    return entry
  }

  const put = (sessionID: string, widget: string, value: string | undefined): void => {
    const entry = openSession(sessionID)
    if (entry.values.get(widget) === value) return
    if (value === undefined) entry.values.delete(widget)
    else entry.values.set(widget, value)
    notify()
  }

  async function rpc(method: "answers" | "answer", input: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out = await ctx.client.rpc.call({
      rpcID: RPC_ID,
      method,
      location: ctx.location,
      input: input as never,
    })
    return asRec(out)
  }

  async function ensureLoaded(sessionID: string): Promise<void> {
    const entry = openSession(sessionID)
    if (entry.loaded || entry.loading) return
    entry.loading = true
    try {
      const res = await rpc("answers", { sessionID })
      const answers = asRec(res.answers)
      for (const [widget, value] of Object.entries(answers)) {
        if (typeof value === "string" && !entry.saving.has(widget)) {
          put(sessionID, widget, value)
        }
      }
      entry.loaded = true
    } catch {
      // Server may not have loaded inline-ui RPC yet; keep local cache working.
    } finally {
      entry.loading = false
    }
  }

  async function save(sessionID: string, widget: string, value: string | undefined, claim: boolean): Promise<Record<string, unknown>> {
    const entry = openSession(sessionID)
    entry.saving.set(widget, (entry.saving.get(widget) ?? 0) + 1)
    put(sessionID, widget, value)
    try {
      return await rpc("answer", { sessionID, widget, value: value ?? null, claim })
    } finally {
      const left = (entry.saving.get(widget) ?? 1) - 1
      if (left > 0) entry.saving.set(widget, left)
      else entry.saving.delete(widget)
    }
  }

  const unlisten = ctx.data.listen(({ details }) => {
    const ev = details as unknown as { type?: string; data?: unknown; payload?: unknown }
    if (typeof ev.type !== "string" || !ev.type.startsWith(`rpc.${RPC_ID}.`) || !ev.type.endsWith(".answered")) return
    const data = asRec(ev.data ?? ev.payload)
    const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
    const widget = typeof data.widget === "string" ? data.widget : ""
    if (!sessionID || !widget) return
    const entry = sessions.get(sessionID)
    if (!entry || entry.saving.has(widget)) return
    put(sessionID, widget, typeof data.value === "string" ? data.value : undefined)
  })

  return {
    get(key) {
      const at = splitKey(key)
      if (!at) return local.get(key)
      void ensureLoaded(at.session)
      return openSession(at.session).values.get(at.widget)
    },
    set(key, value) {
      const at = splitKey(key)
      if (!at) {
        if (value === undefined) local.delete(key)
        else local.set(key, value)
        notify()
        return
      }
      void save(at.session, at.widget, value, false).catch(() => {})
    },
    async claim(key, value) {
      const at = splitKey(key)
      if (!at) {
        if (local.has(key)) return false
        local.set(key, value)
        notify()
        return true
      }
      try {
        const res = await save(at.session, at.widget, value, true)
        if (res.accepted === false) {
          if (typeof res.value === "string") put(at.session, at.widget, res.value)
          return false
        }
        return true
      } catch {
        // Offline / proxy-less fallback: accept locally.
        return true
      }
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dispose() {
      unlisten()
      listeners.clear()
      sessions.clear()
      local.clear()
    },
  }
}
