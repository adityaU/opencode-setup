import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import type { QuotaSnapshot } from "./providers/types.js"
import { QuotaBarWidget } from "./QuotaBarWidget.js"
import "./styles.css"

const RPC_ENDPOINT = "/api/rpc/opencode-quota-bar/get"
const POLL_INTERVAL_MS = 2 * 60 * 1000
const MOUNT_ATTR = "data-oc-quota-bar-mount"

const INITIAL_SNAPSHOT: QuotaSnapshot = {
  updatedAtIso: new Date().toISOString(),
  refreshing: true,
  providers: [
    { id: "claude", name: "Claude", shortName: "CL", status: "loading", windows: [] },
    { id: "chatgpt", name: "ChatGPT", shortName: "GPT", status: "loading", windows: [] },
    { id: "antigravity", name: "Antigravity", shortName: "AGY", status: "loading", windows: [] },
  ],
}

const [snapshot, setSnapshot] = createSignal<QuotaSnapshot>(INITIAL_SNAPSHOT)

let inFlight = false
let started = false
let authHeaderProvider: (() => string) | undefined
let authRetryTimer: number | undefined

async function fetchSnapshot(force = false): Promise<void> {
  if (inFlight) return
  inFlight = true
  if (force) {
    setSnapshot((prev) => ({ ...prev, refreshing: true }))
  }
  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    }
    const auth = authHeaderProvider?.()
    if (auth) {
      headers.Authorization = auth
    }

    const res = await fetch(RPC_ENDPOINT, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ input: { force } }),
    })
    if (res.status === 401) {
      // OpenCode Web may not have completed its initial authenticated request yet;
      // retry shortly once the auth header is captured.
      scheduleAuthRetry()
      setSnapshot((prev) => ({ ...prev, refreshing: false }))
      return
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }
    if (authRetryTimer !== undefined) {
      window.clearTimeout(authRetryTimer)
      authRetryTimer = undefined
    }
    const payload = (await res.json()) as { output?: { snapshot?: string }; snapshot?: string }
    const raw = payload?.output?.snapshot ?? payload?.snapshot
    if (typeof raw === "string") {
      const parsed = JSON.parse(raw) as QuotaSnapshot
      setSnapshot(parsed)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    setSnapshot((prev) => ({
      ...prev,
      refreshing: false,
      providers: prev.providers.map((p) =>
        p.status === "loading" ? { ...p, status: "error", error: `RPC error: ${message}` } : p,
      ),
    }))
  } finally {
    inFlight = false
  }
}

function scheduleAuthRetry(): void {
  if (authRetryTimer !== undefined || typeof window === "undefined") return
  authRetryTimer = window.setTimeout(() => {
    authRetryTimer = undefined
    void fetchSnapshot(false)
  }, 1500)
}

interface MountedHeader {
  readonly mountEl: HTMLDivElement
  readonly dispose: () => void
  readonly setCompact: (compact: boolean) => void
}

const mountedByAnchor = new WeakMap<HTMLElement, MountedHeader>()
const trackedMounts = new Set<MountedHeader>()

function findContextButtons(): HTMLElement[] {
  const buttons = Array.from(
    document.querySelectorAll<HTMLElement>(
      'button[aria-label="Toggle session context"], button[aria-label="View context usage"]',
    ),
  )
  // OpenCode's phone layout has no context button; the bar sits after the session title instead.
  const mobileTitle = document.querySelector<HTMLElement>(
    'header[data-slot="titlebar-v2"] [data-slot="mobile-tabs-trigger"]',
  )
  if (mobileTitle && !mobileTitle.closest("header")?.querySelector('button[aria-label*="context" i]')) {
    buttons.push(mobileTitle)
  }
  return buttons
}

function isCompactAnchor(anchor: HTMLElement): boolean {
  return anchor.getAttribute("aria-label") === "View context usage" || anchor.dataset.slot === "mobile-tabs-trigger"
}

function cleanupStale(): void {
  for (const item of trackedMounts) {
    if (!item.mountEl.isConnected) {
      item.dispose()
      trackedMounts.delete(item)
    }
  }
}

function syncHeaders(): void {
  cleanupStale()
  const anchors = findContextButtons()

  for (const anchor of anchors) {
    const compact = isCompactAnchor(anchor)
    const existing = mountedByAnchor.get(anchor)
    if (existing && existing.mountEl.isConnected) {
      existing.setCompact(compact)
      continue
    }

    // Avoid duplicating if the parent already contains a mounted quota bar
    if (anchor.parentElement?.querySelector(`[${MOUNT_ATTR}]`)) {
      continue
    }

    const mountEl = document.createElement("div")
    mountEl.setAttribute(MOUNT_ATTR, "1")
    mountEl.style.display = "inline-flex"
    mountEl.style.alignItems = "center"
    mountEl.style.flexShrink = "0"

    anchor.insertAdjacentElement("afterend", mountEl)

    const [isCompact, setCompact] = createSignal(compact)
    const dispose = render(
      () => (
        <QuotaBarWidget
          snapshot={snapshot}
          compact={isCompact}
          onRefresh={() => {
            void fetchSnapshot(true)
          }}
        />
      ),
      mountEl,
    )

    const record: MountedHeader = { mountEl, dispose, setCompact }
    mountedByAnchor.set(anchor, record)
    trackedMounts.add(record)
  }
}

export interface QuotaBarWebOptions {
  readonly getAuthHeader?: () => string
}

/**
 * Starts the OpenCode Web quota bar enhancer. Safe to call multiple times;
 * no-ops inside OpenCode Desktop (which renders via native `session.header` Slot).
 */
export function startQuotaBarWeb(options?: QuotaBarWebOptions): void {
  if (options?.getAuthHeader) {
    authHeaderProvider = options.getAuthHeader
  }
  if (started) return
  if (typeof window === "undefined" || typeof document === "undefined") return
  if ("__OPENCODE_DESKTOP__" in window) return
  started = true

  void fetchSnapshot(false)
  window.setInterval(() => {
    void fetchSnapshot(false)
  }, POLL_INTERVAL_MS)

  let scheduled = false
  const scheduleSync = () => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      syncHeaders()
    })
  }

  const startObserver = () => {
    syncHeaders()
    const observer = new MutationObserver(() => scheduleSync())
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label"],
    })
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserver, { once: true })
  } else {
    startObserver()
  }
}
