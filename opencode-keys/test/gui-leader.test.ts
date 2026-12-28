import assert from "node:assert/strict"
import { test } from "node:test"
import { choose, FOLD, isGroup, LEADER, PANE, type Entry } from "../gui/leader.ts"

test("every key is used once in its group, and every command once", () => {
  const ids: string[] = []
  const check = (entries: readonly Entry[]): void => {
    const keys = entries.map((entry) => entry.key)
    assert.deepEqual(keys, [...new Set(keys)])
    for (const entry of entries) {
      if (isGroup(entry)) check(entry.items)
      else ids.push(entry.id)
    }
  }
  check([...LEADER, FOLD, PANE])
  assert.deepEqual(ids, [...new Set(ids)])
})

test("a key opens its group or runs its command", () => {
  const session = choose(LEADER, "s")
  assert.ok(session && "items" in session)
  assert.deepEqual(choose(session.items, "n"), { id: "tab.new", types: true })
  assert.deepEqual(choose(LEADER, "3"), { id: "tab.3", types: false })
  assert.equal(choose(LEADER, "0"), undefined)
})
