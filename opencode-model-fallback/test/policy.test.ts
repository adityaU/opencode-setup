import assert from "node:assert/strict"
import { test } from "node:test"
import { afterHalt, nextStep, providerFailed, readHalt, readSettings, type Decision, type Lap, type ModelRef, type Settings } from "../src/policy.ts"

const ref = (id: string, variant?: string): ModelRef => ({ providerID: id, id: `m${id}`, ...(variant ? { variant } : {}) })
const down = { type: "provider.internal", status: 500 }
const retry: Decision = { retry: true, delay: 2000 }
const settings = (over: Partial<Settings> = {}): Settings => ({ enabled: true, slots: [ref("a"), ref("b"), ref("c")], retries: 0, ...over })

/** Fails every request until the policy gives up; returns the models tried, in order. */
function walk(from: ModelRef, s: Settings, proposed: Decision = retry, available: (m: ModelRef) => boolean = () => true): string[] {
  const tried = [from.providerID]
  let model = from
  let lap: Lap | undefined
  for (let attempt = 2; attempt < 20; attempt++) {
    const step = nextStep({ settings: s, model, error: down, attempt, proposed, lap, available })
    if (step.kind === "leave") return [...tried, "leave"]
    if (step.kind === "stop") return tried
    if (step.kind === "switch") model = step.to
    lap = step.lap
    tried.push(model.providerID)
  }
  return [...tried, "endless"]
}

test("goes round once from wherever it starts, and ends on the model it started from", () => {
  assert.deepEqual(walk(ref("a"), settings()), ["a", "b", "c", "a"])
  assert.deepEqual(walk(ref("b"), settings()), ["b", "c", "a", "b"])
  assert.deepEqual(walk(ref("c"), settings()), ["c", "a", "b", "c"])
})

test("tries the same model again first, but only when OpenCode would", () => {
  assert.deepEqual(walk(ref("a"), settings({ retries: 1 })), ["a", "a", "b", "b", "c", "c", "a"])
  assert.deepEqual(walk(ref("a"), settings({ retries: 2 })).length, 10)
  assert.deepEqual(walk(ref("a"), settings({ retries: 1 }), { retry: false }), ["a", "b", "c", "a"])
  assert.deepEqual(walk(ref("a"), settings({ retries: 1 }), { retry: true, delay: 60_000 }), ["a", "b", "c", "a"])
})

test("leaves other models, and a list of one, to OpenCode", () => {
  assert.deepEqual(walk(ref("d"), settings()), ["d", "leave"])
  assert.deepEqual(walk(ref("a"), settings({ slots: [ref("a"), null, null] })), ["a", "leave"])
  assert.deepEqual(walk(ref("a"), settings({ enabled: false })), ["a", "leave"])
})

test("skips empty slots, repeats and models that aren't available", () => {
  assert.deepEqual(walk(ref("a"), settings({ slots: [ref("a"), null, ref("c")] })), ["a", "c", "a"])
  assert.deepEqual(walk(ref("a"), settings({ slots: [ref("a"), ref("a", "low"), ref("c")] })), ["a", "c", "a"])
  assert.deepEqual(walk(ref("a"), settings(), retry, (m) => m.providerID !== "b"), ["a", "c", "a"])
})

test("matches a slot at any effort, and goes back to the effort it started with", () => {
  const s = settings({ slots: [ref("a", "high"), ref("b"), null] })
  const first = nextStep({ settings: s, model: ref("a", "low"), error: down, attempt: 2, proposed: retry, lap: undefined, available: () => true })
  assert.equal(first.kind, "switch")
  if (first.kind !== "switch") return
  const back = nextStep({ settings: s, model: first.to, error: down, attempt: 3, proposed: retry, lap: first.lap, available: () => true })
  assert.deepEqual(back.kind === "switch" && back.to, ref("a", "low"))
})

test("a new request, or a model picked by hand, starts a new round", () => {
  const lap: Lap = { origin: ref("b"), start: 1, at: ref("a"), failures: 0, closing: false }
  for (const [attempt, stale] of [[2, lap], [4, { ...lap, at: ref("c") }]] as const) {
    const step = nextStep({ settings: settings(), model: ref("a"), error: down, attempt, proposed: retry, lap: stale, available: () => true })
    assert.deepEqual(step.kind === "switch" && [step.to, step.lap.origin], [ref("b"), ref("a")])
  }
})

test("a refusal from a stand-in still moves on", () => {
  const refused = { type: "provider.invalid-request", status: 400 }
  const at = (lap: Lap | undefined, model: ModelRef, attempt: number) =>
    nextStep({ settings: settings(), model, error: refused, attempt, proposed: { retry: false }, lap, available: () => true })
  assert.equal(at(undefined, ref("a"), 2).kind, "leave")
  const step = at({ origin: ref("a"), start: 0, at: ref("b"), failures: 0, closing: false }, ref("b"), 3)
  assert.deepEqual(step.kind === "switch" && step.to, ref("c"))
})

test("only the provider's own failures count", () => {
  for (const type of ["internal", "rate-limit", "quota", "auth", "transport", "timeout", "no-route", "free-limit", "budget-limit", "unknown"])
    assert.ok(providerFailed({ type: `provider.${type}` }), type)
  assert.ok(providerFailed({ type: "provider.invalid-request", status: 404 }))
  for (const error of [
    { type: "provider.invalid-request", status: 400 }, { type: "provider.invalid-request" }, { type: "provider.content-filter" },
    { type: "output-limit" }, { type: "tool.execution" }, { type: "permission.rejected" },
  ]) assert.ok(!providerFailed(error), JSON.stringify(error))
})

test("unreadable settings fall back to their defaults", () => {
  assert.deepEqual(readSettings(undefined), { enabled: true, slots: [null, null, null], retries: 1 })
  assert.deepEqual(readSettings({ slots: [{ providerID: "a", id: "ma", variant: "default" }, { id: "x" }], retries: 9 }), {
    enabled: true, slots: [ref("a"), null, null], retries: 1,
  })
})

const agy = { providerID: "antigravity-acp", id: "gemini" }
const user = { type: "user", text: "go" }
const reply = (model: ModelRef, rawFinish = "end_turn", ...texts: string[]) =>
  ({ type: "assistant", model, finish: "stop", rawFinish, content: texts.map((text) => ({ type: "text", text })) })

test("finds a quota stop that Antigravity ends as an ordinary reply", () => {
  const stop = reply(agy, "quota_cooldown", "working on it", "quota reached")
  assert.deepEqual(readHalt([user, stop]), { model: agy, earlier: [], reason: "quota reached" })
  assert.deepEqual(readHalt([user, stop, { type: "synthetic" }, reply(ref("a")), reply(agy, "circuit_open", "cooldown")])?.earlier, [agy])
  assert.deepEqual(readHalt([user, stop, user, reply(agy, "circuit_open", "cooldown")])?.earlier, [])
  for (const messages of [
    [], [user], [stop, user], [user, stop, reply(ref("a"))], [user, reply(agy)], [user, reply(agy, "plugin_unloaded")],
    [user, reply(ref("a"), "quota_cooldown")], [null, { type: "assistant" }],
  ]) assert.equal(readHalt(messages), null, JSON.stringify(messages))
})

test("a halted turn goes to the next model, and never round in circles", () => {
  const s = settings({ slots: [ref("a"), ref("b"), agy] })
  const next = (earlier: ModelRef[] = [], over: Partial<Settings> = {}, available: (m: ModelRef) => boolean = () => true) =>
    afterHalt({ settings: { ...s, ...over }, halt: { model: agy, earlier, reason: "" }, available })
  assert.deepEqual(next(), ref("a"))
  assert.deepEqual(next([], {}, (m) => m.id !== "ma"), ref("b"))
  assert.deepEqual(next([ref("a")]), ref("b"))
  assert.equal(next([ref("a"), ref("b")]), null)
  assert.equal(next([agy]), null)
  assert.equal(next([], { enabled: false }), null)
  assert.equal(next([], { slots: [ref("a"), ref("b"), null] }), null)
  assert.equal(next([], { slots: [null, null, agy] }), null)
})
