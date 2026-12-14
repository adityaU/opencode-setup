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

function scaleY(v: number, min: number, max: number): number {
  return H - PAD_B - ((v - min) / (max - min)) * (H - PAD_T - PAD_B)
}

/** Full-precision value for tooltips, grouped by the reader's locale. */
function exact(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString() : v.toLocaleString(undefined, { maximumFractionDigits: 4 })
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v))

/** Position in viewBox units of a pointer event over an SVG drawn with `viewBox="0 0 w h"`. */
function viewBoxPoint(ev: PointerEvent, svg: SVGSVGElement, w: number, h: number): { x: number; y: number } {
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
function Legend(props: {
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

function useHiddenSet(count: () => number) {
  const [hidden, setHidden] = createSignal<ReadonlySet<number>>(new Set())
  const toggle = (index: number): void => {
    const next = new Set(hidden())
    if (next.has(index)) next.delete(index)
    else if (count() - next.size > 1) next.add(index)
    setHidden(next)
  }
  return [hidden, toggle] as const
}

/** The tooltip box, placed at a point given in viewBox units and kept inside the plot. */
function Tooltip(props: {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
  readonly title: string
  readonly rows: readonly { readonly color: string; readonly label: string; readonly value: string }[]
}): JSX.Element {
  // Near an edge the box hangs inward; near the top it drops below the point.
  const edge = () => (props.x / props.w > 0.7 ? "end" : props.x / props.w < 0.3 ? "start" : undefined)
  const below = () => props.y / props.h < 0.32
  return (
    <div
      class="ocui-chart-tip"
      role="status"
      data-edge={edge()}
      data-below={below() ? "true" : undefined}
      style={{ left: `${(props.x / props.w) * 100}%`, top: `${(props.y / props.h) * 100}%` }}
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
function stepKeys(count: number, active: () => number | undefined, set: (i: number | undefined) => void) {
  return (ev: KeyboardEvent): void => {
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

function YGrid(props: { readonly min: number; readonly max: number }) {
  return (
    <For each={yGridLines(props.min, props.max)}>
      {(yv) => {
        const y = () => scaleY(yv, props.min, props.max)
        return (
          <>
            <line class="ocui-chart-grid" x1={PAD_L} y1={y()} x2={W - PAD_R} y2={y()} />
            <text class="ocui-chart-y" x={PAD_L - 6} y={y() + 3}>
              {fmtNum(yv)}
            </text>
          </>
        )
      }}
    </For>
  )
}

function seriesSummary(labels: readonly string[], series: readonly Series[]): string {
  return `${series.map((s) => s.label).join(", ")} across ${labels.length} points. Use the arrow keys to read values.`
}

function LineAreaChart(props: {
  readonly labels: readonly string[]
  readonly datasets: readonly ChartDataset[]
  readonly area: boolean
}): JSX.Element {
  const series = createMemo(() => toSeries(props.datasets))
  const [hidden, toggle] = useHiddenSet(() => series().length)
  const [active, setActive] = createSignal<number | undefined>()
  const [focusSeries, setFocusSeries] = createSignal<number | undefined>()
  const visible = createMemo(() => series().filter((_, i) => !hidden().has(i)))
  const range = createMemo(() => computeRange(visible().map((s) => s.values), false))
  const n = () => props.labels.length
  const xStep = () => (n() > 1 ? PLOT_W / (n() - 1) : 0)
  const xAt = (i: number): number => PAD_L + i * xStep()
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
    const top = Math.min(...visible().map((s) => scaleY(s.values[i] ?? 0, min, max)))
    return {
      x: xAt(i),
      y: top,
      title: props.labels[i] ?? String(i + 1),
      rows: visible().map((s) => ({ color: s.color, label: s.label, value: exact(s.values[i] ?? 0) })),
    }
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
          aria-label={seriesSummary(props.labels, series())}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={stepKeys(n(), active, setActive)}
        >
          <YGrid min={range()[0]} max={range()[1]} />
          <XLabels labels={props.labels} x={xAt} active={active()} />
          <Show when={active() !== undefined}>
            <line class="ocui-chart-cross" x1={xAt(active() ?? 0)} x2={xAt(active() ?? 0)} y1={PAD_T} y2={H - PAD_B} />
          </Show>
          <For each={series()}>
            {(s, si) => {
              const pts = () =>
                s.values.map((v, i) => `${xAt(i)},${scaleY(v, range()[0], range()[1])}`).join(" ")
              const areaPts = () =>
                `${PAD_L},${H - PAD_B} ${pts()} ${xAt(Math.max(0, s.values.length - 1))},${H - PAD_B}`
              const dim = () => focusSeries() !== undefined && focusSeries() !== si()
              return (
                <Show when={!hidden().has(si())}>
                  <g class="ocui-chart-series" data-dim={dim() ? "true" : undefined}>
                    <Show when={props.area && s.values.length > 0}>
                      <polygon points={areaPts()} fill={s.color} opacity="0.16" />
                    </Show>
                    <polyline points={pts()} fill="none" stroke={s.color} stroke-width="2" stroke-linejoin="round" />
                    <Index each={s.values}>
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
  const range = createMemo(() => computeRange(visible().map((s) => s.values), true))
  const n = () => props.labels.length
  const groupW = () => PLOT_W / Math.max(1, n())
  const barW = () => Math.max(4, Math.min(36, groupW() / (visible().length + 1)))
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
    const top = Math.min(...visible().map((s) => scaleY(Math.max(s.values[i] ?? 0, 0), min, max)))
    const rows = visible().map((s) => ({ color: s.color, label: s.label, value: exact(s.values[i] ?? 0) }))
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
          aria-label={seriesSummary(props.labels, series())}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={stepKeys(n(), active, setActive)}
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

export function ChartBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc?: RenderContext
}): JSX.Element {
  const chartType = (sf(props.data, "chart_type") || sf(props.data, "type") || "bar").toLowerCase()
  const title = sf(props.data, "title")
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

  return (
    <div class="ocui-chart">
      <Show when={title}>
        <div class="ocui-section-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      {chartType === "line" && resolvedLabels.length > 0 && resolvedDatasets.length > 0 ? (
        <LineAreaChart labels={resolvedLabels} datasets={resolvedDatasets} area={false} />
      ) : chartType === "area" && resolvedLabels.length > 0 && resolvedDatasets.length > 0 ? (
        <LineAreaChart labels={resolvedLabels} datasets={resolvedDatasets} area={true} />
      ) : chartType === "bar" && resolvedLabels.length > 0 && resolvedDatasets.length > 0 ? (
        <BarChart labels={resolvedLabels} datasets={resolvedDatasets} />
      ) : chartType === "pie" && resolvedValues.length > 0 ? (
        <PieDonutChart values={resolvedValues} donut={false} />
      ) : chartType === "donut" && resolvedValues.length > 0 ? (
        <PieDonutChart values={resolvedValues} donut={true} />
      ) : (
        <div class="ocui-unknown">{`Unsupported or empty chart (${chartType})`}</div>
      )}
    </div>
  )
}
