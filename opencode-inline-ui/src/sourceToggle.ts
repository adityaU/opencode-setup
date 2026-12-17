// One "widget source" toggle per reply, next to OpenCode's Copy response button, instead of a button beside every
// widget (which took a column of width from each one). Toggling sets data-ocui-source on the reply's text part;
// CSS swaps each widget in it for its JSON.

const ICON =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"><path d="m5.5 4.5-3.5 3.5 3.5 3.5m5-7 3.5 3.5-3.5 3.5"/></svg>'

function label(on: boolean): string {
  return on ? "Show widgets" : "Show widget source"
}

export function enhanceSourceToggles(root: ParentNode): void {
  for (const part of root.querySelectorAll<HTMLElement>('[data-component="text-part"]')) {
    const wrapper = part.querySelector<HTMLElement>(':scope > [data-slot="text-part-copy-wrapper"]')
    const hasWidget = Boolean(part.querySelector(".ocui-root"))
    const existing = wrapper?.querySelector<HTMLButtonElement>(":scope > .ocui-source-toggle")
    if (!wrapper || !hasWidget) {
      existing?.remove()
      continue
    }
    if (existing) continue

    const btn = document.createElement("button")
    btn.type = "button"
    btn.className = "ocui-source-toggle"
    // OpenCode styles its icon buttons from these attributes, so the toggle matches Copy response.
    btn.dataset.component = "icon-button-v2"
    btn.dataset.size = "small"
    btn.dataset.variant = "ghost-muted"
    btn.innerHTML = ICON
    const sync = () => {
      const on = part.dataset.ocuiSource === "true"
      btn.setAttribute("aria-pressed", String(on))
      btn.setAttribute("aria-label", label(on))
      btn.title = label(on)
    }
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation()
      if (part.dataset.ocuiSource === "true") delete part.dataset.ocuiSource
      else part.dataset.ocuiSource = "true"
      sync()
    })
    sync()
    const copy = wrapper.firstElementChild
    copy ? copy.after(btn) : wrapper.prepend(btn)
  }
}
