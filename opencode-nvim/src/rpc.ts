import { Rpc } from "@opencode/plugin"

const str = { type: "string" } as const
// Optional fields arrive as `null` from the bridge.
const optStr = { type: ["string", "null"] } as const
const int = { type: ["integer", "null"] } as const
const empty = { type: "object", additionalProperties: true } as const
const dir = { type: "string", enum: ["h", "j", "k", "l"] } as const
const obj = (properties: Record<string, unknown>, required: string[]) =>
  ({ type: "object", properties, required, additionalProperties: true }) as const

/** Messages between Neovim bridges (`oc-nvim`), the Desktop plugin and the agent's `nvim_*` tools. */
export const OcNvim = Rpc.define({
  id: "ocnvim",
  methods: {
    /** `tui` and `block` are Rex blocks: of the terminal app this Neovim is linked to, and its own. */
    attach: { input: obj({ sessionID: str, instance: str, cwd: optStr, terminal: optStr, tui: optStr, block: optStr }, ["sessionID", "instance"]), output: empty },
    detach: { input: obj({ sessionID: str, instance: str }, ["sessionID", "instance"]), output: empty },
    focus: { input: obj({ sessionID: str, instance: str, file: optStr, line: int }, ["sessionID", "instance"]), output: empty },
    mention: {
      input: obj({ sessionID: str, instance: str, path: str, from: int, to: int, preview: optStr, tui: optStr }, ["sessionID", "path"]),
      output: empty,
    },
    navigate: { input: obj({ sessionID: str, instance: str, dir }, ["sessionID", "dir"]), output: empty },
    /** Makes the pane Neovim is in wider or narrower. */
    resize: { input: obj({ sessionID: str, instance: str, wider: { type: "boolean" } }, ["sessionID", "wider"]), output: empty },
    enter: { input: obj({ sessionID: str, from: dir }, ["sessionID", "from"]), output: obj({ entered: { type: "boolean" } }, ["entered"]) },
    respond: { input: obj({ request: str }, ["request"]), output: empty },
    status: {
      input: obj({ sessionID: str }, ["sessionID"]),
      output: obj({ instances: { type: "array", items: empty } }, ["instances"]),
    },
    log: { input: obj({ message: str }, ["message"]), output: empty },
    /** Opens a file in the session's Neovim (for other plugins' file links). */
    open: { input: obj({ sessionID: str, path: str, line: int }, ["sessionID", "path"]), output: empty },
    /** The shortcuts with a modifier that Neovim has in its current mode and buffer. */
    keys: { input: obj({ sessionID: str }, ["sessionID"]), output: empty },
    /** Repaints the Neovim running in `terminal` (a view attached after it drew). */
    redraw: { input: obj({ sessionID: str, terminal: optStr }, ["sessionID"]), output: empty },
  },
  events: {
    mention: { schema: obj({ sessionID: str, path: str, from: int, to: int, preview: optStr }, ["sessionID", "path"]) },
    /** A mention for the terminal app in the Rex block `tui`; `sessionID` is empty on its home screen. */
    tuiMention: { schema: obj({ sessionID: str, tui: str, path: str, from: int, to: int }, ["tui", "path"]) },
    navigate: { schema: obj({ sessionID: str, instance: str, dir }, ["sessionID", "dir"]) },
    resize: { schema: obj({ sessionID: str, instance: str, wider: { type: "boolean" } }, ["sessionID", "wider"]) },
    enter: { schema: obj({ sessionID: str, instance: str, from: dir }, ["sessionID", "instance", "from"]) },
    request: { schema: obj({ sessionID: str, instance: str, request: str, method: str, args: empty }, ["sessionID", "instance", "request", "method"]) },
    location: { schema: obj({ sessionID: str, instance: str, terminal: optStr, tui: optStr, block: optStr, file: optStr, line: int, attached: { type: "boolean" } }, ["sessionID", "instance", "attached"]) },
  },
})
