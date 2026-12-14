import { render } from "solid-js/web"
import { UniversalFilePreview } from "./filePreview.js"
import { getUniversalPreviewSpec } from "./filePreviewFormats.js"
import { getWorkspaceDirectory } from "./toolStore.js"

interface MountedFilePreview {
  readonly path: string
  readonly directory: string
  readonly textSourceCapable: boolean
  readonly hostEl: HTMLDivElement
  readonly toggleBtn?: HTMLButtonElement
  readonly dispose: () => void
  mode: "preview" | "source"
}

const mountedViews = new WeakMap<HTMLElement, MountedFilePreview>()
const trackedViews = new Set<HTMLElement>()

function unmountArtifactPreview(view: HTMLElement): void {
  const existing = mountedViews.get(view)
  if (!existing) return
  existing.dispose()
  existing.hostEl.remove()
  existing.toggleBtn?.remove()
  delete view.dataset.ocfpEnhanced
  delete view.dataset.ocfpMode
  mountedViews.delete(view)
  trackedViews.delete(view)
}

function resolveArtifactPath(view: HTMLElement): string | undefined {
  const filenameEl = view.querySelector<HTMLElement>('[data-slot="artifact-filename"]')
  const fromTitle = filenameEl?.getAttribute("title")?.trim()
  if (fromTitle) return fromTitle

  const dirText = view.querySelector<HTMLElement>('[data-slot="artifact-filename-directory"]')?.textContent?.trim() ?? ""
  const nameText = view.querySelector<HTMLElement>('[data-slot="artifact-filename-name"]')?.textContent?.trim() ?? ""
  if (nameText) {
    return dirText ? `${dirText.replace(/\/+$/, "")}/${nameText}` : nameText
  }
  return undefined
}

function syncMode(view: HTMLElement, state: MountedFilePreview): void {
  view.dataset.ocfpMode = state.mode
  if (state.toggleBtn) {
    state.toggleBtn.textContent = state.mode === "preview" ? "Source" : "Preview"
    state.toggleBtn.setAttribute(
      "title",
      state.mode === "preview" ? "Switch to raw source view" : "Switch to visual preview",
    )
  }
}

function enhanceArtifactView(view: HTMLElement): void {
  const rawPath = resolveArtifactPath(view)
  if (!rawPath) {
    unmountArtifactPreview(view)
    return
  }

  const spec = getUniversalPreviewSpec(rawPath)
  if (!spec) {
    unmountArtifactPreview(view)
    return
  }

  const dir = getWorkspaceDirectory() ?? ""
  const existing = mountedViews.get(view)
  if (
    existing &&
    existing.path === rawPath &&
    existing.directory === dir &&
    existing.hostEl.isConnected
  ) {
    // Re-attach toolbar toggle if OpenCode re-rendered toolbar actions
    if (existing.toggleBtn && !existing.toggleBtn.isConnected) {
      const actions = view.querySelector<HTMLElement>('[data-slot="artifact-toolbar-actions"]')
      if (actions) actions.prepend(existing.toggleBtn)
    }
    return
  }

  unmountArtifactPreview(view)

  const hostEl = document.createElement("div")
  hostEl.className = "ocfp-host"
  view.dataset.ocfpEnhanced = "true"
  view.dataset.ocfpMode = "preview"
  view.appendChild(hostEl)

  let toggleBtn: HTMLButtonElement | undefined
  if (spec.textSourceCapable) {
    const actions = view.querySelector<HTMLElement>('[data-slot="artifact-toolbar-actions"]')
    if (actions) {
      toggleBtn = document.createElement("button")
      toggleBtn.type = "button"
      toggleBtn.className = "ocfp-toolbar-toggle"
      actions.prepend(toggleBtn)
    }
  }

  const dispose = render(
    () => <UniversalFilePreview path={rawPath} directory={dir || undefined} />,
    hostEl,
  )

  const state: MountedFilePreview = {
    path: rawPath,
    directory: dir,
    textSourceCapable: spec.textSourceCapable,
    hostEl,
    toggleBtn,
    dispose,
    mode: "preview",
  }

  if (toggleBtn) {
    toggleBtn.addEventListener("click", (ev) => {
      ev.stopPropagation()
      state.mode = state.mode === "preview" ? "source" : "preview"
      syncMode(view, state)
    })
  }
  syncMode(view, state)

  mountedViews.set(view, state)
  trackedViews.add(view)
}

function cleanupDisconnectedViews(): void {
  for (const view of trackedViews) {
    if (!view.isConnected) {
      unmountArtifactPreview(view)
    }
  }
}

export function scanArtifactViews(root: ParentNode = document): void {
  const views = root.querySelectorAll<HTMLElement>('[data-slot="artifact-view"]')
  for (const view of views) {
    enhanceArtifactView(view)
  }
  cleanupDisconnectedViews()
}

export function startFilePreviewEnhancer(): () => void {
  let scheduled = false
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    window.requestAnimationFrame(() => {
      scheduled = false
      scanArtifactViews(document)
    })
  }

  scanArtifactViews(document)

  const observer = new MutationObserver(() => schedule())
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["title", "data-source-only"],
  })

  return () => {
    observer.disconnect()
    for (const view of Array.from(trackedViews)) {
      unmountArtifactPreview(view)
    }
  }
}
