import { For, Show, type JSX } from "solid-js"
import { InlineMd } from "./markdown.js"
import { chartColor, fmtNum, sf, type ChartDataset, type ChartValue, type RenderContext } from "./types.js"

const W = 420
const H = 200
const PAD_L = 40
const PAD_R = 16
const PAD_T = 16
const PAD_B = 26

function safeData(ds: ChartDataset): number[] {
  if (!Array.isArray(ds.data)) return []
  return ds.data.map((v) => (typeof v === "number" && Number.isFinite(v) ? v : Number(v) || 0))
}

function computeRange(datasets: readonly ChartDataset[], includeZero: boolean): [number, number] {
  let min = includeZero ? 0 : Infinity
  let max = includeZero ? 0 : -Infinity
  for (const ds of datasets) {
    for (const v of safeData(ds)) {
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

function DatasetLegend(props: { readonly datasets: readonly ChartDataset[] }): JSX.Element {
  return (
    <Show when={props.datasets.length > 1}>
      <div class="ocui-chart-legend">
        <For each={props.datasets}>
          {(ds, i) => (
            <span class="ocui-chart-legend-item">
              <span class="ocui-chart-dot" style={{ background: ds.color || chartColor(i()) }} />
              <span>{ds.label || `Series ${i() + 1}`}</span>
            </span>
          )}
        </For>
      </div>
    </Show>
  )
}

function LineAreaChart(props: {
  readonly labels: readonly string[]
  readonly datasets: readonly ChartDataset[]
  readonly area: boolean
}): JSX.Element {
  const [min, max] = computeRange(props.datasets, false)
  const n = props.labels.length
  const plotW = W - PAD_L - PAD_R
  const xStep = n > 1 ? plotW / (n - 1) : 0
  const grid = yGridLines(min, max)

  return (
    <>
      <svg class="ocui-chart-svg" viewBox={`0 0 ${W} ${H}`}>
        <For each={grid}>
          {(yv) => {
            const y = scaleY(yv, min, max)
            return (
              <>
                <line class="ocui-chart-grid" x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} />
                <text class="ocui-chart-y" x={PAD_L - 6} y={y + 3}>
                  {fmtNum(yv)}
                </text>
              </>
            )
          }}
        </For>
        <For each={props.labels}>
          {(label, i) => (
            <text class="ocui-chart-x" x={PAD_L + i() * xStep} y={H - 6}>
              {label}
            </text>
          )}
        </For>
        <For each={props.datasets}>
          {(ds, di) => {
            const color = ds.color || chartColor(di())
            const vals = safeData(ds)
            const pts = vals.map((v, i) => `${PAD_L + i * xStep},${scaleY(v, min, max)}`).join(" ")
            const areaPts = `${PAD_L},${H - PAD_B} ${pts} ${PAD_L + Math.max(0, vals.length - 1) * xStep},${H - PAD_B}`
            return (
              <>
                <Show when={props.area && vals.length > 0}>
                  <polygon points={areaPts} fill={color} opacity="0.16" />
                </Show>
                <polyline points={pts} fill="none" stroke={color} stroke-width="2" />
                <For each={vals}>
                  {(v, i) => (
                    <circle cx={PAD_L + i() * xStep} cy={scaleY(v, min, max)} r="3.2" fill={color}>
                      <title>{`${props.labels[i()] ?? i()}: ${v}`}</title>
                    </circle>
                  )}
                </For>
              </>
            )
          }}
        </For>
      </svg>
      <DatasetLegend datasets={props.datasets} />
    </>
  )
}

function BarChart(props: {
  readonly labels: readonly string[]
  readonly datasets: readonly ChartDataset[]
}): JSX.Element {
  const [min, max] = computeRange(props.datasets, true)
  const n = props.labels.length
  const plotW = W - PAD_L - PAD_R
  const groupW = plotW / Math.max(1, n)
  const barW = Math.max(4, Math.min(36, groupW / (props.datasets.length + 1)))
  const grid = yGridLines(min, max)
  const baseLineY = scaleY(Math.max(min, 0), min, max)

  return (
    <>
      <svg class="ocui-chart-svg" viewBox={`0 0 ${W} ${H}`}>
        <For each={grid}>
          {(yv) => {
            const y = scaleY(yv, min, max)
            return (
              <>
                <line class="ocui-chart-grid" x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} />
                <text class="ocui-chart-y" x={PAD_L - 6} y={y + 3}>
                  {fmtNum(yv)}
                </text>
              </>
            )
          }}
        </For>
        <For each={props.labels}>
          {(label, i) => (
            <text class="ocui-chart-x" x={PAD_L + groupW * i() + groupW / 2} y={H - 6}>
              {label}
            </text>
          )}
        </For>
        <For each={props.datasets}>
          {(ds, di) => {
            const color = ds.color || chartColor(di())
            const vals = safeData(ds)
            return (
              <For each={vals}>
                {(v, i) => {
                  const x = PAD_L + groupW * i() + barW * di() + (groupW - barW * props.datasets.length) / 2
                  const yVal = scaleY(v, min, max)
                  const y = Math.min(yVal, baseLineY)
                  const h = Math.max(1, Math.abs(baseLineY - yVal))
                  return (
                    <rect x={x} y={y} width={barW} height={h} fill={color} rx="2">
                      <title>{`${props.labels[i()] ?? i()}: ${v}`}</title>
                    </rect>
                  )
                }}
              </For>
            )
          }}
        </For>
      </svg>
      <DatasetLegend datasets={props.datasets} />
    </>
  )
}

function PieDonutChart(props: {
  readonly values: readonly ChartValue[]
  readonly donut: boolean
}): JSX.Element {
  const total = props.values.reduce((sum, item) => sum + (Number.isFinite(item.value) ? Math.abs(item.value) : 0), 0)
  if (total <= 0) return <div class="ocui-unknown">No positive values to plot</div>

  const cx = 100
  const cy = 100
  const r = 80
  const inner = props.donut ? 48 : 0

  const slices = (() => {
    let angle = -Math.PI / 2
    return props.values.map((v, i) => {
      const mag = Number.isFinite(v.value) ? Math.abs(v.value) : 0
      const sweep = Math.min(Math.PI * 1.9999, (mag / total) * Math.PI * 2)
      const x1 = cx + r * Math.cos(angle)
      const y1 = cy + r * Math.sin(angle)
      const x2 = cx + r * Math.cos(angle + sweep)
      const y2 = cy + r * Math.sin(angle + sweep)
      const large = sweep > Math.PI ? 1 : 0
      const color = v.color || chartColor(i)
      let d: string
      if (props.donut) {
        const ix1 = cx + inner * Math.cos(angle)
        const iy1 = cy + inner * Math.sin(angle)
        const ix2 = cx + inner * Math.cos(angle + sweep)
        const iy2 = cy + inner * Math.sin(angle + sweep)
        d = `M${x1} ${y1} A${r} ${r} 0 ${large} 1 ${x2} ${y2} L${ix2} ${iy2} A${inner} ${inner} 0 ${large} 0 ${ix1} ${iy1}Z`
      } else {
        d = `M${cx} ${cy} L${x1} ${y1} A${r} ${r} 0 ${large} 1 ${x2} ${y2}Z`
      }
      angle += sweep
      const pct = ((mag / total) * 100).toFixed(1)
      return { d, color, label: v.label, value: v.value, pct }
    })
  })()

  return (
    <>
      <svg class="ocui-chart-svg" viewBox="0 0 200 200" style={{ "max-height": "200px" }}>
        <For each={slices}>
          {(s) => (
            <path d={s.d} fill={s.color}>
              <title>{`${s.label}: ${fmtNum(s.value)} (${s.pct}%)`}</title>
            </path>
          )}
        </For>
      </svg>
      <div class="ocui-chart-legend">
        <For each={slices}>
          {(s) => (
            <span class="ocui-chart-legend-item">
              <span class="ocui-chart-dot" style={{ background: s.color }} />
              <span>{`${s.label} (${fmtNum(s.value)} · ${s.pct}%)`}</span>
            </span>
          )}
        </For>
      </div>
    </>
  )
}

export function ChartBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc?: RenderContext
}): JSX.Element {
  const chartType = (sf(props.data, "chart_type") || "bar").toLowerCase()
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
