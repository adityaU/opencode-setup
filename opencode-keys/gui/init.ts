// Vim keys, as `tui/index.ts` has for the terminal. Thin glue: it catches keys and draws what a helper
// answers, since plugins can't see the app's own buttons and text. The helper reads the window, clicks,
// scrolls and follows the selection. On a Mac that is a Rust program (`oc-keys`) using accessibility, see
// helper/src/protocol.rs; on Web it is a script in the page, `opencode-inline-ui/proxy/web/keys-web.js`.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { COMMANDS, type Named } from "./commands"
import { choose, FOLD, isGroup, LEADER, PANE, type Group } from "./leader"

type Area = [x: number, y: number, w: number, h: number]
type Modifier = "ctrl" | "alt" | "shift" | "cmd"
type Row = { keys: string; title: string }
type Pick = "press" | "copy" | "cursor" | "region"

type HelperEvent =
  | { ev: "idle" }
  | { ev: "read"; caret: Area | null }
  | { ev: "clicked" }
  | { ev: "list"; row: Area }
  | { ev: "away"; field: { kind: "text" } | { kind: "page" } | { kind: "terminal"; id: string | null } }
  | { ev: "hints"; typed: string; hints: { label: string; x: number; y: number }[] }
  | { ev: "select"; lines: boolean; areas: Area[]; caret: Area | null }
  | { ev: "terminal"; id: string }
  | { ev: "page" }
  | { ev: "edge"; toward: Toward }
  /** Ctrl+L on Web, where the app has a use of its own for it. */
  | { ev: "cross"; toward: Toward }
  /** Space as the first key after a click, which the app keeps from plugins. */
  | { ev: "space" }
  | { ev: "resize"; pane: "sidebar" | "main" | "side"; wider: boolean }
  | { ev: "copy"; text: string }
  | { ev: "escape" }
  /** A click or a scroll beside the message box while it had the keyboard. `above`: where it lists commands and files. */
  | { ev: "outside"; above: boolean }
  /** The message box got the keyboard and nobody asked for it, or its window came back from another app. */
  | { ev: "focus"; clicked: boolean }
  | { ev: "held"; keys: Modifier[] }
  | { ev: "shortcuts"; chips: { at: Area; keys: string }[]; rows: Row[]; neovim: Row[]; pane: Area | null }
  /** What the cursor is on, for a fold: the steps around it, inner first, and its turn. The page only knows that as
   *  "prompt 3 of 5", the program one of its messages. */
  | { ev: "fold"; how: Fold; steps: string[]; turn?: [n: number, of: number] | null; message?: string | null; seen: boolean }
  | { ev: "note"; message: string }

type Toward = "left" | "right"
type Fold = "toggle" | "open" | "close"

/** What is on screen. `insert`: the message box has the keyboard. `wait`: letters are on their way. */
type Screen =
  | { ev: "insert" }
  | { ev: "wait" }
  | { ev: "help" }
  /** After Space, or a key with a group of its own: what can follow, of everything or of one group. */
  | { ev: "leader"; group?: Group }
  | Extract<HelperEvent, { ev: "idle" | "read" | "list" | "away" | "hints" | "select" }>

/** Has the keyboard in normal mode. The app's Cmd shortcuts pass it, except while it takes every key. */
const SINK = "ocx-keys"
/** A web page in the side panel. The app keeps pages from plugins; the extension in `page/` has the keys there. */
const PAGE = "browser-surface"
const HELPER = 'exec "${OC_KEYS:-$HOME/.local/bin/oc-keys}"'
/** The page's own script answers this address on Web; nothing leaves the browser. */
const PAGE_HELPER = "https://opencode-keys.invalid/"
/** For such a text the message box lists commands or files. */
const LISTS = /(^|\s)[/@]\S*$/
/** An Escape this soon after a picker closed was meant for the picker. */
const PICKER_MS = 300
/** Escape can arrive both as a key and from the helper; within this it is the same press. */
const ESCAPE_MS = 250
/** Writing was asked for: what comes by then belongs to it, such as a new session. */
const ASKED_MS = 1500
/** The window and the message box lose and get the keyboard together, one a moment after the other. */
const TOGETHER_MS = 300
/** The app may insist on the message box; after this many times in a second it gets it. */
const MOST_BOUNCES = 4
/** What one key press adds to a pane. */
const RESIZE_STEP = 40

/** The label while something else keeps its keys. */
const AWAY: Record<"text" | "terminal" | "page", [name: string, fill: Color, hint: string]> = {
  text: ["INSERT", "status-success", ""],
  terminal: ["TERMINAL", "status-info", ""],
  page: ["BROWSER", "status-info", ""],
}

const WHAT: Record<Pick, string> = {
  press: "Type the letters to click",
  copy: "Type the letters to copy that text",
  cursor: "Type the letters to put the cursor there",
  region: "Type the letters of the part to move in",
}

/** As in the terminal, and then what only a window has. */
const HELP: [keys: string, what: string][] = [
  ["i  a", "Back to the message box"],
  ["h j k l", "Move the cursor. Also w b e, 0 $, { }"],
  ["d  u", "Half a page down, up"],
  ["gg  G", "Top, bottom"],
  ["za zo zc", "Fold, open, close the step the cursor is in, or else the whole reply"],
  ["zR  zM", "Open, close all replies"],
  ["y", "Copy the paragraph, code block or tool header the cursor is in"],
  ["v  V", "Select text or whole lines, then y copies"],
  ["o", "While selecting: go to the other end"],
  ["Enter", "Click what the cursor is on"],
  ["f", "Click anything by its letters"],
  ["s", "Put the cursor anywhere by its letters"],
  ["Y", "Copy any text by its letters"],
  [":", "Open the command palette"],
  ["Space", "Show all shortcuts, by group. Backspace goes back"],
  ["Ctrl+H L", "Go to the left, right pane, in any mode"],
]
const HELP_MAC: typeof HELP = [
  ["S", "Choose which scrolling part to move in"],
  ["<  >", "Make this pane narrower, wider. Also after Ctrl+W"],
  ["Hold ⌘ ⌃", "Show the shortcuts on what they do"],
]

/** What Ctrl+[ and Ctrl+W do differs by mode, so only one of them is listed. */
const LEAVE: Named = { id: "opencode-keys.leave", title: "Leave the message box" }
const PANES: Named = { id: "opencode-keys.windows", title: "Move or resize panes" }

const GLYPHS: Record<Modifier, string> = { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘" }

/** Every plain key, also as a command: a click can leave the keyboard where the sink doesn't get it. */
const KEYS: [key: string, id: string, title: string, bind?: string][] = [
  ["h", "left", "Left"],
  ["j", "down", "Down"],
  ["k", "up", "Up"],
  ["l", "right", "Right"],
  ["w", "word", "Next word"],
  ["b", "word-back", "Previous word"],
  ["e", "word-end", "End of the word"],
  ["0", "line-start", "Start of the line"],
  ["$", "line-end", "End of the line", "shift+4"],
  ["{", "block-back", "Previous paragraph", "shift+["],
  ["}", "block-next", "Next paragraph", "shift+]"],
  ["d", "half-down", "Half a page down"],
  ["u", "half-up", "Half a page up"],
  ["g", "top", "Top (twice)"],
  ["G", "bottom", "Bottom", "shift+g"],
  ["v", "select", "Select text"],
  ["V", "select-lines", "Select lines", "shift+v"],
  ["y", "yank", "Copy the text the cursor is in"],
  ["o", "open", "Other end of the selection, or open the marked row"],
  ["f", "click", "Click by letters"],
  ["s", "jump", "Put the cursor by letters"],
  ["Y", "copy", "Copy a text by letters", "shift+y"],
  ["S", "region", "Choose the part to move in", "shift+s"],
  ["<", "narrower", "Make this pane narrower", "shift+,"],
  [">", "wider", "Make this pane wider", "shift+."],
  ["z", "fold", "Fold (then a, o, c, R or M)"],
  ["i", "compose", "Write a message"],
  ["a", "append", "Write a message"],
  ["?", "help", "Show all keys", "shift+/"],
  [":", "palette", "Open the command palette", "shift+;"],
]

/** What Shift types on the keys above, for key events that only say the key. */
const SHIFTED: Record<string, string> = { "4": "$", "[": "{", "]": "}", "/": "?", ",": "<", ".": ">", ";": ":" }

const CHIP = Object.freeze({ px: 4, py: 1, radius: 4, fill: "status-warning", border: "border-strong" })
const CHIP_TEXT = Object.freeze({ size: 11, weight: "semibold" as const, mono: true })
const BAR = Object.freeze({ px: 12, py: 6, radius: 99, gap: 8, fill: "surface-inverse", align: "center" as const })
const MODE = Object.freeze({ px: 6, h: 20, radius: 4, align: "center" as const, shrink: false })
const MODE_TEXT = Object.freeze({ size: 10, weight: "semibold" as const, mono: true, color: "bg-base" as const })
const KEYCAP = Object.freeze({ px: 5, py: 1, radius: 5, fill: "surface-inverse", border: "border-strong" })
const CARD = Object.freeze({ pad: 16, radius: 12, gap: 8, fill: "bg-strong", border: "border-base" })

/** What the Neovim plugin offers others. */
interface Neovim {
  /** Moves the keyboard to its leftmost split; false when the session has no Neovim. */
  focus(sessionID: string): boolean
  /** The terminal it runs in; null when it isn't known which. */
  terminal?(sessionID: string): string | null | undefined
  /** Makes its own pane at the window's edge wider or narrower; false when it isn't open. */
  resize?(sessionID: string, by: number): boolean
  /** The keys with a modifier that work in it, as last told; `refresh` also asks it again. */
  keys?(sessionID: string, refresh: boolean): Row[]
}

/** What the Tool Output UI plugin offers: it draws the steps, and knows how replies fold. */
interface Folds {
  step(labels: readonly string[], op: Fold): string | null | undefined
  turn(sessionID: string, message: string | undefined, op: Fold, oldest?: string): void
}

/** What answers the keys. */
interface Helper {
  alive(): boolean
  /** Takes one line of JSON. */
  send(line: string): void
}

export default plugin.defineWindow((ctx) => {
  const Commands = ctx.GetService("Commands")
  const Composer = ctx.GetService("Composer")
  const Layout = ctx.GetService("Layout")
  const Neovim = ctx.GetService("Contracts").Use<Neovim>("opencode-nvim")
  const Folds = ctx.GetService("Contracts").Use<Folds>("opencode-tool-ui.folds")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const web = ctx.GetService("App").Platform === "web"
  const Terminal = ctx.GetService("Terminal")
  const Timeline = ctx.GetService("Timeline")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  let screen: Screen = { ev: Composer.Focused() ? "insert" : "idle" }
  /** What the help or the list after Space covers. */
  let under: Screen | undefined
  let pick: Pick = "press"
  let width = 0
  let pickerClosed = 0
  let escaped = 0
  let helper: Helper | undefined
  /** It stopped by itself; only a key starts it again, so its note isn't shown over and over. */
  let broken = false
  /** What is held by itself, and what goes on with it. */
  let held: Modifier[] = []
  let shortcuts: Extract<HelperEvent, { ev: "shortcuts" }> | undefined
  /** Neovim's keys as last told. */
  let neovim: Row[] = []
  /** The last move between columns began in the message box. */
  let typed = false
  /** When writing was last asked for, by a key or the mode label. */
  let asked = -Infinity
  /** When insert mode last ended by losing the keyboard, and what took it then: a menu, or another window. */
  let stopped = -Infinity
  let resumes: "menu" | "window" | undefined
  let routed = Sessions.Routed()?.id
  /** Since when none is open. */
  let unrouted: number | undefined
  let front = true
  let returned = -Infinity
  let bounces: number[] = []

  /** The label beside the model, and the hint in an empty message box. */
  const mode = (on: Screen): [name: string, fill: Color, hint: string] => {
    switch (on.ev) {
      case "insert":
        return ["INSERT", "status-success", ""]
      case "select":
        return [on.lines ? "V-LINE" : "VISUAL", "status-warning", on.lines ? "y copies the lines, Esc cancels" : "y copies, Esc cancels"]
      case "away":
        return AWAY[on.field.kind]
      case "list":
        return ["NORMAL", "accent", "Enter opens the session, Ctrl+L goes back"]
      default:
        return ["NORMAL", "accent", "i to write, y copies the text the cursor is in, ? for all keys"]
    }
  }

  /** Lists of keys, in front of the cursor. */
  const covers = (on: Screen) => on.ev === "help" || on.ev === "leader"

  /** These take every key, through the sink. */
  const catching = (on: Screen) => on.ev === "wait" || covers(on) || on.ev === "hints" || on.ev === "select"

  const show = (next: Screen) => {
    const before = catching(screen)
    screen = next
    if (catching(next) || (before && next.ev !== "insert" && next.ev !== "away")) Layout.Focus(SINK)
    changed.Fire()
    // Its text changing is also what makes the composer draw the mode label again
    const hint = mode(next)[2]
    if (hint) Composer.SetGhostText(hint, { kind: "status" })
    else Composer.ClearGhostText()
  }

  const note = (message: string) => Toast.Show({ title: message, duration: 3 })

  /** Out of the message box: the plain keys work from here. */
  const leave = () => {
    // A picker takes its own Escape and may have closed on it just now; a composition does too
    if (!Composer.Focused() || Composer.Composing() || Composer.Picker()) return false
    if (System.Now() - pickerClosed < PICKER_MS) return false
    // Losing the keyboard tells the helper; see `FocusChanged`
    asked = -Infinity
    Layout.Focus(SINK)
    return true
  }

  const isAsked = () => System.Now() - asked < ASKED_MS

  /** The message box has the keyboard. Normal mode stays, unless that was for writing. */
  const focused = (clicked: boolean) => {
    if (!Composer.Focused() || Composer.Composing()) return
    const menu = resumes === "menu" && (Composer.Picker() || System.Now() - pickerClosed < PICKER_MS)
    const now = System.Now()
    bounces = bounces.filter((at) => now - at < 1000)
    if (clicked || menu || isAsked() || bounces.length >= MOST_BOUNCES) {
      resumes = undefined
      if (screen.ev !== "insert") show({ ev: "insert" })
      return
    }
    bounces.push(now)
    if (screen.ev === "insert") show({ ev: "idle" })
    Layout.Focus(SINK)
  }

  const receive = (line: string) => {
    let event: HelperEvent
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (event.ev === "note") return note(event.message)
    if (event.ev === "copy") {
      System.CopyText(event.text)
      return note(`Copied ${event.text.length.toLocaleString("en")} characters`)
    }
    if (event.ev === "escape") {
      if (Composer.Focused()) leave()
      else if (System.Now() - escaped > ESCAPE_MS) cancel()
      return
    }
    // What was clicked may have the keyboard now
    if (event.ev === "outside") {
      if (!event.above || !LISTS.test(Composer.Text())) leave()
      return
    }
    if (event.ev === "focus") return focused(event.clicked)
    if (event.ev === "held") return hold(event.keys)
    if (event.ev === "shortcuts") {
      // It may answer after the keys are up again
      if (held.length) shortcuts = event
      return changed.Fire()
    }
    if (event.ev === "space") {
      if (Composer.Focused() || catching(screen)) return
      Layout.Focus(SINK)
      return press("space")
    }
    if (event.ev === "fold") return fold(event)
    if (event.ev === "cross") return void cross(event.toward)
    if (event.ev === "terminal") return enterTerminal(event.id)
    if (event.ev === "page") {
      show({ ev: "away", field: { kind: "page" } })
      return void Layout.Focus(PAGE)
    }
    if (event.ev === "resize") return resize(event.pane, event.wider ? RESIZE_STEP : -RESIZE_STEP)
    // Neovim may run without showing, or in its own pane at the window's edge
    if (event.ev === "edge") {
      // First, so that taking the keyboard back can't take it from Neovim; the cursor is told again after this
      show({ ev: "idle" })
      if (event.toward === "right" && enterNeovim()) return
      return void (typed && compose())
    }
    // It answered before it heard that the message box has the keyboard again
    if (Composer.Focused()) return
    // Enter pressed a button, which took the keyboard
    if (event.ev === "clicked") return void Layout.Focus(SINK)
    if (covers(screen) && event.ev !== "away") under = event
    else show(event)
  }

  /** ⌘ or ⌃ went down by itself, others joined it, or all are up. */
  const hold = (keys: Modifier[]) => {
    held = keys
    shortcuts = undefined
    changed.Fire()
    if (!keys.length) return
    const session = Sessions.Routed()?.id
    const terminal = screen.ev === "away" && screen.field.kind === "terminal" ? screen.field : undefined
    // Without ⌘ a terminal gets the keys itself
    const own = terminal !== undefined && !keys.includes("cmd")
    const other = Neovim.Get()
    // The pane at the window's edge has no id, and which terminal Neovim runs in may not be known yet
    const at = session === undefined ? undefined : other?.terminal?.(session)
    const inNeovim = own && session !== undefined && (terminal.id === null || at === null || at === terminal.id)
    neovim = (inNeovim && other?.keys?.(session, true)) || []
    const ask = () => {
      const key = (id: string) => Commands.Keybind(id) ?? undefined
      send({
        op: "shortcuts",
        held: keys,
        width,
        tabs: own ? [] : Array.from({ length: 9 }, (_, i) => key(`tab.${i + 1}`) ?? ""),
        commands: [...COMMANDS, screen.ev === "insert" ? LEAVE : PANES].flatMap(({ id, title, button }) => {
          const bound = !own || id === "terminal.toggle" ? key(id) : undefined
          return bound ? [{ keys: bound, title, button }] : []
        }),
        neovim,
        left: !own && crossing("left") ? key(`${ctx.id}.pane-left`) : undefined,
        right: !own && crossing("right") ? key(`${ctx.id}.pane-right`) : undefined,
      })
    }
    ask()
    if (!inNeovim) return
    // Its answer comes a moment later
    task.spawn(async () => {
      for (const seconds of [0.06, 0.12, 0.25, 0.5]) {
        await task.wait(seconds)
        if (held !== keys) return
        const list = Neovim.Get()?.keys?.(session, false) ?? []
        if (JSON.stringify(list) === JSON.stringify(neovim)) continue
        neovim = list
        ask()
      }
    })
  }

  const enterNeovim = () => {
    const id = Sessions.Routed()?.id
    return id !== undefined && (Neovim.Get()?.focus(id) ?? false)
  }

  const enterTerminal = (terminal: string) => {
    const id = Sessions.Routed()?.id
    show(id ? { ev: "away", field: { kind: "terminal", id: terminal } } : { ev: "idle" })
    if (!id) return
    if (Neovim.Get()?.terminal?.(id) === terminal) enterNeovim()
    else Terminal.Select(id, terminal, true)
  }

  /** The conversation has what the panes beside it leave. The app has no way to size its sidebar from a plugin. */
  const resize = (pane: "sidebar" | "main" | "side", by: number) => {
    if (pane === "sidebar") return note("The sidebar can only be resized with the mouse")
    const id = Sessions.Routed()?.id
    if (Layout.RegionOpen()) Layout.ResizeSide(Layout.SideWidth() + (pane === "side" ? by : -by))
    else if (id) Neovim.Get()?.resize?.(id, -by)
  }

  /** Whole lines of what the helper says. */
  const reader = () => {
    let rest = ""
    return (text: string) => {
      const lines = (rest + text).split("\n")
      rest = lines.pop() ?? ""
      lines.forEach(receive)
    }
  }

  const program = (stopped: (message?: string) => void): Helper => {
    const started = ctx.GetService("Process").Spawn({ program: "/bin/sh", args: ["-c", HELPER], keepStdin: true })
    const read = reader()
    started.Output.Connect((stream, text) => void (stream === "stdout" && read(text)))
    // 3: it already said that accessibility is off
    started.Exited.Connect((exit) => stopped(exit.code === 3 ? undefined : "Keyboard navigation stopped. Run install.sh if its helper isn't built yet."))
    return { alive: () => started.Running(), send: (line) => void started.Write(line) }
  }

  const page = (stopped: (message?: string) => void): Helper => {
    const Http = ctx.GetService("Http")
    const read = reader()
    let gone = false
    const call = async (path: string, body?: string) => {
      // Without the proxy, or on a phone, there is no such script, and Web has no Vim keys
      const answer = await Http.FetchAsync({ url: PAGE_HELPER + path, method: "POST", body: body ?? "", timeout: 60 }).catch(() => undefined)
      if (!answer?.ok && !gone) {
        gone = true
        stopped()
      }
      return answer?.ok ? answer.text : ""
    }
    const started = call("start")
    task.spawn(async () => {
      await started
      while (!gone) read(await call("next"))
    })
    return { alive: () => !gone, send: (line) => task.spawn(async () => void (await call("send", line))) }
  }

  const start = (): Helper => {
    if (helper?.alive()) return helper
    const started: Helper = (web ? page : program)((message) => {
      if (helper !== started) return
      helper = undefined
      broken = true
      show({ ev: Composer.Focused() ? "insert" : "idle" })
      if (message) note(message)
    })
    helper = started
    follow(Composer.Focused())
    return started
  }

  const send = (request: Record<string, unknown>) => start().send(`${JSON.stringify(request)}\n`)

  /** Tells the helper which mode it is. In insert mode it also tells of Escape, which never reaches a plugin from the message box. */
  const follow = (typing: boolean) =>
    helper?.send(`${JSON.stringify(typing ? { op: "insert", asked: isAsked() } : { op: "normal", width })}\n`)

  const hints = (kind: Pick) => {
    pick = kind
    show({ ev: "wait" })
    send({ op: "hints", pick: kind, width })
  }

  const compose = () => {
    // On a page without a message box the keyboard stays
    if (!Composer.Active()) return
    asked = System.Now()
    Composer.Focus()
  }

  /** To the column beside this one. Neovim moves between its own splits, and hands over at its edge. */
  const cross = (toward: Toward): void | false => {
    const typing = Composer.Focused()
    if (typing) {
      if (Composer.Composing() || Composer.Picker()) return false
      if (toward === "right" && enterNeovim()) return
    }
    typed = typing
    show({ ev: "wait" })
    send({ op: "pane", toward, width, session: Sessions.Routed()?.id })
  }

  /** Whether Ctrl+H or Ctrl+L is ours. Other text fields keep both, and so does Neovim: it hands over at its own edge. */
  const crossing = (toward: Toward) => {
    if (Composer.Focused() || screen.ev !== "away") return true
    if (screen.field.kind === "page") return true
    if (toward === "right" || screen.field.kind === "text" || screen.field.id === null) return false
    const id = Sessions.Routed()?.id
    const nvim = id && Neovim.Get()?.terminal?.(id)
    return nvim !== null && nvim !== screen.field.id
  }

  /** Folds the step the cursor is in, or else its whole reply. */
  const fold = ({ how, steps, turn, message, seen }: Extract<HelperEvent, { ev: "fold" }>) => {
    const folds = Folds.Get()
    const session = Sessions.Routed()?.id
    if (!folds || !session) return note("Folding needs the Tool Output UI plugin")
    const step = folds.step(steps, how)
    // Between plugins, undefined arrives as null
    if (step) return send({ op: "folded", steps: [step] })
    // On the header of a step that has nothing to show
    if (steps.length && how !== "close") return
    const prompts = Timeline.Turns(session).filter(({ role }) => role === "user")
    // Counted from the end, as older ones may still have to load. Ids go up with time.
    const at = message ?? Timeline.ActiveMessage()
    const prompt = turn ? prompts[prompts.length - 1 - (turn[1] - turn[0])]?.messageId : prompts.filter(({ messageId }) => at && messageId <= at).pop()?.messageId
    if (!prompt) return
    folds.turn(session, prompt, how)
    if (!seen) Timeline.ScrollToMessage(session, prompt)
    send({ op: "folded", steps: [], turn, prompt })
  }

  const foldAll = (how: Fold) => {
    const session = Sessions.Routed()?.id
    const folds = Folds.Get()
    if (!folds || !session) return note("Folding needs the Tool Output UI plugin")
    folds.turn(session, undefined, how, Timeline.Turns(session)[0]?.messageId)
  }

  /** Takes away a list of keys; the cursor is where it was. */
  const uncover = () => {
    show(under ?? { ev: "idle" })
    under = undefined
    follow(false)
  }

  const cover = (on: Screen) => {
    if (screen.ev === "select") send({ op: "key", key: "Escape" })
    show(on)
  }

  /** What the keys of `FOLD` and `PANE` do. */
  const OWN: Record<string, () => void> = {
    "fold.toggle": () => send({ op: "fold", how: "toggle" }),
    "fold.open": () => send({ op: "fold", how: "open" }),
    "fold.close": () => send({ op: "fold", how: "close" }),
    "fold.open-all": () => foldAll("open"),
    "fold.close-all": () => foldAll("close"),
    "pane.left": () => cross("left"),
    "pane.right": () => cross("right"),
    "pane.narrower": () => send({ op: "key", key: "<" }),
    "pane.wider": () => send({ op: "key", key: ">" }),
  }

  const run = (id: string, types = false) => {
    if (covers(screen)) uncover()
    const own = OWN[id]
    if (own) return own()
    if (types) compose()
    try {
      if (Commands.Run(id)) return
    } catch {
      // Plugins may run only some of the app's commands; the helper presses the shortcut of the others
      const keys = Commands.Keybind(id)
      if (keys) return send({ op: "press", keys })
    }
    note("That can't be done here")
  }

  const entries = (group: Group | undefined) =>
    (group?.items ?? LEADER).filter((entry) => isGroup(entry) || !entry.unbound || Commands.Keybind(entry.id) !== null)

  /** The key after Space, z or Ctrl+W. */
  const choice = (key: string) => {
    if (screen.ev !== "leader") return
    if (key === "Escape") return uncover()
    if (key === "Backspace") return screen.group && !screen.group.alone ? show({ ev: "leader" }) : uncover()
    const chosen = choose(entries(screen.group), key)
    // Another key leaves the list open to look again
    if (!chosen) return
    if ("items" in chosen) show({ ev: "leader", group: chosen })
    else run(chosen.id, chosen.types)
  }

  const LETTERS: Record<string, () => void> = {
    f: () => hints("press"),
    s: () => hints("cursor"),
    Y: () => hints("copy"),
    S: () => hints("region"),
    i: compose,
    a: compose,
    "?": () => cover({ ev: "help" }),
    ":": () => run("command.palette"),
    space: () => cover({ ev: "leader" }),
    z: () => {
      // There is nothing to fold in a list or a selection
      if (screen.ev !== "read" && screen.ev !== "idle") return
      cover({ ev: "leader", group: FOLD })
    },
  }

  const press = (key: string) => {
    if (key === "Escape") {
      if (System.Now() - escaped < ESCAPE_MS) return
      escaped = System.Now()
    }
    if (screen.ev === "help") return uncover()
    if (screen.ev === "leader") return choice(key)
    // While letters are chosen every key is one of them
    const own = screen.ev === "hints" || screen.ev === "wait" ? undefined : LETTERS[key]
    if (own) own()
    else send({ op: "key", key })
  }

  // Commands work wherever no text field has the keyboard, and Settings > Shortcuts can change them.
  const bind = (id: string, title: string, key: string, run: () => void | false, enabled?: () => boolean) =>
    ctx.AddCommand({
      id,
      title: `Keys: ${title}`,
      section: "navigation",
      bind: key,
      hidden: true,
      // Bare keys still go to a focused text field; without this the app types them into the message box
      editable: true,
      enabled,
      run,
    })

  for (const [key, id, title, chord] of KEYS)
    bind(id, title, chord ?? key, () => {
      Layout.Focus(SINK)
      press(key)
    })
  for (const [toward, id, title, chord] of [
    ["left", "pane-left", "Move left: side panel, conversation, sidebar", "ctrl+h"],
    ["right", "pane-right", "Move right: sidebar, conversation, side panel", "ctrl+l"],
  ] as const) {
    // Switched off where it isn't ours: a terminal never gets a key that a command declined
    bind(id, title, chord, () => cross(toward), () => (changed.Version(), crossing(toward)))
  }

  /** Ends a selection, the letters or the key list. */
  const cancel = () => {
    if (!catching(screen)) return false
    Layout.Focus(SINK)
    press("Escape")
  }

  // The sink hears Escape itself, but a mouse click takes the keyboard from it
  ctx.AddCommand({
    id: "cancel",
    title: "Keys: Cancel the selection",
    section: "navigation",
    bind: "escape",
    editable: true,
    hidden: true,
    enabled: () => {
      changed.Version()
      return catching(screen)
    },
    run: cancel,
  })

  // Not in text fields, where it deletes a word, nor in a terminal
  ctx.AddCommand({
    id: "windows",
    title: "Keys: Move between panes or resize them (then h, l, < or >)",
    section: "navigation",
    bind: "ctrl+w",
    hidden: true,
    enabled: () => {
      changed.Version()
      return screen.ev !== "insert" && screen.ev !== "away"
    },
    run: () => {
      Layout.Focus(SINK)
      cover({ ev: "leader", group: PANE })
    },
  })

  // Vim's other Escape
  ctx.AddCommand({
    id: "leave",
    title: "Keys: Leave the message box, or cancel the selection",
    section: "navigation",
    bind: "ctrl+[",
    editable: true,
    hidden: true,
    run: () => (Composer.Focused() ? leave() : cancel()),
  })

  Composer.PickerChanged.Connect((open) => {
    if (!open) pickerClosed = System.Now()
    // One opened while writing goes back to that
    else resumes = screen.ev === "insert" || System.Now() - stopped < TOGETHER_MS ? "menu" : undefined
  })
  Composer.FocusChanged.Connect((on) => {
    if (!on && broken) return
    if (!on && screen.ev === "insert") stopped = System.Now()
    // The window came back; whether from another app is told in a moment
    const back = on && resumes === "window" && (!front || System.Now() - returned < TOGETHER_MS)
    if (back) asked = System.Now()
    // A new helper is told the mode as it starts, and a move between columns tells it itself
    if (helper?.alive()) void ((!on && screen.ev === "wait") || follow(on))
    else if (!broken) start()
    if (on) {
      // Else the helper tells whether it was a click
      if (broken || !helper?.alive() || isAsked()) show({ ev: "insert" })
      if (back) asked = -Infinity
    } else if (screen.ev === "insert") show({ ev: "idle" })
  })
  Sessions.RoutedChanged.Connect((session) => {
    if (!session) {
      unrouted ??= System.Now()
      return
    }
    // Between two sessions there can be none for a moment, and Desktop also says so as it draws. A new session has
    // none until its first message, which must not end the writing.
    const moved = routed !== session.id && (unrouted === undefined || System.Now() - unrouted < TOGETHER_MS)
    routed = session.id
    unrouted = undefined
    if (moved && screen.ev === "insert" && !isAsked()) focused(false)
  })
  ctx.FocusChanged.Connect((on) => {
    front = on
    if (on) returned = System.Now()
    else if (screen.ev === "insert" || System.Now() - stopped < TOGETHER_MS) resumes = "window"
    if (helper?.alive()) send({ op: on ? "return" : "blur" })
  })
  start()

  const chips = (on: Extract<Screen, { ev: "hints" }>) =>
    on.hints.map((hint) => {
      // Beside a text, so its first words stay readable; on a button's corner
      const back = pick === "copy" || pick === "cursor" ? hint.label.length * 7 + 14 : 2
      return ui.row(CHIP, { key: `h-${hint.label}`, pin: { left: Math.max(0, hint.x - back), top: Math.max(0, hint.y - 2) } }, [
        ui.text(hint.label.slice(0, on.typed.length).toUpperCase(), CHIP_TEXT, { color: "bg-base", opacity: 0.45 }),
        ui.text(hint.label.slice(on.typed.length).toUpperCase(), CHIP_TEXT, { color: "bg-base" }),
      ])
    })

  const caret = (at: Area | null) =>
    at ? [ui.box({ key: "caret", pin: { left: at[0], top: at[1] }, w: Math.max(at[2], 7), h: at[3], radius: 2, fill: "accent", opacity: 0.6 })] : []

  const marks = (on: Extract<Screen, { ev: "select" }>) => [
    ...on.areas.map(([left, top, w, h], i) =>
      ui.box({ key: `a-${i}`, pin: { left, top }, w, h, radius: 2, fill: "accent", opacity: 0.35 }),
    ),
    ...caret(on.caret),
  ]

  const listed = ([left, top, w, h]: Area) =>
    ui.box({ key: "row", pin: { left, top }, w, h, radius: 6, fill: "accent", opacity: 0.25 })

  const bar = (text: string) =>
    ui.row({ key: "bar", pin: { left: 0, right: 0, top: 56 }, justify: "center" }, [
      ui.row(BAR, [ui.text(text, { size: 12, weight: "medium", color: "bg-base" })]),
    ])

  /** Where a button's key goes, so that its icon and text stay in view: at the end of a whole row, such as a tab,
   *  on the lower edge of what is near the window's top, and on the upper edge of the rest. */
  const beside = ([x, y, w, h]: Area, height: number) =>
    w > h * 6
      ? { pin: { left: x, top: y }, w: w - 6, h, justify: "end" as const, align: "center" as const }
      : { pin: { left: x + w / 2 - 50, top: Math.max(0, y < height / 2 ? y + h - 9 : y - 9) }, w: 100, justify: "center" as const }

  const keycaps = (height: number) =>
    (shortcuts?.chips ?? []).map(({ at, keys }) =>
      ui.row({ key: `k-${keys}`, ...beside(at, height) }, [ui.row(KEYCAP, [ui.text(keys, CHIP_TEXT, { color: "bg-base" })])]),
    )

  /** Shortcuts that have no place on screen, in as many columns as fit. */
  const listing = (title: string, rows: Row[], room: number) => {
    const columns = Math.max(1, Math.min(4, Math.floor(room / 220), Math.ceil(rows.length / 4)))
    const length = Math.ceil(rows.length / columns)
    return ui.col(CARD, { w: Math.min(room, columns * 230), label: title }, [
      ui.text(title, { size: 12, weight: "semibold", color: "text-strong" }),
      ui.row({ gap: 16, align: "start", w: "full" }, [
        ...Array.from({ length: columns }, (_, column) =>
          ui.col({ key: `c-${column}`, gap: 5, grow: 1, w: 0 }, [
            ...rows.slice(column * length, (column + 1) * length).map(({ keys, title }) =>
              ui.row({ key: keys, gap: 8, align: "center", w: "full" }, [
                ui.row({ w: 44, shrink: false, justify: "end" }, [ui.row(KEYCAP, [ui.text(keys, CHIP_TEXT, { color: "bg-base" })])]),
                ui.text(title, { size: 12, color: "text-base", truncate: true, grow: 1 }),
              ]),
            ),
          ]),
        ),
      ]),
    ])
  }

  /** Such a list in the middle of the window, above the message box. */
  const more = (title: string, rows: Row[]) =>
    ui.row({ key: "rows", pin: { left: 0, right: 0, bottom: 170 }, justify: "center" }, [listing(title, rows, width - 48)])

  const overlay = (height: number) => {
    if (!shortcuts) return []
    const { neovim, pane } = shortcuts
    // Beside Neovim's own the app has one or two, so they share its list
    const rows = neovim.length ? [] : shortcuts.rows
    const with_ = held.map((key) => GLYPHS[key]).join(" ")
    const [left, top, w, h] = pane ?? [0, 0, width, height]
    return [
      ...keycaps(height),
      ...(rows.length ? [more(`More with ${with_}`, rows)] : []),
      ...(neovim.length
        ? [
            ui.row({ key: "neovim", pin: { left, bottom: Math.max(0, height - top - h) + 12 }, w, justify: "center" }, [
              listing(`Neovim with ${with_}`, [...neovim, ...shortcuts.rows], w - 24),
            ]),
          ]
        : []),
    ]
  }

  /** The keys that can follow Space, z or Ctrl+W, as the ones that can follow ⌘ or ⌃ while it is held. */
  const leader = (group: Group | undefined) => {
    const rows = entries(group).map((entry) => ({
      keys: entry.key === "space" ? "␣" : entry.key,
      title: isGroup(entry) ? `${entry.name}…` : entry.name,
    }))
    return more(group ? `${group.name}: more with ${group.alone ? "" : "Space "}${group.key}` : "More with Space", rows)
  }

  // OpenCode's own stop shortcut is Escape until the user moves it in Settings > Shortcuts
  const leaving = (): typeof HELP => {
    const stop = Commands.Keybind("prompt.stop")
    if (stop !== "⎋") return [["Esc", "Leave the message box"], ...(stop ? [[stop, "Stop the reply"] as [string, string]] : [])]
    return [
      ["Esc", "Leave the message box. OpenCode also stops a running reply"],
      ["Ctrl+[", "Leave it and let the reply run"],
    ]
  }

  const help = () =>
    ui.row({ key: "help", pin: { left: 0, right: 0, top: 96 }, justify: "center" }, [
      ui.col(CARD, { w: 440, label: "Keyboard navigation" }, [
        ui.text("Keyboard navigation", { size: 14, weight: "semibold", color: "text-strong" }),
        ...[...leaving(), ...HELP, ...(web ? [] : HELP_MAC)].map(([keys, what]) =>
          ui.row({ gap: 12, align: "start" }, [
            ui.text(keys, { size: 12, mono: true, w: 64, color: "text-strong" }),
            ui.text(what, { size: 12, color: "text-base", grow: 1, wrap: true }),
          ]),
        ),
      ]),
    ])

  ctx.AddSlot({
    id: "layer",
    at: "window.overlay",
    order: 100,
    render(view, props) {
      changed.Version()
      width = props.width ?? 0
      const now = screen
      return ui.box({ w: "full", h: "full" }, [
        ui.surface({
          key: SINK,
          // Past the edge, so its focus ring isn't seen. The app won't focus what is fully clear.
          pin: { left: -12, top: -12 },
          w: 4,
          h: 4,
          focusable: true,
          captureKeys: catching(now),
          onKeyDown: view.Handler((event) => {
            const { key: name, shift, ctrl, meta, alt } = event as unknown as SurfaceKeyEvent
            const key = name === " " || name === "Space" ? "space" : name
            if (ctrl && key === "[") return void cancel()
            if (ctrl && (key === "h" || key === "l")) return void cross(key === "h" ? "left" : "right")
            if (ctrl && key === "w") return cover({ ev: "leader", group: PANE })
            if (ctrl && (key === "d" || key === "u")) return press(key)
            if (!ctrl && !meta && !alt) press(shift && key.length === 1 ? (SHIFTED[key] ?? key.toUpperCase()) : key)
          }),
        }),
        ...(now.ev === "read" ? caret(now.caret) : []),
        ...(now.ev === "list" ? [listed(now.row)] : []),
        ...(now.ev === "hints" ? [...chips(now), bar(WHAT[pick])] : []),
        ...(now.ev === "select" ? marks(now) : []),
        ...(now.ev === "help" ? [help()] : []),
        ...(now.ev === "leader" ? [leader(now.group)] : []),
        ...overlay(props.height ?? 0),
      ])
    },
  })

  ctx.AddSlot({
    id: "mode",
    at: "composer.toolbar",
    order: 10,
    render(view) {
      changed.Version()
      // Without a helper there are no modes, and a phone has no keys
      if (web && (!helper?.alive() || Layout.Narrow())) return ui.spacer({ w: 0 })
      const [name, fill] = mode(screen)
      return ui.row(MODE, { fill, label: `Keyboard: ${name}`, onPress: view.Handler(() => void (Composer.Focused() ? leave() : compose())) }, [
        ui.text(name, MODE_TEXT),
      ])
    },
  })
})
