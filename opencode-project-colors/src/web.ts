// Entry for OpenCode Web, which loads plugins only through the inline-ui proxy bundle.
import "./projectColors.css"
import { startProjectColors } from "./projectColors.js"

export function startProjectColorsWeb(): void {
  // Desktop loads the GUI plugin entry instead.
  if ("__OPENCODE_DESKTOP__" in window) return
  if (document.body) startProjectColors()
  else document.addEventListener("DOMContentLoaded", () => startProjectColors(), { once: true })
}
