import type { JSX } from "solid-js"

type FileOpener = (path: string) => boolean

let desktopOpener: FileOpener | undefined

/** Desktop routes paths through `ctx.links.open`, which reaches the file viewer's LinkHandler. */
export function registerDesktopFileOpener(opener: FileOpener | undefined): void {
  desktopOpener = opener
}

/**
 * OpenCode's markdown roots carry `data-local-links` when their session can open files, and open
 * `a[data-local-link]` clicks in the file viewer. Tool cards sit outside those roots, so the nearest
 * one in the same timeline opens the path for them.
 */
function nearestLocalLinkRoot(from: Element): HTMLElement | undefined {
  for (let node = from.parentElement; node; node = node.parentElement) {
    const root = node.querySelector<HTMLElement>("[data-local-links]")
    if (root) return root
  }
  return undefined
}

export function openFileInViewer(path: string, from: Element): boolean {
  if (desktopOpener?.(path)) return true
  const root = nearestLocalLinkRoot(from)
  if (!root) return false
  const anchor = document.createElement("a")
  anchor.dataset.localLink = path
  anchor.hidden = true
  root.append(anchor)
  anchor.click()
  anchor.remove()
  return true
}

/**
 * Text that names one file: no line breaks, not a URL, and shaped like a path. A bare file name
 * (`README.md`) counts only when `bareNames` is set, e.g. for a value under a `path` key.
 */
export function looksLikeFilePath(value: string, bareNames = false): boolean {
  const v = value.trim()
  if (!v || v.length > 1024 || /[\n\r\t]/.test(v) || /^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return false
  if (/^(?:\/|~\/|\.{1,2}\/)/.test(v)) return !v.endsWith("/")
  if (!/^[\w.@-][\w.@ /-]*\.[A-Za-z0-9]{1,10}$/.test(v)) return false
  return bareNames || v.includes("/")
}

const PATH_KEYS = [
  "filePath",
  "file_path",
  "path",
  "Path",
  "AbsolutePath",
  "absolute_path",
  "TargetFile",
  "target_file",
  "notebook_path",
  "file",
  "filename",
] as const

/** The file a tool call works on, from whichever input key its provider uses. */
export function filePathFromInput(input: Record<string, unknown>): string | undefined {
  for (const key of PATH_KEYS) {
    const value = input[key]
    if (typeof value === "string" && looksLikeFilePath(value, true)) return value.trim()
  }
  return undefined
}

/** OpenCode's own merged file-change list (consecutive Write/Edit calls) names each file in its row. */
const NATIVE_FILE_NAME = '[data-component="apply-patch-tool"] [data-slot="apply-patch-file-name-container"]'

/** The path a native row shows, without the bidi isolation marks around its directory. */
function nativeRowPath(el: Element): string {
  return (el.textContent ?? "").replace(/[‎‏‪-‮⁦-⁩]/g, "").trim()
}

/**
 * Makes the file names in OpenCode's native file-change rows open the file. The name sits inside the
 * row's expand button, so a capture listener claims the click before the button sees it; the rest of
 * the row still expands the diff.
 */
export function startNativeFileLinks(): () => void {
  const target = (ev: Event): { el: Element; path: string } | undefined => {
    const el = ev.target instanceof Element ? ev.target.closest(NATIVE_FILE_NAME) : null
    if (!el) return undefined
    const path = nativeRowPath(el)
    return looksLikeFilePath(path, true) ? { el, path } : undefined
  }
  const onClick = (ev: MouseEvent): void => {
    if (ev.button !== 0 || ev.defaultPrevented) return
    const hit = target(ev)
    if (!hit || !openFileInViewer(hit.path, hit.el)) return
    ev.preventDefault()
    ev.stopPropagation()
  }
  const onOver = (ev: MouseEvent): void => {
    const hit = target(ev)
    if (hit && !hit.el.hasAttribute("title")) hit.el.setAttribute("title", `Open ${hit.path}`)
  }
  document.addEventListener("click", onClick, true)
  document.addEventListener("mouseover", onOver, true)
  return () => {
    document.removeEventListener("click", onClick, true)
    document.removeEventListener("mouseover", onOver, true)
  }
}

export function FileLink(props: {
  readonly path: string
  readonly class?: string
  readonly children: JSX.Element
}): JSX.Element {
  const open = (ev: Event): void => {
    ev.preventDefault()
    ev.stopPropagation()
    if (ev.currentTarget instanceof Element) openFileInViewer(props.path, ev.currentTarget)
  }
  return (
    <a
      class={props.class ? `octc-file-link ${props.class}` : "octc-file-link"}
      role="link"
      tabindex="0"
      title={`Open ${props.path}`}
      data-octc-file={props.path}
      on:click={open}
      on:keydown={(ev: KeyboardEvent) => {
        if (ev.key === "Enter") open(ev)
      }}
    >
      {props.children}
    </a>
  )
}
