import assert from "node:assert/strict"
import { test } from "node:test"
import { createAnswers, type Answer, type Storage } from "../src/answers.ts"

/** Storage that hands out small pages, and yields between steps so calls can interleave. */
function memory(): Storage {
  const data = new Map<string, string>()
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
  return {
    get: async (key) => { await tick(); return data.get(key) },
    set: async (key, value) => { await tick(); data.set(key, value) },
    remove: async (key) => { await tick(); data.delete(key) },
    scan: async ({ prefix, after }) => {
      await tick()
      const keys = [...data.keys()].filter((key) => key.startsWith(prefix) && (after === undefined || key > after)).sort()
      const page = keys.slice(0, 2)
      return { entries: page.map((key) => ({ key, value: data.get(key) })), ...(keys.length > 2 ? { next: page[1] } : {}) }
    },
  }
}

function setup() {
  const events: Answer[] = []
  return { events, answers: createAnswers(memory(), async (answer) => void events.push(answer)) }
}

test("two devices claiming one widget: the first gets it, the other is told the answer", async () => {
  const { answers, events } = setup()
  const claim = (value: string) => answers.answer({ sessionID: "ses_1", widget: "h|0", value, claim: true })
  assert.deepEqual(await Promise.all([claim("phone"), claim("desktop")]), [{ accepted: true, value: "phone" }, { accepted: false, value: "phone" }])
  assert.deepEqual(events, [{ sessionID: "ses_1", widget: "h|0", value: "phone" }])
})

test("reopening a choice lets any device answer again", async () => {
  const { answers, events } = setup()
  const at = { sessionID: "ses_1", widget: "h|0" }
  await answers.answer({ ...at, value: "a", claim: true })
  await answers.answer({ ...at, value: null })
  assert.deepEqual(await answers.answer({ ...at, value: "b", claim: true }), { accepted: true, value: "b" })
  assert.deepEqual(events.map((event) => event.value), ["a", null, "b"])
})

test("lists one session's answers over several pages, and forgets a deleted one", async () => {
  const { answers } = setup()
  for (let i = 0; i < 5; i++) await answers.answer({ sessionID: "ses_1", widget: `h|${i}`, value: String(i) })
  await answers.answer({ sessionID: "ses_12", widget: "h|0", value: "other" })
  assert.deepEqual(await answers.list("ses_1"), { "h|0": "0", "h|1": "1", "h|2": "2", "h|3": "3", "h|4": "4" })
  await answers.forget("ses_1")
  assert.deepEqual(await answers.list("ses_1"), {})
  assert.deepEqual(await answers.list("ses_12"), { "h|0": "other" })
})
