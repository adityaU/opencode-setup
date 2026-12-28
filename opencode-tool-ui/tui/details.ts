// The details pane: what a step was given and what came of it, in a Rex pane of its own beside OpenCode.
// Off until the user turns it on. The pane is a program (`pane/main.ts`) that OpenCode's own Bun runs; this
// opens it, says over a socket which step to show, and does what it asks for. All steps use the one pane, and
// the keyboard stays in the chat.

import { rmSync } from "node:fs"
import net, { type Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin/tui"
import type { Renderable, SyntaxStyle } from "@opentui/core"
import { createEffect, createMemo, createRoot, createSignal, onCleanup, untrack } from "solid-js"
import { classifyTool, nestedScriptRecords, type ToolRecord } from "../gui/classify.ts"
import { findRexBin, runCommand } from "../../opencode-inline-ui/tui/files.ts"
import { resolvePalette } from "../../opencode-inline-ui/tui/theme.ts"
import { packLook, receive, send, type FromPane } from "./pane/link.ts"

/** What a running command printed is read this often (ms), and this much of its end is kept. */
const READ_EVERY = 400
const MAX_LIVE = 200_000
/** The pane has this many milliseconds to start. */
const START_TIMEOUT = 10_000

const PANE_DIR = fileURLToPath(new URL("./pane/", import.meta.url))

/** How the rows in the chat use the pane. */
export interface StepPane {
  readonly isShown: (id: string) => boolean
  /** Shows a step, or closes the pane when it shows that step. */
  readonly toggle: (rec: ToolRecord) => void
  /** Runs `redraw` when the step with this id starts or stops being the one shown. */
  readonly watch: (id: string, row: Renderable, redraw: () => void) => void
}

export interface Details extends StepPane {
  /** Steps as a card has them now, with the colours of its code. */
  readonly offer: (records: Iterable<ToolRecord>, syntaxStyle: SyntaxStyle) => void
  /** Shows a step, in the pane that is open or a new one. */
  readonly open: (rec: ToolRecord) => void
  readonly close: () => void
  readonly dispose: () => void
}

export interface DetailsOptions {
  /** All steps of a session, in order. */
  readonly steps: (sessionID: string) => readonly ToolRecord[]
  readonly openTarget: (target: string) => void
  readonly copyText: (text: string, label?: string) => void
  /** Starts the pane's program, which connects to `socket`. False when that can't be done. */
  readonly start?: (socket: string, directory: string) => Promise<boolean>
}

/** A step in a card and the same one in the list of a session differ in who numbered them. */
export const stepKey = (id: string): string => id.replace(/^\[.*"([^"\\]+)"\](?=$|:call:)/, "$1")

const withCalls = (rec: ToolRecord): ToolRecord[] => [rec, ...nestedScriptRecords(rec)]

/** The pane is one of Rex's, so there is none in another terminal. */
export const canOpenPane = (): boolean => Boolean(process.env.REX_BLOCK && findRexBin())

async function startInRex(socket: string, directory: string): Promise<boolean> {
  const [rex, self] = [findRexBin(), process.env.REX_BLOCK]
  if (!rex || !self) return false
  // It starts in its own folder, since Bun runs what a bunfig.toml in the current one tells it to
  const place = ["split", "-b", self, "--split=right", "--focus=false", "--label", "details", "--shell=none", "--env", "BUN_BE_BUN=1", "-c", PANE_DIR]
  const program = [process.execPath, "run", "--preload", path.join(PANE_DIR, "modules.ts"), path.join(PANE_DIR, "main.ts"), socket, directory]
  return (await runCommand(rex, [...place, "--", ...program], 4000)).code === 0
}

/** Back to the chat, when the pane that had the keyboard goes away. */
function focusChat(): void {
  const [rex, self] = [findRexBin(), process.env.REX_BLOCK]
  if (rex && self) void runCommand(rex, ["block", "focus", self], 1500)
}

/** Opens the pane's program and waits until it connects. */
function connect(start: NonNullable<DetailsOptions["start"]>, directory: string): Promise<Socket | undefined> {
  // macOS allows socket paths of about 100 characters
  const address = path.join(os.tmpdir(), `oc-details-${process.pid}-${Date.now().toString(36)}.sock`)
  return new Promise((resolve) => {
    const server = net.createServer()
    const finish = (link?: Socket): void => {
      clearTimeout(timer)
      server.close()
      rmSync(address, { force: true })
      resolve(link)
    }
    const timer = setTimeout(finish, START_TIMEOUT)
    server.once("connection", finish)
    server.once("error", () => finish())
    server.listen(address, () => void start(address, directory).then((started) => started || finish(), () => finish()))
  })
}

export function createDetails(ctx: Plugin.Context, options: DetailsOptions): Details {
  const { start = startInRex } = options
  const watchers = new Map<string, Set<() => void>>()

  return createRoot((disposeRoot) => {
    /** Undefined while there is no pane; it may still be starting. */
    const [step, setStep] = createSignal<{ readonly session: string; readonly rec: ToolRecord }>()
    const [link, setLink] = createSignal<Socket>()
    let starting = false
    let disposed = false

    const sessionOnScreen = (): string | undefined => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const directory = (): string => (ctx.location ?? ctx.data.location.default()).directory

    const shown = createMemo(() => {
      const now = step()
      return now && now.session === sessionOnScreen() ? stepKey(now.rec.id) : undefined
    })
    createEffect((before: string | undefined) => {
      const now = shown()
      if (now !== before) for (const id of [before, now]) for (const redraw of [...(watchers.get(id ?? "") ?? [])]) untrack(redraw)
      return now
    })

    // ── What a running command has printed so far ─────────────────────
    // OpenCode has it on the step only once the command has ended
    const [printed, setPrinted] = createSignal<{ readonly shell: string; readonly text: string }>()
    const running = createMemo(() => {
      const rec = step()?.rec
      const shell = rec && classifyTool(rec).category === "shell" ? rec.metadata.shellID : undefined
      if (typeof shell !== "string") return undefined
      return rec?.status === "running" || ctx.data.shell.get(shell)?.status === "running" ? shell : undefined
    })
    createEffect(() => {
      const shell = running()
      if (!shell) return
      const location = { directory: untrack(directory) }
      let on = true
      let timer: ReturnType<typeof setTimeout> | undefined
      onCleanup(() => {
        on = false
        clearTimeout(timer)
      })
      const read = async (from: number, before: string): Promise<void> => {
        const more = await ctx.client.shell.output({ id: shell, cursor: from, location }).then(({ data }) => data, () => undefined)
        if (!on) return
        const text = more?.output ? (before + more.output).slice(-MAX_LIVE) : before
        if (more?.output) setPrinted({ shell, text })
        timer = setTimeout(() => void read(more?.cursor ?? from, text), READ_EVERY)
      }
      void read(0, "")
    })
    /** A step with what its command has printed, while that still runs. */
    const current = (rec: ToolRecord): ToolRecord => {
      const shell = running()
      if (!shell || rec.metadata.shellID !== shell) return rec
      const so = printed()
      const { output: _, ...metadata } = rec.metadata
      return { ...rec, status: "running", metadata, textOutput: so?.shell === shell ? so.text : "" }
    }

    // ── The pane's program ────────────────────────────────────────────
    let syntaxStyle: SyntaxStyle | undefined
    let lookKey: readonly unknown[] = []
    const sendLook = (to: Socket): void => {
      const key = [to, syntaxStyle, ctx.theme, ctx.themeMode]
      if (key.every((part, i) => part === lookKey[i])) return
      lookKey = key
      send(to, { k: "look", ...packLook(resolvePalette(ctx.theme, ctx.themeMode), syntaxStyle, ctx.themeMode) })
    }
    createEffect(() => {
      const to = link()
      const now = step()
      if (to && now) send(to, { k: "step", rec: { ...current(now.rec), id: stepKey(now.rec.id) } })
    })

    const move = (by: number): void => {
      const now = untrack(step)
      const all = now ? options.steps(now.session).flatMap(withCalls) : []
      const at = all.findIndex(({ id }) => stepKey(id) === stepKey(now?.rec.id ?? ""))
      const next = at < 0 ? undefined : all[at + by]
      if (now && next) setStep({ session: now.session, rec: next })
    }
    const answer = (message: FromPane): void => {
      switch (message.k) {
        case "move":
          return move(message.by)
        case "open":
          return options.openTarget(message.target)
        case "copy":
          return options.copyText(message.text, message.label)
        case "leave":
          return focusChat()
      }
    }
    const startPane = async (): Promise<void> => {
      starting = true
      const to = await connect(start, untrack(directory))
      starting = false
      if (!to) {
        setStep(undefined)
        if (!disposed) ctx.ui.toast.show({ message: "The details pane didn't open", variant: "warning" })
        return
      }
      to.on("error", () => to.destroy())
      to.on("close", () => {
        if (untrack(link) !== to) return
        setLink(undefined)
        setStep(undefined)
      })
      // Closed again while it started
      if (disposed || !untrack(step)) return void to.destroy()
      receive<FromPane>(to, answer)
      untrack(() => sendLook(to))
      setLink(to)
    }

    const open = (rec: ToolRecord): void => {
      const session = sessionOnScreen()
      if (!session) return
      setStep({ session, rec })
      if (!untrack(link) && !starting) void startPane()
    }
    const close = (): void => {
      const to = untrack(link)
      setLink(undefined)
      setStep(undefined)
      to?.destroy()
    }

    return {
      isShown: (id) => untrack(shown) === stepKey(id),
      toggle: (rec) => (untrack(shown) === stepKey(rec.id) ? close() : open(rec)),
      open,
      close,
      watch(id, row, redraw) {
        const key = stepKey(id)
        const all = watchers.get(key) ?? new Set()
        watchers.set(key, all.add(redraw))
        row.once("destroyed", () => {
          all.delete(redraw)
          if (!all.size && watchers.get(key) === all) watchers.delete(key)
        })
      },
      offer(records, style) {
        syntaxStyle = style
        const to = untrack(link)
        if (to) untrack(() => sendLook(to))
        const now = untrack(step)
        const key = now && stepKey(now.rec.id)
        for (const rec of now ? records : []) {
          // A call of a script has its script's id in its own
          if (!key?.startsWith(stepKey(rec.id))) continue
          const found = withCalls(rec).find(({ id }) => stepKey(id) === key)
          if (found && now) queueMicrotask(() => untrack(step)?.rec === now.rec && setStep({ ...now, rec: found }))
        }
      },
      dispose() {
        disposed = true
        close()
        disposeRoot()
        watchers.clear()
      },
    }
  })
}
