// Every widget of the demo on an HTML page: BUN_BE_BUN=1 opencode run test/gallery.bun.ts OUT.html [WIDTH]
// @ts-nocheck
import { DEMO_PAYLOAD } from "../gui/demo.ts"
import { renderSingleBlock } from "../tui/blocks.ts"
import { writePage } from "./page.bun.ts"

const [out = "gallery.html", width = 100] = process.argv.slice(2)
// Each tab's widgets on their own too, as only one tab shows at a time
const blocks = DEMO_PAYLOAD.blocks.flatMap((b) => (b.type === "tabs" ? [b, ...b.data.tabs.flatMap((t) => t.blocks ?? [])] : [b]))
await writePage(out, width, blocks.map((block) => [block.type, (base) => {
  const env = { ...base, state: new Map(), key: "k", cwd: "/work", sendReply() {}, answers: { get: () => undefined, onChange: () => () => {}, subscribe: () => () => {} } }
  env.renderBlock = (b, path, depth) => renderSingleBlock(env, b, path, depth)
  return renderSingleBlock(env, block, "0", 0)
}]))
process.exit(0)
