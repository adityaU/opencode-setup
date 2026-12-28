// Tool cards, closed and open, on an HTML page: BUN_BE_BUN=1 opencode run --preload ./tui/pane/modules.ts test/gallery.bun.ts OUT.html [WIDTH]
// @ts-nocheck
import { writePage } from "../../opencode-inline-ui/test/page.bun.ts"
import { renderCompaction } from "../tui/compaction.ts"
import { renderGroupedToolCards } from "../tui/render.ts"

const [out = "gallery.html", width = 100] = process.argv.slice(2)
const tool = (id, name, input, text, status = "completed") => ({ kind: "tool", item: { id, name, status, input, textOutput: text, files: [], metadata: {}, createdAt: 1000, completedAt: 2400 } })
const thought = { kind: "reasoning", items: [{ id: "r", text: "**Checking** the cards before I change them.", status: "completed", createdAt: 1, completedAt: 1200 }] }
const shell = tool("a", "shell", { command: "npm test", description: "Run tests" }, "ok 1\nok 2\n# pass 2")
const read = tool("b", "read", { path: "/work/src/main.ts" }, "1: const a = 1\n2: const b = 2")
const edit = tool("c", "edit", { path: "/work/src/main.ts", oldString: "const a = 1\nconst b = 2", newString: "const a = 1\nconst b = 3" }, "Edited")
const search = tool("d", "grep", { pattern: "const", path: "/work" }, "/work/src/main.ts\n  Line 1: const a = 1\n  Line 4: const b = 2")
const failed = tool("e", "shell", { command: "false" }, "boom", "error")
const script = tool("f", "execute", { code: "return await tools.x.list({})" }, "[1, 2]")
const mcp = tool("g", "github_get_issue", { owner: "o", repo: "r", number: 4 }, JSON.stringify({ title: "Bug", state: "open" }))
const steps = [thought, shell, read, edit, search]
const group = { kind: "group", members: steps }
const cards = (entries, open) => (base) => renderGroupedToolCards({ ...base, scope: "s", uiState: new Map(), expanded: open ? { has: () => true, get: () => true, set() {} } : new Map() }, entries)
const summary = { id: "x", status: "completed", text: "## Goal\nMake cards compact.\n\n- one\n- two", tokens: { before: 180000, after: 12000 } }
const compaction = (open) => (base) => renderCompaction({ ...base, scope: "c", expanded: new Map([["c", open]]) }, summary)

await writePage(out, width, [
  ["group, closed", cards([group])],
  ["group, open", (base) => renderGroupedToolCards({ ...base, scope: "s", uiState: new Map(), expanded: { has: (k) => k.includes(":grp:"), get: () => true, set() {} } }, [group])],
  ["group, all open", cards([group], true)],
  ["separate", cards([shell, thought, failed])],
  ["script", cards([script], true)],
  ["mcp", cards([mcp], true)],
  ["compaction", compaction(false)],
  ["compaction, open", compaction(true)],
])
process.exit(0)
