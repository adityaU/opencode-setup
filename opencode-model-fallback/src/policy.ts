// Which model a failed request goes to next. Pure: the hook in index.ts feeds it failures and
// carries out what it answers.

export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** Primary, secondary, tertiary. */
export type Slots = readonly [ModelRef | null, ModelRef | null, ModelRef | null]

export interface Settings {
  readonly enabled: boolean
  readonly slots: Slots
  /** Tries again on the same model before moving on, for failures OpenCode would retry. */
  readonly retries: 0 | 1 | 2
}

export const DEFAULTS: Settings = { enabled: true, slots: [null, null, null], retries: 1 }

export interface Failure {
  readonly type: string
  readonly status?: number
}

export type Decision = { readonly retry: false } | { readonly retry: true; readonly delay: number }

/** One request's walk through the slots. */
export interface Lap {
  /** The model the request started on, with the variant it had. */
  readonly origin: ModelRef
  readonly start: number
  /** The model being tried, and how often it has failed. */
  readonly at: ModelRef
  readonly failures: number
  /** Back on the model it started from, after the others failed: the last try. */
  readonly closing: boolean
}

export type Step =
  /** Not ours: OpenCode's own decision stands. */
  | { readonly kind: "leave" }
  /** Try the same model again, on OpenCode's schedule. */
  | { readonly kind: "stay"; readonly lap: Lap }
  | { readonly kind: "switch"; readonly lap: Lap; readonly to: ModelRef; readonly delay: number }
  /** Every model failed. */
  | { readonly kind: "stop" }

/** A wait longer than this isn't worth sitting out while another model is free. */
const LONGEST_WAIT_MS = 15_000
/** Before the last try, so a brief outage has a moment to pass. */
const CLOSING_WAIT_MS = 2_000

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

export function readRef(value: unknown): ModelRef | null {
  if (!isRecord(value)) return null
  const providerID = text(value.providerID)
  const id = text(value.id)
  if (!providerID || !id) return null
  const variant = text(value.variant)
  return variant && variant !== "default" ? { providerID, id, variant } : { providerID, id }
}

/** Settings from storage or the settings page; anything unreadable falls back to its default. */
export function readSettings(value: unknown): Settings {
  if (!isRecord(value)) return DEFAULTS
  const slots: readonly unknown[] = Array.isArray(value.slots) ? value.slots : []
  const retries = value.retries
  return {
    enabled: value.enabled !== false,
    slots: [readRef(slots[0]), readRef(slots[1]), readRef(slots[2])],
    retries: retries === 0 || retries === 1 || retries === 2 ? retries : DEFAULTS.retries,
  }
}

/** The same model, whatever its variant: a provider that is down is down for all of them. */
export const sameModel = (a: ModelRef, b: ModelRef): boolean => a.providerID === b.providerID && a.id === b.id
const sameRef = (a: ModelRef, b: ModelRef): boolean => sameModel(a, b) && (a.variant ?? "default") === (b.variant ?? "default")

/** The slot `model` is in, or -1. Slots may share a model at two efforts, so an exact match wins. */
export function slotOf(slots: Slots, model: ModelRef): number {
  const exact = slots.findIndex((slot) => slot !== null && sameRef(slot, model))
  return exact >= 0 ? exact : slots.findIndex((slot) => slot !== null && sameModel(slot, model))
}

/**
 * Whether the provider is at fault. A request the provider understood and refused (too long, bad
 * input, blocked content) would only be refused again, or hide a real problem.
 */
export function providerFailed(error: Failure): boolean {
  // What OpenCode couldn't classify, such as a provider that isn't set up
  if (error.type === "unknown") return true
  if (!error.type.startsWith("provider.")) return false
  switch (error.type) {
    case "provider.content-filter":
    case "provider.unsupported-operation":
      return false
    case "provider.invalid-request":
      // Also carries "no such model" (404) and other refusals that aren't about the request
      return error.status !== undefined && ![400, 413, 422].includes(error.status)
    default:
      return true
  }
}

export interface Situation {
  readonly settings: Settings
  /** The model that failed. */
  readonly model: ModelRef
  readonly error: Failure
  /** The attempt a retry would be; 2 after a request's first failure. */
  readonly attempt: number
  /** What OpenCode would do. */
  readonly proposed: Decision
  readonly lap: Lap | undefined
  readonly available: (model: ModelRef) => boolean
}

export function nextStep(now: Situation): Step {
  const { settings, model, proposed } = now
  const { slots } = settings
  if (!settings.enabled) return { kind: "leave" }
  const slot = slotOf(slots, model)
  if (slot < 0) return { kind: "leave" }

  // A lap belongs to one request; picking another model by hand starts over
  const running = now.attempt > 2 && now.lap && sameModel(now.lap.at, model) ? now.lap : undefined
  // Once on a stand-in, a refusal may be about that model alone: the next one still gets its try
  const standIn = running !== undefined && running.at !== running.origin
  if (!standIn && !providerFailed(now.error)) return { kind: "leave" }
  const lap: Lap = running
    ? { ...running, failures: running.failures + 1 }
    : { origin: model, start: slot, at: model, failures: 1, closing: false }

  if (lap.closing) return { kind: "stop" }
  if (proposed.retry && proposed.delay <= LONGEST_WAIT_MS && lap.failures <= settings.retries) return { kind: "stay", lap }

  const order = [1, 2].map((step) => (lap.start + step) % 3)
  const done = lap.at === lap.origin ? 0 : order.indexOf(slot) + 1
  for (const index of order.slice(done)) {
    const to = slots[index]
    if (!to || sameModel(to, model) || sameModel(to, lap.origin) || !now.available(to)) continue
    return { kind: "switch", to, delay: 0, lap: { ...lap, at: to, failures: 0 } }
  }
  // No other model to go to at all: this is an ordinary failure
  if (lap.at === lap.origin) return { kind: "leave" }
  return { kind: "switch", to: lap.origin, delay: CLOSING_WAIT_MS, lap: { ...lap, at: lap.origin, failures: 0, closing: true } }
}

/**
 * Providers that end a failed turn as an ordinary reply, by the finish code that marks one. The
 * `retry` hook never sees these.
 */
const HALTS: Readonly<Record<string, readonly string[]>> = {
  "antigravity-acp": ["quota_cooldown", "circuit_open", "api_error_halted", "agy_unavailable"],
}

/** What a session's transcript says about the turn that just ended, if a failure hides in it. */
export interface Halt {
  readonly model: ModelRef
  /** The models that halted since the user last wrote, before this one. */
  readonly earlier: readonly ModelRef[]
  readonly reason: string
}

/** `messages` are oldest first. */
export function readHalt(messages: readonly unknown[]): Halt | null {
  const halted: ModelRef[] = []
  let last: Record<string, unknown> | undefined
  let lastHalted = false
  for (const message of messages) {
    if (!isRecord(message)) continue
    if (message.type === "user") {
      halted.length = 0
      last = undefined
      lastHalted = false
    } else if (message.type === "assistant") {
      const model = readRef(message.model)
      last = message
      lastHalted = model !== null && (HALTS[model.providerID]?.includes(text(message.rawFinish) ?? "") ?? false)
      if (model && lastHalted) halted.push(model)
    }
  }
  const model = halted.pop()
  if (!last || !lastHalted || !model) return null
  const content: readonly unknown[] = Array.isArray(last.content) ? last.content : []
  // The notice is the reply's last text; what came before it is the model's own work
  const notice = content.flatMap((part) => (isRecord(part) && part.type === "text" ? text(part.text) ?? [] : [])).at(-1)
  return { model, earlier: halted, reason: notice ?? "The provider stopped the turn." }
}

/**
 * The model that takes over from one that halted, or null to leave the turn ended. Each model may
 * halt once per message from the user, so models that are all out can't hand the turn round forever.
 */
export function afterHalt(now: {
  readonly settings: Settings
  readonly halt: Halt
  readonly available: (model: ModelRef) => boolean
}): ModelRef | null {
  const { settings, halt } = now
  const slot = slotOf(settings.slots, halt.model)
  if (!settings.enabled || slot < 0 || halt.earlier.some((model) => sameModel(model, halt.model))) return null
  for (const step of [1, 2]) {
    const to = settings.slots[(slot + step) % 3]
    if (to && ![halt.model, ...halt.earlier].some((model) => sameModel(model, to)) && now.available(to)) return to
  }
  return null
}
