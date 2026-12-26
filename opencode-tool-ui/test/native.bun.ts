// Cards for tools OpenCode runs itself. Reads messages the way the TUI does. Needs Bun: npm run test:tui
// @ts-nocheck
import { expect, test } from "bun:test"
import { createEffect, createRoot } from "solid-js"
import { createStore } from "solid-js/store"
import { installNativeCards, messageShape, parseNativeRef, planRuns } from "../tui/native.ts"

const tool = (id, name = "shell", status = "completed") => ({ type: "tool", id, name, state: { status, input: { command: "ls" }, content: [{ type: "text", text: `out ${id}` }] }, time: { created: 1 } })
const say = (text) => ({ type: "text", text })
const think = (text) => ({ type: "reasoning", text, time: { created: 1, completed: 2 } })
const reply = (id, content, finish = "tool-calls") => ({ id, type: "assistant", content, finish, time: { created: 1, completed: 2 } })

/** The TUI's row list and row lookup, as in OpenCode 2.6.7. */
function rowsOf(messages) {
  return messages.flatMap((m) => {
    const rows = []
    const n = { text: 0, reasoning: 0 }
    m.content?.forEach((p) => {
      const id = p.type === "tool" ? p.id : `${p.type}:${n[p.type]++}`
      if (p.type !== "tool" && !p.text.trim()) return
      rows.push(id)
    })
    return rows.map((id) => [m.id, id])
  })
}
function lookup(message, id) {
  const found = message.content.find((p) => p.type === "tool" && p.id === id)
  if (found) return found
  const [, type, n] = /^(text|reasoning):(\d+)$/.exec(id) ?? []
  return message.content.filter((p) => p.type === type)[Number(n)]
}

function setup(messages, options = {}) {
  const [store, set] = createStore({ messages, asking: [] })
  const handlers = []
  const list = () => store.messages
  const data = {
    on: (type, handler) => (handlers.push([type, handler]), () => {}),
    session: { message: { list, get: (_, id) => store.messages.find((m) => m.id === id) }, permission: { list: () => store.asking } },
  }
  const ctx = { data, ui: { router: { current: () => ({ type: "session", sessionID: "s" }) } } }
  const native = installNativeCards(ctx, { enabled: () => true, showThoughts: () => options.thoughts !== false })
  const api = data.session.message
  const show = () =>
    rowsOf(api.list("s")).map(([m, id]) => {
      const part = lookup(api.get("s", m), id)
      const ref = part.type === "text" && parseNativeRef(part.text.split("\n")[1] ?? "")
      if (!ref) return part.type === "text" ? part.text : `${part.type}:${part.name ?? part.text}`
      const { refs, tools } = native.records(ref)
      return refs.map((r) => (r.kind === "tool" ? `${r.id.split(":").at(-1)}=${tools.get(r.id).textOutput}` : "thought"))
    })
  return { set, data, api, list, native, show, emit: (type, event) => handlers.forEach(([t, h]) => t === type && h({ data: event })) }
}

test("a run of tools and thoughts across messages is one card, split by text", () => {
  const { show } = setup([
    { id: "u", type: "user", text: "hi" },
    reply("a", [think("hm"), tool("t1")]),
    reply("b", [tool("t2"), say("note"), tool("t3")]),
    reply("c", [say("done")], "stop"),
  ])
  expect(show()).toEqual([["thought", "t1=out t1", "t2=out t2"], "note", ["t3=out t3"], "done"])
})

test("the TUI keeps questions and subagents, and thoughts can be off", () => {
  const { show } = setup([reply("a", [think("hm"), tool("t1"), tool("q", "question"), tool("s", "subagent"), tool("t2")])], { thoughts: false })
  expect(show()).toEqual([["t1=out t1"], "tool:question", "tool:subagent", ["t2=out t2"]])
})

test("messages read any other way are as stored", () => {
  const { api } = setup([reply("a", [tool("t1"), say("x"), tool("t2")])])
  const [message] = api.list("s")
  expect(message.content.map((p) => p.type)).toEqual(["tool", "text", "tool"])
  expect(message.content.filter((p) => p.type === "text").map((p) => p.text)).toEqual(["x"])
  expect(message.content.find((p) => p.type === "tool" && p.state.status === "completed").id).toBe("t1")
})

test("a tool waiting for approval stays the TUI's, so its prompt shows the call", () => {
  const { show, set, api } = setup([reply("a", [tool("t1"), tool("t2", "shell", "running")])])
  expect(show().length).toBe(1)
  set("asking", [{ id: "p", source: { messageID: "a", id: "t2" } }])
  expect(show()).toEqual([["t1=out t1"], "tool:shell"])
  expect(lookup(api.get("s", "a"), "t2").state.input).toEqual({ command: "ls" })
  set("asking", [])
  expect(show().length).toBe(1)
})

test("rows are relisted when a tool starts, not while text streams in", () => {
  const { set, api } = setup([reply("a", [tool("t1"), say("n")], undefined)])
  let runs = 0
  createRoot(() => createEffect(() => (api.list("s").length, runs++)))
  expect(runs).toBe(1)
  set("messages", 0, "content", 1, "text", "note that grows")
  expect(runs).toBe(1)
  set("messages", 0, "content", 2, tool("t2", "shell", "running"))
  expect(runs).toBe(2)
})

test("a card's text changes when its tool finishes", () => {
  const { set, api } = setup([reply("a", [tool("t1", "shell", "running")])])
  const before = lookup(api.get("s", "a"), "t1").text
  set("messages", 0, "content", 0, "state", "status", "completed")
  expect(lookup(api.get("s", "a"), "t1").text).not.toBe(before)
})

test("the TUI isn't told of parts a card already shows", () => {
  const { data, emit } = setup([])
  const seen = []
  for (const type of ["session.tool.input.started", "session.reasoning.delta", "session.text.delta"]) data.on(type, (e) => seen.push(e.data.name ?? type))
  emit("session.tool.input.started", { sessionID: "s", name: "shell" })
  emit("session.tool.input.started", { sessionID: "s", name: "question" })
  emit("session.tool.input.started", { sessionID: "other", name: "read" })
  emit("session.reasoning.delta", { sessionID: "s" })
  emit("session.text.delta", { sessionID: "s" })
  expect(seen).toEqual(["question", "read", "session.text.delta"])
})

test("turning it off gives the TUI's own functions back", () => {
  const { native, api, list } = setup([reply("a", [tool("t1")])])
  expect(api.list).not.toBe(list)
  native.dispose()
  expect(api.list).toBe(list)
})

test("a finished reply or a new prompt ends a card", () => {
  expect(messageShape(reply("a", [tool("t")], "stop"), true)).toBe("c|")
  expect(planRuns([{ id: "a", shape: "c|" }, { id: "b", shape: "c" }]).runs.size).toBe(2)
})

test("a compaction shows as a card, and copies as stored", () => {
  const compaction = { id: "k", type: "compaction", status: "running", summary: "## Goal", time: { created: 1 } }
  const { api, set, native } = setup([reply("a", [tool("t1")]), compaction, { ...compaction, id: "f", status: "failed", error: { type: "unknown", message: "No quota" } }])
  const shown = (id) => api.get("s", id)
  const refOf = (id) => parseNativeRef(shown(id).summary.split("\n")[1])
  expect(native.compaction(refOf("k"))).toEqual({ status: "running", text: "## Goal" })
  expect(shown("k")).toBe(shown("k"))
  const before = shown("k").summary
  set("messages", 1, { status: "completed", tokens: { input: 1, output: 20, reasoning: 5, cache: { read: 9, write: 90 } } })
  expect(shown("k").summary).not.toBe(before)
  expect(native.compaction(refOf("k")).tokens).toEqual({ before: 100, after: 25 })
  expect(shown("f").status).toBe("completed")
  expect(native.compaction(refOf("f"))).toEqual({ status: "failed", text: "No quota" })
  expect(api.list("s")[1].summary).toBe("## Goal")
  expect(native.compaction({ session: "s", run: "a:0" })).toBe(null)
})
