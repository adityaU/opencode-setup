import { For, Index, Show, createMemo, createSignal, type JSX } from "solid-js"
import { InlineMd } from "./markdown.js"
import { chartColor, fmtNum, sf, type ChartDataset, type ChartValue, type RenderContext } from "./types.js"

const W = 420
const H = 200
const PAD_L = 40
const PAD_R = 16
const PAD_T = 16
const PAD_B = 26
const PLOT_W = W - PAD_L - PAD_R
/** At most this many x-axis labels are drawn; the tooltip still names every point. */
const MAX_X_LABELS = 10

function safeData(ds: ChartDataset): number[] {
  if (!Array.isArray(ds.data)) return []
  return ds.data.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0))
}

/** A finite number from a number or numeric string; anything else is undefined. */
export function toNum(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v === "string" && v.trim()) {
    const n = Number(v.trim())
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function computeRange(series: readonly (readonly number[])[], includeZero: boolean): [number, number] {
  let min = includeZero ? 0 : Infinity
  let max = includeZero ? 0 : -Infinity
  for (const vals of series) {
    for (const v of vals) {
      if (v < min) min = v
      if (v > max) max = v
    }
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return [0, 1]
  if (min === max) {
    min -= 1
    max += 1
  }
  return [min, max]
}

function yGridLines(min: number, max: number, count = 4): number[] {
  const step = (max - min) / count
  const lines: number[] = []
  for (let i = 0; i <= count; i++) lines.push(min + step * i)
  return lines
}

/** A round step (1, 2, 2.5 or 5 times a power of ten) that splits `span` into about `count` parts. */
export function niceStep(span: number, count: number): number {
  const raw = Math.abs(span) / Math.max(1, count)
  if (!Number.isFinite(raw) || raw <= 0) return 1
  const mag = 10 ** Math.floor(Math.log10(raw))
  const norm = raw / mag
  const nice = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10
  return nice * mag
}

/** Round axis ticks covering `[min, max]`; the returned domain is widened to the outer ticks. */
export function niceTicks(
  min: number,
  max: number,
  count = 5,
  minStep = 0,
): { readonly min: number; readonly max: number; readonly ticks: readonly number[] } {
  let lo = Number.isFinite(min) ? min : 0
  let hi = Number.isFinite(max) ? max : 1
  if (lo > hi) [lo, hi] = [hi, lo]
  if (lo === hi) {
    lo -= 1
    hi += 1
  }
  const step = Math.max(minStep, niceStep(hi - lo, count))
  const start = Math.floor(lo / step + 1e-9) * step
  const end = Math.ceil(hi / step - 1e-9) * step
  const ticks: number[] = []
  for (let i = 0, v = start; v <= end + step * 1e-6 && i < 200; i++, v = start + step * i) {
    ticks.push(Number(v.toPrecision(12)))
  }
  return { min: start, max: end, ticks }
}

/** Short axis label: grouped up to 10 000, compact (K, M) above. */
export function tickLabel(v: number): string {
  if (Math.abs(v) >= 10_000) return fmtNum(v)
  return Number(v.toPrecision(10)).toLocaleString(undefined, { maximumFractionDigits: 3 })
}

function scaleY(v: number, min: number, max: number): number {
  return H - PAD_B - ((v - min) / (max - min)) * (H - PAD_T - PAD_B)
}

/** Full-precision value for tooltips, grouped by the reader's locale. */
export function exact(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 4 })
}

export const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

/** Position in viewBox units of a pointer event over an SVG drawn with `viewBox="0 0 w h"`. */
export function viewBoxPoint(ev: PointerEvent, svg: SVGSVGElement, w: number, h: number): { x: number; y: number } {
  const rect = svg.getBoundingClientRect()
  return { x: ((ev.clientX - rect.left) / rect.width) * w, y: ((ev.clientY - rect.top) / rect.height) * h }
}

interface Series {
  readonly label: string
  readonly color: string
  readonly values: readonly number[]
}

function toSeries(datasets: readonly ChartDataset[]): Series[] {
  return datasets.map((ds, i) => ({
    label: ds.label || `Series ${i + 1}`,
    color: ds.color || chartColor(i),
    values: safeData(ds),
  }))
}

/** Series names that toggle their series; at least one always stays visible. */
export function Legend(props: {
  readonly items: readonly { readonly label: string; readonly color: string; readonly note?: string }[]
  readonly hidden: ReadonlySet<number>
  readonly onToggle: (index: number) => void
  readonly onHover?: (index: number | undefined) => void
}): JSX.Element {
  return (
    <div class="ocui-chart-legend">
      <For each={props.items}>
        {(item, i) => (
          <button
            type="button"
            class="ocui-chart-legend-item"
            aria-pressed={!props.hidden.has(i())}
            title={props.hidden.has(i()) ? `Show ${item.label}` : `Hide ${item.label}`}
            onClick={() => props.onToggle(i())}
            onPointerEnter={() => props.onHover?.(i())}
            onPointerLeave={() => props.onHover?.(undefined)}
            onFocus={() => props.onHover?.(i())}
            onBlur={() => props.onHover?.(undefined)}
          >
            <span class="ocui-chart-dot" style={{ background: item.color }} />
            <span>{item.note ? `${item.label} (${item.note})` : item.label}</span>
          </button>
        )}
      </For>
    </div>
  )
}

export function useHiddenSet(count: () => number) {
  const [hidden, setHidden] = createSignal<ReadonlySet<number>>(new Set())
  const toggle = (index: number): void => {
    const next = new Set(hidden())
    if (next.has(index)) next.delete(index)
    else if (count() - next.size > 1) next.add(index)
    setHidden(next)
  }
  return [hidden, toggle] as const
}

export interface TooltipRow {
  readonly color: string
  readonly label: string
  readonly value: string
}

/**
 * The tooltip box, placed at a point given in viewBox units and kept inside the plot.
 * When it drops below the point (near the top), it anchors at `yBelow` if given, so it clears the mark.
 */
export function Tooltip(props: {
  readonly x: number
  readonly y: number
  readonly yBelow?: number
  readonly w: number
  readonly h: number
  readonly title: string
  readonly rows: readonly TooltipRow[]
}): JSX.Element {
  // Near an edge the box hangs inward; near the top it drops below the point.
  const edge = () => (props.x / props.w > 0.7 ? "end" : props.x / props.w < 0.3 ? "start" : undefined)
  const below = () => props.y / props.h < 0.32
  const top = () => (below() && props.yBelow !== undefined ? props.yBelow : props.y)
  return (
    <div
      class="ocui-chart-tip"
      role="status"
      data-edge={edge()}
      data-below={below() ? "true" : undefined}
      style={{ left: `${(props.x / props.w) * 100}%`, top: `${(top() / props.h) * 100}%` }}
    >
      <div class="ocui-chart-tip-title">{props.title}</div>
      <For each={props.rows}>
        {(row) => (
          <div class="ocui-chart-tip-row">
            <span class="ocui-chart-dot" style={{ background: row.color }} />
            <span class="ocui-chart-tip-label">{row.label}</span>
            <span class="ocui-chart-tip-value">{row.value}</span>
          </div>
        )}
      </For>
    </div>
  )
}

/** Arrow keys walk the points; Escape clears. */
export function stepKeys(count: number, active: () => number | undefined, set: (i: number | undefined) => void) {
  return (ev: KeyboardEvent): void => {
    if (count <= 0) return
    const cur = active()
    let next: number | undefined
    if (ev.key === "ArrowRight" || ev.key === "ArrowDown") next = cur === undefined ? 0 : Math.min(count - 1, cur + 1)
    else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") next = cur === undefined ? count - 1 : Math.max(0, cur - 1)
    else if (ev.key === "Home") next = 0
    else if (ev.key === "End") next = count - 1
    else if (ev.key === "Escape") {
      set(undefined)
      return
    } else return
    ev.preventDefault()
    set(next)
  }
}

function XLabels(props: { readonly labels: readonly string[]; readonly x: (i: number) => number; readonly active?: number }) {
  const every = () => Math.max(1, Math.ceil(props.labels.length / MAX_X_LABELS))
  return (
    <Index each={props.labels}>
      {(label, i) => (
        <Show when={i % every() === 0 || i === props.active}>
          <text class="ocui-chart-x" data-active={i === props.active ? "true" : undefined} x={props.x(i)} y={H - 6}>
            {label()}
          </text>
        </Show>
      )}
    </Index>
  )
}

function YGrid(props: { readonly min: number; readonly max: number; readonly ticks?: readonly number[] }) {
  return (
    <For each={props.ticks ?? yGridLines(props.min, props.max)}>
      {(yv) => {
        const y = () => scaleY(yv, props.min, props.max)
        return (
          <>
            <line class="ocui-chart-grid" x1={PAD_L} y1={y()} x2={W - PAD_R} y2={y()} />
            <text class="ocui-chart-y" x={PAD_L - 6} y={y() + 3}>
              {props.ticks ? tickLabel(yv) : fmtNum(yv)}
            </text>
          </>
        )
      }}
    </For>
  )
}

function seriesSummary(labels: readonly string[], series: readonly Series[], stacked = false): string {
  return `${stacked ? "Stacked: " : ""}${series.map((s) => s.label).join(", ")} across ${labels.length} points. Use the arrow keys to read values.`
}

function LineAreaChart(props: {
  readonly labels: readonly string[]
  readonly datasets: readonly ChartDataset[]
  readonly area: boolean
  readonly stacked?: boolean
}): JSX.Element {
  const series = createMemo(() => toSeries(props.datasets))
  const [hidden, toggle] = useHiddenSet(() => series().length)
  const [active, setActive] = createSignal<number | undefined>()
  const [focusSeries, setFocusSeries] = createSignal<number | undefined>()
  const stacked = () => props.area && props.stacked === true
  const visible = createMemo(() => series().filter((_, i) => !hidden().has(i)))
  // Stacked areas: each visible series sits on the running total of the ones before it.
  const stacks = createMemo(() => {
    const out = new Map<number, { readonly lo: readonly number[]; readonly hi: readonly number[] }>()
    if (!stacked()) return out
    let base = props.labels.map(() => 0)
    series().forEach((s, si) => {
      if (hidden().has(si)) return
      const hi = base.map((b, i) => b + (s.values[i] ?? 0))
      out.set(si, { lo: base, hi })
      base = hi
    })
    return out
  })
  const range = createMemo(() =>
    stacked()
      ? computeRange(
          [...stacks().values()].flatMap((s) => [s.lo, s.hi]),
          true,
        )
      : computeRange(
          visible().map((s) => s.values),
          false,
        ),
  )
  const n = () => props.labels.length
  const xStep = () => (n() > 1 ? PLOT_W / (n() - 1) : 0)
  const xAt = (i: number): number => PAD_L + i * xStep()
  /** The plotted (top) value of series `si` at point `i`. */
  const topOf = (si: number, s: Series, i: number): number => (stacked() ? (stacks().get(si)?.hi[i] ?? 0) : (s.values[i] ?? 0))
  let svgRef: SVGSVGElement | undefined

  const onMove = (ev: PointerEvent): void => {
    if (!svgRef || n() === 0) return
    const { x } = viewBoxPoint(ev, svgRef, W, H)
    setActive(xStep() > 0 ? clamp(Math.round((x - PAD_L) / xStep()), 0, n() - 1) : 0)
  }

  const tip = createMemo(() => {
    const i = active()
    if (i === undefined) return undefined
    const [min, max] = range()
    const shown = series()
      .map((s, si) => ({ s, si }))
      .filter(({ si }) => !hidden().has(si))
    const top = Math.min(...shown.map(({ s, si }) => scaleY(topOf(si, s, i), min, max)))
    const rows: TooltipRow[] = shown.map(({ s }) => ({ color: s.color, label: s.label, value: exact(s.values[i] ?? 0) }))
    if (stacked() && shown.length > 1) {
      const total = shown.reduce((sum, { s }) => sum + (s.values[i] ?? 0), 0)
      rows.push({ color: "transparent", label: "Total", value: exact(total) })
    }
    return { x: xAt(i), y: top, title: props.labels[i] ?? String(i + 1), rows }
  })

  return (
    <>
      <div class="ocui-chart-plot">
        <svg
          ref={svgRef}
          class="ocui-chart-svg"
          viewBox={`0 0 ${W} ${H}`}
          tabindex="0"
          role="img"
          aria-label={seriesSummary(props.labels, series(), stacked())}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={(ev) => stepKeys(n(), active, setActive)(ev)}
        >
          <YGrid min={range()[0]} max={range()[1]} />
          <XLabels labels={props.labels} x={xAt} active={active()} />
          <Show when={active() !== undefined}>
            <line class="ocui-chart-cross" x1={xAt(active() ?? 0)} x2={xAt(active() ?? 0)} y1={PAD_T} y2={H - PAD_B} />
          </Show>
          <For each={series()}>
            {(s, si) => {
              const ys = (): readonly number[] => (stacked() ? (stacks().get(si())?.hi ?? []) : s.values)
              const pts = () => ys().map((v, i) => `${xAt(i)},${scaleY(v, range()[0], range()[1])}`).join(" ")
              const areaPts = (): string => {
                if (stacked()) {
                  const lo = stacks().get(si())?.lo ?? []
                  const back = lo
                    .map((v, i) => `${xAt(i)},${scaleY(v, range()[0], range()[1])}`)
                    .reverse()
                    .join(" ")
                  return `${pts()} ${back}`
                }
                return `${PAD_L},${H - PAD_B} ${pts()} ${xAt(Math.max(0, s.values.length - 1))},${H - PAD_B}`
              }
              const dim = () => focusSeries() !== undefined && focusSeries() !== si()
              return (
                <Show when={!hidden().has(si())}>
                  <g class="ocui-chart-series" data-dim={dim() ? "true" : undefined}>
                    <Show when={props.area && ys().length > 0}>
                      <polygon points={areaPts()} fill={s.color} opacity={stacked() ? "0.3" : "0.16"} />
                    </Show>
                    <polyline points={pts()} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" />
                    <Index each={ys()}>
                      {(v, i) => (
                        <circle
                          class="ocui-chart-point"
                          data-active={active() === i ? "true" : undefined}
                          cx={xAt(i)}
                          cy={scaleY(v(), range()[0], range()[1])}
                          r={active() === i ? 4.6 : 3}
                          fill={s.color}
                        />
                      )}
                    </Index>
                  </g>
                </Show>
              )
            }}
          </For>
        </svg>
        <Show when={tip()}>{(t) => <Tooltip {...t()} w={W} h={H} />}</Show>
      </div>
      <Show when={series().length > 1}>
        <Legend items={series()} hidden={hidden()} onToggle={toggle} onHover={setFocusSeries} />
      </Show>
    </>
  )
}

function BarChart(props: {
  readonly labels: readonly string[]
  readonly datasets: readonly ChartDataset[]
  readonly stacked?: boolean
}): JSX.Element {
  const series = createMemo(() => toSeries(props.datasets))
  const [hidden, toggle] = useHiddenSet(() => series().length)
  const [active, setActive] = createSignal<number | undefined>()
  const [focusSeries, setFocusSeries] = createSignal<number | undefined>()
  const visible = createMemo(() =>
    series()
      .map((s, index) => ({ ...s, index }))
      .filter((s) => !hidden().has(s.index)),
  )
  // Stacked bars: positives stack up from zero and negatives down, per label.
  const segments = createMemo(() => {
    const pos = props.labels.map(() => 0)
    const neg = props.labels.map(() => 0)
    return visible().map((s) =>
      props.labels.map((_, i) => {
        const v = s.values[i] ?? 0
        const base = v >= 0 ? pos : neg
        const from = base[i] ?? 0
        base[i] = from + v
        return { from, to: from + v }
      }),
    )
  })
  const range = createMemo(() =>
    props.stacked
      ? computeRange(
          segments().map((segs) => segs.map((seg) => seg.to)),
          true,
        )
      : computeRange(
          visible().map((s) => s.values),
          true,
        ),
  )
  const n = () => props.labels.length
  const groupW = () => PLOT_W / Math.max(1, n())
  const barW = () => Math.max(4, Math.min(36, groupW() / (visible().length + 1)))
  const stackW = () => Math.max(4, Math.min(40, groupW() * 0.62))
  const baseY = () => scaleY(Math.max(range()[0], 0), range()[0], range()[1])
  const groupX = (i: number): number => PAD_L + groupW() * i
  let svgRef: SVGSVGElement | undefined

  const onMove = (ev: PointerEvent): void => {
    if (!svgRef || n() === 0) return
    const { x } = viewBoxPoint(ev, svgRef, W, H)
    setActive(x < PAD_L || x > W - PAD_R ? undefined : clamp(Math.floor((x - PAD_L) / groupW()), 0, n() - 1))
  }

  const tip = createMemo(() => {
    const i = active()
    if (i === undefined) return undefined
    const [min, max] = range()
    const top = props.stacked
      ? scaleY(Math.max(0, ...segments().map((segs) => Math.max(segs[i]?.from ?? 0, segs[i]?.to ?? 0))), min, max)
      : Math.min(...visible().map((s) => scaleY(Math.max(s.values[i] ?? 0, 0), min, max)))
    const rows: TooltipRow[] = visible().map((s) => ({ color: s.color, label: s.label, value: exact(s.values[i] ?? 0) }))
    if (visible().length > 1) {
      const total = visible().reduce((sum, s) => sum + (s.values[i] ?? 0), 0)
      rows.push({ color: "transparent", label: "Total", value: exact(total) })
    }
    return { x: groupX(i) + groupW() / 2, y: top, title: props.labels[i] ?? String(i + 1), rows }
  })

  return (
    <>
      <div class="ocui-chart-plot">
        <svg
          ref={svgRef}
          class="ocui-chart-svg"
          viewBox={`0 0 ${W} ${H}`}
          tabindex="0"
          role="img"
          aria-label={seriesSummary(props.labels, series(), props.stacked)}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={(ev) => stepKeys(n(), active, setActive)(ev)}
        >
          <Show when={active() !== undefined}>
            <rect
              class="ocui-chart-band"
              x={groupX(active() ?? 0)}
              y={PAD_T}
              width={groupW()}
              height={H - PAD_T - PAD_B}
              rx="3"
            />
          </Show>
          <YGrid min={range()[0]} max={range()[1]} />
          <XLabels labels={props.labels} x={(i) => groupX(i) + groupW() / 2} active={active()} />
          <Show
            when={props.stacked}
            fallback={
              <For each={visible()}>
                {(s, vi) => (
                  <Index each={s.values}>
                    {(v, i) => {
                      const x = () => groupX(i) + barW() * vi() + (groupW() - barW() * visible().length) / 2
                      const yVal = () => scaleY(v(), range()[0], range()[1])
                      const dim = () =>
                        (active() !== undefined && active() !== i) ||
                        (focusSeries() !== undefined && focusSeries() !== s.index)
                      return (
                        <rect
                          class="ocui-chart-bar"
                          data-dim={dim() ? "true" : undefined}
                          x={x()}
                          y={Math.min(yVal(), baseY())}
                          width={barW()}
                          height={Math.max(1, Math.abs(baseY() - yVal()))}
                          fill={s.color}
                          rx="2"
                        />
                      )
                    }}
                  </Index>
                )}
              </For>
            }
          >
            <For each={visible()}>
              {(s, vi) => (
                <Index each={segments()[vi()] ?? []}>
                  {(seg, i) => {
                    const y0 = () => scaleY(seg().from, range()[0], range()[1])
                    const y1 = () => scaleY(seg().to, range()[0], range()[1])
                    const dim = () =>
                      (active() !== undefined && active() !== i) ||
                      (focusSeries() !== undefined && focusSeries() !== s.index)
                    return (
                      <Show when={seg().to !== seg().from}>
                        <rect
                          class="ocui-chart-bar ocui-chart-stack-seg"
                          data-dim={dim() ? "true" : undefined}
                          x={groupX(i) + (groupW() - stackW()) / 2}
                          y={Math.min(y0(), y1())}
                          width={stackW()}
                          height={Math.max(0.5, Math.abs(y1() - y0()))}
                          fill={s.color}
                          rx="1.5"
                        />
                      </Show>
                    )
                  }}
                </Index>
              )}
            </For>
          </Show>
        </svg>
        <Show when={tip()}>{(t) => <Tooltip {...t()} w={W} h={H} />}</Show>
      </div>
      <Show when={series().length > 1}>
        <Legend items={series()} hidden={hidden()} onToggle={toggle} onHover={setFocusSeries} />
      </Show>
    </>
  )
}

function PieDonutChart(props: {
  readonly values: readonly ChartValue[]
  readonly donut: boolean
}): JSX.Element {
  const items = createMemo(() =>
    props.values.map((v, i) => ({
      label: String(v.label ?? `Slice ${i + 1}`),
      value: Number.isFinite(Number(v.value)) ? Number(v.value) : 0,
      color: v.color || chartColor(i),
    })),
  )
  const [hidden, toggle] = useHiddenSet(() => items().length)
  const [active, setActive] = createSignal<number | undefined>()
  const total = createMemo(() =>
    items().reduce((sum, item, i) => sum + (hidden().has(i) ? 0 : Math.abs(item.value)), 0),
  )
  const allTotal = createMemo(() => items().reduce((sum, item) => sum + Math.abs(item.value), 0))

  const cx = 100
  const cy = 100
  const r = 80
  const inner = props.donut ? 50 : 0

  const slices = createMemo(() => {
    let angle = -Math.PI / 2
    const t = total()
    return items().map((item, i) => {
      const mag = hidden().has(i) || t <= 0 ? 0 : Math.abs(item.value)
      const sweep = Math.min(Math.PI * 1.9999, (mag / Math.max(t, 1e-9)) * Math.PI * 2)
      const start = angle
      angle += sweep
      const x1 = cx + r * Math.cos(start)
      const y1 = cy + r * Math.sin(start)
      const x2 = cx + r * Math.cos(start + sweep)
      const y2 = cy + r * Math.sin(start + sweep)
      const large = sweep > Math.PI ? 1 : 0
      const d = props.donut
        ? `M${x1} ${y1} A${r} ${r} 0 ${large} 1 ${x2} ${y2} L${cx + inner * Math.cos(start + sweep)} ${cy + inner * Math.sin(start + sweep)} A${inner} ${inner} 0 ${large} 0 ${cx + inner * Math.cos(start)} ${cy + inner * Math.sin(start)}Z`
        : `M${cx} ${cy} L${x1} ${y1} A${r} ${r} 0 ${large} 1 ${x2} ${y2}Z`
      const mid = start + sweep / 2
      return {
        d,
        mid,
        visible: mag > 0,
        pct: t > 0 ? (mag / t) * 100 : 0,
        // Where the tooltip sits for this slice, in viewBox units.
        tipX: cx + (props.donut ? (r + inner) / 2 : r * 0.6) * Math.cos(mid),
        tipY: cy + (props.donut ? (r + inner) / 2 : r * 0.6) * Math.sin(mid),
      }
    })
  })

  const count = () => items().length
  const step = (ev: KeyboardEvent): void => {
    const visibleIdx = items()
      .map((_, i) => i)
      .filter((i) => !hidden().has(i))
    const pos = active() === undefined ? -1 : visibleIdx.indexOf(active() ?? -1)
    stepKeys(visibleIdx.length, () => (pos < 0 ? undefined : pos), (p) =>
      setActive(p === undefined ? undefined : visibleIdx[p]),
    )(ev)
  }

  const activeInfo = createMemo(() => {
    const i = active()
    if (i === undefined || hidden().has(i)) return undefined
    const item = items()[i]
    const slice = slices()[i]
    return item && slice ? { item, slice } : undefined
  })

  if (allTotal() <= 0) return <div class="ocui-unknown">No positive values to plot</div>

  return (
    <>
      <div class="ocui-chart-plot ocui-chart-plot-round">
        <svg
          class="ocui-chart-svg ocui-chart-pie"
          viewBox="0 0 200 200"
          tabindex="0"
          role="img"
          aria-label={`${items().map((it) => it.label).join(", ")}. Use the arrow keys to read values.`}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={step}
        >
          <For each={slices()}>
            {(s, i) => (
              <Show when={s.visible}>
                <path
                  class="ocui-chart-slice"
                  d={s.d}
                  fill={items()[i()]?.color}
                  data-dim={active() !== undefined && active() !== i() ? "true" : undefined}
                  style={{
                    transform:
                      active() === i() ? `translate(${Math.cos(s.mid) * 5}px, ${Math.sin(s.mid) * 5}px)` : undefined,
                  }}
                  onPointerEnter={() => setActive(i())}
                />
              </Show>
            )}
          </For>
          <Show when={props.donut}>
            <text class="ocui-chart-center-value" x={cx} y={cy - 1}>
              {activeInfo() ? `${(activeInfo()?.slice.pct ?? 0).toFixed(1)}%` : fmtNum(total())}
            </text>
            <text class="ocui-chart-center-label" x={cx} y={cy + 15}>
              {activeInfo() ? `${activeInfo()?.item.label} · ${fmtNum(activeInfo()?.item.value ?? 0)}` : "Total"}
            </text>
          </Show>
        </svg>
        {/* A donut reads the hovered slice out in its centre; a pie has no centre, so it gets a tooltip. */}
        <Show when={!props.donut && activeInfo()}>
          {(info) => (
            <Tooltip
              x={info().slice.tipX}
              y={info().slice.tipY}
              w={200}
              h={200}
              title={info().item.label}
              rows={[
                { color: info().item.color, label: "Value", value: exact(info().item.value) },
                { color: "transparent", label: "Share", value: `${info().slice.pct.toFixed(1)}%` },
              ]}
            />
          )}
        </Show>
      </div>
      <Legend
        items={items().map((it, i) => ({
          label: it.label,
          color: it.color,
          note: hidden().has(i) ? "hidden" : `${fmtNum(it.value)} · ${(slices()[i]?.pct ?? 0).toFixed(1)}%`,
        }))}
        hidden={hidden()}
        onToggle={(i) => {
          toggle(i)
          if (count() > 0 && hidden().has(i) && active() === i) setActive(undefined)
        }}
        onHover={setActive}
      />
    </>
  )
}

// ── Scatter ────────────────────────────────────────────────────────

interface ScatterPoint {
  readonly x: number
  readonly y: number
  readonly label?: string
}

interface ScatterSeries {
  readonly label: string
  readonly color: string
  readonly points: readonly ScatterPoint[]
}

function toPoint(raw: unknown): ScatterPoint | undefined {
  if (Array.isArray(raw)) {
    const x = toNum(raw[0])
    const y = toNum(raw[1])
    return x !== undefined && y !== undefined ? { x, y } : undefined
  }
  if (!raw || typeof raw !== "object") return undefined
  const obj = raw as Record<string, unknown>
  const x = toNum(obj.x)
  const y = toNum(obj.y)
  if (x === undefined || y === undefined) return undefined
  const label = sf(obj, "label")
  return label ? { x, y, label } : { x, y }
}

function toScatterSeries(data: Record<string, unknown>): ScatterSeries[] {
  const raw: unknown[] = Array.isArray(data.datasets)
    ? data.datasets
    : Array.isArray(data.points)
      ? [{ points: data.points }]
      : []
  return raw
    .filter((ds): ds is Record<string, unknown> => Boolean(ds) && typeof ds === "object" && !Array.isArray(ds))
    .map((ds, i) => {
      const pts: unknown = Array.isArray(ds.points) ? ds.points : ds.data
      return {
        label: sf(ds, "label") || `Series ${i + 1}`,
        color: sf(ds, "color") || chartColor(i),
        points: Array.isArray(pts) ? pts.map(toPoint).filter((p): p is ScatterPoint => p !== undefined) : [],
      }
    })
    .filter((s) => s.points.length > 0)
}

function ScatterChart(props: {
  readonly series: readonly ScatterSeries[]
  readonly xLabel: string
  readonly yLabel: string
}): JSX.Element {
  const [hidden, toggle] = useHiddenSet(() => props.series.length)
  const [focusSeries, setFocusSeries] = createSignal<number | undefined>()
  const [active, setActive] = createSignal<{ readonly si: number; readonly pi: number } | undefined>()
  const SH = 220 + (props.xLabel ? 12 : 0)
  const padL = 42 + (props.yLabel ? 14 : 0)
  const padB = 26 + (props.xLabel ? 14 : 0)
  const padT = 14
  const padR = 16
  const shown = createMemo(() =>
    props.series.map((s, si) => ({ s, si })).filter(({ si }) => !hidden().has(si)),
  )
  const xAxis = createMemo(() => {
    const xs = shown().flatMap(({ s }) => s.points.map((p) => p.x))
    return niceTicks(Math.min(...xs), Math.max(...xs), 6)
  })
  const yAxis = createMemo(() => {
    const ys = shown().flatMap(({ s }) => s.points.map((p) => p.y))
    return niceTicks(Math.min(...ys), Math.max(...ys), 4)
  })
  const sx = (v: number): number => padL + ((v - xAxis().min) / (xAxis().max - xAxis().min)) * (W - padL - padR)
  const sy = (v: number): number => SH - padB - ((v - yAxis().min) / (yAxis().max - yAxis().min)) * (SH - padT - padB)
  /** Visible points in reading order (by x, then y), for keyboard stepping. */
  const order = createMemo(() =>
    shown()
      .flatMap(({ s, si }) => s.points.map((p, pi) => ({ si, pi, x: p.x, y: p.y })))
      .sort((a, b) => a.x - b.x || a.y - b.y),
  )
  const total = () => order().length
  let svgRef: SVGSVGElement | undefined

  const onMove = (ev: PointerEvent): void => {
    if (!svgRef) return
    const pt = viewBoxPoint(ev, svgRef, W, SH)
    let best: { si: number; pi: number } | undefined
    let bestD = Infinity
    for (const { s, si } of shown()) {
      s.points.forEach((p, pi) => {
        const d = (sx(p.x) - pt.x) ** 2 + (sy(p.y) - pt.y) ** 2
        if (d < bestD) {
          bestD = d
          best = { si, pi }
        }
      })
    }
    setActive(best)
  }

  const onKey = (ev: KeyboardEvent): void => {
    const cur = active()
    const pos = cur ? order().findIndex((o) => o.si === cur.si && o.pi === cur.pi) : -1
    stepKeys(total(), () => (pos < 0 ? undefined : pos), (p) => {
      const o = p === undefined ? undefined : order()[p]
      setActive(o ? { si: o.si, pi: o.pi } : undefined)
    })(ev)
  }

  const tip = createMemo(() => {
    const a = active()
    if (!a || hidden().has(a.si)) return undefined
    const s = props.series[a.si]
    const p = s?.points[a.pi]
    if (!s || !p) return undefined
    const rows: TooltipRow[] = []
    if (props.series.length > 1 || p.label) rows.push({ color: s.color, label: "Series", value: s.label })
    rows.push({ color: rows.length ? "transparent" : s.color, label: props.xLabel || "x", value: exact(p.x) })
    rows.push({ color: "transparent", label: props.yLabel || "y", value: exact(p.y) })
    return { x: sx(p.x), y: sy(p.y) - 4, yBelow: sy(p.y) + 4, title: p.label || `${exact(p.x)}, ${exact(p.y)}`, rows }
  })

  return (
    <>
      <div class="ocui-chart-plot">
        <svg
          ref={svgRef}
          class="ocui-chart-svg ocui-chart-scatter"
          viewBox={`0 0 ${W} ${SH}`}
          tabindex="0"
          role="img"
          aria-label={`Scatter plot of ${total()} points${props.series.length > 1 ? ` in ${props.series.map((s) => s.label).join(", ")}` : ""}${props.xLabel ? `, x: ${props.xLabel}` : ""}${props.yLabel ? `, y: ${props.yLabel}` : ""}. Use the arrow keys to read points.`}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={onKey}
        >
          <For each={yAxis().ticks}>
            {(t) => (
              <>
                <line class="ocui-chart-grid" x1={padL} x2={W - padR} y1={sy(t)} y2={sy(t)} />
                <text class="ocui-chart-y" x={padL - 6} y={sy(t) + 3}>
                  {tickLabel(t)}
                </text>
              </>
            )}
          </For>
          <For each={xAxis().ticks}>
            {(t) => (
              <>
                <line class="ocui-chart-grid" x1={sx(t)} x2={sx(t)} y1={padT} y2={SH - padB} />
                <text class="ocui-chart-x" x={sx(t)} y={SH - padB + 14}>
                  {tickLabel(t)}
                </text>
              </>
            )}
          </For>
          <Show when={props.xLabel}>
            <text class="ocui-chart-axis-title" x={padL + (W - padL - padR) / 2} y={SH - 4}>
              {props.xLabel}
            </text>
          </Show>
          <Show when={props.yLabel}>
            <text
              class="ocui-chart-axis-title"
              x={0}
              y={0}
              transform={`translate(10 ${padT + (SH - padT - padB) / 2}) rotate(-90)`}
            >
              {props.yLabel}
            </text>
          </Show>
          <Show when={tip()}>
            {(t) => (
              <>
                <line class="ocui-chart-cross" x1={t().x} x2={t().x} y1={t().y + 4} y2={SH - padB} />
                <line class="ocui-chart-cross" x1={padL} x2={t().x} y1={t().y + 4} y2={t().y + 4} />
              </>
            )}
          </Show>
          <For each={props.series}>
            {(s, si) => (
              <Show when={!hidden().has(si())}>
                <g
                  class="ocui-chart-series"
                  data-dim={focusSeries() !== undefined && focusSeries() !== si() ? "true" : undefined}
                >
                  <For each={s.points}>
                    {(p, pi) => {
                      const on = () => active()?.si === si() && active()?.pi === pi()
                      return (
                        <circle
                          class="ocui-chart-point ocui-chart-scatter-point"
                          data-active={on() ? "true" : undefined}
                          cx={sx(p.x)}
                          cy={sy(p.y)}
                          r={on() ? 5.2 : 3.4}
                          fill={s.color}
                        />
                      )
                    }}
                  </For>
                </g>
              </Show>
            )}
          </For>
        </svg>
        <Show when={tip()}>{(t) => <Tooltip {...t()} w={W} h={SH} />}</Show>
      </div>
      <Show when={props.series.length > 1}>
        <Legend items={props.series} hidden={hidden()} onToggle={toggle} onHover={setFocusSeries} />
      </Show>
    </>
  )
}

// ── Histogram ──────────────────────────────────────────────────────

interface Bin {
  readonly from: number
  readonly to: number
  readonly count: number
}

function toNumbers(raw: unknown): number[] {
  if (!Array.isArray(raw)) return []
  const out: number[] = []
  for (const v of raw) {
    const n = v && typeof v === "object" && !Array.isArray(v) ? toNum((v as Record<string, unknown>).value) : toNum(v)
    if (n !== undefined) out.push(n)
  }
  return out
}

/** Equal-width bins. Without an explicit count, Sturges' rule picks one and the edges are rounded. */
function computeBins(values: readonly number[], requested: number | undefined): Bin[] {
  if (values.length === 0) return []
  let min = Infinity
  let max = -Infinity
  for (const v of values) {
    if (v < min) min = v
    if (v > max) max = v
  }
  if (min === max) return [{ from: min - 0.5, to: max + 0.5, count: values.length }]
  let start: number
  let step: number
  let count: number
  if (requested !== undefined) {
    count = clamp(Math.round(requested), 1, 100)
    start = min
    step = (max - min) / count
  } else {
    const sturges = Math.ceil(Math.log2(values.length) + 1)
    step = niceStep(max - min, sturges)
    start = Math.floor(min / step) * step
    count = Math.max(1, Math.ceil((max - start) / step - 1e-9))
    if (start + count * step < max) count += 1
    count = Math.min(count, 100)
  }
  const counts = new Array<number>(count).fill(0)
  for (const v of values) {
    const i = clamp(Math.floor((v - start) / step + 1e-9), 0, count - 1)
    counts[i] = (counts[i] ?? 0) + 1
  }
  return counts.map((c, i) => ({
    from: Number((start + step * i).toPrecision(12)),
    to: Number((start + step * (i + 1)).toPrecision(12)),
    count: c,
  }))
}

function HistogramChart(props: {
  readonly values: readonly number[]
  readonly bins?: number
  readonly unit: string
  readonly color: string
}): JSX.Element {
  const bins = createMemo(() => computeBins(props.values, props.bins))
  const [active, setActive] = createSignal<number | undefined>()
  const yAxis = createMemo(() => niceTicks(0, Math.max(1, ...bins().map((b) => b.count)), 4, 1))
  const n = () => bins().length
  const bw = () => PLOT_W / Math.max(1, n())
  const binX = (i: number): number => PAD_L + bw() * i
  const unitSuffix = props.unit ? ` ${props.unit}` : ""
  const range = (b: Bin): string => `${tickLabel(b.from)}–${tickLabel(b.to)}${unitSuffix}`
  const labelEvery = () => Math.max(1, Math.ceil((n() + 1) / 8))
  let svgRef: SVGSVGElement | undefined

  const onMove = (ev: PointerEvent): void => {
    if (!svgRef || n() === 0) return
    const { x } = viewBoxPoint(ev, svgRef, W, H)
    setActive(x < PAD_L || x > W - PAD_R ? undefined : clamp(Math.floor((x - PAD_L) / bw()), 0, n() - 1))
  }

  const tip = createMemo(() => {
    const i = active()
    const b = i === undefined ? undefined : bins()[i]
    if (i === undefined || !b) return undefined
    return {
      x: binX(i) + bw() / 2,
      y: scaleY(b.count, yAxis().min, yAxis().max),
      title: range(b),
      rows: [
        { color: props.color, label: "Count", value: exact(b.count) },
        { color: "transparent", label: "Share", value: `${((b.count / Math.max(1, props.values.length)) * 100).toFixed(1)}%` },
      ],
    }
  })

  const first = () => bins()[0]
  const last = () => bins()[n() - 1]

  return (
    <div class="ocui-chart-plot">
      <svg
        ref={svgRef}
        class="ocui-chart-svg ocui-chart-histogram"
        viewBox={`0 0 ${W} ${H}`}
        tabindex="0"
        role="img"
        aria-label={`Histogram of ${props.values.length} values in ${n()} bins${first() && last() ? ` from ${tickLabel(first()?.from ?? 0)} to ${tickLabel(last()?.to ?? 0)}${unitSuffix}` : ""}. Use the arrow keys to read bins.`}
        onPointerMove={onMove}
        onPointerLeave={() => setActive(undefined)}
        onBlur={() => setActive(undefined)}
        onKeyDown={(ev) => stepKeys(n(), active, setActive)(ev)}
      >
        <YGrid min={yAxis().min} max={yAxis().max} ticks={yAxis().ticks} />
        <For each={bins()}>
          {(b, i) => {
            const y = () => scaleY(b.count, yAxis().min, yAxis().max)
            const gap = () => (bw() > 6 ? 1 : 0)
            return (
              <rect
                class="ocui-chart-bar ocui-chart-hist-bar"
                data-dim={active() !== undefined && active() !== i() ? "true" : undefined}
                x={binX(i()) + gap() / 2}
                y={y()}
                width={Math.max(0.5, bw() - gap())}
                height={Math.max(0, H - PAD_B - y())}
                fill={props.color}
                rx="1.5"
              />
            )
          }}
        </For>
        <line class="ocui-chart-axis" x1={PAD_L} x2={W - PAD_R} y1={H - PAD_B} y2={H - PAD_B} />
        <Index each={[...bins().map((b) => b.from), last()?.to ?? 0]}>
          {(edge, i) => (
            <Show when={i % labelEvery() === 0 || i === n()}>
              <text
                class="ocui-chart-x"
                data-active={active() !== undefined && (i === active() || i === (active() ?? -2) + 1) ? "true" : undefined}
                x={binX(i)}
                y={H - 6}
              >
                {tickLabel(edge())}
              </text>
            </Show>
          )}
        </Index>
      </svg>
      <Show when={tip()}>{(t) => <Tooltip {...t()} w={W} h={H} />}</Show>
    </div>
  )
}

function truthy(v: unknown): boolean {
  return v === true || v === "true" || v === 1
}

export function ChartBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc?: RenderContext
}): JSX.Element {
  const chartType = (sf(props.data, "chart_type") || sf(props.data, "type") || "bar").toLowerCase()
  const title = sf(props.data, "title")
  const stacked = truthy(props.data.stacked)
  const labels = Array.isArray(props.data.labels) ? props.data.labels.map(String) : []
  const datasets = Array.isArray(props.data.datasets) ? (props.data.datasets as ChartDataset[]) : []
  const values = Array.isArray(props.data.values) ? (props.data.values as ChartValue[]) : []

  // Allow shorthand { values: [{label, value}] } even for bar/line charts
  const resolvedLabels = labels.length > 0 ? labels : values.map((v) => v.label)
  const resolvedDatasets: readonly ChartDataset[] =
    datasets.length > 0
      ? datasets
      : values.length > 0
        ? [{ label: title || "Value", data: values.map((v) => Number(v.value) || 0) }]
        : []

  const resolvedValues: readonly ChartValue[] =
    values.length > 0
      ? values
      : resolvedLabels.map((label, i) => ({
          label,
          value: Number(resolvedDatasets[0]?.data[i] ?? 0),
        }))

  const body = (): JSX.Element => {
    if (chartType === "scatter") {
      const series = toScatterSeries(props.data)
      return series.length > 0 ? (
        <ScatterChart series={series} xLabel={sf(props.data, "x_label")} yLabel={sf(props.data, "y_label")} />
      ) : (
        <div class="ocui-unknown">No points to plot</div>
      )
    }
    if (chartType === "histogram") {
      const nums = toNumbers(props.data.values ?? props.data.data)
      const bins = toNum(props.data.bins)
      return nums.length > 0 ? (
        <HistogramChart
          values={nums}
          bins={bins !== undefined && bins >= 1 ? bins : undefined}
          unit={sf(props.data, "unit")}
          color={sf(props.data, "color") || chartColor(0)}
        />
      ) : (
        <div class="ocui-unknown">No values to bin</div>
      )
    }
    const hasSeries = resolvedLabels.length > 0 && resolvedDatasets.length > 0
    if (chartType === "line" && hasSeries)
      return <LineAreaChart labels={resolvedLabels} datasets={resolvedDatasets} area={false} />
    if (chartType === "area" && hasSeries)
      return <LineAreaChart labels={resolvedLabels} datasets={resolvedDatasets} area={true} stacked={stacked} />
    if (chartType === "bar" && hasSeries)
      return <BarChart labels={resolvedLabels} datasets={resolvedDatasets} stacked={stacked} />
    if (chartType === "pie" && resolvedValues.length > 0) return <PieDonutChart values={resolvedValues} donut={false} />
    if (chartType === "donut" && resolvedValues.length > 0) return <PieDonutChart values={resolvedValues} donut={true} />
    return <div class="ocui-unknown">{`Unsupported or empty chart (${chartType})`}</div>
  }

  return (
    <div class="ocui-chart">
      <Show when={title}>
        <div class="ocui-section-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      {body()}
    </div>
  )
}
