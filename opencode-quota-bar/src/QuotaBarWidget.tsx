import { For, Show, createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import { Portal } from "solid-js/web"
import type { ProviderId, ProviderQuota, QuotaSnapshot } from "./providers/types.js"

interface QuotaBarWidgetProps {
  readonly snapshot: () => QuotaSnapshot
  readonly compact: () => boolean
  readonly onRefresh: () => void
}

type Health = "good" | "warn" | "low" | "muted"

function getHealth(provider: ProviderQuota): Health {
  if (provider.status !== "ok" || provider.primaryPercentRemaining === undefined) return "muted"
  if (provider.primaryPercentRemaining >= 50) return "good"
  if (provider.primaryPercentRemaining >= 20) return "warn"
  return "low"
}

function getWindowHealth(percentRemaining: number): "good" | "warn" | "low" {
  if (percentRemaining >= 50) return "good"
  if (percentRemaining >= 20) return "warn"
  return "low"
}

function formatResetCountdown(iso?: string): string | undefined {
  if (!iso) return undefined
  const targetMs = Date.parse(iso)
  if (!Number.isFinite(targetMs)) return undefined
  const diffMs = targetMs - Date.now()
  if (diffMs <= 0) return "resets soon"
  const totalMin = Math.ceil(diffMs / 60_000)
  const days = Math.floor(totalMin / (60 * 24))
  const hours = Math.floor((totalMin % (60 * 24)) / 60)
  const mins = totalMin % 60
  if (days > 0) return `resets in ${days}d ${hours}h`
  if (hours > 0) return `resets in ${hours}h ${mins}m`
  return `resets in ${mins}m`
}

function formatUpdatedAgo(iso?: string): string {
  if (!iso) return ""
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ""
  const sec = Math.max(0, Math.floor((Date.now() - ms) / 1000))
  if (sec < 10) return "just now"
  if (sec < 60) return `${sec}s ago`
  const min = Math.floor(sec / 60)
  return `${min}m ago`
}

function ProviderGlyph(props: { readonly id: ProviderId }) {
  if (props.id === "claude") {
    // Crisp Anthropic-inspired starburst glyph
    return (
      <svg class="oc-qb-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M8 1.5v13M1.5 8h13M3.4 3.4l9.2 9.2M12.6 3.4l-9.2 9.2"
          stroke="#d97757"
          stroke-width="1.6"
          stroke-linecap="round"
        />
      </svg>
    )
  }
  if (props.id === "chatgpt") {
    // Crisp OpenAI-inspired hexagonal knot glyph
    return (
      <svg class="oc-qb-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="8" cy="8" r="5.5" stroke="#10a37f" stroke-width="1.5" />
        <circle cx="8" cy="8" r="2.1" fill="#10a37f" />
      </svg>
    )
  }
  // Antigravity sparkle / orbit glyph
  return (
    <svg class="oc-qb-icon" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M8 1.6L9.7 6.3L14.4 8L9.7 9.7L8 14.4L6.3 9.7L1.6 8L6.3 6.3L8 1.6Z"
        stroke="#60a5fa"
        stroke-width="1.35"
        stroke-linejoin="round"
      />
    </svg>
  )
}

function RefreshIcon(props: { readonly spinning: boolean }) {
  return (
    <svg
      class={props.spinning ? "oc-qb-icon oc-qb-spin" : "oc-qb-icon"}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75"
        stroke="currentColor"
        stroke-width="1.4"
        stroke-linecap="round"
        stroke-linejoin="round"
      />
    </svg>
  )
}

export function QuotaBarWidget(props: QuotaBarWidgetProps) {
  // Only providers with credentials on this machine; unconnected ones never show.
  const providers = createMemo(() => props.snapshot().providers.filter((p) => p.status !== "unconfigured"))
  const [open, setOpen] = createSignal(false)
  const [pos, setPos] = createSignal<{ top: number; right: number }>({ top: 44, right: 16 })
  let triggerEl: HTMLButtonElement | undefined
  let popoverEl: HTMLDivElement | undefined

  const updatePosition = () => {
    if (!triggerEl) return
    const rect = triggerEl.getBoundingClientRect()
    const right = Math.max(12, window.innerWidth - rect.right)
    setPos({
      top: Math.round(rect.bottom + 6),
      right: Math.round(right),
    })
  }

  const toggle = () => {
    const next = !open()
    if (next) updatePosition()
    setOpen(next)
  }

  createEffect(() => {
    if (!open()) return
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (triggerEl?.contains(target) || popoverEl?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    const onResize = () => updatePosition()

    window.addEventListener("mousedown", onPointerDown, true)
    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("resize", onResize)
    onCleanup(() => {
      window.removeEventListener("mousedown", onPointerDown, true)
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("resize", onResize)
    })
  })

  const worstHealth = createMemo<Health>(() => {
    const list = providers()
    let worst: Health = "muted"
    for (const p of list) {
      const h = getHealth(p)
      if (h === "low") return "low"
      if (h === "warn") worst = "warn"
      else if (h === "good" && worst === "muted") worst = "good"
    }
    return worst
  })

  const tooltipSummary = createMemo(() =>
    providers().map((p) => {
        if (p.status === "ok" && p.primaryPercentRemaining !== undefined) {
          return `${p.name}: ${p.primaryPercentRemaining}% left`
        }
        if (p.status === "loading") return `${p.name}: loading...`
        return `${p.name}: unavailable`
      })
      .join(" · "),
  )

  return (
    <Show when={providers().length > 0}>
      <div class="oc-qb-root">
        <button
          ref={triggerEl}
          type="button"
          class={props.compact() ? "oc-qb-trigger oc-qb-trigger--compact" : "oc-qb-trigger"}
          aria-label={`AI quotas (${providers().map((p) => p.name).join(", ")})`}
          aria-expanded={open()}
          title={tooltipSummary()}
          onClick={toggle}
        >
          <Show
            when={!props.compact()}
            fallback={
              <>
                <span class={`oc-qb-dot oc-qb-dot--${worstHealth()}`} />
                <span class="oc-qb-compact-label">Quota</span>
                {/* Shown instead of the dot and label where space is tight (the phone title bar). */}
                <svg
                  class={`oc-qb-compact-icon oc-qb-health--${worstHealth()}`}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.8"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4.5 17a8.5 8.5 0 1 1 15 0" />
                  <path d="m12 13 3.5-4" />
                  <circle cx="12" cy="13" r="1.2" fill="currentColor" stroke="none" />
                </svg>
              </>
            }
          >
            <For each={providers()}>
              {(provider, index) => {
                const health = () => getHealth(provider)
                const labelText = () => {
                  if (provider.status === "ok" && provider.primaryPercentRemaining !== undefined) {
                    return `${provider.primaryPercentRemaining}%`
                  }
                  if (provider.status === "loading") return "…"
                  return "—"
                }
                return (
                  <>
                    <Show when={index() > 0}>
                      <span class="oc-qb-sep" aria-hidden="true">
                        ·
                      </span>
                    </Show>
                    <span class="oc-qb-chip">
                      <ProviderGlyph id={provider.id} />
                      <span class={`oc-qb-pct oc-qb-health--${health()}`}>{labelText()}</span>
                    </span>
                  </>
                )
              }}
            </For>
          </Show>
        </button>

        <Show when={open()}>
          <Portal>
            <div
              ref={popoverEl}
              class="oc-qb-popover"
              role="dialog"
              aria-label="AI Provider Quotas"
              style={{
                top: `${pos().top}px`,
                right: `${pos().right}px`,
              }}
            >
              <div class="oc-qb-pop-header">
                <span class="oc-qb-pop-title">AI Quotas &amp; Usage</span>
                <div class="oc-qb-pop-meta">
                  <span>{formatUpdatedAgo(props.snapshot().updatedAtIso)}</span>
                  <button
                    type="button"
                    class="oc-qb-refresh-btn"
                    disabled={props.snapshot().refreshing}
                    onClick={() => props.onRefresh()}
                  >
                    <RefreshIcon spinning={props.snapshot().refreshing} />
                    <span>{props.snapshot().refreshing ? "Refreshing" : "Refresh"}</span>
                  </button>
                </div>
              </div>

              <div class="oc-qb-cards">
                <For each={providers()}>
                  {(provider) => (
                    <div class="oc-qb-card">
                      <div class="oc-qb-card-head">
                        <span class="oc-qb-card-brand">
                          <ProviderGlyph id={provider.id} />
                          <span>{provider.name}</span>
                        </span>
                        <Show when={provider.plan}>
                          <span class="oc-qb-badge">{provider.plan}</span>
                        </Show>
                      </div>

                      <Show
                        when={provider.status === "ok" && provider.windows.length > 0}
                        fallback={
                          <div class="oc-qb-msg">
                            {provider.status === "loading"
                              ? "Checking quota..."
                              : provider.error ?? "No quota data available."}
                          </div>
                        }
                      >
                        <div class="oc-qb-windows">
                          <For each={provider.windows}>
                            {(win) => {
                              const h = () => getWindowHealth(win.percentRemaining)
                              const resetText = () => formatResetCountdown(win.resetTimeIso)
                              return (
                                <div class="oc-qb-win-row">
                                  <div class="oc-qb-win-top">
                                    <span class="oc-qb-win-label">{win.label}</span>
                                    <span class="oc-qb-win-nums">
                                      <Show when={win.detail}>
                                        <span class="oc-qb-win-reset">{win.detail}</span>
                                      </Show>
                                      <span class={`oc-qb-pct oc-qb-health--${h()}`}>
                                        {win.percentRemaining}% left
                                      </span>
                                      <Show when={resetText()}>
                                        <span class="oc-qb-win-reset">· {resetText()}</span>
                                      </Show>
                                    </span>
                                  </div>
                                  <div class="oc-qb-bar-track">
                                    <div
                                      class={`oc-qb-bar-fill oc-qb-bar-fill--${h()}`}
                                      style={{ width: `${win.percentRemaining}%` }}
                                    />
                                  </div>
                                </div>
                              )
                            }}
                          </For>
                        </div>
                      </Show>

                      <Show when={provider.account || provider.source}>
                        <div class="oc-qb-card-foot">
                          <span>{provider.account ?? ""}</span>
                          <span>{provider.source ?? ""}</span>
                        </div>
                      </Show>
                    </div>
                  )}
                </For>
              </div>
            </div>
          </Portal>
        </Show>
      </div>
    </Show>
  )
}
