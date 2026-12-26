// The PDF page the file panel embeds (`/_inline-ui/pdf/view?path=…`), drawn by pdf.js. The app's embedded
// browser has a PDF viewer of its own, but nothing outside can read its page or set its zoom, so the panel's
// floating bar can't drive it. The plugin calls `window.ocPdf`; the page posts its state back.

import * as pdfjs from "pdfjs-dist"
import { EventBus, FindState, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs"
import "pdfjs-dist/web/pdf_viewer.css"
import "./view.css"

const ASSETS = "/_inline-ui/pdf/"
const MIN_SCALE = 0.1
const MAX_SCALE = 8
const COLORS = ["bg", "surface", "text", "muted", "border", "accent"] as const

type Host = { postMessage(payload: unknown): void }
type FindEvent = { state?: number; matchesCount?: { current: number; total: number } }

pdfjs.GlobalWorkerOptions.workerSrc = `${ASSETS}worker.js`

function el<T extends HTMLElement>(id: string): T {
  const found = document.getElementById(id)
  if (!found) throw new Error(`#${id} is missing`)
  return found as T
}

const scroll = el<HTMLDivElement>("scroll")
const message = el("message")
const findBar = el<HTMLFormElement>("find")
const findText = el<HTMLInputElement>("find-text")
const findCount = el("find-count")

const eventBus = new EventBus()
const linkService = new PDFLinkService({ eventBus, externalLinkTarget: LinkTarget.BLANK })
const findController = new PDFFindController({ eventBus, linkService })
const viewer = new PDFViewer({ container: scroll, viewer: el<HTMLDivElement>("viewer"), eventBus, linkService, findController, removePageBorders: true, maxCanvasPixels: 2 ** 25 })
linkService.setViewer(viewer)

function post(payload: Record<string, unknown>): void {
  const host = (window as unknown as { opencode?: Host }).opencode
  host?.postMessage(payload)
}

let ready = false
let posted = ""
function report(): void {
  if (!ready) return
  const state = { type: "pdf", page: viewer.currentPageNumber, pages: viewer.pagesCount, scale: Math.round(viewer.currentScale * 100), fit: viewer.currentScaleValue === "page-width" }
  const key = JSON.stringify(state)
  if (key === posted) return
  posted = key
  post(state)
}

/** The colours arrive in the address at first, and by `colors` when the theme changes. */
function setColors(values: Record<string, string>): void {
  for (const name of COLORS) {
    const value = values[name]
    if (value && /^#[0-9a-f]{6,8}$/i.test(value)) document.documentElement.style.setProperty(`--${name}`, value)
  }
  document.documentElement.classList.toggle("light", values.light === "1")
}

function zoom(factor: number, origin?: [number, number]): void {
  const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, viewer.currentScale * factor))
  if (origin) viewer.updateScale({ scaleFactor: next / viewer.currentScale, origin, drawingDelay: 200 })
  else viewer.currentScale = next
}

function openFind(): void {
  findBar.hidden = false
  findText.focus()
  findText.select()
}
function closeFind(): void {
  findBar.hidden = true
  eventBus.dispatch("findbarclose", { source: window })
  scroll.focus()
}
function search(type: "" | "again", back = false): void {
  eventBus.dispatch("find", { source: window, type, query: findText.value, caseSensitive: false, entireWord: false, highlightAll: true, findPrevious: back, matchDiacritics: false })
}

const api = {
  /** The state now, for a caller that missed the messages. */
  state: () => posted,
  page: (n: number) => { viewer.currentPageNumber = Math.min(viewer.pagesCount, Math.max(1, Math.round(n))) },
  zoomIn: () => zoom(1.2),
  zoomOut: () => zoom(1 / 1.2),
  fit: () => { viewer.currentScaleValue = "page-width" },
  find: openFind,
  colors: setColors,
}
;(window as unknown as { ocPdf: typeof api }).ocPdf = api

function showCount(ev: FindEvent): void {
  const { current = 0, total = 0 } = ev.matchesCount ?? {}
  findCount.textContent = !findText.value ? "" : total ? `${current} of ${total}` : ev.state === FindState.PENDING ? "" : "None"
}
eventBus.on("updatefindmatchescount", showCount)
eventBus.on("updatefindcontrolstate", showCount)
eventBus.on("pagechanging", report)
eventBus.on("scalechanging", report)

findText.addEventListener("input", () => search(""))
findBar.addEventListener("submit", (ev) => {
  ev.preventDefault()
  search("again")
})
el("find-prev").addEventListener("click", () => search("again", true))
el("find-close").addEventListener("click", closeFind)

window.addEventListener("keydown", (ev) => {
  const mod = ev.metaKey || ev.ctrlKey
  if (mod && ev.key === "f") openFind()
  else if (mod && (ev.key === "=" || ev.key === "+")) api.zoomIn()
  else if (mod && ev.key === "-") api.zoomOut()
  else if (mod && ev.key === "0") api.fit()
  else if (ev.key === "Escape" && !findBar.hidden) closeFind()
  else if (ev.key === "Enter" && ev.shiftKey && ev.target === findText) search("again", true)
  else return
  ev.preventDefault()
})

// A trackpad pinch arrives as a wheel with Ctrl held
scroll.addEventListener("wheel", (ev) => {
  if (!ev.ctrlKey && !ev.metaKey) return
  ev.preventDefault()
  zoom(Math.exp(-ev.deltaY * (ev.deltaMode === 0 ? 0.01 : 0.1)), [ev.clientX, ev.clientY])
}, { passive: false })

// Web links open in the person's browser, not in this small view
document.addEventListener("click", (ev) => {
  const link = ev.target instanceof Element ? ev.target.closest("a") : null
  if (!link || !/^(https?|mailto):/i.test(link.href) || link.origin === location.origin) return
  ev.preventDefault()
  post({ type: "link", url: link.href })
}, true)

// A resized panel keeps the page fitted to its width
let width = scroll.clientWidth
new ResizeObserver(() => {
  if (!ready || scroll.clientWidth === width) return
  width = scroll.clientWidth
  if (viewer.currentScaleValue === "page-width") viewer.currentScaleValue = "page-width"
  viewer.update()
}).observe(scroll)

function askPassword(answer: (password: string) => void, reason: number): void {
  const box = el("password")
  const text = el<HTMLInputElement>("password-text")
  if (reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD) el("password-label").textContent = "That password didn't work. Try again."
  box.hidden = false
  text.value = ""
  text.focus()
  const form = box.querySelector("form")
  if (form) form.onsubmit = (ev) => {
    ev.preventDefault()
    box.hidden = true
    answer(text.value)
  }
}

async function open(): Promise<void> {
  const start = new URLSearchParams(location.hash.slice(1))
  setColors(Object.fromEntries(start))
  const task = pdfjs.getDocument({
    url: `/_inline-ui/preview${location.search}`,
    cMapUrl: `${ASSETS}cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${ASSETS}standard_fonts/`,
    wasmUrl: `${ASSETS}wasm/`,
    iccUrl: `${ASSETS}iccs/`,
  })
  task.onPassword = askPassword
  const doc = await task.promise
  const page = Number(start.get("page"))
  eventBus.on("pagesinit", () => {
    viewer.currentScaleValue = "page-width"
    if (page > 1) api.page(page)
    ready = true
    message.hidden = true
    report()
    scroll.focus()
  })
  viewer.setDocument(doc)
  linkService.setDocument(doc)
}

open().catch((err: unknown) => {
  message.textContent = `This PDF couldn't be opened: ${err instanceof Error ? err.message : String(err)}`
  post({ type: "error" })
})
