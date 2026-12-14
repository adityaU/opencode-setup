// OpenCode draws every project avatar gray unless the project has a colour set. Avatars only show
// the project's initial, so the colour is keyed by that letter: different letters get different
// colours, and the colours come from the theme's own avatar palette. Red is left out because the
// tabs already use it for failures.
const PALETTE = ["blue", "green", "orange", "purple", "cyan", "pink", "yellow"] as const

export type ProjectColor = (typeof PALETTE)[number]

export function colorForInitial(initial: string): ProjectColor | undefined {
  const code = initial.trim().toLowerCase().codePointAt(0)
  return code === undefined ? undefined : PALETTE[code % PALETTE.length]
}

function paint(root: ParentNode): void {
  const surfaces = root.querySelectorAll<HTMLElement>('[data-slot="project-avatar-surface"][data-variant="gray"]')
  for (const surface of surfaces) {
    if (surface.hasAttribute("data-has-image")) continue
    const initial = surface.querySelector('[data-slot="project-avatar-initial"]')?.textContent ?? ""
    const color = colorForInitial(initial)
    if (!color) delete surface.dataset.projectColor
    else if (surface.dataset.projectColor !== color) surface.dataset.projectColor = color
  }
}

/** Colours project avatars now and as OpenCode renders new ones. Returns a stop function. */
export function startProjectColors(): () => void {
  paint(document)
  let scheduled = false
  const observer = new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    window.requestAnimationFrame(() => {
      scheduled = false
      paint(document)
    })
  })
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["data-variant", "data-has-image"],
  })
  return () => observer.disconnect()
}
