// The details pane at its end of the socket: it draws the step OpenCode sends, and asks for the rest.

import type { Socket } from "node:net"
import { getTreeSitterClient, type CliRenderer } from "@opentui/core"
import { createRoot, createSignal } from "solid-js"
import type { ToolRecord } from "../../gui/classify.ts"
import { roundScreen } from "../../../opencode-inline-ui/tui/corners.ts"
import { resolvePalette } from "../../../opencode-inline-ui/tui/theme.ts"
import { receive, send, unpackLook, type FromPane, type ToPane } from "./link.ts"
import { createView, type Look } from "./view.ts"

export function runPane(renderer: CliRenderer, link: Socket, { zoom, quit }: { readonly zoom: () => void; readonly quit: () => void }): void {
  link.on("error", quit)
  link.on("close", quit)
  const tell = (message: FromPane): void => void send(link, message)

  createRoot(() => {
    const [step, setStep] = createSignal<ToolRecord>()
    const [look, setLook] = createSignal<Look>()
    const [width, setWidth] = createSignal(renderer.width)
    const [focused, setFocused] = createSignal(false)
    renderer.on("resize", () => setWidth(renderer.width))
    renderer.on("focus", () => setFocused(true))
    renderer.on("blur", () => setFocused(false))
    roundScreen(renderer, () => look()?.palette ?? resolvePalette(undefined, "dark"))

    const view = createView(renderer, {
      step,
      look,
      width,
      focused,
      move: (by) => tell({ k: "move", by }),
      openTarget: (target) => tell({ k: "open", target }),
      copyText: (text, label = "text") => tell({ k: "copy", text, label }),
      zoom,
      close() {
        if (focused()) tell({ k: "leave" })
        link.end()
      },
    })
    renderer.root.add(view.root)
    renderer.keyInput.on("keypress", (key) => {
      // It gets keys only while it has the keyboard, also where the terminal doesn't tell of that
      setFocused(true)
      if (view.press(key)) key.preventDefault()
    })
    receive<ToPane>(link, (message) => {
      if (message.k === "step") return void setStep(message.rec)
      const next = unpackLook(message, renderer.nativeScene)
      renderer.setBackgroundColor(next.palette.bg)
      setLook({ ...next, treeSitterClient: getTreeSitterClient() })
    })
  })
}
