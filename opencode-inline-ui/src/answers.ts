// What the user answered in each widget, kept on the server so every device shows the same reply
// as given. The Desktop and Web halves talk to it through the `inlineui` RPC (gui/answers.ts).

import { Rpc } from "@opencode/plugin"

const str = { type: "string" } as const
const nullable = { type: ["string", "null"] } as const
const answersOf = { type: "object", additionalProperties: str } as const

export const InlineUI = Rpc.define({
  id: "inlineui",
  methods: {
    /** A session's answers, by widget. */
    answers: {
      input: { type: "object", properties: { sessionID: str }, required: ["sessionID"], additionalProperties: true } as const,
      output: { type: "object", properties: { answers: answersOf }, required: ["answers"], additionalProperties: false } as const,
    },
    /**
     * Records an answer, or clears it with `null`. With `claim`, only the first device gets it: a
     * later one is refused, and told what was answered.
     */
    answer: {
      input: {
        type: "object",
        properties: { sessionID: str, widget: str, value: nullable, claim: { type: "boolean" } },
        required: ["sessionID", "widget", "value"],
        additionalProperties: true,
      } as const,
      output: {
        type: "object",
        properties: { accepted: { type: "boolean" }, value: nullable },
        required: ["accepted", "value"],
        additionalProperties: false,
      } as const,
    },
  },
  events: {
    answered: {
      schema: {
        type: "object",
        properties: { sessionID: str, widget: str, value: nullable },
        required: ["sessionID", "widget", "value"],
        additionalProperties: false,
      } as const,
    },
  },
})

/** The part of the plugin's storage this needs. */
export interface Storage {
  readonly get: (key: string) => Promise<unknown>
  readonly set: (key: string, value: string) => Promise<void>
  readonly remove: (key: string) => Promise<void>
  readonly scan: (options: { prefix: string; after?: string }) => Promise<{
    readonly entries: readonly { readonly key: string; readonly value: unknown }[]
    readonly next?: string
  }>
}

export interface Answer {
  readonly sessionID: string
  readonly widget: string
  readonly value: string | null
}

const MAX_VALUE = 4000
const MAX_WIDGET = 400

export function createAnswers(storage: Storage, changed: (answer: Answer) => Promise<unknown>) {
  const prefix = (sessionID: string) => `answer/${sessionID}/`
  // One at a time, so two devices claiming the same widget can't both find it free
  let last: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const run = last.then(work)
    last = run.catch(() => undefined)
    return run
  }

  async function entries(sessionID: string): Promise<[string, unknown][]> {
    const start = prefix(sessionID)
    const out: [string, unknown][] = []
    let after: string | undefined
    do {
      const page = await storage.scan(after === undefined ? { prefix: start } : { prefix: start, after })
      for (const entry of page.entries) out.push([entry.key.slice(start.length), entry.value])
      after = page.next
    } while (after !== undefined)
    return out
  }

  return {
    async list(sessionID: string): Promise<Record<string, string>> {
      const out: Record<string, string> = {}
      if (!sessionID) return out
      for (const [widget, value] of await entries(sessionID)) if (typeof value === "string") out[widget] = value
      return out
    },
    answer(input: Answer & { readonly claim?: boolean }): Promise<{ accepted: boolean; value: string | null }> {
      return inTurn(async () => {
        const { sessionID, widget } = input
        if (!sessionID || !widget || widget.length > MAX_WIDGET) return { accepted: false, value: null }
        const key = prefix(sessionID) + widget
        const stored = await storage.get(key)
        const current = typeof stored === "string" ? stored : null
        if (input.claim && input.value !== null && current !== null) return { accepted: false, value: current }
        const value = input.value === null ? null : input.value.slice(0, MAX_VALUE)
        if (value === current) return { accepted: true, value }
        await (value === null ? storage.remove(key) : storage.set(key, value))
        await changed({ sessionID, widget, value })
        return { accepted: true, value }
      })
    },
    /** The session was deleted. */
    forget(sessionID: string): Promise<void> {
      return inTurn(async () => {
        if (!sessionID) return
        for (const [widget] of await entries(sessionID)) await storage.remove(prefix(sessionID) + widget)
      })
    },
  }
}
