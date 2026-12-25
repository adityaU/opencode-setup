// Vimium-style keys. Thin glue: it catches keys and draws what the Rust helper (`oc-keys`) answers.
// The helper reads the window through macOS accessibility, since plugins can't see the app's own
// buttons and text; it also clicks, scrolls and follows the selection. See helper/src/protocol.rs.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Area = [x: number, y: number, w: number, h: number]
type Pick = "press" | "copy" | "cursor" | "region"

type HelperEvent =
  | { ev: "idle" }
  | { ev: "read"; caret: Area | null; block: Area | null }
  | { ev: "list"; row: Area }
  | { ev: "away"; field: { kind: "text" } | { kind: "page" } | { kind: "terminal"; id: string | null } }
  | { ev: "hints"; typed: string; hints: { label: string; x: number; y: number }[] }
  | { ev: "select"; lines: boolean; areas: Area[]; caret: Area | null }
  | { ev: "terminal"; id: string }
  | { ev: "page" }
  | { ev: "edge"; toward: Toward }
  | { ev: "resize"; pane: "sidebar" | "main" | "side"; wider: boolean }
  | { ev: "copy"; text: string }
  | { ev: "escape" }
  | { ev: "note"; message: string }

type Toward = "left" | "right"

/** What is on screen. `insert`: the message box has the keyboard. `wait`: letters are on their way. */
type Screen =
  | { ev: "insert" }
  | { ev: "wait" }
  | { ev: "help" }
  | Extract<HelperEvent, { ev: "idle" | "read" | "list" | "away" | "hints" | "select" }>

/** Has the keyboard in normal mode. The app's Cmd shortcuts pass it, except while it takes every key. */
const SINK = "ocx-keys"
/** A web page in the side panel. The app keeps pages from plugins; the extension in `page/` has the keys there. */
const PAGE = "browser-surface"
const HELPER = 'exec "$HOME/.local/bin/oc-keys"'
/** An Escape this soon after a picker closed was meant for the picker. */
const PICKER_MS = 300
/** Escape can arrive both as a key and from the helper; within this it is the same press. */
const ESCAPE_MS = 250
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

const HELP: [keys: string, what: string][] = [
  ["i  a", "Back to the message box"],
  ["Ctrl+H L", "Sidebar, conversation, side panel and Neovim"],
  ["h j k l", "Move the cursor. Also w b e, 0 $, { }"],
  ["d  u", "Half a page down, up"],
  ["gg  G", "Top, bottom"],
  ["y", "Copy the marked paragraph, code block or tool header"],
  ["v  V", "Select text or whole lines, then y copies. o goes to the other end"],
  ["s", "Put the cursor anywhere by its letters"],
  ["f", "Click anything by its letters. In a web page this needs our browser extension"],
  ["Y", "Copy any text by its letters"],
  ["S", "Choose which scrolling part to move in"],
  ["<  >", "Make this pane narrower, wider. Also after Ctrl+W"],
  ["Enter  o", "In the sidebar: open the marked row"],
]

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
  ["y", "yank", "Copy the marked text"],
  ["o", "open", "Open the marked row"],
  ["f", "click", "Click by letters"],
  ["s", "jump", "Put the cursor by letters"],
  ["Y", "copy", "Copy a text by letters", "shift+y"],
  ["S", "region", "Choose the part to move in", "shift+s"],
  ["<", "narrower", "Make this pane narrower", "shift+,"],
  [">", "wider", "Make this pane wider", "shift+."],
  ["i", "compose", "Write a message"],
  ["a", "append", "Write a message"],
  ["?", "help", "Show all keys", "shift+/"],
]

/** What Shift types on the keys above, for key events that only say the key. */
const SHIFTED: Record<string, string> = { "4": "$", "[": "{", "]": "}", "/": "?", ",": "<", ".": ">" }

const CHIP = Object.freeze({ px: 4, py: 1, radius: 4, fill: "status-warning", border: "border-strong" })
const CHIP_TEXT = Object.freeze({ size: 11, weight: "semibold" as const, mono: true })
const BAR = Object.freeze({ px: 12, py: 6, radius: 99, gap: 8, fill: "surface-inverse", align: "center" as const })
const MODE = Object.freeze({ px: 6, h: 20, radius: 4, align: "center" as const, shrink: false })
const MODE_TEXT = Object.freeze({ size: 10, weight: "semibold" as const, mono: true, color: "bg-base" as const })
const CARD = Object.freeze({ pad: 16, radius: 12, gap: 8, fill: "bg-strong", border: "border-base" })

/** What the Neovim plugin offers others. */
interface Neovim {
  /** Moves the keyboard to its leftmost split; false when the session has no Neovim. */
  focus(sessionID: string): boolean
  /** The terminal it runs in; null when it isn't known which. */
  terminal?(sessionID: string): string | null | undefined
  /** Makes its own pane at the window's edge wider or narrower; false when it isn't open. */
  resize?(sessionID: string, by: number): boolean
}

export default plugin.defineWindow((ctx) => {
  const Commands = ctx.GetService("Commands")
  const Composer = ctx.GetService("Composer")
  const Layout = ctx.GetService("Layout")
  const Neovim = ctx.GetService("Contracts").Use<Neovim>("opencode-nvim")
  const Process = ctx.GetService("Process")
  const Sessions = ctx.GetService("Sessions")
  const System = ctx.GetService("System")
  const Terminal = ctx.GetService("Terminal")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  let screen: Screen = { ev: Composer.Focused() ? "insert" : "idle" }
  let pick: Pick = "press"
  let width = 0
  let pickerClosed = 0
  let escaped = 0
  /** Ctrl+W was pressed; the next key is about the panes. */
  let windows = false
  let helper: ProcessHandle | undefined
  /** It stopped by itself; only a key starts it again, so its note isn't shown over and over. */
  let broken = false
  /** The last move between columns began in the message box. */
  let typed = false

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
        return ["NORMAL", "accent", "i to write, y copies the marked text, ? for all keys"]
    }
  }

  /** These take every key, through the sink. */
  const catching = (on: Screen) => on.ev === "wait" || on.ev === "help" || on.ev === "hints" || on.ev === "select"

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
    Layout.Focus(SINK)
    return true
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
    show(event)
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

  const start = (): ProcessHandle => {
    if (helper?.Running()) return helper
    const started = Process.Spawn({ program: "/bin/sh", args: ["-c", HELPER], keepStdin: true })
    let rest = ""
    started.Output.Connect((stream, text) => {
      if (stream !== "stdout") return
      const lines = (rest + text).split("\n")
      rest = lines.pop() ?? ""
      lines.forEach(receive)
    })
    started.Exited.Connect((exit) => {
      if (helper !== started) return
      helper = undefined
      broken = true
      show({ ev: "idle" })
      // 3: it already said that accessibility is off
      if (exit.code !== 3) note("Keyboard navigation stopped. Run install.sh if its helper isn't built yet.")
    })
    helper = started
    follow(Composer.Focused())
    return started
  }

  const send = (request: Record<string, unknown>) => void start().Write(`${JSON.stringify(request)}\n`)

  /** Tells the helper which mode it is. In insert mode it also tells of Escape, which never reaches a plugin from the message box. */
  const follow = (typing: boolean) =>
    void helper?.Write(`${JSON.stringify(typing ? { op: "insert" } : { op: "normal", width })}\n`)

  const hints = (kind: Pick) => {
    pick = kind
    show({ ev: "wait" })
    send({ op: "hints", pick: kind, width })
  }

  const compose = () => {
    // On a page without a message box the keyboard stays
    if (Composer.Active()) Composer.Focus()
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

  const LETTERS: Record<string, () => void> = {
    f: () => hints("press"),
    s: () => hints("cursor"),
    Y: () => hints("copy"),
    S: () => hints("region"),
    i: compose,
    a: compose,
    "?": () => show({ ev: "help" }),
  }

  const press = (key: string) => {
    if (windows) {
      // Vim's window keys
      windows = false
      if (key === "h" || key === "l") return cross(key === "h" ? "left" : "right")
      if (key !== "<" && key !== ">") return
    }
    if (key === "Escape") {
      if (System.Now() - escaped < ESCAPE_MS) return
      escaped = System.Now()
    }
    if (screen.ev === "help") {
      show({ ev: "idle" })
      return follow(false)
    }
    const own = catching(screen) ? undefined : LETTERS[key]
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
      windows = true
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
  })
  Composer.FocusChanged.Connect((on) => {
    if (!on && broken) return
    // A new helper is told the mode as it starts, and a move between columns tells it itself
    if (helper?.Running()) void ((!on && screen.ev === "wait") || follow(on))
    else if (!broken) start()
    windows = false
    if (on) show({ ev: "insert" })
    else if (screen.ev === "insert") show({ ev: "idle" })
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

  /** The cursor, and a line beside the text `y` copies. No fill: that would look selected. */
  const reading = ({ block, caret: at }: Extract<Screen, { ev: "read" }>) => [
    ...(block
      ? [
          ui.box({ key: "rule", pin: { left: block[0] - 8, top: block[1] }, w: 2, h: block[3], radius: 1, fill: "accent" }),
        ]
      : []),
    ...caret(at),
  ]

  const listed = ([left, top, w, h]: Area) =>
    ui.box({ key: "row", pin: { left, top }, w, h, radius: 6, fill: "accent", opacity: 0.25 })

  const bar = (text: string) =>
    ui.row({ key: "bar", pin: { left: 0, right: 0, top: 56 }, justify: "center" }, [
      ui.row(BAR, [ui.text(text, { size: 12, weight: "medium", color: "bg-base" })]),
    ])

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
        ...[...leaving(), ...HELP].map(([keys, what]) =>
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
            const { key, shift, ctrl, meta, alt } = event as unknown as SurfaceKeyEvent
            if (ctrl && key === "[") return void cancel()
            if (ctrl && (key === "h" || key === "l")) return void cross(key === "h" ? "left" : "right")
            if (ctrl && key === "w") return void (windows = true)
            if (ctrl && (key === "d" || key === "u")) return press(key)
            if (!ctrl && !meta && !alt) press(shift && key.length === 1 ? (SHIFTED[key] ?? key.toUpperCase()) : key)
          }),
        }),
        ...(now.ev === "read" ? reading(now) : []),
        ...(now.ev === "list" ? [listed(now.row)] : []),
        ...(now.ev === "hints" ? [...chips(now), bar(WHAT[pick])] : []),
        ...(now.ev === "select" ? marks(now) : []),
        ...(now.ev === "help" ? [help()] : []),
      ])
    },
  })

  ctx.AddSlot({
    id: "mode",
    at: "composer.toolbar",
    order: 10,
    render(view) {
      changed.Version()
      const [name, fill] = mode(screen)
      return ui.row(MODE, { fill, label: `Keyboard: ${name}`, onPress: view.Handler(() => void (Composer.Focused() ? leave() : compose())) }, [
        ui.text(name, MODE_TEXT),
      ])
    },
  })
})
