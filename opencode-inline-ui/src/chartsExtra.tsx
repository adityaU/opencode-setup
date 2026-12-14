import { For, Index, Show, createMemo, createSignal, onCleanup, type JSX } from "solid-js"
import { Tooltip, clamp, exact, stepKeys, tickLabel, niceTicks, toNum, viewBoxPoint, type TooltipRow } from "./charts.js"
import { InlineMd } from "./markdown.js"
import { chartColor, sf, type RenderContext } from "./types.js"

type BlockProps = { readonly data: Record<string, unknown>; readonly rc?: RenderContext }

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function withUnit(text: string, unit: string): string {
  return unit ? (unit === "%" ? `${text}%` : `${text} ${unit}`) : text
}

function Title(props: { readonly text: string; readonly rc?: RenderContext }): JSX.Element {
  return (
    <Show when={props.text}>
      <div class="ocui-section-title">
        <InlineMd text={props.text} rc={props.rc} />
      </div>
    </Show>
  )
}

// ── Gauge ──────────────────────────────────────────────────────────

type Level = "success" | "warning" | "error"

const LEVEL_COLOR: Record<Level, string> = {
  success: "var(--ocui-success)",
  warning: "var(--ocui-warning)",
  error: "var(--ocui-danger)",
}

const LEVEL_NAME: Record<Level, string> = { success: "OK", warning: "Warning", error: "Critical" }

function toLevel(v: unknown): Level | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  if (s === "success" || s === "ok" || s === "good") return "success"
  if (s === "warning" || s === "warn") return "warning"
  if (s === "error" || s === "danger" || s === "critical" || s === "bad") return "error"
  return undefined
}

const GW = 200
const GH = 124
const GCX = 100
const GCY = 102
const GR = 76
const ZONE_R = GR + 12

/** The upper semicircle at radius `r`, drawn left to right. */
const arcPath = (r: number): string => `M${GCX - r} ${GCY} A${r} ${r} 0 0 1 ${GCX + r} ${GCY}`

/**
 * Semicircle dial. Each threshold is the lower bound of its zone (the zone runs up to the next threshold or max);
 * below the first threshold the dial is neutral.
 */
export function GaugeBlock(props: BlockProps): JSX.Element {
  const label = sf(props.data, "label")
  const unit = sf(props.data, "unit")
  const desc = sf(props.data, "description")
  let min = toNum(props.data.min) ?? 0
  let max = toNum(props.data.max) ?? 100
  if (min > max) [min, max] = [max, min]
  if (min === max) max = min + 1
  const value = toNum(props.data.value) ?? min
  const span = max - min
  const frac = clamp((value - min) / span, 0, 1)
  const thresholds = (Array.isArray(props.data.thresholds) ? props.data.thresholds : [])
    .map(asRecord)
    .map((t) => {
      const v = t ? toNum(t.value) : undefined
      const level = t ? toLevel(t.level ?? t.color) : undefined
      return v !== undefined && level ? { value: v, level } : undefined
    })
    .filter((t): t is { value: number; level: Level } => t !== undefined)
    .sort((a, b) => a.value - b.value)
  const zones = thresholds
    .map((t, i) => {
      const from = clamp((t.value - min) / span, 0, 1)
      const to = clamp(((thresholds[i + 1]?.value ?? max) - min) / span, 0, 1)
      return { from, to, level: t.level }
    })
    .filter((z) => z.to > z.from)
  const current = [...thresholds].reverse().find((t) => value >= t.value)?.level
  const color = current ? LEVEL_COLOR[current] : "var(--ocui-info)"
  const pct = ((value - min) / span) * 100
  const angle = Math.PI - frac * Math.PI
  const at = (r: number) => ({ x: GCX + r * Math.cos(angle), y: GCY - r * Math.sin(angle) })
  const valueText = exact(value)
  const [shown, setShown] = createSignal(false)

  const rows: TooltipRow[] = [
    { color, label: "Value", value: withUnit(valueText, unit) },
    { color: "transparent", label: "Of range", value: `${pct.toFixed(1)}%` },
  ]
  if (thresholds.length > 0) rows.push({ color: "transparent", label: "Zone", value: current ? LEVEL_NAME[current] : "Normal" })
  const tipAt = at(GR)

  return (
    <div class="ocui-gauge">
      <Show when={label}>
        <span class="ocui-metric-label ocui-gauge-label">
          <InlineMd text={label} rc={props.rc} />
        </span>
      </Show>
      <div class="ocui-gauge-plot">
        <svg
          class="ocui-chart-svg ocui-gauge-svg"
          viewBox={`0 0 ${GW} ${GH}`}
          tabindex="0"
          role="meter"
          aria-label={label || "Gauge"}
          aria-valuenow={value}
          aria-valuemin={min}
          aria-valuemax={max}
          aria-valuetext={`${withUnit(valueText, unit)}, ${pct.toFixed(0)}% of range${current ? `, ${LEVEL_NAME[current]}` : ""}`}
          onPointerEnter={() => setShown(true)}
          onPointerLeave={() => setShown(false)}
          onFocus={() => setShown(true)}
          onBlur={() => setShown(false)}
          onKeyDown={(ev) => {
            if (ev.key === "Escape") setShown(false)
          }}
        >
          <path class="ocui-gauge-track" d={arcPath(GR)} />
          <For each={zones}>
            {(z) => (
              <path
                class="ocui-gauge-zone"
                d={arcPath(ZONE_R)}
                pathLength="100"
                stroke={LEVEL_COLOR[z.level]}
                stroke-dasharray={`${(z.to - z.from) * 100} 200`}
                stroke-dashoffset={-z.from * 100}
              />
            )}
          </For>
          <path
            class="ocui-gauge-value"
            d={arcPath(GR)}
            pathLength="100"
            stroke={color}
            stroke-dasharray={`${frac * 100} 200`}
          />
          <line class="ocui-gauge-needle" x1={at(GR - 10).x} y1={at(GR - 10).y} x2={at(GR + 8).x} y2={at(GR + 8).y} />
          <text class="ocui-gauge-num" x={GCX} y={GCY - 12}>
            {valueText}
            <Show when={unit}>
              <tspan class="ocui-gauge-unit" dx="3">
                {unit}
              </tspan>
            </Show>
          </text>
          <Show when={current}>
            {(lvl) => (
              <text class="ocui-gauge-zone-label" x={GCX} y={GCY + 4} fill={LEVEL_COLOR[lvl()]}>
                {LEVEL_NAME[lvl()]}
              </text>
            )}
          </Show>
          <text class="ocui-gauge-end" x={GCX - GR} y={GCY + 16}>
            {tickLabel(min)}
          </text>
          <text class="ocui-gauge-end" x={GCX + GR} y={GCY + 16}>
            {tickLabel(max)}
          </text>
        </svg>
        <Show when={shown()}>
          <Tooltip x={tipAt.x} y={tipAt.y - 6} yBelow={tipAt.y + 8} w={GW} h={GH} title={label || "Gauge"} rows={rows} />
        </Show>
      </div>
      <Show when={desc}>
        <span class="ocui-metric-desc ocui-gauge-desc">
          <InlineMd text={desc} rc={props.rc} />
        </span>
      </Show>
    </div>
  )
}

// ── Sparkline ──────────────────────────────────────────────────────

const SW = 100
const SH = 30
const S_PAD = 3

/** A small line-and-area trend; hover or arrow keys read a point. */
export function Sparkline(props: {
  readonly data: readonly number[]
  readonly labels?: readonly string[]
  readonly color?: string
  readonly unit?: string
  readonly height?: number
}): JSX.Element {
  const points = createMemo(() =>
    props.data
      .map((v, i) => ({ v: toNum(v), label: props.labels?.[i] }))
      .filter((p): p is { v: number; label: string | undefined } => p.v !== undefined),
  )
  const [active, setActive] = createSignal<number | undefined>()
  const n = () => points().length
  const range = createMemo(() => {
    let lo = Infinity
    let hi = -Infinity
    for (const p of points()) {
      if (p.v < lo) lo = p.v
      if (p.v > hi) hi = p.v
    }
    if (!Number.isFinite(lo)) return { lo: 0, hi: 1 }
    return lo === hi ? { lo: lo - 1, hi: hi + 1 } : { lo, hi }
  })
  const xAt = (i: number): number => (n() > 1 ? (i / (n() - 1)) * SW : SW / 2)
  const yAt = (v: number): number => S_PAD + (1 - (v - range().lo) / (range().hi - range().lo)) * (SH - S_PAD * 2)
  const line = () => points().map((p, i) => `${xAt(i)},${yAt(p.v)}`).join(" ")
  const area = () => `0,${SH} ${line()} ${SW},${SH}`
  const color = () => props.color || "var(--ocui-info)"
  const unit = () => props.unit ?? ""
  const lastIdx = () => n() - 1
  const markIdx = () => active() ?? lastIdx()
  let svgRef: SVGSVGElement | undefined

  const onMove = (ev: PointerEvent): void => {
    if (!svgRef || n() === 0) return
    const { x } = viewBoxPoint(ev, svgRef, SW, SH)
    setActive(n() > 1 ? clamp(Math.round((x / SW) * (n() - 1)), 0, n() - 1) : 0)
  }

  const summary = (): string => {
    const pts = points()
    const first = pts[0]
    const last = pts[pts.length - 1]
    if (!first || !last) return "No data"
    return `Trend of ${pts.length} points from ${withUnit(exact(first.v), unit())} to ${withUnit(exact(last.v), unit())}, low ${withUnit(exact(range().lo), unit())}, high ${withUnit(exact(range().hi), unit())}. Use the arrow keys to read values.`
  }

  const tip = createMemo(() => {
    const i = active()
    const p = i === undefined ? undefined : points()[i]
    if (i === undefined || !p) return undefined
    return {
      x: xAt(i),
      y: yAt(p.v) - 2,
      yBelow: yAt(p.v) + 2,
      title: p.label || `Point ${i + 1} of ${n()}`,
      rows: [{ color: color(), label: "Value", value: withUnit(exact(p.v), unit()) }],
    }
  })

  return (
    <Show when={n() > 0}>
      <div class="ocui-spark-plot" style={{ height: `${props.height ?? 36}px` }}>
        <svg
          ref={svgRef}
          class="ocui-spark-svg"
          viewBox={`0 0 ${SW} ${SH}`}
          preserveAspectRatio="none"
          tabindex="0"
          role="img"
          aria-label={summary()}
          onPointerMove={onMove}
          onPointerLeave={() => setActive(undefined)}
          onBlur={() => setActive(undefined)}
          onKeyDown={(ev) => stepKeys(n(), active, setActive)(ev)}
        >
          <Show when={n() > 1}>
            <polygon class="ocui-spark-area" points={area()} fill={color()} />
            <polyline class="ocui-spark-line" points={line()} stroke={color()} vector-effect="non-scaling-stroke" />
          </Show>
          <Show when={active() !== undefined}>
            <line
              class="ocui-chart-cross"
              x1={xAt(active() ?? 0)}
              x2={xAt(active() ?? 0)}
              y1={0}
              y2={SH}
              vector-effect="non-scaling-stroke"
            />
          </Show>
        </svg>
        {/* HTML marker so it stays round while the SVG stretches. */}
        <Show when={points()[markIdx()]}>
          {(p) => (
            <span
              class="ocui-spark-mark"
              data-active={active() !== undefined ? "true" : undefined}
              style={{
                left: `${(xAt(markIdx()) / SW) * 100}%`,
                top: `${(yAt(p().v) / SH) * 100}%`,
                background: color(),
              }}
            />
          )}
        </Show>
        <Show when={tip()}>{(t) => <Tooltip {...t()} w={SW} h={SH} />}</Show>
      </div>
    </Show>
  )
}

type TrendDir = "up" | "down" | "flat"

function trendInfo(raw: string): { readonly dir: TrendDir; readonly text: string } | undefined {
  const t = raw.trim()
  if (!t) return undefined
  if (t === "up" || t === "down" || t === "flat") return { dir: t, text: "" }
  if (t.startsWith("+") || t.startsWith("↑")) return { dir: "up", text: t.replace(/^↑\s*/, "") }
  if (t.startsWith("-") || t.startsWith("−") || t.startsWith("↓")) return { dir: "down", text: t.replace(/^↓\s*/, "") }
  return { dir: "flat", text: t }
}

function TrendIcon(props: { readonly dir: TrendDir }): JSX.Element {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <Show when={props.dir === "up"}>
        <path d="M8 13V3M4 7l4-4 4 4" />
      </Show>
      <Show when={props.dir === "down"}>
        <path d="M8 3v10M4 9l4 4 4-4" />
      </Show>
      <Show when={props.dir === "flat"}>
        <path d="M3 8h10M9 4l4 4-4 4" />
      </Show>
    </svg>
  )
}

const TREND_WORD: Record<TrendDir, string> = { up: "Trending up", down: "Trending down", flat: "Flat" }

export function SparklineBlock(props: BlockProps): JSX.Element {
  const label = sf(props.data, "label")
  const unit = sf(props.data, "unit")
  const desc = sf(props.data, "description")
  const data = Array.isArray(props.data.data) ? props.data.data.map(toNum).filter((v): v is number => v !== undefined) : []
  const labels = Array.isArray(props.data.labels) ? props.data.labels.map(String) : undefined
  const rawValue = props.data.value
  const last = data[data.length - 1]
  // A numeric value (or none, falling back to the last point) gets the unit; a string is shown as written.
  const value =
    typeof rawValue === "string" && rawValue.trim() && toNum(rawValue) === undefined
      ? rawValue
      : (() => {
          const n = toNum(rawValue) ?? last
          return n === undefined ? "" : exact(n)
        })()
  const showUnit = Boolean(unit) && value !== "" && toNum(value.replace(/[,\s]/g, "")) !== undefined
  const trend = trendInfo(sf(props.data, "trend"))
  const color = sf(props.data, "color") || "var(--ocui-info)"

  return (
    <div class="ocui-sparkline">
      <Show when={label}>
        <span class="ocui-metric-label">
          <InlineMd text={label} rc={props.rc} />
        </span>
      </Show>
      <div class="ocui-metric-row ocui-sparkline-row">
        <span class="ocui-metric-value ocui-sparkline-value">
          {value}
          <Show when={showUnit}>
            <span class="ocui-sparkline-unit">{unit}</span>
          </Show>
        </span>
        <Show when={trend}>
          {(t) => (
            <span class="ocui-trend ocui-sparkline-trend" data-dir={t().dir} title={TREND_WORD[t().dir]}>
              <TrendIcon dir={t().dir} />
              <Show when={t().text} fallback={<span class="ocui-sr-only">{TREND_WORD[t().dir]}</span>}>
                <span>{t().text}</span>
              </Show>
            </span>
          )}
        </Show>
      </div>
      <Sparkline data={data} labels={labels} unit={unit} color={color} />
      <Show when={desc}>
        <span class="ocui-metric-desc">
          <InlineMd text={desc} rc={props.rc} />
        </span>
      </Show>
    </div>
  )
}

// ── Heatmap ────────────────────────────────────────────────────────

const HEAT_COLORS = new Set(["info", "success", "warning", "danger"])
const MAX_HEAT_X_LABELS = 16

export function HeatmapBlock(props: BlockProps): JSX.Element {
  const title = sf(props.data, "title")
  const unit = sf(props.data, "unit")
  const colorKey = sf(props.data, "color").toLowerCase()
  const tone = `var(--ocui-${HEAT_COLORS.has(colorKey) ? colorKey : colorKey === "error" ? "danger" : "info"})`
  const rawRows = Array.isArray(props.data.values) ? props.data.values : []
  const grid: (number | undefined)[][] = rawRows.map((row) => (Array.isArray(row) ? row.map(toNum) : []))
  const xIn = Array.isArray(props.data.x_labels) ? props.data.x_labels.map(String) : []
  const yIn = Array.isArray(props.data.y_labels) ? props.data.y_labels.map(String) : []
  const nx = Math.max(xIn.length, ...grid.map((r) => r.length), 0)
  const ny = Math.max(yIn.length, grid.length)
  const xLabels = Array.from({ length: nx }, (_, i) => xIn[i] ?? String(i + 1))
  const yLabels = Array.from({ length: ny }, (_, i) => yIn[i] ?? String(i + 1))
  const cellAt = (r: number, c: number): number | undefined => grid[r]?.[c]
  let lo = Infinity
  let hi = -Infinity
  for (const row of grid) {
    for (const v of row) {
      if (v === undefined) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  const hasData = Number.isFinite(lo)
  const shade = (v: number | undefined): string | undefined => {
    if (v === undefined) return undefined
    const t = hi > lo ? (v - lo) / (hi - lo) : 0.6
    return `color-mix(in srgb, ${tone} ${Math.round(8 + t * 82)}%, transparent)`
  }
  const xEvery = Math.max(1, Math.ceil(nx / MAX_HEAT_X_LABELS))
  const [active, setActive] = createSignal<{ readonly r: number; readonly c: number } | undefined>()

  const onKey = (ev: KeyboardEvent): void => {
    const cur = active()
    let r = cur?.r ?? 0
    let c = cur?.c ?? 0
    if (ev.key === "Escape") {
      setActive(undefined)
      return
    }
    if (!cur && ["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"].includes(ev.key)) {
      ev.preventDefault()
      setActive({ r: 0, c: 0 })
      return
    }
    if (ev.key === "ArrowRight") c += 1
    else if (ev.key === "ArrowLeft") c -= 1
    else if (ev.key === "ArrowDown") r += 1
    else if (ev.key === "ArrowUp") r -= 1
    else if (ev.key === "Home") c = 0
    else if (ev.key === "End") c = nx - 1
    else return
    ev.preventDefault()
    setActive({ r: clamp(r, 0, ny - 1), c: clamp(c, 0, nx - 1) })
  }

  const tip = createMemo(() => {
    const a = active()
    if (!a) return undefined
    const v = cellAt(a.r, a.c)
    return {
      x: a.c + 0.5,
      y: a.r,
      yBelow: a.r + 1,
      title: `${yLabels[a.r] ?? ""} · ${xLabels[a.c] ?? ""}`,
      rows: [
        {
          color: shade(v) ?? "transparent",
          label: "Value",
          value: v === undefined ? "No data" : withUnit(exact(v), unit),
        },
      ],
    }
  })

  if (nx === 0 || ny === 0) {
    return (
      <div class="ocui-heatmap">
        <Title text={title} rc={props.rc} />
        <div class="ocui-unknown">No cells to plot</div>
      </div>
    )
  }

  return (
    <div class="ocui-heatmap">
      <Title text={title} rc={props.rc} />
      <div class="ocui-heatmap-grid">
        <div class="ocui-heatmap-ylabels" style={{ "grid-template-rows": `repeat(${ny}, var(--ocui-heat-row))` }} aria-hidden="true">
          <Index each={yLabels}>
            {(l, r) => (
              <span class="ocui-heatmap-label" data-active={active()?.r === r ? "true" : undefined} title={l()}>
                {l()}
              </span>
            )}
          </Index>
        </div>
        <div class="ocui-heatmap-plot">
          <div
            class="ocui-heatmap-cells"
            style={{ "grid-template-columns": `repeat(${nx}, minmax(0, 1fr))`, "grid-template-rows": `repeat(${ny}, var(--ocui-heat-row))` }}
            tabindex="0"
            role="img"
            aria-label={
              hasData
                ? `Heatmap of ${ny} rows by ${nx} columns, values from ${withUnit(exact(lo), unit)} to ${withUnit(exact(hi), unit)}. Use the arrow keys to read cells.`
                : `Heatmap of ${ny} rows by ${nx} columns with no values.`
            }
            onPointerLeave={() => setActive(undefined)}
            onBlur={() => setActive(undefined)}
            onKeyDown={onKey}
          >
            <Index each={yLabels}>
              {(_, r) => (
                <Index each={xLabels}>
                  {(__, c) => {
                    const v = cellAt(r, c)
                    return (
                      <span
                        class="ocui-heatmap-cell"
                        data-empty={v === undefined ? "true" : undefined}
                        data-active={active()?.r === r && active()?.c === c ? "true" : undefined}
                        data-cross={active() !== undefined && (active()?.r === r || active()?.c === c) ? "true" : undefined}
                        style={{ background: shade(v) }}
                        onPointerEnter={() => setActive({ r, c })}
                      />
                    )
                  }}
                </Index>
              )}
            </Index>
          </div>
          <Show when={tip()}>{(t) => <Tooltip {...t()} w={nx} h={ny} />}</Show>
        </div>
        <span />
        <div class="ocui-heatmap-xlabels" style={{ "grid-template-columns": `repeat(${nx}, minmax(0, 1fr))` }} aria-hidden="true">
          <Index each={xLabels}>
            {(l, c) => (
              <span
                class="ocui-heatmap-label ocui-heatmap-xlabel"
                data-active={active()?.c === c ? "true" : undefined}
                data-hidden={c % xEvery !== 0 && active()?.c !== c ? "true" : undefined}
                title={l()}
              >
                {l()}
              </span>
            )}
          </Index>
        </div>
      </div>
      <Show when={hasData}>
        <div class="ocui-heatmap-legend" aria-hidden="true">
          <span>{withUnit(tickLabel(lo), unit)}</span>
          <span
            class="ocui-heatmap-scale"
            style={{
              background: `linear-gradient(to right, color-mix(in srgb, ${tone} 8%, transparent), color-mix(in srgb, ${tone} 90%, transparent))`,
            }}
          />
          <span>{withUnit(tickLabel(hi), unit)}</span>
        </div>
      </Show>
    </div>
  )
}

// ── Sankey ─────────────────────────────────────────────────────────

interface SankeyNode {
  readonly name: string
  readonly index: number
  readonly color: string
  depth: number
  inValue: number
  outValue: number
  x: number
  y: number
  h: number
}

interface SankeyLink {
  readonly source: number
  readonly target: number
  readonly value: number
  sy: number
  ty: number
  w: number
}

interface SankeyLayout {
  readonly nodes: readonly SankeyNode[]
  readonly links: readonly SankeyLink[]
  readonly dropped: number
  readonly maxDepth: number
  readonly height: number
  readonly total: number
}

const KW = 420
const NODE_W = 10
const K_PAD_Y = 6

function layoutSankey(raw: unknown): SankeyLayout | undefined {
  // Merge duplicate pairs; drop self-loops and non-positive flows.
  const names = new Map<string, number>()
  const nameList: string[] = []
  const merged = new Map<string, { source: number; target: number; value: number }>()
  const idOf = (name: string): number => {
    const known = names.get(name)
    if (known !== undefined) return known
    names.set(name, nameList.length)
    nameList.push(name)
    return nameList.length - 1
  }
  for (const item of Array.isArray(raw) ? raw : []) {
    const rec = asRecord(item)
    if (!rec) continue
    const s = sf(rec, "source").trim()
    const t = sf(rec, "target").trim()
    const v = toNum(rec.value)
    if (!s || !t || s === t || v === undefined || v <= 0) continue
    const key = `${s}\u0000${t}`
    const prev = merged.get(key)
    if (prev) prev.value += v
    else merged.set(key, { source: idOf(s), target: idOf(t), value: v })
  }
  const all = [...merged.values()]
  if (all.length === 0) return undefined
  const count = nameList.length

  // Drop back-edges found by a depth-first walk, starting from nodes nothing flows into.
  const out: number[][] = Array.from({ length: count }, () => [])
  const indeg = new Array<number>(count).fill(0)
  all.forEach((l, i) => {
    out[l.source]?.push(i)
    indeg[l.target] = (indeg[l.target] ?? 0) + 1
  })
  const state = new Array<number>(count).fill(0)
  const back = new Set<number>()
  const visit = (u: number): void => {
    state[u] = 1
    for (const li of out[u] ?? []) {
      const v = all[li]?.target
      if (v === undefined) continue
      if (state[v] === 1) back.add(li)
      else if (state[v] === 0) visit(v)
    }
    state[u] = 2
  }
  const roots = [...Array(count).keys()].sort((a, b) => Number((indeg[a] ?? 0) > 0) - Number((indeg[b] ?? 0) > 0) || a - b)
  for (const r of roots) if (state[r] === 0) visit(r)
  const kept: SankeyLink[] = all
    .filter((_, i) => !back.has(i))
    .map((l) => ({ source: l.source, target: l.target, value: l.value, sy: 0, ty: 0, w: 0 }))

  const nodes: SankeyNode[] = nameList.map((name, index) => ({
    name,
    index,
    color: chartColor(index),
    depth: 0,
    inValue: 0,
    outValue: 0,
    x: 0,
    y: 0,
    h: 0,
  }))
  for (const l of kept) {
    const s = nodes[l.source]
    const t = nodes[l.target]
    if (s) s.outValue += l.value
    if (t) t.inValue += l.value
  }

  // Longest path from the sources (Kahn order), then sinks move to the last column.
  const keptIn = new Array<number>(count).fill(0)
  const keptOut: SankeyLink[][] = Array.from({ length: count }, () => [])
  for (const l of kept) {
    keptIn[l.target] = (keptIn[l.target] ?? 0) + 1
    keptOut[l.source]?.push(l)
  }
  const queue = [...Array(count).keys()].filter((i) => (keptIn[i] ?? 0) === 0)
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi]
    if (u === undefined) continue
    const du = nodes[u]?.depth ?? 0
    for (const l of keptOut[u] ?? []) {
      const t = nodes[l.target]
      if (t && t.depth < du + 1) t.depth = du + 1
      keptIn[l.target] = (keptIn[l.target] ?? 0) - 1
      if (keptIn[l.target] === 0) queue.push(l.target)
    }
  }
  let maxDepth = 0
  for (const nd of nodes) maxDepth = Math.max(maxDepth, nd.depth)
  for (const nd of nodes) if (nd.outValue === 0) nd.depth = maxDepth

  const columns: SankeyNode[][] = Array.from({ length: maxDepth + 1 }, () => [])
  for (const nd of nodes) columns[nd.depth]?.push(nd)
  const maxCount = Math.max(...columns.map((c) => c.length))
  const height = clamp(maxCount * 34 + 20, 160, 380)
  const innerH = height - K_PAD_Y * 2
  const gap = Math.min(12, (innerH * 0.35) / Math.max(1, maxCount - 1))
  const nodeValue = (nd: SankeyNode): number => Math.max(nd.inValue, nd.outValue)
  const ky = Math.min(
    ...columns.map((col) => (innerH - gap * (col.length - 1)) / Math.max(1e-9, col.reduce((s, nd) => s + nodeValue(nd), 0))),
  )
  const placeColumn = (col: readonly SankeyNode[]): void => {
    const total = col.reduce((s, nd) => s + Math.max(1, nodeValue(nd) * ky), 0) + gap * (col.length - 1)
    let y = K_PAD_Y + (innerH - total) / 2
    for (const nd of col) {
      nd.h = Math.max(1, nodeValue(nd) * ky)
      nd.y = y
      y += nd.h + gap
    }
  }
  columns.forEach((col, d) => {
    const x = maxDepth > 0 ? (d / maxDepth) * (KW - NODE_W) : 0
    for (const nd of col) nd.x = x
    placeColumn(col)
  })
  // One relaxation pass: order each later column by where its inflows come from.
  for (let d = 1; d <= maxDepth; d++) {
    const col = columns[d]
    if (!col) continue
    const centre = (nd: SankeyNode): number => {
      let sum = 0
      let wsum = 0
      for (const l of kept) {
        if (l.target !== nd.index) continue
        const s = nodes[l.source]
        if (!s) continue
        sum += (s.y + s.h / 2) * l.value
        wsum += l.value
      }
      return wsum > 0 ? sum / wsum : nd.y
    }
    const keyed = col.map((nd) => ({ nd, c: centre(nd) })).sort((a, b) => a.c - b.c)
    col.splice(0, col.length, ...keyed.map((k) => k.nd))
    placeColumn(col)
  }

  // Stack link bands at each end, ordered by the other end's position.
  const mid = (i: number): number => {
    const nd = nodes[i]
    return nd ? nd.y + nd.h / 2 : 0
  }
  for (const nd of nodes) {
    let sy = nd.y
    for (const l of kept.filter((k) => k.source === nd.index).sort((a, b) => mid(a.target) - mid(b.target))) {
      l.w = Math.max(0.5, l.value * ky)
      l.sy = sy
      sy += l.w
    }
    let ty = nd.y
    for (const l of kept.filter((k) => k.target === nd.index).sort((a, b) => mid(a.source) - mid(b.source))) {
      l.ty = ty
      ty += Math.max(0.5, l.value * ky)
    }
  }
  const total = nodes.filter((nd) => nd.inValue === 0).reduce((s, nd) => s + nd.outValue, 0)
  return { nodes, links: kept, dropped: back.size, maxDepth, height, total }
}

function bandPath(l: SankeyLink, nodes: readonly SankeyNode[]): string {
  const s = nodes[l.source]
  const t = nodes[l.target]
  if (!s || !t) return ""
  const x0 = s.x + NODE_W
  const x1 = t.x
  const xm = (x0 + x1) / 2
  return `M${x0} ${l.sy} C${xm} ${l.sy} ${xm} ${l.ty} ${x1} ${l.ty} L${x1} ${l.ty + l.w} C${xm} ${l.ty + l.w} ${xm} ${l.sy + l.w} ${x0} ${l.sy + l.w}Z`
}

type SankeyFocus = { readonly kind: "node" | "link"; readonly i: number }

export function SankeyBlock(props: BlockProps): JSX.Element {
  const title = sf(props.data, "title")
  const unit = sf(props.data, "unit")
  const layout = layoutSankey(props.data.links)
  const [focus, setFocus] = createSignal<SankeyFocus | undefined>()

  if (!layout) {
    return (
      <div class="ocui-sankey">
        <Title text={title} rc={props.rc} />
        <div class="ocui-unknown">No flows to plot</div>
      </div>
    )
  }
  const { nodes, links, maxDepth, height } = layout
  const fmt = (v: number): string => withUnit(exact(v), unit)
  // Keyboard order: nodes column by column, then links.
  const order: SankeyFocus[] = [
    ...[...nodes].sort((a, b) => a.depth - b.depth || a.y - b.y).map((nd) => ({ kind: "node" as const, i: nd.index })),
    ...links.map((_, i) => ({ kind: "link" as const, i })),
  ]
  const linkOn = (li: number): boolean | undefined => {
    const f = focus()
    if (!f) return undefined
    if (f.kind === "link") return f.i === li
    const l = links[li]
    return l ? l.source === f.i || l.target === f.i : false
  }
  const nodeOn = (ni: number): boolean | undefined => {
    const f = focus()
    if (!f) return undefined
    if (f.kind === "node") return f.i === ni
    const l = links[f.i]
    return l ? l.source === ni || l.target === ni : false
  }

  const tip = createMemo(() => {
    const f = focus()
    if (!f) return undefined
    if (f.kind === "link") {
      const l = links[f.i]
      const s = l ? nodes[l.source] : undefined
      const t = l ? nodes[l.target] : undefined
      if (!l || !s || !t) return undefined
      const share = s.outValue > 0 ? (l.value / s.outValue) * 100 : 0
      const x = (s.x + NODE_W + t.x) / 2
      const y = (l.sy + l.ty) / 2
      return {
        x,
        y,
        yBelow: y + l.w,
        title: `${s.name} → ${t.name}`,
        rows: [
          { color: s.color, label: "Flow", value: fmt(l.value) },
          { color: "transparent", label: `Share of ${s.name}`, value: `${share.toFixed(1)}%` },
        ],
      }
    }
    const nd = nodes[f.i]
    if (!nd) return undefined
    const rows: TooltipRow[] = []
    if (nd.inValue > 0) rows.push({ color: nd.color, label: "In", value: fmt(nd.inValue) })
    if (nd.outValue > 0) rows.push({ color: rows.length ? "transparent" : nd.color, label: "Out", value: fmt(nd.outValue) })
    return { x: nd.x + NODE_W / 2, y: nd.y, yBelow: nd.y + nd.h, title: nd.name, rows }
  })

  const onKey = (ev: KeyboardEvent): void => {
    const f = focus()
    const pos = f ? order.findIndex((o) => o.kind === f.kind && o.i === f.i) : -1
    stepKeys(order.length, () => (pos < 0 ? undefined : pos), (p) => setFocus(p === undefined ? undefined : order[p]))(ev)
  }

  return (
    <div class="ocui-sankey">
      <Title text={title} rc={props.rc} />
      <div class="ocui-sankey-plot">
        <svg
          class="ocui-chart-svg ocui-sankey-svg"
          viewBox={`0 0 ${KW} ${height}`}
          tabindex="0"
          role="img"
          aria-label={`Flow diagram with ${nodes.length} nodes and ${links.length} links, ${fmt(layout.total)} in total. Use the arrow keys to read nodes and links.`}
          onPointerLeave={() => setFocus(undefined)}
          onBlur={() => setFocus(undefined)}
          onKeyDown={onKey}
        >
          <g class="ocui-sankey-links">
            <For each={links}>
              {(l, li) => (
                <path
                  class="ocui-sankey-link"
                  d={bandPath(l, nodes)}
                  fill={nodes[l.source]?.color}
                  data-on={linkOn(li()) === true ? "true" : undefined}
                  data-dim={linkOn(li()) === false ? "true" : undefined}
                  onPointerEnter={() => setFocus({ kind: "link", i: li() })}
                />
              )}
            </For>
          </g>
          <For each={nodes}>
            {(nd) => {
              const last = nd.depth === maxDepth && maxDepth > 0
              return (
                <g
                  class="ocui-sankey-node"
                  data-dim={nodeOn(nd.index) === false ? "true" : undefined}
                  onPointerEnter={() => setFocus({ kind: "node", i: nd.index })}
                >
                  <rect x={nd.x} y={nd.y} width={NODE_W} height={nd.h} rx="2" fill={nd.color} />
                  <text
                    class="ocui-sankey-label"
                    x={last ? nd.x - 5 : nd.x + NODE_W + 5}
                    y={nd.y + nd.h / 2 + 3.5}
                    text-anchor={last ? "end" : "start"}
                  >
                    {nd.name}
                    <tspan class="ocui-sankey-label-value" dx="4">
                      {tickLabel(Math.max(nd.inValue, nd.outValue))}
                    </tspan>
                  </text>
                </g>
              )
            }}
          </For>
        </svg>
        <Show when={tip()}>{(t) => <Tooltip {...t()} w={KW} h={height} />}</Show>
      </div>
      <Show when={layout.dropped > 0}>
        <div class="ocui-sankey-note">
          {layout.dropped === 1 ? "1 circular link not shown" : `${layout.dropped} circular links not shown`}
        </div>
      </Show>
    </div>
  )
}

// ── Gantt ──────────────────────────────────────────────────────────

type GanttStatus = "done" | "active" | "pending" | "error"

const STATUS_COLOR: Record<GanttStatus | "none", string> = {
  done: "var(--ocui-success)",
  active: "var(--ocui-info)",
  pending: "var(--ocui-text-faint)",
  error: "var(--ocui-danger)",
  none: "var(--ocui-info)",
}

const STATUS_NAME: Record<GanttStatus, string> = { done: "Done", active: "Active", pending: "Pending", error: "Error" }

function toStatus(v: unknown): GanttStatus | undefined {
  const s = typeof v === "string" ? v.trim().toLowerCase() : ""
  if (s === "done" || s === "complete" || s === "completed" || s === "success") return "done"
  if (s === "active" || s === "running" || s === "in_progress" || s === "in-progress") return "active"
  if (s === "pending" || s === "todo" || s === "planned" || s === "queued") return "pending"
  if (s === "error" || s === "failed" || s === "blocked") return "error"
  return undefined
}

interface GanttTask {
  readonly label: string
  readonly group: string
  readonly status: GanttStatus | undefined
  readonly start: number
  readonly end: number
  /** Shown end: for a date-only end this is the day itself, though the bar runs to its close. */
  readonly endShown: number
  readonly timed: boolean
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/

function isNumeric(v: unknown): boolean {
  return typeof v === "number" || (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v.trim())))
}

/** Milliseconds for a date value; date-only strings are local midnight. */
function parseTime(v: unknown): { readonly t: number; readonly dateOnly: boolean } | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? { t: v, dateOnly: false } : undefined
  if (typeof v !== "string" || !v.trim()) return undefined
  const s = v.trim()
  const m = DATE_ONLY.exec(s)
  if (m) return { t: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime(), dateOnly: true }
  const t = Date.parse(s)
  return Number.isFinite(t) ? { t, dateOnly: false } : undefined
}

function parseTasks(raw: unknown): { readonly tasks: GanttTask[]; readonly dates: boolean; readonly skipped: number } {
  const items = (Array.isArray(raw) ? raw : []).map(asRecord).filter((r): r is Record<string, unknown> => r !== undefined)
  const dates = items.some((r) => (r.start !== undefined && !isNumeric(r.start)) || (r.end !== undefined && !isNumeric(r.end)))
  const tasks: GanttTask[] = []
  let skipped = 0
  items.forEach((r, i) => {
    const label = sf(r, "label") || sf(r, "name") || `Task ${i + 1}`
    const group = sf(r, "group")
    const status = toStatus(r.status)
    if (dates) {
      const s = parseTime(r.start)
      const e = parseTime(r.end ?? r.start)
      if (!s || !e) {
        skipped += 1
        return
      }
      // A date-only end means "through that day".
      const endT = e.dateOnly ? e.t + DAY : e.t
      const [a, b] = s.t <= endT ? [s.t, endT] : [endT, s.t]
      tasks.push({ label, group, status, start: a, end: b, endShown: e.dateOnly ? e.t : b, timed: !s.dateOnly || !e.dateOnly })
    } else {
      const s = toNum(r.start)
      const e = toNum(r.end) ?? s
      if (s === undefined || e === undefined) {
        skipped += 1
        return
      }
      tasks.push({ label, group, status, start: Math.min(s, e), end: Math.max(s, e), endShown: Math.max(s, e), timed: false })
    }
  })
  return { tasks, dates, skipped }
}

type TickUnit = "minute" | "hour" | "day" | "week" | "month" | "year"

const TICK_STEPS: readonly { readonly unit: TickUnit; readonly step: number; readonly ms: number }[] = [
  { unit: "minute", step: 1, ms: MINUTE },
  { unit: "minute", step: 5, ms: 5 * MINUTE },
  { unit: "minute", step: 15, ms: 15 * MINUTE },
  { unit: "minute", step: 30, ms: 30 * MINUTE },
  { unit: "hour", step: 1, ms: HOUR },
  { unit: "hour", step: 3, ms: 3 * HOUR },
  { unit: "hour", step: 6, ms: 6 * HOUR },
  { unit: "hour", step: 12, ms: 12 * HOUR },
  { unit: "day", step: 1, ms: DAY },
  { unit: "day", step: 2, ms: 2 * DAY },
  { unit: "week", step: 1, ms: 7 * DAY },
  { unit: "week", step: 2, ms: 14 * DAY },
  { unit: "month", step: 1, ms: 30.44 * DAY },
  { unit: "month", step: 3, ms: 91.3 * DAY },
  { unit: "month", step: 6, ms: 182.6 * DAY },
  { unit: "year", step: 1, ms: 365.25 * DAY },
  { unit: "year", step: 5, ms: 5 * 365.25 * DAY },
  { unit: "year", step: 10, ms: 10 * 365.25 * DAY },
]

const MAX_TICKS = 8
const fmtDay = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
const fmtClock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" })
const fmtMonth = new Intl.DateTimeFormat(undefined, { month: "short" })
const fmtMonthYear = new Intl.DateTimeFormat(undefined, { month: "short", year: "numeric" })
const fmtYear = new Intl.DateTimeFormat(undefined, { year: "numeric" })
const fmtDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" })
const fmtDateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })

function dateTicks(min: number, max: number): { readonly t: number; readonly label: string }[] {
  const span = max - min
  const pick = TICK_STEPS.find((s) => span / s.ms <= MAX_TICKS) ?? TICK_STEPS[TICK_STEPS.length - 1]
  if (!pick) return []
  const d = new Date(min)
  d.setSeconds(0, 0)
  if (pick.unit === "minute") d.setMinutes(Math.floor(d.getMinutes() / pick.step) * pick.step)
  else d.setMinutes(0)
  if (pick.unit === "hour") d.setHours(Math.floor(d.getHours() / pick.step) * pick.step)
  else if (pick.unit !== "minute") d.setHours(0)
  if (pick.unit === "week") d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  if (pick.unit === "month") d.setMonth(Math.floor(d.getMonth() / pick.step) * pick.step, 1)
  if (pick.unit === "year") {
    d.setFullYear(Math.floor(d.getFullYear() / pick.step) * pick.step)
    d.setMonth(0, 1)
  }
  const out: { t: number; label: string }[] = []
  for (let guard = 0; guard < 60 && d.getTime() <= max; guard++) {
    const t = d.getTime()
    if (t >= min) {
      const midnight = d.getHours() === 0 && d.getMinutes() === 0
      const label =
        pick.unit === "minute" || pick.unit === "hour"
          ? midnight && span > DAY / 2
            ? fmtDay.format(d)
            : fmtClock.format(d)
          : pick.unit === "day" || pick.unit === "week"
            ? fmtDay.format(d)
            : pick.unit === "month"
              ? out.length === 0 || d.getMonth() === 0
                ? fmtMonthYear.format(d)
                : fmtMonth.format(d)
              : fmtYear.format(d)
      out.push({ t, label })
    }
    if (pick.unit === "minute") d.setMinutes(d.getMinutes() + pick.step)
    else if (pick.unit === "hour") d.setHours(d.getHours() + pick.step)
    else if (pick.unit === "day") d.setDate(d.getDate() + pick.step)
    else if (pick.unit === "week") d.setDate(d.getDate() + 7 * pick.step)
    else if (pick.unit === "month") d.setMonth(d.getMonth() + pick.step)
    else d.setFullYear(d.getFullYear() + pick.step)
  }
  return out
}

function fmtDuration(ms: number): string {
  if (ms <= 0) return "0"
  if (ms < MINUTE) return `${Math.round(ms / 1000)}s`
  const days = Math.floor(ms / DAY)
  const hours = Math.floor((ms % DAY) / HOUR)
  const mins = Math.round((ms % HOUR) / MINUTE)
  if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`
  if (hours > 0) return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`
  return `${mins}m`
}

export function GanttBlock(props: BlockProps): JSX.Element {
  const title = sf(props.data, "title")
  const { tasks, dates, skipped } = parseTasks(props.data.tasks)

  if (tasks.length === 0) {
    return (
      <div class="ocui-gantt">
        <Title text={title} rc={props.rc} />
        <div class="ocui-unknown">No tasks to plot</div>
      </div>
    )
  }

  // Ungrouped tasks first, then each group in order of first appearance.
  const groupNames: string[] = []
  for (const t of tasks) if (t.group && !groupNames.includes(t.group)) groupNames.push(t.group)
  const sections = [
    { group: "", items: tasks.filter((t) => !t.group) },
    ...groupNames.map((g) => ({ group: g, items: tasks.filter((t) => t.group === g) })),
  ].filter((s) => s.items.length > 0)
  const ordered = sections.flatMap((s) => s.items)

  let lo = Math.min(...tasks.map((t) => t.start))
  let hi = Math.max(...tasks.map((t) => t.end))
  if (lo === hi) {
    lo -= dates ? HOUR : 1
    hi += dates ? HOUR : 1
  }
  let ticks: { readonly t: number; readonly label: string }[]
  if (dates) {
    const pad = (hi - lo) * 0.02
    lo -= pad
    hi += pad
    ticks = dateTicks(lo, hi)
  } else {
    const nice = niceTicks(lo, hi, 6)
    lo = nice.min
    hi = nice.max
    ticks = nice.ticks.map((t) => ({ t, label: tickLabel(t) }))
  }
  const pos = (t: number): number => ((t - lo) / (hi - lo)) * 100
  const now = Date.now()
  const showNow = dates && now >= lo && now <= hi
  const fmtPoint = (t: number, timed: boolean): string =>
    dates ? (timed ? fmtDateTime.format(t) : fmtDate.format(t)) : exact(t)
  const duration = (t: GanttTask): string => (dates ? fmtDuration(t.end - t.start) : exact(t.end - t.start))
  const describe = (t: GanttTask): string =>
    `${fmtPoint(t.start, t.timed)} to ${fmtPoint(t.endShown, t.timed)}, ${duration(t)}${t.status ? `, ${STATUS_NAME[t.status]}` : ""}`
  const statuses = (["done", "active", "pending", "error"] as const).filter((s) => tasks.some((t) => t.status === s))

  const [active, setActive] = createSignal<number | undefined>()
  const [tip, setTip] = createSignal<
    { x: number; y: number; yBelow: number; w: number; h: number; title: string; rows: TooltipRow[] } | undefined
  >()
  const bars: (HTMLElement | undefined)[] = []
  let wrapRef: HTMLDivElement | undefined
  let bodyRef: HTMLDivElement | undefined

  const place = (i: number | undefined): void => {
    const t = i === undefined ? undefined : ordered[i]
    const bar = i === undefined ? undefined : bars[i]
    if (!t || !bar || !wrapRef) {
      setTip(undefined)
      return
    }
    const wr = wrapRef.getBoundingClientRect()
    const br = bar.getBoundingClientRect()
    const color = STATUS_COLOR[t.status ?? "none"]
    const rows: TooltipRow[] = [
      { color, label: "Start", value: fmtPoint(t.start, t.timed) },
      { color: "transparent", label: "End", value: fmtPoint(t.endShown, t.timed) },
      { color: "transparent", label: "Duration", value: duration(t) },
    ]
    if (t.status) rows.push({ color: "transparent", label: "Status", value: STATUS_NAME[t.status] })
    setTip({
      x: clamp(br.left + br.width / 2, wr.left + 1, wr.right - 1) - wr.left,
      y: br.top - wr.top,
      yBelow: br.bottom - wr.top,
      w: Math.max(1, wr.width),
      h: Math.max(1, wr.height),
      title: t.group ? `${t.label} · ${t.group}` : t.label,
      rows,
    })
  }
  const activate = (i: number | undefined, scroll = false): void => {
    setActive(i)
    if (scroll && i !== undefined) bars[i]?.closest(".ocui-gantt-row")?.scrollIntoView({ block: "nearest" })
    place(i)
  }
  const onScroll = (): void => place(active())
  onCleanup(() => {
    bars.length = 0
  })

  let idx = -1
  return (
    <div class="ocui-gantt">
      <Title text={title} rc={props.rc} />
      <div class="ocui-gantt-wrap" ref={wrapRef}>
        <div class="ocui-gantt-axis" aria-hidden="true">
          <span />
          <div class="ocui-gantt-ticks">
            <For each={ticks}>
              {(tk) => (
                <span
                  class="ocui-gantt-tick"
                  data-edge={pos(tk.t) < 6 ? "start" : pos(tk.t) > 94 ? "end" : undefined}
                  style={{ left: `${pos(tk.t)}%` }}
                >
                  {tk.label}
                </span>
              )}
            </For>
            <Show when={showNow}>
              <span class="ocui-gantt-now-label" style={{ left: `${pos(now)}%` }}>
                Now
              </span>
            </Show>
          </div>
        </div>
        <div
          ref={bodyRef}
          class="ocui-gantt-body"
          tabindex="0"
          role="list"
          aria-label={`Timeline of ${tasks.length} tasks${dates ? ` from ${fmtDate.format(Math.min(...tasks.map((t) => t.start)))} to ${fmtDate.format(Math.max(...tasks.map((t) => t.endShown)))}` : ""}. Use the arrow keys to read tasks.`}
          onScroll={onScroll}
          onPointerLeave={() => activate(undefined)}
          onBlur={() => activate(undefined)}
          onKeyDown={(ev) => stepKeys(ordered.length, active, (i) => activate(i, true))(ev)}
        >
          <div class="ocui-gantt-rows">
            <div class="ocui-gantt-lines" aria-hidden="true">
              <For each={ticks}>{(tk) => <span class="ocui-gantt-line" style={{ left: `${pos(tk.t)}%` }} />}</For>
              <Show when={showNow}>
                <span class="ocui-gantt-now" style={{ left: `${pos(now)}%` }} />
              </Show>
            </div>
            <For each={sections}>
              {(sec) => (
                <>
                  <Show when={sec.group}>
                    <div class="ocui-gantt-group" role="presentation">
                      {sec.group}
                    </div>
                  </Show>
                  <For each={sec.items}>
                    {(t) => {
                      idx += 1
                      const i = idx
                      return (
                        <div
                          class="ocui-gantt-row"
                          role="listitem"
                          data-active={active() === i ? "true" : undefined}
                          onPointerEnter={() => activate(i)}
                        >
                          <span class="ocui-gantt-label" title={t.label}>
                            {t.label}
                            <span class="ocui-sr-only">{`: ${describe(t)}`}</span>
                          </span>
                          <div class="ocui-gantt-track">
                            <span
                              ref={(el) => {
                                bars[i] = el
                              }}
                              class="ocui-gantt-bar"
                              data-status={t.status}
                              style={{
                                left: `${pos(t.start)}%`,
                                width: `${pos(t.end) - pos(t.start)}%`,
                                "--ocui-gantt-c": STATUS_COLOR[t.status ?? "none"],
                              }}
                            />
                          </div>
                        </div>
                      )
                    }}
                  </For>
                </>
              )}
            </For>
          </div>
        </div>
        <Show when={tip()}>{(t) => <Tooltip {...t()} />}</Show>
      </div>
      <Show when={statuses.length > 0 || skipped > 0}>
        <div class="ocui-gantt-foot">
          <For each={statuses}>
            {(s) => (
              <span class="ocui-gantt-key">
                <span class="ocui-gantt-swatch" data-status={s} style={{ "--ocui-gantt-c": STATUS_COLOR[s] }} />
                {STATUS_NAME[s]}
              </span>
            )}
          </For>
          <Show when={skipped > 0}>
            <span class="ocui-gantt-skipped">{`${skipped} task${skipped === 1 ? "" : "s"} without valid dates not shown`}</span>
          </Show>
        </div>
      </Show>
    </div>
  )
}
