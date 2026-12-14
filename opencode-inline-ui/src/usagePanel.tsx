import { For, Show, createMemo, createSignal, onCleanup, type JSX } from "solid-js"
import { render } from "solid-js/web"

// OpenCode's context panel ("View usage") renders these stats in a fixed order.
const STAT_COUNT = 16
const STAT = { limit: 4, total: 5, usage: 6, input: 7, output: 8, reasoning: 9, cache: 10 } as const

type SegmentKind = "cache-read" | "cache-write" | "input" | "output" | "reasoning"

interface UsageStats {
  readonly total?: number
  readonly limit?: number
  readonly usage?: number
  readonly parts: Readonly<Record<SegmentKind, number | undefined>>
}

const SEGMENTS: readonly { readonly kind: SegmentKind; readonly label: string }[] = [
  { kind: "cache-read", label: "Cache read" },
  { kind: "cache-write", label: "Cache write" },
  { kind: "input", label: "Input" },
  { kind: "output", label: "Output" },
  { kind: "reasoning", label: "Reasoning" },
]

function readNumber(text: string | undefined): number | undefined {
  const digits = text?.replace(/[^\d]/g, "")
  return digits ? Number(digits) : undefined
}

function readStats(grid: HTMLElement): UsageStats | undefined {
  const items = Array.from(grid.children)
  if (items.length !== STAT_COUNT) return undefined
  const value = (index: number) => items[index]?.lastElementChild?.textContent ?? undefined
  const [cacheRead, cacheWrite] = (value(STAT.cache) ?? "").split("/")
  return {
    total: readNumber(value(STAT.total)),
    limit: readNumber(value(STAT.limit)),
    usage: readNumber(value(STAT.usage)),
    parts: {
      "cache-read": readNumber(cacheRead),
      "cache-write": readNumber(cacheWrite),
      input: readNumber(value(STAT.input)),
      output: readNumber(value(STAT.output)),
      reasoning: readNumber(value(STAT.reasoning)),
    },
  }
}

const numbers = new Intl.NumberFormat(undefined)
const share = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })

function ContextSection(props: { readonly grid: HTMLElement }): JSX.Element {
  const [stats, setStats] = createSignal(readStats(props.grid))
  // The panel updates its numbers in place as the session continues.
  const observer = new MutationObserver(() => setStats(readStats(props.grid)))
  observer.observe(props.grid, { subtree: true, childList: true, characterData: true })
  onCleanup(() => observer.disconnect())

  const level = createMemo(() => {
    const usage = stats()?.usage ?? 0
    return usage >= 95 ? "critical" : usage >= 80 ? "warning" : "normal"
  })
  const rows = createMemo(() => {
    const current = stats()
    if (!current) return []
    return SEGMENTS.map((segment) => ({ ...segment, value: current.parts[segment.kind] }))
  })

  return (
    <Show when={stats()}>
      {(current) => (
        <section class="octc-usage" aria-labelledby="octc-usage-context">
          <h3 id="octc-usage-context" class="octc-usage-title">Context</h3>
          <p class="octc-usage-summary">
            <span>
              <strong>{current().total === undefined ? "—" : numbers.format(current().total ?? 0)}</strong>
              <Show when={current().limit} fallback=" tokens">
                {(limit) => ` of ${numbers.format(limit())} tokens`}
              </Show>
            </span>
            <Show when={current().usage !== undefined}>
              <span class="octc-usage-percent" data-level={level()}>{`${current().usage}% used`}</span>
            </Show>
          </p>
          <Show when={current().limit}>
            {(limit) => (
              <div
                class="octc-usage-bar"
                data-level={level()}
                role="meter"
                aria-label="Context window used"
                aria-valuemin={0}
                aria-valuemax={limit()}
                aria-valuenow={current().total ?? 0}
              >
                <For each={rows()}>
                  {(row) => (
                    <span
                      class="octc-usage-segment"
                      data-kind={row.kind}
                      style={{ width: `${Math.min(100, ((row.value ?? 0) / limit()) * 100)}%` }}
                    />
                  )}
                </For>
              </div>
            )}
          </Show>
          <dl class="octc-usage-legend">
            <For each={rows()}>
              {(row) => (
                <div class="octc-usage-row" data-empty={row.value ? undefined : "true"}>
                  <dt>
                    <span class="octc-usage-swatch" data-kind={row.kind} aria-hidden="true" />
                    {row.label}
                  </dt>
                  <dd>
                    <span class="octc-usage-value">{row.value === undefined ? "—" : numbers.format(row.value)}</span>
                    <span class="octc-usage-share">
                      {row.value && current().total ? share.format(row.value / (current().total ?? 1)) : ""}
                    </span>
                  </dd>
                </div>
              )}
            </For>
          </dl>
          <h3 class="octc-usage-title octc-usage-details-title">Details</h3>
        </section>
      )}
    </Show>
  )
}

const mounted = new Map<HTMLElement, () => void>()

function tagRawMessages(panel: HTMLElement): void {
  for (const item of panel.querySelectorAll<HTMLElement>('[data-slot="accordion-item"]:not([data-octc-role])')) {
    const label = item.querySelector('[data-slot="accordion-header"] .truncate')
    const role = label?.firstChild?.textContent?.trim()
    if (role) item.dataset.octcRole = role
  }
}

/** Adds a context breakdown to OpenCode's usage panel and tidies its stats and message list. */
export function enhanceUsagePanels(root: ParentNode): void {
  for (const panel of root.querySelectorAll<HTMLElement>('[data-slot="session-usage-content"]')) {
    tagRawMessages(panel)
    if (mounted.has(panel)) continue
    const grid = panel.firstElementChild
    if (!(grid instanceof HTMLElement) || !grid.classList.contains("grid") || !readStats(grid)) continue

    const host = document.createElement("div")
    host.className = "octc-usage-host"
    panel.insertBefore(host, grid)
    grid.dataset.octcUsageGrid = "true"
    panel.dataset.octcUsage = "true"
    mounted.set(panel, render(() => <ContextSection grid={grid} />, host))
  }
  for (const [panel, dispose] of mounted) {
    if (panel.isConnected) continue
    dispose()
    mounted.delete(panel)
  }
}
