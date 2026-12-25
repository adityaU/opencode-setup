// Keeps the theme Desktop reports where the MCP server (`mcp/`, Rust) reads it. The server checks
// every value, so this only stores it.

import { mkdir, rename, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"
import { Html } from "./rpc.ts"

const dir = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode")
const file = join(dir, "html-theme.json")

export default Plugin.define({
  id: "opencode-html",
  async setup(ctx) {
    await ctx.rpc.register(Html, {
      theme: async (input) => {
        await mkdir(dir, { recursive: true })
        // Renamed into place, so it is never read half written
        const next = `${file}.${process.pid}-${Date.now()}`
        await writeFile(next, JSON.stringify(input))
        await rename(next, file)
        return {}
      },
    })
  },
})
