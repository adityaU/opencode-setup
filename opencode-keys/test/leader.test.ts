import assert from "node:assert/strict"
import { test } from "node:test"
import { choices, choose, columns, isGroup, LEADER, shortcuts, type Entry } from "../tui/leader.ts"

test("every key is used once in its group, and every command once", () => {
  const check = (entries: readonly Entry[]): void => {
    const keys = entries.map((entry) => entry.key).filter((key) => key !== "1-9")
    assert.deepEqual(keys, [...new Set(keys)])
    for (const entry of entries) if (isGroup(entry)) check(entry.items)
  }
  check(LEADER)
  const ids = shortcuts().map((shortcut) => shortcut.id)
  assert.deepEqual(ids, [...new Set(ids)])
})

test("shortcuts are written as OpenCode's keybinds", () => {
  const by = new Map(shortcuts().map(({ id, bind }) => [id, bind]))
  assert.equal(by.get("session.list"), "spacesl")
  assert.equal(by.get("session.redo"), "spacesshift+r")
  assert.equal(by.get("open.menu"), "spacespace")
  assert.equal(by.get("session.quick_switch.9"), "space9")
})

test("only commands that can run are offered", () => {
  const now = choices(LEADER, new Map([["session.new", "New session"], ["session.quick_switch.1", "Slot 1"]]))
  assert.deepEqual(now.map((entry) => entry.key), ["s", "1-9"])
  const session = choose(now, "s")
  assert.ok(session && "items" in session)
  assert.equal(session.items[0]?.name, "New session")
  assert.deepEqual(choose(session.items, "n"), { id: "session.new", types: true, twice: false })
  assert.deepEqual(choose(now, "3"), { id: "session.quick_switch.3", types: false, twice: false })
  assert.equal(choose(now, "l"), undefined)
})

test("columns", () => {
  assert.deepEqual(columns(15, 30, 100), { rows: 5, width: 33 })
  assert.deepEqual(columns(3, 30, 100), { rows: 3, width: 100 })
  assert.deepEqual(columns(6, 30, 20), { rows: 6, width: 20 })
})
