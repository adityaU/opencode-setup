// Server half of the Neovim integration. Thin glue: it keeps track of which Neovim
// instances belong to which session, relays messages between Neovim bridges and the
// Desktop plugin as RPC events, and gives the agent `nvim_*` tools that run in the
// user's editor. All protocol work happens in the Rust bridge (`bridge/`).
import { Plugin } from "@opencode/plugin"
import { OcNvim } from "./rpc.js"

const PLUGIN_ID = "opencode-nvim"
const TOOL_TIMEOUT_MS = 8000

interface Instance {
  readonly sessionID: string
  readonly instance: string
  cwd?: string
  terminal?: string
  /** The Rex block of the terminal app it is linked to, and its own. */
  tui?: string
  block?: string
  /** Last attach or heartbeat; bridges re-attach every 20 s. */
  heard: number
  file?: string
  line?: number
  seen: number
}

type Pending = { resolve: (value: unknown) => void; timer: ReturnType<typeof setTimeout> }

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)
const asInt = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined)

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const instances = new Map<string, Instance>()
    const pending = new Map<string, Pending>()
    let nextRequest = 0

    const key = (sessionID: string, instance: string) => `${sessionID}\0${instance}`
    // The Neovim the user touched last wins when a session has several.
    const latest = (sessionID: string): Instance | undefined => {
      let best: Instance | undefined
      for (const entry of instances.values()) {
        // A bridge that missed three heartbeats is gone.
        if (Date.now() - entry.heard > 65_000) {
          instances.delete(key(entry.sessionID, entry.instance))
          continue
        }
        if (entry.sessionID === sessionID && (!best || entry.seen > best.seen)) best = entry
      }
      return best
    }

    const registration = await ctx.rpc.register(OcNvim, {
      attach: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const instance = asString(input.instance)
        if (!sessionID || !instance) return {}
        const terminal = asString(input.terminal)
        const tui = asString(input.tui)
        const block = asString(input.block)
        // Bridges re-attach every 20 s; only a new one counts as the latest touched.
        const known = instances.get(key(sessionID, instance))
        if (known) {
          const learned = (terminal !== undefined && terminal !== known.terminal) || tui !== known.tui
          known.tui = tui
          known.block = block
          known.terminal = terminal ?? known.terminal
          known.heard = Date.now()
          // `focus` can come first, and Neovim can start before its terminal is listed
          if (learned) await registration.events.emit("location", { sessionID, instance, terminal: known.terminal ?? null, tui: tui ?? null, block: block ?? null, attached: true })
          return {}
        }
        instances.set(key(sessionID, instance), { sessionID, instance, cwd: asString(input.cwd), terminal, tui, block, seen: Date.now(), heard: Date.now() })
        await registration.events.emit("location", { sessionID, instance, terminal: terminal ?? null, tui: tui ?? null, block: block ?? null, attached: true })
        return {}
      },
      detach: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const instance = asString(input.instance)
        if (!sessionID || !instance) return {}
        instances.delete(key(sessionID, instance))
        await registration.events.emit("location", { sessionID, instance, attached: false })
        return {}
      },
      focus: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const instance = asString(input.instance)
        if (!sessionID || !instance) return {}
        const entry = instances.get(key(sessionID, instance)) ?? { sessionID, instance, seen: 0, heard: Date.now() }
        entry.file = asString(input.file)
        entry.line = asInt(input.line)
        entry.seen = Date.now()
        entry.heard = Date.now()
        instances.set(key(sessionID, instance), entry)
        await registration.events.emit("location", {
          sessionID,
          instance,
          terminal: entry.terminal ?? null,
          tui: entry.tui ?? null,
          block: entry.block ?? null,
          file: entry.file ?? null,
          line: entry.line ?? null,
          attached: true,
        })
        return {}
      },
      mention: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const path = asString(input.path)
        const tui = asString(input.tui)
        if (path && tui) {
          await registration.events.emit("tuiMention", { sessionID: sessionID ?? "", tui, path, from: asInt(input.from) ?? null, to: asInt(input.to) ?? null })
          return {}
        }
        if (!sessionID || !path) return {}
        await registration.events.emit("mention", {
          sessionID,
          path,
          from: asInt(input.from) ?? null,
          to: asInt(input.to) ?? null,
          preview: asString(input.preview) ?? null,
        })
        return {}
      },
      navigate: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const dir = asString(input.dir)
        if (!sessionID || !dir) return {}
        await registration.events.emit("navigate", { sessionID, instance: asString(input.instance) ?? "", dir: dir as "h" })
        return {}
      },
      resize: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        if (!sessionID) return {}
        await registration.events.emit("resize", { sessionID, instance: asString(input.instance) ?? "", wider: input.wider === true })
        return {}
      },
      enter: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const from = asString(input.from)
        const target = sessionID ? latest(sessionID) : undefined
        if (!sessionID || !from || !target) return { entered: false }
        await registration.events.emit("enter", { sessionID, instance: target.instance, from: from as "h" })
        return { entered: true }
      },
      respond: async (raw) => {
        const input = asRecord(raw)
        const request = asString(input.request)
        const waiting = request ? pending.get(request) : undefined
        if (request && waiting) {
          pending.delete(request)
          clearTimeout(waiting.timer)
          waiting.resolve(input.result)
        }
        return {}
      },
      status: async (raw) => {
        const sessionID = asString(asRecord(raw).sessionID)
        const list = [...instances.values()]
          .filter((entry) => entry.sessionID === sessionID)
          .sort((a, b) => b.seen - a.seen)
          .map(({ instance, file, line, cwd, terminal, tui, block }) => ({
            instance,
            terminal: terminal ?? null,
            tui: tui ?? null,
            block: block ?? null,
            file: file ?? null,
            line: line ?? null,
            cwd: cwd ?? null,
          }))
        return { instances: list }
      },
      log: async (raw) => {
        const message = asString(asRecord(raw).message) ?? ""
        console.log(`[opencode-nvim] ${message}`)
        // Desktop plugins can't show their console here; keep a file to read their steps.
        try {
          const fs = (await import("node:fs/promises" as string)) as {
            appendFile: (path: string, data: string) => Promise<void>
          }
          const home = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env.HOME
          if (home) await fs.appendFile(`${home}/.local/share/opencode/log/opencode-nvim.log`, `${new Date().toISOString()} ${message}\n`)
        } catch {
          // Logging is best effort
        }
        return {}
      },
      redraw: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        if (!sessionID) return {}
        return asRecord(await ask(sessionID, "redraw", {}, asString(input.terminal)))
      },
      keys: async (raw) => {
        const sessionID = asString(asRecord(raw).sessionID)
        return sessionID ? asRecord(await ask(sessionID, "keys", {})) : {}
      },
      open: async (raw) => {
        const input = asRecord(raw)
        const sessionID = asString(input.sessionID)
        const path = asString(input.path)
        if (!sessionID || !path) return { opened: false, error: "sessionID and path are required" }
        const result = asRecord(await ask(sessionID, "open", { path, line: asInt(input.line) ?? null }))
        return result.error ? { opened: false, error: result.error } : { ...result, opened: true }
      },
    })

    /** Runs `method` in the session's Neovim and waits for its answer. */
    const ask = async (
      sessionID: string,
      method: string,
      args: Record<string, unknown>,
      terminal?: string,
    ): Promise<unknown> => {
      const inTerminal = terminal
        ? [...instances.values()].find((entry) => entry.sessionID === sessionID && entry.terminal === terminal)
        : undefined
      if (terminal && !inTerminal) return { error: "No Neovim is attached in that terminal." }
      const target = inTerminal ?? latest(sessionID)
      if (!target) {
        return { error: "No Neovim is attached to this session. Start Neovim in one of its terminal tabs, or beside OpenCode in the same Rex tab." }
      }
      const request = `r${++nextRequest}-${Date.now().toString(36)}`
      const answer = new Promise<unknown>((resolve) => {
        const timer = setTimeout(() => {
          pending.delete(request)
          resolve({ error: "Neovim did not answer in time." })
        }, TOOL_TIMEOUT_MS)
        pending.set(request, { resolve, timer })
      })
      // Event payloads must be plain JSON: drop `undefined` fields.
      const payload = JSON.parse(JSON.stringify(args)) as Record<string, unknown>
      await registration.events.emit("request", { sessionID, instance: target.instance, request, method, args: payload })
      return answer
    }

    const reply = (value: unknown) => ({ content: JSON.stringify(value, null, 2) })

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "nvim_context",
        description:
          "Read the user's Neovim editor state for this session: the current file, cursor, visual selection " +
          "(with its text), open buffers with unsaved changes, and LSP diagnostics. Use it when the user says " +
          "'this', 'here' or refers to what they are looking at.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_input, context) => reply(await ask(context.sessionID, "context", {})),
      })
      editor.add({
        name: "nvim_open",
        description:
          "Open a file in the user's Neovim at a line (and optional column), to show them code. Does not edit files.",
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Absolute or workspace-relative path" },
            line: { type: "integer", minimum: 1 },
            column: { type: "integer", minimum: 1 },
          },
          required: ["path"],
          additionalProperties: false,
        },
        execute: async (input, context) => reply(await ask(context.sessionID, "open", asRecord(input))),
      })
      editor.add({
        name: "nvim_buffer",
        description:
          "Read a buffer's current text from the user's Neovim, including unsaved changes that are not on disk yet.",
        input: {
          type: "object",
          properties: { path: { type: "string", description: "Absolute or workspace-relative path" } },
          required: ["path"],
          additionalProperties: false,
        },
        execute: async (input, context) => reply(await ask(context.sessionID, "buffer", asRecord(input))),
      })
    })

    return () => {
      for (const waiting of pending.values()) clearTimeout(waiting.timer)
      pending.clear()
    }
  },
})
