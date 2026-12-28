// The details pane's own program, in a Rex pane beside OpenCode: main.ts SOCKET DIRECTORY. `../details.ts` starts it.

import { spawn } from "node:child_process"
import net from "node:net"
import { addDefaultParsers, createCliRenderer, type FiletypeParserOptions } from "@opentui/core"
import { findRexBin } from "../../../opencode-inline-ui/tui/files.ts"
/** Those OpenCode colours too; OpenTUI keeps what it downloads for them in one place for both. */
import languages from "./languages.json" with { type: "json" }
import { runPane } from "./pane.ts"

const [, , socket = "", directory = "."] = process.argv
// Paths in a step are from there
process.chdir(directory)
addDefaultParsers(languages as FiletypeParserOptions[])
const renderer = await createCliRenderer({ exitOnCtrlC: false })
runPane(renderer, net.connect(socket), {
  zoom() {
    const [rex, block] = [findRexBin(), process.env.REX_BLOCK]
    if (rex && block) spawn(rex, ["block", "zoom", block], { stdio: "ignore" })
  },
  quit() {
    renderer.destroy()
    process.exit(0)
  },
})
