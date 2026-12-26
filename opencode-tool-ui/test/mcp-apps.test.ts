import test from "node:test"
import assert from "node:assert/strict"
import {
  buildMcpAppPopoutUrl,
  buildMcpAppSnapshotUrl,
  extractMcpAppTarget,
  snapshotCellHeight,
  splitMessageAndCall,
} from "../tui/mcp-apps.ts"
import type { ToolRecord } from "../gui/classify.ts"

function makeRec(overrides: Partial<ToolRecord> = {}): ToolRecord {
  return {
    id: "call_1",
    messageId: "msg_abc",
    name: "tool",
    status: "completed",
    input: {},
    textOutput: "",
    files: [],
    metadata: {},
    ...overrides,
  }
}

test("splitMessageAndCall parses composite tool-cards IDs and native fields", () => {
  assert.deepEqual(splitMessageAndCall({ id: "msg_123:t:call_456" }), {
    messageId: "msg_123",
    callId: "call_456",
  })
  assert.deepEqual(splitMessageAndCall({ id: "call_789", messageId: "msg_xyz" }), {
    messageId: "msg_xyz",
    callId: "call_789",
  })
})

test("extractMcpAppTarget detects opencode-html and generic MCP App metadata", () => {
  const htmlRec = makeRec({
    id: "msg_1:t:call_h",
    name: "html_show",
    input: { template: "weather-card" },
    metadata: { html: true },
  })
  const htmlTarget = extractMcpAppTarget(htmlRec, "ses_1")
  assert.ok(htmlTarget)
  assert.equal(htmlTarget.server, "html")
  assert.equal(htmlTarget.resourceUri, "ui://html/view")
  assert.equal(htmlTarget.messageId, "msg_1")
  assert.equal(htmlTarget.callId, "call_h")
  assert.equal(
    buildMcpAppPopoutUrl(htmlTarget, "http://127.0.0.1:4096"),
    "http://127.0.0.1:4096/_inline-ui/mcp-app/view?session=ses_1&message=msg_1&call=call_h",
  )

  const genericRec = makeRec({
    id: "call_g",
    messageId: "msg_2",
    name: "charts_render",
    metadata: { mcpApp: { server: "charts", resourceUri: "ui://charts/view" } },
  })
  const genericTarget = extractMcpAppTarget(genericRec, "ses_2")
  assert.ok(genericTarget)
  assert.equal(genericTarget.server, "charts")
  assert.equal(genericTarget.resourceUri, "ui://charts/view")

  const plainRec = makeRec({ name: "bash", input: { command: "ls" } })
  assert.equal(extractMcpAppTarget(plainRec, "ses_2"), null)
})

test("buildMcpAppSnapshotUrl and snapshotCellHeight compute valid parameters", () => {
  const htmlRec = makeRec({
    id: "msg_1:t:call_h",
    name: "html_show",
    metadata: { html: true },
  })
  const target = extractMcpAppTarget(htmlRec, "ses_1")
  assert.ok(target)
  assert.equal(
    buildMcpAppSnapshotUrl(target, { theme: "light", width: 2000, refresh: true, baseUrl: "http://127.0.0.1:4096" }),
    "http://127.0.0.1:4096/_inline-ui/mcp-app/snapshot?session=ses_1&message=msg_1&call=call_h&theme=light&w=1440&refresh=1",
  )
  assert.equal(snapshotCellHeight(900, 450, 64), 16)
  assert.equal(snapshotCellHeight(900, 50, 64), 6)
  assert.equal(snapshotCellHeight(400, 1200, 64), 24)
})
