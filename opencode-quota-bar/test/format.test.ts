import assert from "node:assert/strict"
import test from "node:test"
import { ago, current, health, parseSnapshot, signedIn, until } from "../tui/format.ts"

const provider = (id: "claude" | "chatgpt" | "antigravity", left: number | undefined, status: "ok" | "unconfigured" = "ok") =>
  ({ id, name: id, shortName: id, status, windows: [], primaryPercentRemaining: left }) as const

test("the icon shows the quota of the chosen model, or else the lowest", () => {
  const all = [provider("claude", 67), provider("chatgpt", 100), provider("antigravity", 12)]
  assert.equal(current(all, "claude-agent")?.id, "claude")
  assert.equal(current(all, "openai")?.id, "chatgpt")
  assert.equal(current(all, "deepseek")?.id, "antigravity")
  assert.equal(current(all, undefined)?.id, "antigravity")
  assert.equal(current([], "openai"), undefined)
})

test("providers the user isn't signed in to are left out", () => {
  const snapshot = { providers: [provider("claude", 1), provider("chatgpt", undefined, "unconfigured")], updatedAtIso: "", refreshing: false }
  assert.deepEqual(signedIn(snapshot).map(({ id }) => id), ["claude"])
  assert.equal(parseSnapshot("{}"), undefined)
  assert.equal(parseSnapshot("no"), undefined)
  assert.equal(parseSnapshot(JSON.stringify(snapshot))?.providers.length, 2)
})

test("times and limits", () => {
  const now = Date.parse("2026-01-01T00:00:00Z")
  assert.equal(until("2026-01-05T03:00:00Z", now), "4d 3h")
  assert.equal(until("2026-01-01T02:05:00Z", now), "2h 5m")
  assert.equal(until("2025-12-31T23:00:00Z", now), "soon")
  assert.equal(until(undefined, now), "")
  assert.equal(ago("2025-12-31T23:58:00Z", now), "2m ago")
  assert.deepEqual([50, 49, 19, undefined].map(health), ["good", "warn", "low", "unknown"])
})
