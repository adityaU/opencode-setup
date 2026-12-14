import { Plugin, Style } from "@opencode/plugin/gui"
import { onCleanup } from "solid-js"
import css from "./projectColors.css?inline"
import { startProjectColors } from "./projectColors.js"

export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)
    if (typeof document === "undefined") return
    let stop: (() => void) | undefined
    const start = () => {
      stop ??= startProjectColors()
    }
    if (document.body) start()
    else document.addEventListener("DOMContentLoaded", start, { once: true })
    onCleanup(() => {
      document.removeEventListener("DOMContentLoaded", start)
      stop?.()
    })
  },
})
