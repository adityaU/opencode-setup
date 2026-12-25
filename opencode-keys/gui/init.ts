// Vimium-style keys. Thin glue: it catches keys and draws what the Rust helper (`oc-keys`) answers.
// The helper reads the window through macOS accessibility, since plugins can't see the app's own
// buttons and text; it also clicks, scrolls and follows the selection. See helper/src/protocol.rs.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Area = [x: number, y: number, w: number, h: number]
type Pick = "press" | "copy" | "select" | "region"

type HelperEvent =
  | { ev: "idle" }
  | { ev: "hints"; typed: string; hints: { label: string; x: number; y: number }[] }
  | { ev: "select"; lines: boolean; areas: Area[]; caret: Area | null }
  | { ev: "copy"; text: string }
  | { ev: "escape" }
  | { ev: "note"; message: string }

/** What is on screen. `wait` is the moment between a key and the helper's answer. */
type Screen = { ev: "idle" } | { ev: "wait" } | { ev: "help" } | Extract<HelperEvent, { ev: "hints" | "select" }>

/** Has the keyboard outside the message box. A plain element, so the app's shortcuts keep working. */
const REST = "ocx-keys-rest"
/** Has it while letters or a selection show, and takes every key. */
const SINK = "ocx-keys"
const HELPER = 'exec "$HOME/.local/bin/oc-keys"'
/** How long after `g` another `g` still goes to the top. */
const LEADER_MS = 800
/** An Escape this soon after a picker closed was meant for the picker. */
const PICKER_MS = 300

const WHAT: Record<Pick, string> = {
  press: "Type the letters to click",
  copy: "Type the letters to copy that text",
  select: "Type the letters to start selecting there",
  region: "Type the letters of the part to scroll",
}

const HELP: [keys: string, what: string][] = [
  ["i", "Back to the message box"],
  ["f", "Click anything by its letters"],
  ["j  k", "Scroll down, up"],
  ["d  u", "Half a page down, up"],
  ["gg  G", "Top, bottom"],
  ["s", "Choose which part scrolls"],
  ["y", "Copy a whole paragraph or code block"],
  ["v", "Select text, then y to copy"],
  ["", "While selecting: h j k l, w b e, 0 $, { }, gg G, V for lines, o for the other end"],
]

const CHIP = Object.freeze({ px: 4, py: 1, radius: 4, fill: "status-warning", border: "border-strong" })
const CHIP_TEXT = Object.freeze({ size: 11, weight: "semibold" as const, mono: true })
const BAR = Object.freeze({ px: 12, py: 6, radius: 99, gap: 8, fill: "surface-inverse", align: "center" as const })
const CARD = Object.freeze({ pad: 16, radius: 12, gap: 8, fill: "bg-strong", border: "border-base" })

export default plugin.defineWindow((ctx) => {
  const Commands = ctx.GetService("Commands")
  const Composer = ctx.GetService("Composer")
  const Layout = ctx.GetService("Layout")
  const Process = ctx.GetService("Process")
  const System = ctx.GetService("System")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  let screen: Screen = { ev: "idle" }
  let pick: Pick = "press"
  let width = 0
  let leader = 0
  let pickerClosed = 0
  let helper: ProcessHandle | undefined
  /** It stopped by itself; only a key starts it again, so its note isn't shown over and over. */
  let broken = false

  const show = (next: Screen) => {
    if (next.ev === "idle" && screen.ev !== "idle") Layout.Focus(REST)
    screen = next
    changed.Fire()
  }

  const note = (message: string) => Toast.Show({ title: message, duration: 3 })

  /** Out of the message box: the plain keys work from here. */
  const leave = () => {
    // A picker takes its own Escape and may have closed on it just now; a composition does too
    if (!Composer.Focused() || Composer.Composing() || Composer.Picker()) return false
    if (System.Now() - pickerClosed < PICKER_MS) return false
    start()
    Layout.Focus(REST)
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
    if (event.ev === "escape") return void leave()
    show(event)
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
    watch(Composer.Focused())
    return started
  }

  const send = (request: Record<string, unknown>) => void start().Write(`${JSON.stringify(request)}\n`)

  // Bare Escape never reaches a plugin from the message box, so the helper tells
  const watch = (on: boolean) => void helper?.Write(`${JSON.stringify({ op: "watch", on })}\n`)

  const hints = (kind: Pick) => {
    pick = kind
    show({ ev: "wait" })
    // Keys go to the sink from now on, so the letters typed next can't land in the message box
    Layout.Focus(SINK)
    send({ op: "hints", pick: kind, width })
  }

  const scroll = (by: "line" | "half" | "edge", toward: "up" | "down") => send({ op: "scroll", by, toward })

  /** A key while something is shown. */
  const press = (key: string) => {
    if (screen.ev === "help") return show({ ev: "idle" })
    send({ op: "key", key })
  }

  // Commands work wherever no text field has the keyboard, and Settings > Shortcuts can change them.
  const bind = (id: string, title: string, key: string, run: () => void) =>
    ctx.AddCommand({
      id,
      title: `Keys: ${title}`,
      section: "navigation",
      bind: key,
      hidden: true,
      // Bare keys still go to a focused text field; without this the app types them into the message box
      editable: true,
      run() {
        if (screen.ev !== "idle") return false
        run()
      },
    })

  bind("click", "Click by letters", "f", () => hints("press"))
  bind("copy", "Copy a text by letters", "y", () => hints("copy"))
  bind("select", "Select text", "v", () => hints("select"))
  bind("region", "Choose what scrolls", "s", () => hints("region"))
  bind("down", "Scroll down", "j", () => scroll("line", "down"))
  bind("up", "Scroll up", "k", () => scroll("line", "up"))
  bind("half-down", "Scroll half a page down", "d", () => scroll("half", "down"))
  bind("half-up", "Scroll half a page up", "u", () => scroll("half", "up"))
  bind("bottom", "Scroll to the bottom", "shift+g", () => scroll("edge", "down"))
  bind("top", "Scroll to the top (twice)", "g", () => {
    const now = System.Now()
    if (now - leader < LEADER_MS) {
      leader = 0
      scroll("edge", "up")
    } else leader = now
  })
  bind("compose", "Write a message", "i", () => Composer.Focus())
  bind("help", "Show all keys", "shift+/", () => {
    show({ ev: "help" })
    Layout.Focus(SINK)
  })

  // Vim's other Escape
  ctx.AddCommand({
    id: "leave",
    title: "Keys: Leave the message box",
    section: "navigation",
    bind: "ctrl+[",
    editable: true,
    hidden: true,
    run: () => leave(),
  })

  Composer.PickerChanged.Connect((open) => {
    if (!open) pickerClosed = System.Now()
  })
  Composer.FocusChanged.Connect((on) => {
    if (on && !broken) start()
    watch(on)
  })
  if (Composer.Focused()) start()

  const chips = (on: Extract<Screen, { ev: "hints" }>) =>
    on.hints.map((hint) => {
      // Beside a text, so its first words stay readable; on a button's corner
      const back = pick === "copy" || pick === "select" ? hint.label.length * 7 + 14 : 2
      return ui.row(CHIP, { key: `h-${hint.label}`, pin: { left: Math.max(0, hint.x - back), top: Math.max(0, hint.y - 2) } }, [
        ui.text(hint.label.slice(0, on.typed.length).toUpperCase(), CHIP_TEXT, { color: "bg-base", opacity: 0.45 }),
        ui.text(hint.label.slice(on.typed.length).toUpperCase(), CHIP_TEXT, { color: "bg-base" }),
      ])
    })

  const marks = (on: Extract<Screen, { ev: "select" }>) => [
    ...on.areas.map(([left, top, w, h], i) =>
      ui.box({ key: `a-${i}`, pin: { left, top }, w, h, radius: 2, fill: "accent", opacity: 0.35 }),
    ),
    ...(on.caret
      ? [ui.box({ key: "caret", pin: { left: on.caret[0], top: on.caret[1] }, w: on.caret[2], h: on.caret[3], radius: 2, fill: "accent", opacity: 0.8 })]
      : []),
  ]

  const bar = (text: string) =>
    ui.row({ key: "bar", pin: { left: 0, right: 0, bottom: 16 }, justify: "center" }, [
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
        ui.box({ key: REST, pin: { left: -12, top: -12 }, w: 4, h: 4, onPress: view.Handler(() => {}) }),
        ui.surface({
          key: SINK,
          // Past the edge, so its focus ring isn't seen. The app won't focus what is fully clear.
          pin: { left: -12, top: -12 },
          w: 4,
          h: 4,
          focusable: true,
          captureKeys: now.ev !== "idle",
          onKeyDown: view.Handler((event) => {
            const { key, ctrl, meta, alt } = event as unknown as SurfaceKeyEvent
            if (screen.ev !== "idle" && !ctrl && !meta && !alt) press(key)
          }),
        }),
        ...(now.ev === "hints" ? [...chips(now), bar(WHAT[pick])] : []),
        ...(now.ev === "select" ? [...marks(now), bar(`${now.lines ? "Selecting lines" : "Selecting"} · y copies · Esc cancels`)] : []),
        ...(now.ev === "help" ? [help()] : []),
      ])
    },
  })
})
