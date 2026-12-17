import { render } from "solid-js/web"
import "./styles.css"
import "./widgetsExtra.css"
import "./web.css"
import "./toolCards.css"
import "./filePreview.css"
import "./usagePanel.css"
import "./mobileLayout.css"
import { startMobileLayout } from "./mobileLayout.js"
import { startFilePreviewEnhancer } from "./filePreviewEnhancer.js"
import { InlineUIRenderer } from "./renderer.js"
import { startNativeFileLinks } from "./fileLinks.js"
import { startUiStreamEnhancer } from "./streamView.js"
import { startToolEnhancer } from "./toolEnhancer.js"
import { startQuotaBarWeb } from "../../opencode-quota-bar/src/web.js"
import { getCapturedAuthHeader, installWebFetchTap } from "./toolStore.js"
import { parseUIPayload } from "./types.js"
import { createWebRenderContext } from "./webAdapter.js"
// Web loads plugins only through this bundle, so it carries the project-colors plugin too.
import { startProjectColorsWeb } from "../../opencode-project-colors/src/web.js"

startProjectColorsWeb()

// Tap OpenCode Web's own /api/session/.../message & /api/event SSE immediately on script load
if (typeof window !== "undefined" && !("__OPENCODE_DESKTOP__" in window)) {
  installWebFetchTap()
}

const TARGET_LANGS = new Set(["ui", "opman-ui", "a2ui"])

interface MountedState {
  source: string
  dispose: () => void
  mountEl: HTMLDivElement
}

const mounted = new WeakMap<HTMLElement, MountedState>()
const tracked = new Set<HTMLElement>()
const rc = createWebRenderContext()

function detectLanguage(container: HTMLElement): string | undefined {
  const dsLang = container.dataset.language?.trim().toLowerCase()
  if (dsLang && TARGET_LANGS.has(dsLang)) return dsLang
  const codeEl = container.querySelector<HTMLElement>(":scope > pre > code")
  if (!codeEl) return undefined
  for (const cls of codeEl.classList) {
    if (cls.startsWith("language-")) {
      const lang = cls.slice(9).trim().toLowerCase()
      if (TARGET_LANGS.has(lang)) return lang
    }
  }
  return undefined
}

function isBlockComplete(container: HTMLElement): boolean {
  const mdBlock = container.closest<HTMLElement>("[data-markdown-block]")
  if (!mdBlock) return true
  return mdBlock.dataset.markdownComplete !== "false"
}

function cleanupStale(): void {
  for (const el of tracked) {
    if (!el.isConnected) {
      const state = mounted.get(el)
      if (state) {
        state.dispose()
        mounted.delete(el)
      }
      tracked.delete(el)
    }
  }
}

function upgradeCodeBlock(container: HTMLElement): void {
  if (!detectLanguage(container)) return
  if (!isBlockComplete(container)) return

  const pre = container.querySelector<HTMLElement>(":scope > pre")
  const codeEl = pre?.querySelector<HTMLElement>(":scope > code")
  if (!pre || !codeEl) return

  const source = (codeEl.textContent ?? "").trim()
  const existing = mounted.get(container)
  if (existing && existing.source === source && existing.mountEl.isConnected) return

  const payload = parseUIPayload(source)
  if (!payload) return

  if (existing) {
    existing.dispose()
    existing.mountEl.remove()
    mounted.delete(container)
  }

  const mountEl = document.createElement("div")
  mountEl.className = "ocui-web-mount"

  // The reply's own source toggle (sourceToggle.ts) swaps this widget for its JSON; no button per widget.
  const state: MountedState = { source, dispose: () => {}, mountEl }

  container.classList.add("ocui-web-host")
  container.appendChild(mountEl)

  state.dispose = render(() => <InlineUIRenderer payload={payload} rc={rc} />, mountEl)
  mounted.set(container, state)
  tracked.add(container)
}

function scan(root: ParentNode = document): void {
  const nodes = root.querySelectorAll<HTMLElement>('[data-component="markdown-code"]')
  for (const el of nodes) {
    upgradeCodeBlock(el)
  }
  cleanupStale()
}

let scheduled = false
function scheduleScan(): void {
  if (scheduled) return
  scheduled = true
  window.requestAnimationFrame(() => {
    scheduled = false
    scan(document)
  })
}

function boot(): void {
  // Never double-mount inside OpenCode Desktop Electron where native ./gui-experimental handles CodeBlock
  if ("__OPENCODE_DESKTOP__" in window) return

  scan(document)
  startUiStreamEnhancer(rc)
  startNativeFileLinks()
  startToolEnhancer()
  startFilePreviewEnhancer()
  startQuotaBarWeb({ getAuthHeader: getCapturedAuthHeader })
  startMobileLayout()

  const observer = new MutationObserver(() => {
    scheduleScan()
  })
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["data-markdown-complete", "data-language", "class"],
  })
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot, { once: true })
} else {
  boot()
}
