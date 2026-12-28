// Terminal half of the Neovim integration, for Neovim and OpenCode side by side in one Rex tab. It keeps a
// small file saying which session this app shows, by which the bridge (`bridge/src/rex.rs`) finds it; takes
// what Neovim mentions into the message box; and shows where Neovim is beside the box.

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import { EditBufferRenderable, type Renderable, TextRenderable } from "@opentui/core"
import { createEffect, createRoot } from "solid-js"
import { findNvimBin, findRexBin, runCommand } from "../../opencode-inline-ui/tui/files.ts"
import { chunk, resolvePalette, styled } from "../../opencode-inline-ui/tui/theme.ts"

/** The Neovim linked to this app. */
interface Attached {
  readonly instance: string
  readonly block?: string
  readonly file?: string
  readonly line?: number
}

type Rec = Record<string, unknown>
const asRecord = (value: unknown): Rec => (value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : {})
const asString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)
const asInt = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined)

const EVENT = "rpc.ocnvim."
const SELECT = "prompt.autocomplete.select"
/** How long the file search behind `@` may take, and how often to look. */
const SEARCH_MS = 1500
const LOOK_MS = 60

const LOADED = Symbol.for("opencode-nvim.tui")

/** The same folder as in `bridge/src/rex.rs`. */
function folder(): string {
  const state = process.env.XDG_STATE_HOME
  return path.join(state && path.isAbsolute(state) ? state : path.join(os.homedir(), ".local/state"), "opencode-nvim/rex")
}

const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}

/** Takes away the files of apps that ended without doing so. */
function tidy(dir: string): void {
  for (const name of readdirSync(dir)) {
    const pid = Number.parseInt(name, 10)
    if (pid > 0 && !isRunning(pid)) rmSync(path.join(dir, name), { force: true })
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function* visible(node: Renderable): Generator<Renderable> {
  if (!node.visible) return
  yield node
  for (const child of node.getChildren()) yield* visible(child as Renderable)
}

export default Plugin.define({
  id: "opencode-nvim.tui",
  setup(ctx) {
    const own = process.env.REX_BLOCK
    // Both the server and cli.json can name this plugin; one of them is enough
    const loaded = globalThis as { [LOADED]?: boolean }
    if (!own || loaded[LOADED]) return
    loaded[LOADED] = true
    const { renderer } = ctx

    // ── Where this app is ───────────────────────────────────────────
    const file = path.join(folder(), `${process.pid}.json`)
    let written = ""
    /** The conversation shown; in a subagent's, the one it belongs to, as that has the message box. */
    const session = (): string | undefined => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? (ctx.data.session.root(route.sessionID) ?? route.sessionID) : undefined
    }
    const directoryOf = (sessionID: string | undefined): string =>
      (sessionID && ctx.data.session.get(sessionID)?.location?.directory) || ctx.location?.directory || process.cwd()

    const tell = (sessionID: string | undefined, focused = false): void => {
      const about = JSON.stringify({ block: own, pid: process.pid, session: sessionID ?? null, directory: directoryOf(sessionID) })
      if (about === written && !focused) return
      written = about
      try {
        // Renamed into place, so that it is never read half written
        writeFileSync(`${file}.new`, `${about.slice(0, -1)},"seen":${Date.now()}}`, { mode: 0o600 })
        renameSync(`${file}.new`, file)
      } catch {
        // Without the file Neovim can't find this app; everything else works
      }
    }
    try {
      mkdirSync(folder(), { recursive: true, mode: 0o700 })
      tidy(folder())
    } catch {
      // As above
    }

    // ── Neovim beside the message box ───────────────────────────────
    let attached: Attached | undefined
    const pills = new Set<TextRenderable>()
    const pill = () => {
      if (!attached) return styled([])
      const { success, muted } = resolvePalette(ctx.theme, ctx.themeMode)
      const { file, line } = attached
      return styled([chunk("nvim", { fg: success }), chunk(file ? ` ${path.basename(file)}${line ? `:${line}` : ""}` : "", { fg: muted })])
    }
    const show = (next: Attached | undefined): void => {
      attached = next
      for (const text of pills) {
        text.content = pill()
        text.visible = attached !== undefined
      }
      renderer.requestRender()
    }
    const read = (raw: Rec): Attached | undefined => {
      const instance = asString(raw.instance)
      if (!instance || raw.tui !== own) return undefined
      const same = attached?.instance === instance ? attached : undefined
      return { instance, block: asString(raw.block) ?? same?.block, file: asString(raw.file) ?? same?.file, line: asInt(raw.line) ?? same?.line }
    }
    /** A Neovim linked before this app started, or before the plugin was loaded again. */
    const load = async (sessionID: string): Promise<void> => {
      try {
        const answer = asRecord(
          await ctx.client.rpc.call({ rpcID: "ocnvim", method: "status", input: { sessionID }, location: { directory: directoryOf(sessionID) } }),
        )
        const { instances } = asRecord(answer.output ?? answer)
        const found = Array.isArray(instances) ? instances.map((item) => read(asRecord(item))).find(Boolean) : undefined
        if (found && !attached && session() === sessionID) show(found)
      } catch {
        // The server half isn't there; Neovim's next move tells
      }
    }

    ctx.ui.slot({
      append: "prompt.footer.file",
      render: () => {
        const text = new TextRenderable(renderer, { content: pill(), visible: attached !== undefined, wrapMode: "none", truncate: true, flexShrink: 1, selectable: false, onMouseUp: () => void focus() })
        pills.add(text)
        text.once("destroyed", () => pills.delete(text))
        return text
      },
    })

    const rex = async (args: readonly string[]): Promise<boolean> => {
      const bin = findRexBin()
      return bin !== undefined && (await runCommand(bin, args)).code === 0
    }
    /** Goes to the Neovim in this tab, or opens one beside this app. */
    const focus = async (): Promise<void> => {
      if (attached?.block && (await rex(["focus", attached.block]))) return
      if (!(await rex(["split", "-b", own, "--split=right", "--label", "nvim", "-c", directoryOf(session()), "--", findNvimBin()])))
        ctx.ui.toast.show({ message: "Couldn't open Neovim in Rex", variant: "error" })
    }

    // ── Files Neovim mentions ───────────────────────────────────────
    const messageBox = (): EditBufferRenderable | undefined => {
      const focused = renderer.currentFocusedEditor
      if (focused) return focused
      for (const node of visible(renderer.root)) if (node instanceof EditBufferRenderable) return node
      return undefined
    }
    let mentions = Promise.resolve()

    /**
     * Writes `@file#3-9` as the user would, and picks the file from the list that opens: that attaches it.
     * Plugins have no other way to. What the list doesn't have, such as a file outside the project, stays text.
     */
    const mention = async (target: string, from: number | undefined, to: number | undefined): Promise<void> => {
      const box = messageBox()
      if (!box || ctx.keymap.mode.current() !== "base") {
        ctx.ui.toast.show({ message: `Close what is open to add ${path.basename(target)}`, variant: "warning" })
        return
      }
      const directory = directoryOf(session())
      const relative = path.relative(directory, target)
      const inside = relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
      const name = `${inside ? relative.split(path.sep).join("/") : target}${from ? `#${from}${to && to !== from ? `-${to}` : ""}` : ""}`
      const { plainText } = box
      const before = box.getTextRange(0, box.cursorOffset)
      box.insertText(`${before && !/\s$/.test(before) ? " " : ""}@${name}`)
      const typed = box.plainText
      let picked = false
      if (inside) {
        const first = await ctx.client.file
          .find({ query: relative.split(path.sep).join("/"), limit: 20, location: { directory } })
          .then(({ data }) => data[0]?.path, () => undefined)
        for (const until = Date.now() + SEARCH_MS; first === name.replace(/#[^#]*$/, "") && Date.now() < until && box.plainText === typed; ) {
          await sleep(LOOK_MS)
          if (box.isDestroyed) return
          ctx.keymap.dispatch(SELECT)
          await sleep(0)
          picked = box.plainText !== typed
        }
      }
      if (box.isDestroyed) return
      if (picked && !box.plainText.includes(`@${name}`)) {
        // It took something else from the list
        box.setText(`${plainText}${plainText && !/\s$/.test(plainText) ? " " : ""}@${name} `)
        box.cursorOffset = box.plainText.length
      } else if (!picked && box.plainText === typed) box.insertText(" ")
      const lines = from ? `:${from}${to && to !== from ? `-${to}` : ""}` : ""
      ctx.ui.toast.show({ message: `Added ${path.basename(target)}${lines} to the message box`, duration: 1600 })
    }

    const unlisten = ctx.data.listen(({ details }) => {
      const type: string = details.type
      if (!type.startsWith(EVENT)) return
      const data = asRecord((details as { data?: unknown }).data)
      if (type === `${EVENT}tuiMention` && data.tui === own) {
        const target = asString(data.path)
        // One at a time, as each types into the message box
        if (target) mentions = mentions.then(() => mention(target, asInt(data.from), asInt(data.to))).catch(() => {})
      }
      if (type !== `${EVENT}location`) return
      const next = data.attached === false ? undefined : read(data)
      if (next) show(next)
      else if (attached && attached.instance === data.instance) show(undefined)
    })

    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "opencode-nvim.focus",
          title: "Neovim: Go to Neovim",
          description: "In this Rex tab; opens one beside OpenCode when there is none",
          group: "Neovim",
          palette: true,
          slash: { name: "nvim" },
          run: () => focus(),
        },
      ],
    }))

    const onFocus = (): void => tell(session(), true)
    renderer.on("focus", onFocus)
    const stop = createRoot((dispose) => {
      createEffect(() => {
        const sessionID = session()
        tell(sessionID)
        if (sessionID) void load(sessionID)
      })
      return dispose
    })
    const forget = (): void => rmSync(file, { force: true })
    process.once("exit", forget)

    return () => {
      loaded[LOADED] = false
      stop()
      unlisten()
      renderer.off("focus", onFocus)
      process.off("exit", forget)
      forget()
    }
  },
})
