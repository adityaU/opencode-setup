// What was answered in each widget, shared by every device through the server (src/answers.ts).
// A widget's key is `<session>:<block hash>|<path>`; widgets outside a session stay in this window.

const SESSION = /^(ses[^:]*):(.+)$/s
/** Answers kept on this device, so a page opens with its replies already settled. */
const MAX_CACHED = 400
/** A server that doesn't answer in this long doesn't hold a reply back. */
const CLAIM_WAIT_MS = 2500
/** Seconds until each new try after a failed read; after the last, a reconnect starts over. */
const RETRY_AFTER = [2, 8, 30]
const RPC = "inlineui"

export interface Answers {
  get(key: string): string | undefined
  /** Records a value whatever was there; `undefined` clears it. */
  set(key: string, value: string | undefined): void
  /** Takes a reply for this device. False when another device got there first. */
  claim(key: string, value: string): Promise<boolean>
  /** Changes with every answer in the block's session. */
  version(key: string): number
}

interface Services {
  readonly Server: ServerService
  /** Answers by full key: a copy of the server's, and those it hasn't confirmed. */
  readonly cache: StoreValueLike
  readonly unsent: StoreValueLike
  readonly changed: () => void
}

interface StoreValueLike {
  Get(): Record<string, string>
  Set(value: Record<string, string>): void
}

interface SessionAnswers {
  readonly values: Map<string, string>
  /** Being saved: what the server says about these is older than what's shown. */
  readonly saving: Map<string, number>
  version: number
  state: "stale" | "loading" | "ready"
  failures: number
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export function createAnswers({ Server, cache, unsent, changed }: Services): Answers {
  const sessions = new Map<string, SessionAnswers>()

  function split(key: string): { session: string; widget: string } | null {
    const match = SESSION.exec(key)
    return match && match[1] && match[2] ? { session: match[1], widget: match[2] } : null
  }

  async function rpc(method: "answers" | "answer", input: Record<string, unknown>): Promise<Record<string, unknown>> {
    let res: ServerResponse<unknown> | null = null
    try {
      res = await Server.RpcAsync(RPC, method, input)
    } catch {
      // Some hosts can't make the call this way; the same route as a plain request works
    }
    if (!res?.ok) res = await Server.RequestAsync("POST", `/api/rpc/${RPC}/${method}`, { input })
    if (!res.ok) throw new Error(res.error ?? `HTTP ${res.status}`)
    const body = asRecord(res.json)
    return asRecord(body.output ?? body)
  }

  function write(store: StoreValueLike, key: string, value: string | undefined): void {
    const now = store.Get()
    if (now[key] === value) return
    const rest = Object.entries(now).filter(([k]) => k !== key)
    if (value !== undefined) rest.push([key, value])
    store.Set(Object.fromEntries(rest.slice(-MAX_CACHED)))
  }

  function open(session: string): SessionAnswers {
    const known = sessions.get(session)
    if (known) return known
    const values = new Map<string, string>()
    for (const store of [cache, unsent])
      for (const [key, value] of Object.entries(store.Get())) {
        const at = split(key)
        if (at?.session === session) values.set(at.widget, value)
      }
    const entry: SessionAnswers = { values, saving: new Map(), version: 0, state: "stale", failures: 0 }
    sessions.set(session, entry)
    return entry
  }

  function put(session: string, widget: string, value: string | undefined): void {
    const entry = open(session)
    if (entry.values.get(widget) === value) return
    if (value === undefined) entry.values.delete(widget)
    else entry.values.set(widget, value)
    entry.version++
    write(cache, `${session}:${widget}`, value)
    changed()
  }

  async function load(session: string): Promise<void> {
    const entry = open(session)
    entry.state = "loading"
    try {
      // Replies given while the server couldn't be reached, or before answers were shared
      for (const [key, value] of Object.entries(unsent.Get())) {
        const at = split(key)
        if (at?.session !== session) continue
        await rpc("answer", { sessionID: session, widget: at.widget, value, claim: true })
        write(unsent, key, undefined)
      }
      let before: number
      let answers: Record<string, unknown>
      do {
        before = entry.version
        answers = asRecord((await rpc("answers", { sessionID: session })).answers)
        // An answer that landed meanwhile may be missing from what was read
      } while (entry.version !== before)
      for (const widget of [...entry.values.keys()]) if (!(widget in answers) && !entry.saving.has(widget)) put(session, widget, undefined)
      for (const [widget, value] of Object.entries(answers)) if (typeof value === "string" && !entry.saving.has(widget)) put(session, widget, value)
      // A disconnect meanwhile asked for another read
      if (entry.state === "loading") entry.state = "ready"
      entry.failures = 0
    } catch {
      const wait = RETRY_AFTER[entry.failures++]
      if (wait !== undefined) {
        task.delay(wait, () => {
          entry.state = "stale"
          changed()
        })
      }
    }
  }

  async function save(session: string, widget: string, value: string | undefined, claim: boolean): Promise<Record<string, unknown>> {
    const entry = open(session)
    entry.saving.set(widget, (entry.saving.get(widget) ?? 0) + 1)
    put(session, widget, value)
    try {
      return await rpc("answer", { sessionID: session, widget, value: value ?? null, claim })
    } finally {
      const left = (entry.saving.get(widget) ?? 1) - 1
      if (left > 0) entry.saving.set(widget, left)
      else entry.saving.delete(widget)
    }
  }

  // The plugin runs once for each server it comes from, and only hears that one
  Server.OnEvent("rpc.inlineui.").Connect((event) => {
    if (!event.type.endsWith(".answered")) return
    const { sessionID, widget, value } = asRecord(event.data)
    if (typeof sessionID !== "string" || typeof widget !== "string") return
    const entry = sessions.get(sessionID)
    if (!entry || entry.saving.has(widget)) return
    put(sessionID, widget, typeof value === "string" ? value : undefined)
  })
  // Events sent while the connection was down are gone
  Server.Connected.Connect((up) => {
    if (!up) return
    for (const entry of sessions.values()) {
      entry.state = "stale"
      entry.failures = 0
    }
    changed()
  })

  const local = new Map<string, string>()
  let localVersion = 0

  return {
    get(key) {
      const at = split(key)
      return at ? open(at.session).values.get(at.widget) : local.get(key)
    },
    version(key) {
      const at = split(key)
      if (!at) return localVersion
      const entry = open(at.session)
      if (entry.state === "stale") void load(at.session)
      return entry.version
    },
    set(key, value) {
      const at = split(key)
      if (!at) {
        if (value === undefined) local.delete(key)
        else local.set(key, value)
        localVersion++
        return
      }
      void save(at.session, at.widget, value, false).catch(() => write(unsent, key, value))
    },
    async claim(key, value) {
      const at = split(key)
      if (!at) {
        local.set(key, value)
        localVersion++
        return true
      }
      const saved = save(at.session, at.widget, value, true).catch(() => {
        write(unsent, key, value)
        return { accepted: true }
      })
      const answer: Record<string, unknown> = await Promise.race([
        saved,
        new Promise<Record<string, unknown>>((resolve) => setTimeout(() => resolve({ accepted: true }), CLAIM_WAIT_MS)),
      ])
      if (answer.accepted !== false) return true
      put(at.session, at.widget, typeof answer.value === "string" ? answer.value : undefined)
      return false
    },
  }
}
