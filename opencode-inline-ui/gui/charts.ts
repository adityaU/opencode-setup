// Charts and data visualizations: `ui.chart` for line, single-series bar, histogram and sparkline;
// `ui.canvas` for pie, donut, area, scatter, grouped and stacked bars, and gauges.

import ui from "@opencode/ui"
import { arr, clamp, num, rec, sf, sfOr, str, type Rec } from "./parse"
import {
  type Child, type Env, WEAK, WEAKER, actionButton, colorOf, fmtNum, getS, handler, level, paletteColor, plain, rich, setS,
  tint, titled, trendText, WRAP,
} from "./kit"

interface Dataset {
  readonly label: string
  readonly data: number[]
  readonly color: Color
  readonly points: { x: number; y: number }[]
}

interface Slice {
  readonly label: string
  readonly value: number
  readonly color: Color
}

const W = 600
const H = 200

function readDatasets(d: Rec): Dataset[] {
  const out: Dataset[] = arr(d.datasets).map((raw, i) => {
    const ds = rec(raw)
    return {
      label: sfOr(ds, "label", "name"),
      data: arr(ds.data !== undefined ? ds.data : ds.values).map((v) => num(v) ?? 0),
      color: colorOf(ds.color, i),
      points: readPoints(ds.points !== undefined ? ds.points : ds.data),
    }
  })
  if (!out.length && Array.isArray(d.data) && d.data.every((v) => num(v) !== undefined)) {
    out.push({ label: sf(d, "label"), data: d.data.map((v) => num(v) ?? 0), color: colorOf(d.color, 0), points: [] })
  }
  if (!out.length && Array.isArray(d.points)) {
    out.push({ label: sf(d, "label"), data: [], color: colorOf(d.color, 0), points: readPoints(d.points) })
  }
  return out
}

function readPoints(raw: unknown): { x: number; y: number }[] {
  const out: { x: number; y: number }[] = []
  for (const p of arr(raw)) {
    if (Array.isArray(p)) {
      const x = num(p[0])
      const y = num(p[1])
      if (x !== undefined && y !== undefined) out.push({ x, y })
    } else if (p && typeof p === "object") {
      const r = p as Rec
      const x = num(r.x)
      const y = num(r.y)
      if (x !== undefined && y !== undefined) out.push({ x, y })
    }
  }
  return out
}

function readSlices(d: Rec, labels: string[], datasets: Dataset[]): Slice[] {
  const values = arr(d.values)
  if (values.length && values.some((v) => v && typeof v === "object")) {
    return values.map((raw, i) => {
      const r = rec(raw)
      return { label: sfOr(r, "label", "name") || `#${i + 1}`, value: Math.max(0, num(r.value) ?? 0), color: colorOf(r.color, i) }
    })
  }
  const first = datasets[0]
  if (!first) return []
  return first.data.map((v, i) => ({ label: labels[i] || `#${i + 1}`, value: Math.max(0, v), color: paletteColor(i) }))
}

// ── Interaction state ──────────────────────────────────────────────

/** State path for a widget: the render path when given, else one derived from its data. */
function blockPath(d: Rec, path: string | undefined, kind: string): string {
  if (path) return path
  let s = ""
  try {
    s = JSON.stringify(d) || ""
  } catch {
    s = ""
  }
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${kind}#${(h >>> 0).toString(36)}`
}

function hoverOf(env: Env, path: string): number {
  return getS<number>(env, path, "hover", () => -1)
}

function setHover(env: Env, path: string, i: number): void {
  if (hoverOf(env, path) !== i) setS(env, path, "hover", i)
}

/** Enter sets the index; leave clears it only while it is still this one, whatever order the events come in. */
function hoverHandler(env: Env, path: string, i: number): UiHandler {
  return handler(env, (ev) => {
    if (ev.entered === false) {
      if (hoverOf(env, path) === i) setHover(env, path, -1)
    } else setHover(env, path, i)
  })
}

function hiddenOf(env: Env, path: string): number[] {
  return getS<number[]>(env, path, "hidden", () => [])
}

/** Hides or shows series `i`; Alt or Cmd shows only it (again: shows all). One series always stays. */
function toggleHidden(env: Env, path: string, i: number, count: number, solo: boolean): void {
  const cur = hiddenOf(env, path)
  let next: number[]
  if (solo) {
    const alone = cur.length === count - 1 && cur.indexOf(i) < 0
    next = alone ? [] : Array.from({ length: count }, (_, k) => k).filter((k) => k !== i)
  } else if (cur.indexOf(i) >= 0) {
    next = cur.filter((k) => k !== i)
  } else {
    if (cur.length >= count - 1) return
    next = cur.concat([i])
  }
  setS(env, path, "hidden", next)
}

/** A see-through version of `c`, or `fallback` where the theme can't be resolved (tests). */
function faded(c: Color, alpha: number, fallback: Color): Color {
  const t = tint(c, alpha)
  return t === c ? fallback : t
}

function legend(env: Env, path: string, items: { label: string; color: Color }[]): UiNode | null {
  const named = items.filter((it) => it.label)
  if (named.length < 2) {
    if (!(named.length === 1 && items.length === 1)) return null
    return ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.box({ w: 8, h: 8, radius: 2, fill: named[0].color }),
      ui.text(plain(named[0].label), WEAK, WRAP),
    ])
  }
  const hidden = hiddenOf(env, path)
  return ui.row({ w: "full", gap: 6, wrap: true }, items.map((it, i) => {
    if (!it.label) return null
    const off = hidden.indexOf(i) >= 0
    return ui.row({
      key: `lg-${i}`,
      gap: 6,
      align: "center",
      px: 8,
      py: 2,
      radius: 99,
      border: "border-weak",
      fill: off ? undefined : "surface-2",
      hover: "surface-hover",
      cursor: "pointer",
      role: "button",
      focusable: true,
      opacity: off ? 0.5 : 1,
      label: `${off ? "Show" : "Hide"} ${plain(it.label)}`,
      help: "Click to hide or show · Alt-click to show only this",
      onPress: handler(env, (ev) => toggleHidden(env, path, i, items.length, ev.alt === true || ev.mod === true)),
    }, [
      ui.box({ w: 8, h: 8, radius: 2, fill: off ? undefined : it.color, border: off ? it.color : undefined }),
      ui.text(plain(it.label), { size: 11.5, color: off ? "text-weaker" : "text-weak", truncate: true, maxW: 220 }),
    ])
  }))
}

interface ReadItem {
  readonly label: string
  readonly color: Color
  readonly value: string
}

/** The exact values under the pointer: a heading, then a swatch, name and value per series. */
function readout(head: string, items: ReadItem[], tail?: string): UiNode {
  return ui.row({ w: "full", gap: 10, wrap: true, align: "center", minH: 18 }, [
    head ? ui.text(plain(head), { size: 12, weight: "semibold", color: "text-strong", tabular: true, truncate: true, maxW: 260 }) : null,
    ...items.slice(0, 16).map((it) => ui.row({ gap: 5, align: "center" }, [
      ui.box({ w: 8, h: 8, radius: 2, fill: it.color }),
      it.label ? ui.text(plain(it.label), { size: 12, color: "text-weak", truncate: true, maxW: 160 }) : null,
      ui.text(it.value, { size: 12, weight: "medium", color: "text-strong", tabular: true }),
    ])),
    tail ? ui.text(tail, { size: 12, color: "text-weak", tabular: true }) : null,
  ])
}

/** The same values as a floating card: a heading over one row per series. */
function tipCard(head: string, items: ReadItem[], tail?: string): UiNode {
  return ui.col({ gap: 4, minW: 120, maxW: 280 }, [
    head ? ui.text(plain(head), { size: 12, weight: "semibold", color: "text-strong", tabular: true, wrap: true }) : null,
    ...items.slice(0, 12).map((it) => ui.row({ w: "full", gap: 6, align: "center" }, [
      ui.box({ w: 8, h: 8, radius: 2, fill: it.color }),
      it.label ? ui.text(plain(it.label), { size: 12, color: "text-weak", truncate: true, shrink: true, maxW: 150 }) : null,
      ui.spacer(),
      ui.text(it.value, { size: 12, weight: "medium", color: "text-strong", tabular: true, pl: 8 }),
    ])),
    tail ? ui.text(tail, { size: 11.5, color: "text-weak", tabular: true, wrap: true }) : null,
  ])
}

interface TipAt {
  readonly x: number
  readonly y: number
}

/** Where the pointer was when the hovered item last changed, in points within the plot. */
function tipAtOf(env: Env, path: string): TipAt | null {
  return getS<TipAt | null>(env, path, "tipAt", () => null)
}

/** Remembers the pointer for the tooltip without a redraw of its own; the hover change that follows redraws. */
function noteTip(env: Env, path: string, ev: UiEvent): void {
  const x = typeof ev.x === "number" ? ev.x : NaN
  const y = typeof ev.y === "number" ? ev.y : NaN
  if (Number.isFinite(x) && Number.isFinite(y)) env.st.ui[`${path}:tipAt`] = { x, y }
}

/** A floating tooltip over `node`, held open at the pointer while `content` is set. */
function withTip(env: Env, path: string, node: UiNode, content: UiNode | null): UiNode {
  const at = content ? tipAtOf(env, path) : null
  return ui.box({ w: "full", grow: 1, shrink: true }, [
    node,
    at
      ? ui.tooltip({ open: true, side: "top", gap: 10, pin: { left: Math.max(0, at.x), top: Math.max(0, at.y) } }, [
          ui.box({ w: 1, h: 1 }),
          content,
        ])
      : null,
  ])
}

function hint(text: string): UiNode {
  return ui.row({ w: "full", minH: 18, align: "center" }, [ui.text(text, WEAKER, { truncate: true })])
}

interface PlotSpec {
  readonly shapes: CanvasOp[]
  readonly vw: number
  readonly vh: number
  readonly count: number
  readonly label: string
  /** The index under a point in view-box units, or -1. */
  readonly pick: (x: number, y: number) => number
  /** What the floating tooltip shows for the hovered item. */
  readonly tip?: UiNode | null
}

/** A canvas that reports the hovered index to `hover` state, with arrow keys stepping through points when focused. */
function plot(env: Env, path: string, p: PlotSpec): UiNode {
  const move = handler(env, (ev) => {
    if (ev.inside === false || typeof ev.nx !== "number" || typeof ev.ny !== "number") setHover(env, path, -1)
    else {
      const i = p.pick(ev.nx * p.vw, ev.ny * p.vh)
      if (i !== hoverOf(env, path)) noteTip(env, path, ev)
      setHover(env, path, i)
    }
  })
  const leave = handler(env, (ev) => {
    if (ev.entered === false) setHover(env, path, -1)
  })
  const key = handler(env, (ev) => {
    const cur = hoverOf(env, path)
    const last = p.count - 1
    const k = ev.keyName
    let next = cur
    if (k === "ArrowRight") next = cur < 0 ? 0 : Math.min(last, cur + 1)
    else if (k === "ArrowLeft") next = cur < 0 ? last : Math.max(0, cur - 1)
    else if (k === "Home") next = 0
    else if (k === "End") next = last
    else if (k === "Escape") next = -1
    setHover(env, path, next)
  })
  return withTip(env, path, ui.frame({
    w: "full",
    grow: 1,
    shrink: true,
    radius: 4,
    focusable: true,
    label: p.label,
    keys: ["ArrowLeft", "ArrowRight", "Home", "End", "Escape"],
    onKey: key,
    onHover: leave,
  }, [
    ui.canvas({ w: "full", aspect: p.vw / p.vh, viewBox: [p.vw, p.vh], shapes: p.shapes.slice(0, 2000), cursor: "crosshair", onPointerMove: move }),
  ]), hoverOf(env, path) >= 0 ? p.tip || null : null)
}

const NICE = [1, 2, 2.5, 5, 10]

/** A value range widened to round numbers so four equal steps land on readable ticks. */
function niceRange(lo: number, hi: number): [number, number] {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [0, 1]
  if (hi === lo) {
    if (hi === 0) return [0, 1]
    lo = Math.min(0, lo)
    hi = Math.max(0, hi)
  }
  const raw = (hi - lo) / 4
  const mag = Math.pow(10, Math.floor(Math.log10(raw)))
  for (const m of NICE) {
    const step = m * mag
    const a = Math.floor(lo / step + 1e-9) * step
    if (a + step * 4 >= hi - step * 1e-6) return [a, a + step * 4]
  }
  return [lo, hi]
}

/** Five tick labels beside a canvas, lined up with `gridLines`. */
function yAxis(lo: number, hi: number): { readonly node: UiNode; readonly w: number } {
  const ticks = [0, 1, 2, 3, 4].map((i) => fmtNum(hi - ((hi - lo) * i) / 4))
  const w = clamp(Math.max(...ticks.map((t) => t.length)) * 6 + 4, 16, 56)
  return {
    w,
    node: ui.col({ w, justify: "between", align: "end" }, ticks.map((t) =>
      ui.text(t, { size: 10, lineHeight: 12, color: "text-weaker", tabular: true, textAlign: "end", noWrap: true }))),
  }
}

/** A plot with its y-axis ticks on the left and category labels underneath. */
function axes(lo: number, hi: number, canvas: UiNode, labels: string[]): UiNode {
  const y = yAxis(lo, hi)
  const x = axisLabels(labels)
  return ui.col({ w: "full", gap: 4 }, [
    ui.row({ w: "full", gap: 6, align: "stretch" }, [y.node, canvas]),
    x ? ui.row({ w: "full", gap: 6 }, [ui.box({ w: y.w }), ui.col({ grow: 1, shrink: true }, [x])]) : null,
  ])
}

function axisLabels(labels: string[]): UiNode | null {
  if (!labels.length) return null
  const step = Math.ceil(labels.length / 12)
  return ui.row({ w: "full", cols: labels.length }, labels.map((l, i) =>
    ui.text(i % step === 0 ? l : "", { size: 10.5, color: "text-weaker", textAlign: "center", truncate: true }),
  ))
}

function gridLines(): CanvasOp[] {
  const out: CanvasOp[] = []
  for (let i = 0; i <= 4; i++) {
    const y = 4 + ((H - 8) * i) / 4
    out.push({ kind: "line", from: [0, y], to: [W, y], color: "border-weak", width: 1, dash: i === 4 ? undefined : [4, 4] })
  }
  return out
}

function yScale(lo: number, hi: number): (v: number) => number {
  const span = hi - lo || 1
  return (v) => 4 + (H - 8) * (1 - (v - lo) / span)
}

interface Plot {
  readonly shapes: CanvasOp[]
  readonly lo: number
  readonly hi: number
}

function zeroLine(lo: number, y: (v: number) => number, shapes: CanvasOp[]): void {
  if (lo < 0) shapes.push({ kind: "line", from: [0, y(0)], to: [W, y(0)], color: "border-base", width: 1 })
}

function barsCanvas(n: number, sets: Dataset[], stacked: boolean, hover: number): Plot {
  if (!n) return { shapes: [], lo: 0, hi: 1 }
  let hi = 0
  let lo = 0
  for (let i = 0; i < n; i++) {
    if (stacked) {
      let pos = 0
      let neg = 0
      for (const s of sets) {
        const v = s.data[i] ?? 0
        if (v >= 0) pos += v
        else neg += v
      }
      hi = Math.max(hi, pos)
      lo = Math.min(lo, neg)
    } else {
      for (const s of sets) {
        hi = Math.max(hi, s.data[i] ?? 0)
        lo = Math.min(lo, s.data[i] ?? 0)
      }
    }
  }
  const [a, b] = niceRange(lo, hi)
  const y = yScale(a, b)
  const shapes = gridLines()
  const group = W / n
  if (hover >= 0 && hover < n) shapes.push({ kind: "rect", rect: [hover * group, 0, group, H], radius: 4, fill: faded("text-base", 0.07, "surface-2") })
  zeroLine(a, y, shapes)
  const inner = group * 0.72
  const bw = stacked ? inner : inner / Math.max(1, sets.length)
  for (let i = 0; i < n; i++) {
    let pos = 0
    let neg = 0
    sets.forEach((s, k) => {
      const v = s.data[i] ?? 0
      const x = i * group + (group - inner) / 2 + (stacked ? 0 : k * bw)
      let top: number
      let bottom: number
      if (stacked) {
        const base = v >= 0 ? pos : neg
        top = y(v >= 0 ? base + v : base)
        bottom = y(v >= 0 ? base : base + v)
        if (v >= 0) pos += v
        else neg += v
      } else {
        top = y(Math.max(v, 0))
        bottom = y(Math.min(v, 0))
      }
      const h = Math.max(0.5, bottom - top)
      shapes.push({ kind: "rect", rect: [x + 1, top, Math.max(1, bw - 2), h], radius: stacked ? 1 : [3, 3, 0, 0], fill: s.color })
    })
  }
  return { shapes, lo: a, hi: b }
}

function areaX(n: number): (i: number) => number {
  return (i) => (n === 1 ? W / 2 : 4 + ((W - 8) * i) / (n - 1))
}

function areaIndexAt(n: number, x: number): number {
  if (n <= 1) return 0
  return Math.round(clamp((x - 4) / (W - 8), 0, 1) * (n - 1))
}

function areaCanvas(n: number, sets: Dataset[], stacked: boolean, filled: boolean, hover: number): Plot {
  if (!n) return { shapes: [], lo: 0, hi: 1 }
  const tops: number[][] = []
  const bases: number[][] = []
  const running = new Array<number>(n).fill(0)
  for (const s of sets) {
    const base = running.slice()
    const top = base.map((b, i) => (stacked ? b : 0) + (s.data[i] ?? 0))
    if (stacked) for (let i = 0; i < n; i++) running[i] = top[i]
    tops.push(top)
    bases.push(stacked ? base : new Array<number>(n).fill(0))
  }
  let hi = 0
  let lo = 0
  for (const t of tops) for (const v of t) {
    hi = Math.max(hi, v)
    lo = Math.min(lo, v)
  }
  const [a, b] = niceRange(lo, hi)
  const y = yScale(a, b)
  const x = areaX(n)
  const shapes = gridLines()
  zeroLine(a, y, shapes)
  const hot = hover >= 0 && hover < n
  if (hot) shapes.push({ kind: "line", from: [x(hover), 0], to: [x(hover), H], color: "border-strong", width: 1, dash: [3, 3] })
  sets.forEach((s, k) => {
    const top = tops[k].map((v, i) => [x(i), y(v)])
    if (filled) {
      const bottom = bases[k].map((v, i) => [x(i), y(v)]).reverse()
      shapes.push({
        kind: "polygon",
        points: top.concat(bottom),
        gradient: { kind: "linear", from: [0, 0], to: [0, H], stops: [{ offset: 0, color: s.color }, { offset: 1, color: "surface-1" }] },
      })
    }
    shapes.push({ kind: "polyline", points: top, color: s.color, width: 2, join: "round", cap: "round" })
    if (n <= 24) for (const p of top) shapes.push({ kind: "circle", center: p, radius: 2.5, fill: s.color })
  })
  if (hot) {
    sets.forEach((s, k) => {
      shapes.push({ kind: "circle", center: [x(hover), y(tops[k][hover])], radius: 4.5, fill: s.color, stroke: "surface-1", strokeWidth: 1.5 })
    })
  }
  return { shapes, lo: a, hi: b }
}

interface ScatterPoint {
  readonly x: number
  readonly y: number
  readonly cx: number
  readonly cy: number
  readonly set: Dataset
}

function scatterLayout(sets: Dataset[]): { pts: ScatterPoint[]; range: string } {
  const all = sets.flatMap((s) => s.points)
  if (!all.length) return { pts: [], range: "" }
  let x0 = Math.min(...all.map((p) => p.x))
  let x1 = Math.max(...all.map((p) => p.x))
  let y0 = Math.min(...all.map((p) => p.y))
  let y1 = Math.max(...all.map((p) => p.y))
  const range = `x ${fmtNum(x0)}–${fmtNum(x1)} · y ${fmtNum(y0)}–${fmtNum(y1)}`
  const padX = (x1 - x0 || 1) * 0.05
  const padY = (y1 - y0 || 1) * 0.05
  x0 -= padX
  x1 += padX
  y0 -= padY
  y1 += padY
  const pts: ScatterPoint[] = []
  for (const s of sets) {
    for (const p of s.points) {
      pts.push({ x: p.x, y: p.y, cx: ((p.x - x0) / (x1 - x0)) * W, cy: H - ((p.y - y0) / (y1 - y0)) * H, set: s })
    }
  }
  return { pts: pts.slice(0, 1500), range }
}

function scatterShapes(pts: ScatterPoint[], hover: number): CanvasOp[] {
  const shapes = gridLines()
  for (const p of pts) shapes.push({ kind: "circle", center: [p.cx, p.cy], radius: 4, fill: p.set.color, stroke: "surface-1", strokeWidth: 1 })
  const h = pts[hover]
  if (h) {
    shapes.push({ kind: "line", from: [h.cx, 0], to: [h.cx, H], color: "border-base", width: 1, dash: [3, 3] })
    shapes.push({ kind: "line", from: [0, h.cy], to: [W, h.cy], color: "border-base", width: 1, dash: [3, 3] })
    shapes.push({ kind: "circle", center: [h.cx, h.cy], radius: 7, stroke: "text-strong", strokeWidth: 1.5 })
  }
  return shapes
}

/** The nearest point to (x, y) within reach, or -1. */
function nearest(pts: ScatterPoint[], x: number, y: number): number {
  let best = -1
  let bestD = 18 * 18
  pts.forEach((p, i) => {
    const d = (p.cx - x) ** 2 + (p.cy - y) ** 2
    if (d < bestD) {
      bestD = d
      best = i
    }
  })
  return best
}

/** The slice under (x, y) in the pie's 100×100 view box, or -1. */
function pieIndexAt(slices: Slice[], on: boolean[], donut: boolean, total: number, x: number, y: number): number {
  if (!total) return -1
  const dx = x - 50
  const dy = y - 50
  const r = Math.sqrt(dx * dx + dy * dy)
  if (donut ? r < 29 || r > 47 : r > 48) return -1
  const angle = (Math.atan2(dy, dx) + Math.PI / 2 + Math.PI * 2) % (Math.PI * 2)
  let a = 0
  for (let i = 0; i < slices.length; i++) {
    if (!on[i] || slices[i].value <= 0) continue
    a += (slices[i].value / total) * Math.PI * 2
    if (angle <= a) return i
  }
  return -1
}

function pieCanvas(slices: Slice[], on: boolean[], donut: boolean, total: number, hover: number): CanvasOp[] {
  const shapes: CanvasOp[] = []
  const live = slices.map((s, i) => ({ s, i })).filter((x) => on[x.i] && x.s.value > 0)
  if (!total || !live.length) {
    shapes.push({ kind: "circle", center: [50, 50], radius: donut ? 38 : 44, stroke: "surface-3", strokeWidth: donut ? 14 : 1, fill: donut ? undefined : "surface-2" })
    return shapes
  }
  let a = -Math.PI / 2
  for (const { s: sl, i } of live) {
    const hot = i === hover
    const s = { color: hover >= 0 && !hot ? faded(sl.color, 0.45, sl.color) : sl.color, value: sl.value }
    const sweep = (s.value / total) * Math.PI * 2
    const gap = live.length > 1 ? Math.min(0.03, sweep / 4) : 0
    if (donut) {
      shapes.push({ kind: "arc", center: [50, 50], radius: 38, startAngle: a + gap, endAngle: a + sweep - gap, stroke: s.color, strokeWidth: hot ? 18 : 14, cap: "butt" })
    } else if (live.length === 1) {
      shapes.push({ kind: "circle", center: [50, 50], radius: hot ? 47 : 44, fill: s.color })
    } else {
      const r = hot ? 48 : 44
      const x1 = 50 + r * Math.cos(a)
      const y1 = 50 + r * Math.sin(a)
      const x2 = 50 + r * Math.cos(a + sweep)
      const y2 = 50 + r * Math.sin(a + sweep)
      const large = sweep > Math.PI ? 1 : 0
      shapes.push({
        kind: "path",
        d: `M50 50 L${x1.toFixed(2)} ${y1.toFixed(2)} A${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`,
        fill: s.color,
        stroke: "surface-1",
        strokeWidth: 1,
      })
    }
    a += sweep
  }
  return shapes
}

export function chartBlock(env: Env, d: Rec, path: string): UiNode {
  const rawKind = (sf(d, "chart_type") || sf(d, "type") || sf(d, "kind") || "bar").toLowerCase()
  const kind = rawKind === "doughnut" ? "donut" : rawKind === "column" ? "bar" : rawKind
  const unit = sf(d, "unit")
  const heading = sf(d, "title")
  let labels = arr(d.labels).map(str)
  let sets = readDatasets(d)
  const stacked = d.stacked === true || d.stacked === "true"
  const tail: Child[] = [unit ? ui.badge({ text: unit, variant: "subtle" }) : null]

  const hidden = hiddenOf(env, path)
  const hovered = hoverOf(env, path)
  const u = unit ? ` ${unit}` : ""

  if (kind === "pie" || kind === "donut") {
    const slices = readSlices(d, labels, sets)
    const on = slices.map((_, i) => hidden.indexOf(i) < 0)
    const total = slices.reduce((s, x, i) => s + (on[i] ? x.value : 0), 0)
    const donut = kind === "donut"
    const hv = hovered >= 0 && hovered < slices.length && on[hovered] ? hovered : -1
    const hs = hv >= 0 ? slices[hv] : undefined
    const pct = (v: number): string => (total ? `${((v / total) * 100).toFixed(v / total < 0.1 ? 1 : 0)}%` : "")
    const center: Child[] = donut ? [ui.col({ w: "full", h: "full", center: true, gap: 0 }, hs ? [
      ui.text(fmtNum(hs.value), { size: 15, weight: "semibold", color: "text-strong", tabular: true }),
      ui.text(plain(hs.label), { size: 10.5, color: "text-weak", truncate: true, maxW: 64 }),
      ui.text(pct(hs.value), { size: 10.5, color: "text-weaker", tabular: true }),
    ] : [
      ui.text(fmtNum(total), { size: 15, weight: "semibold", color: "text-strong", tabular: true }, WRAP),
      ui.text("total", WEAKER, WRAP),
    ])] : []
    const rows = slices.map((s, i) =>
      ui.row({
        key: `sl-${i}`,
        w: "full",
        gap: 8,
        align: "center",
        px: 6,
        py: 3,
        radius: 6,
        fill: i === hv ? "surface-2" : undefined,
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        focusable: true,
        opacity: on[i] ? 1 : 0.45,
        label: `${on[i] ? "Hide" : "Show"} ${plain(s.label)}`,
        help: slices.length > 1 ? "Click to hide or show · Alt-click to show only this" : undefined,
        onPress: handler(env, (ev) => toggleHidden(env, path, i, slices.length, ev.alt === true || ev.mod === true)),
        onHover: hoverHandler(env, path, i),
      }, [
        ui.box({ w: 8, h: 8, radius: 2, fill: on[i] ? s.color : undefined, border: on[i] ? undefined : s.color }),
        ui.text(plain(s.label), { size: 12.5, color: "text-base", truncate: true, shrink: true }),
        ui.spacer(),
        ui.text(`${fmtNum(s.value)}${u}`, { size: 12.5, color: "text-strong", tabular: true }, WRAP),
        ui.text(on[i] ? pct(s.value) : "off", { size: 11.5, color: "text-weaker", tabular: true, w: 40, textAlign: "end" }, WRAP),
      ]),
    )
    const move = handler(env, (ev) => {
      if (ev.inside === false || typeof ev.nx !== "number" || typeof ev.ny !== "number") setHover(env, path, -1)
      else {
        const i = pieIndexAt(slices, on, donut, total, ev.nx * 100, ev.ny * 100)
        if (i !== hoverOf(env, path)) noteTip(env, path, ev)
        setHover(env, path, i)
      }
    })
    const pieTip = hs ? tipCard(hs.label, [{ label: "", color: hs.color, value: `${fmtNum(hs.value)}${u}` }], pct(hs.value)) : null
    const leave = handler(env, (ev) => {
      if (ev.entered === false) setHover(env, path, -1)
    })
    return titled(heading, tail, [
      ui.row({ w: "full", gap: 20, align: "center" }, [
        ui.box({ w: 140, h: 140, onHover: leave }, [
          withTip(env, path, ui.canvas({ w: 140, h: 140, viewBox: [100, 100], shapes: pieCanvas(slices, on, donut, total, hv), onPointerMove: move }, center), pieTip),
        ]),
        ui.col({ grow: 1, shrink: true, gap: 0 }, rows),
      ]),
    ])
  }

  if (kind === "histogram") {
    const raw = arr(d.values).length ? arr(d.values) : (sets[0] ? sets[0].data : [])
    const values = raw.map((v) => num(v)).filter((v): v is number => v !== undefined)
    if (!values.length) return titled(heading, tail, [ui.text("No data", WEAK, WRAP)])
    const lo = Math.min(...values)
    const hi = Math.max(...values)
    const bins = clamp(Math.round(num(d.bins) ?? Math.ceil(Math.sqrt(values.length))), 1, 40)
    const width = (hi - lo) / bins || 1
    const counts = new Array<number>(bins).fill(0)
    for (const v of values) counts[Math.min(bins - 1, Math.floor((v - lo) / width))]++
    const binLabels = counts.map((_, i) => `${fmtNum(lo + i * width)}–${fmtNum(lo + (i + 1) * width)}`)
    const color = colorOf(d.color, 0)
    const hv = hovered >= 0 && hovered < bins ? hovered : -1
    return titled(heading, tail, [
      ui.chart({
        kind: "bar",
        labels: binLabels,
        series: [{ name: "Count", values: counts, color }],
        height: 180,
        w: "full",
        hoveredIndex: hv >= 0 ? hv : undefined,
        onHover: handler(env, (ev) => setHover(env, path, typeof ev.index === "number" ? ev.index : -1)),
      }),
      hv >= 0
        ? readout(`${binLabels[hv]}${u}`, [{ label: "count", color, value: String(counts[hv]) }], `${((counts[hv] / values.length) * 100).toFixed(0)}% of ${values.length}`)
        : ui.text(`${values.length} values · ${bins} bins`, WEAKER, WRAP),
    ])
  }

  if (kind === "scatter" || kind === "bubble") {
    const shown = sets.filter((_, i) => hidden.indexOf(i) < 0)
    const { pts, range } = scatterLayout(shown.length ? shown : sets)
    const xName = sf(d, "x_label")
    const yName = sf(d, "y_label")
    const axisNames = [xName, yName].filter(Boolean).join(" vs ")
    const hp = pts[hovered]
    return titled(heading, tail, [
      pts.length
        ? plot(env, path, {
          shapes: scatterShapes(pts, hovered),
          vw: W,
          vh: H,
          count: pts.length,
          label: heading ? `${plain(heading)}: scatter plot` : "Scatter plot",
          pick: (x, y) => nearest(pts, x, y),
          tip: hp ? tipCard(hp.set.label, [
            { label: xName || "x", color: hp.set.color, value: fmtNum(hp.x) },
            { label: yName || "y", color: hp.set.color, value: `${fmtNum(hp.y)}${u}` },
          ]) : null,
        })
        : ui.text("No points", WEAK, WRAP),
      hp
        ? readout(hp.set.label, [
          { label: xName || "x", color: hp.set.color, value: fmtNum(hp.x) },
          { label: yName || "y", color: hp.set.color, value: `${fmtNum(hp.y)}${u}` },
        ])
        : ui.row({ w: "full", gap: 8, minH: 18, align: "center" }, [ui.text(axisNames, WEAKER, WRAP), ui.spacer(), ui.text(range, WEAKER, WRAP)]),
      legend(env, path, sets),
    ])
  }

  // Bar and line families read `values: [{label, value}]` as one series.
  if (!sets.length && arr(d.values).length) {
    const slices = readSlices(d, labels, sets)
    labels = slices.map((s) => s.label)
    sets = [{ label: "", data: slices.map((s) => s.value), color: colorOf(d.color, 0), points: [] }]
  }
  if (!sets.length) return titled(heading, tail, [ui.text("No data", WEAK, WRAP)])
  const n = Math.max(labels.length, ...sets.map((s) => s.data.length))
  if (labels.length < n) labels = labels.concat(Array.from({ length: n - labels.length }, (_, i) => String(labels.length + i + 1)))

  const visible = sets.filter((_, i) => hidden.indexOf(i) < 0)
  const shown = visible.length ? visible : sets
  const hv = hovered >= 0 && hovered < n ? hovered : -1
  const onHover = handler(env, (ev) => setHover(env, path, typeof ev.index === "number" ? ev.index : -1))
  const values = hv >= 0
    ? readout(labels[hv], shown.map((s) => ({ label: s.label, color: s.color, value: `${fmtNum(s.data[hv] ?? 0)}${u}` })),
      stacked && shown.length > 1 ? `total ${fmtNum(shown.reduce((t, s) => t + (s.data[hv] ?? 0), 0))}${u}` : undefined)
    : null
  const tip = hv >= 0
    ? tipCard(labels[hv], shown.map((s) => ({ label: s.label, color: s.color, value: `${fmtNum(s.data[hv] ?? 0)}${u}` })),
      stacked && shown.length > 1 ? `total ${fmtNum(shown.reduce((t, s) => t + (s.data[hv] ?? 0), 0))}${u}` : undefined)
    : null
  const plotLabel = `${heading ? `${plain(heading)}: ` : ""}${kind} chart, arrow keys step through ${n} points`

  let body: UiNode
  const horizontal = d.horizontal === true || rawKind === "hbar" || rawKind === "horizontal-bar"
  if (kind === "line" || kind === "radar" || kind === "area") {
    const p = areaCanvas(n, shown, stacked, kind === "area", hv)
    body = axes(p.lo, p.hi, plot(env, path, { shapes: p.shapes, vw: W, vh: H, count: n, label: plotLabel, pick: (x) => areaIndexAt(n, x), tip }), labels)
  } else if (horizontal && sets.length === 1) {
    body = ui.chart({
      kind: "bar",
      labels,
      series: [{ name: sets[0].label || undefined, values: sets[0].data, color: sets[0].color }],
      height: 180,
      w: "full",
      horizontal: true,
      hoveredIndex: hv >= 0 ? hv : undefined,
      onHover,
    })
  } else {
    const p = barsCanvas(n, shown, stacked, hv)
    body = axes(p.lo, p.hi, plot(env, path, { shapes: p.shapes, vw: W, vh: H, count: n, label: plotLabel, pick: (x) => clamp(Math.floor((x / W) * n), 0, n - 1), tip }), labels)
  }
  // A line stays reserved under the title; the values float beside the pointer, except on the native horizontal bars.
  const top = ((horizontal && sets.length === 1) || !tipAtOf(env, path) ? values : null) || hint(`Hover for exact values${unit ? ` · ${unit}` : ""}`)
  return titled(heading, tail, [top, body, legend(env, path, sets)])
}

// ── Gauge, sparkline, heatmap, sankey, gantt ───────────────────────

export function trendInfo(raw: string): { readonly variant: "success" | "danger" | "neutral"; readonly text: string } | undefined {
  const t = raw.trim()
  if (!t) return undefined
  if (t === "up") return { variant: "success", text: "↑" }
  if (t === "down") return { variant: "danger", text: "↓" }
  if (t === "flat") return { variant: "neutral", text: "→" }
  if (t.startsWith("+") || t.startsWith("↑")) return { variant: "success", text: t }
  if (t.startsWith("-") || t.startsWith("↓") || t.startsWith("−")) return { variant: "danger", text: t }
  return { variant: "neutral", text: t }
}

export function trendBadge(raw: string): UiNode | null {
  return trendText(raw)
}

export function gaugeBlock(_env: Env, d: Rec): UiNode {
  const value = num(d.value) ?? 0
  const lo = num(d.min) ?? 0
  const hi = num(d.max) ?? 100
  const unit = sf(d, "unit")
  const frac = hi === lo ? 0 : clamp((value - lo) / (hi - lo), 0, 1)
  let color: Color = "accent"
  const thresholds = arr(d.thresholds).map(rec).filter((t) => num(t.value) !== undefined)
    .sort((a, b) => (num(a.value) ?? 0) - (num(b.value) ?? 0))
  for (const t of thresholds) if (value >= (num(t.value) ?? 0)) color = level(t.level || t.color).fg
  const start = Math.PI * 0.75
  const sweep = Math.PI * 1.5
  const shapes: CanvasOp[] = [
    { kind: "arc", center: [50, 52], radius: 40, startAngle: start, endAngle: start + sweep, stroke: "surface-3", strokeWidth: 9, cap: "round" },
  ]
  if (frac > 0) {
    shapes.push({ kind: "arc", center: [50, 52], radius: 40, startAngle: start, endAngle: start + sweep * frac, stroke: color, strokeWidth: 9, cap: "round" })
  }
  return titled("", [], [
    ui.row({ w: "full", gap: 16, align: "center" }, [
      ui.canvas({ w: 112, h: 112, viewBox: [100, 100], shapes }, [
        ui.col({ w: "full", h: "full", center: true, gap: 0 }, [
          ui.text(fmtNum(value), { size: 19, weight: "semibold", color: "text-strong", tabular: true }, WRAP),
          unit ? ui.text(unit, WEAKER, WRAP) : null,
        ]),
      ]),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
        ui.text(plain(sf(d, "label") || "Gauge"), { size: 13, weight: "medium", color: "text-strong" }, WRAP),
        ui.text(`${fmtNum(lo)} – ${fmtNum(hi)}${unit ? ` ${unit}` : ""} · ${(frac * 100).toFixed(0)}%`, WEAKER, WRAP),
        rich(sf(d, "description"), 12, "text-weak"),
      ]),
    ]),
  ], { pad: 12 })
}

const SW = 300
const SH = 40

function sparkShapes(values: number[], color: Color, hover: number): CanvasOp[] {
  const n = values.length
  const lo = Math.min(...values)
  const hi = Math.max(...values)
  const span = hi - lo || 1
  const pts = values.map((v, i) => [2 + ((SW - 4) * i) / (n - 1), 3 + (SH - 6) * (1 - (v - lo) / span)])
  const shapes: CanvasOp[] = [
    {
      kind: "polygon",
      points: pts.concat([[SW - 2, SH], [2, SH]]),
      gradient: { kind: "linear", from: [0, 0], to: [0, SH], stops: [{ offset: 0, color: faded(color, 0.28, "surface-2") }, { offset: 1, color: faded(color, 0, "surface-1") }] },
    },
    { kind: "polyline", points: pts, color, width: 1.75, join: "round", cap: "round" },
  ]
  const at = pts[hover]
  if (at) {
    shapes.push({ kind: "line", from: [at[0], 0], to: [at[0], SH], color: "border-strong", width: 1, dash: [2, 2] })
    shapes.push({ kind: "circle", center: at, radius: 3, fill: color, stroke: "surface-1", strokeWidth: 1.5 })
  } else {
    shapes.push({ kind: "circle", center: pts[n - 1], radius: 2.5, fill: color })
  }
  return shapes
}

export function sparklineBlock(env: Env, d: Rec, path?: string): UiNode {
  const p = blockPath(d, path, "spark")
  const values = arr(d.data !== undefined ? d.data : d.values).map((v) => num(v) ?? 0).slice(-500)
  const labels = arr(d.labels).map(str)
  const unit = sf(d, "unit")
  const last = values.length ? values[values.length - 1] : undefined
  const hovered = hoverOf(env, p)
  const hv = values.length > 1 && hovered >= 0 && hovered < values.length ? hovered : -1
  const shown = hv >= 0 ? fmtNum(values[hv]) : sf(d, "value") || (last !== undefined ? fmtNum(last) : "")
  const n = values.length
  return titled("", [], [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(plain(sf(d, "label")), WEAK, WRAP),
      ui.spacer(),
      hv >= 0 ? ui.text(labels[hv] || `${hv + 1} of ${n}`, { size: 11.5, color: "text-weak", tabular: true }) : trendBadge(sf(d, "trend")),
    ]),
    ui.row({ w: "full", gap: 6, align: "end" }, [
      ui.text(shown, { size: 22, weight: "semibold", color: "text-strong", tabular: true }, WRAP),
      unit ? ui.text(unit, { size: 12, color: "text-weak", pb: 3 }, WRAP) : null,
    ]),
    n > 1
      ? plot(env, p, {
        shapes: sparkShapes(values, colorOf(d.color, 0), hv),
        vw: SW,
        vh: SH,
        count: n,
        label: `${plain(sf(d, "label")) || "Sparkline"}: ${n} values, arrow keys step through them`,
        pick: (x) => Math.round(clamp((x - 2) / (SW - 4), 0, 1) * (n - 1)),
      })
      : null,
    rich(sf(d, "description"), 12, "text-weak"),
  ], { pad: 12, gap: 6 })
}

export function heatmapBlock(env: Env, d: Rec, path?: string): UiNode {
  const p = blockPath(d, path, "heat")
  const xs = arr(d.x_labels).map(str).slice(0, 40)
  const ys = arr(d.y_labels).map(str).slice(0, 40)
  const grid = arr(d.values).slice(0, 40).map((row) => arr(row).slice(0, 40).map((v) => num(v)))
  const unit = sf(d, "unit")
  const color = colorOf(d.color || "accent", 0)
  const flat = grid.flat().filter((v): v is number => v !== undefined)
  if (!flat.length) return titled(sf(d, "title"), [], [ui.text("No data", WEAK, WRAP)])
  const lo = Math.min(...flat)
  const hi = Math.max(...flat)
  const cols = Math.max(xs.length, ...grid.map((r) => r.length))
  const rows = Math.max(ys.length, grid.length)
  const labelW = ys.length ? 72 : 0
  const hovered = hoverOf(env, p)
  const hr = hovered >= 0 ? Math.floor(hovered / cols) : -1
  const hc = hovered >= 0 ? hovered % cols : -1
  const hvVal = hr >= 0 ? (grid[hr] || [])[hc] : undefined
  const cellName = (r: number, c: number): string => `${ys[r] || r + 1} · ${xs[c] || c + 1}`
  const body: Child[] = []
  if (xs.length) {
    body.push(ui.row({ w: "full", gap: 2 }, [
      labelW ? ui.box({ w: labelW }) : null,
      ui.row({ grow: 1, shrink: true, cols, gap: 2 }, Array.from({ length: cols }, (_, i) =>
        ui.text(xs[i] || "", { size: 10, color: i === hc ? "text-strong" : "text-weaker", weight: i === hc ? "semibold" : undefined, textAlign: "center", truncate: true }))),
    ]))
  }
  for (let r = 0; r < rows; r++) {
    const row = grid[r] || []
    body.push(ui.row({ w: "full", gap: 2, align: "center" }, [
      labelW ? ui.text(ys[r] || "", { w: labelW, size: 11, color: r === hr ? "text-strong" : "text-weak", weight: r === hr ? "semibold" : undefined, truncate: true }) : null,
      ui.row({ grow: 1, shrink: true, cols, gap: 2 }, Array.from({ length: cols }, (_, c) => {
        const v = row[c]
        const t = v === undefined ? 0 : hi === lo ? 1 : (v - lo) / (hi - lo)
        const hot = r === hr && c === hc
        return ui.box({
          h: 20,
          radius: 3,
          fill: v === undefined ? "surface-2" : color,
          opacity: v === undefined ? 1 : 0.12 + 0.88 * t,
          outline: hot ? "text-strong" : undefined,
          outlineWidth: hot ? 1.5 : undefined,
          label: v === undefined ? undefined : `${cellName(r, c)}: ${fmtNum(v)}${unit ? ` ${unit}` : ""}`,
          onHover: v === undefined ? undefined : hoverHandler(env, p, r * cols + c),
        })
      })),
    ]))
  }
  body.push(ui.row({ w: "full", gap: 6, align: "center", pt: 2 }, [
    ui.col({ grow: 1, shrink: true }, [
      hvVal !== undefined
        ? readout(cellName(hr, hc), [{ label: "", color, value: `${fmtNum(hvVal)}${unit ? ` ${unit}` : ""}` }])
        : hint("Hover a cell for its value"),
    ]),
    ui.text(`${fmtNum(lo)}${unit ? ` ${unit}` : ""}`, WEAKER, WRAP),
    ui.box({ w: 96, h: 8, radius: 4, gradient: ["surface-2", color], angle: 90 }),
    ui.text(`${fmtNum(hi)}${unit ? ` ${unit}` : ""}`, WEAKER, WRAP),
  ]))
  return titled(sf(d, "title"), [], [ui.col({ w: "full", gap: 2 }, body)])
}

function bar(pct: number, color: Color, h = 8): UiNode {
  return ui.row({ grow: 1, shrink: true, h, radius: h / 2, fill: "surface-2", clip: true }, [
    ui.box({ w: `${clamp(pct, 0, 100).toFixed(1)}%` as `${number}%`, h: "full", radius: h / 2, fill: color }),
  ])
}

export function sankeyBlock(env: Env, d: Rec, path?: string): UiNode {
  const p = blockPath(d, path, "sankey")
  const unit = sf(d, "unit")
  const u = unit ? ` ${unit}` : ""
  const links = arr(d.links).map(rec).map((l) => ({ source: sf(l, "source"), target: sf(l, "target"), value: Math.max(0, num(l.value) ?? 0) }))
    .filter((l) => l.source && l.target)
  if (!links.length) return titled(sf(d, "title"), [], [ui.text("No flows", WEAK, WRAP)])
  const order: string[] = []
  const totals: Record<string, number> = {}
  for (const l of links) {
    if (!(l.source in totals)) order.push(l.source)
    totals[l.source] = (totals[l.source] || 0) + l.value
  }
  order.sort((a, b) => totals[b] - totals[a])
  const maxLink = Math.max(...links.map((l) => l.value)) || 1
  // Focus is "s:<node>" (its outgoing flows) or "t:<node>" (its incoming flows); pressing again clears it.
  const focus = getS<string>(env, p, "focus", () => "")
  const fs = focus.startsWith("s:") ? focus.slice(2) : ""
  const ft = focus.startsWith("t:") ? focus.slice(2) : ""
  const focusOn = (k: string): UiHandler => handler(env, () => setS(env, p, "focus", getS<string>(env, p, "focus", () => "") === k ? "" : k))
  const sections: Child[] = order.map((src, i) => {
    const color = paletteColor(i)
    const outs = links.filter((l) => l.source === src).sort((a, b) => b.value - a.value)
    const dim = fs ? fs !== src : ft ? !outs.some((l) => l.target === ft) : false
    return ui.col({ key: `sk-${i}`, w: "full", gap: 2, opacity: dim ? 0.35 : 1 }, [
      ui.row({
        w: "full",
        gap: 8,
        align: "center",
        px: 4,
        py: 2,
        radius: 6,
        fill: fs === src ? "surface-2" : undefined,
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        focusable: true,
        label: fs === src ? `Clear focus on ${plain(src)}` : `Focus flows from ${plain(src)}`,
        onPress: focusOn(`s:${src}`),
      }, [
        ui.box({ w: 8, h: 8, radius: 2, fill: color }),
        ui.text(plain(src), { size: 12.5, weight: "semibold", color: "text-strong", truncate: true, shrink: true }),
        ui.spacer(),
        ui.text(`${fmtNum(totals[src])}${u}`, { size: 12, color: "text-weak", tabular: true }, WRAP),
      ]),
      ...outs.map((l, k) => ui.row({
        key: `sl-${k}`,
        w: "full",
        gap: 8,
        align: "center",
        pl: 20,
        pr: 4,
        py: 2,
        radius: 6,
        fill: ft === l.target ? "surface-2" : undefined,
        hover: "surface-hover",
        cursor: "pointer",
        role: "button",
        label: ft === l.target ? `Clear focus on ${plain(l.target)}` : `Focus flows into ${plain(l.target)}`,
        opacity: ft && ft !== l.target ? 0.45 : 1,
        onPress: focusOn(`t:${l.target}`),
      }, [
        ui.text(`→ ${plain(l.target)}`, { size: 12, color: "text-base", w: "35%", truncate: true }),
        bar((l.value / maxLink) * 100, color),
        ui.text(fmtNum(l.value), { size: 11.5, color: "text-weak", tabular: true, w: 48, textAlign: "end" }, WRAP),
      ])),
    ])
  })
  let summary: UiNode | null = null
  if (fs || ft) {
    const flows = links.filter((l) => (fs ? l.source === fs : l.target === ft))
    const sum = flows.reduce((s, l) => s + l.value, 0)
    const n = new Set(flows.map((l) => (fs ? l.target : l.source))).size
    summary = ui.row({ w: "full", gap: 8, align: "center", px: 8, py: 4, radius: 6, fill: "surface-2" }, [
      ui.text(plain(fs || ft), { size: 12, weight: "semibold", color: "text-strong", truncate: true, shrink: true }),
      ui.text(fs ? `${fmtNum(sum)}${u} out to ${n} target${n === 1 ? "" : "s"}` : `${fmtNum(sum)}${u} in from ${n} source${n === 1 ? "" : "s"}`, { size: 12, color: "text-weak", tabular: true, truncate: true, shrink: true }),
      ui.spacer(),
      actionButton({ text: "Clear", tone: "ghost", small: true, onPress: handler(env, () => setS(env, p, "focus", "")) }),
    ])
  }
  return titled(sf(d, "title"), [ui.badge({ text: "flows", variant: "subtle" })], [
    summary || hint("Click a source or target to focus its flows"),
    ...sections,
  ])
}

function timeOf(v: unknown): number | undefined {
  const n = num(v)
  if (n !== undefined) return n
  const s = str(v)
  if (!s) return undefined
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : undefined
}

function fmtTime(t: number, dates: boolean, span: number): string {
  if (!dates) return fmtNum(t)
  const iso = new Date(t).toISOString()
  return span < 2 * 86_400_000 ? iso.slice(11, 16) : iso.slice(0, 10)
}

/** A point in time for the task readout: the date, with the time of day when it has one. */
function fmtMoment(t: number, dates: boolean): string {
  if (!dates) return fmtNum(t)
  const iso = new Date(t).toISOString()
  return iso.slice(11, 16) === "00:00" ? iso.slice(0, 10) : `${iso.slice(0, 10)} ${iso.slice(11, 16)}`
}

function fmtDuration(ms: number, dates: boolean): string {
  if (!dates) return fmtNum(ms)
  const m = Math.round(Math.max(0, ms) / 60_000)
  const days = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  const min = m % 60
  if (days) return h ? `${days}d ${h}h` : `${days}d`
  if (h) return min ? `${h}h ${min}m` : `${h}h`
  return `${min}m`
}

export function ganttBlock(env: Env, d: Rec, path?: string): UiNode {
  const p = blockPath(d, path, "gantt")
  const tasks = arr(d.tasks).map(rec).map((t) => ({
    label: sfOr(t, "label", "name", "title"),
    group: sf(t, "group"),
    status: sf(t, "status"),
    start: timeOf(t.start),
    end: timeOf(t.end),
    dates: num(t.start) === undefined,
  })).filter((t) => t.label && t.start !== undefined && t.end !== undefined)
  if (!tasks.length) return titled(sf(d, "title"), [], [ui.text("No tasks", WEAK, WRAP)])
  const lo = Math.min(...tasks.map((t) => t.start as number))
  const hi = Math.max(...tasks.map((t) => t.end as number))
  const span = hi - lo || 1
  const dates = tasks.every((t) => t.dates)
  // A pressed task stays selected; otherwise the hovered one shows in the readout.
  const pinned = getS<number>(env, p, "pin", () => -1)
  const hovered = hoverOf(env, p)
  const focus = pinned >= 0 && pinned < tasks.length ? pinned : hovered >= 0 && hovered < tasks.length ? hovered : -1
  const rows: Child[] = []
  let group = ""
  tasks.forEach((t, i) => {
    if (t.group && t.group !== group) {
      group = t.group
      rows.push(ui.text(plain(group), { size: 11, weight: "semibold", color: "text-weaker", pt: rows.length ? 6 : 0 }, WRAP))
    }
    const s = ((t.start as number) - lo) / span * 100
    const w = Math.max(0.8, ((t.end as number) - (t.start as number)) / span * 100)
    const lv = level(t.status || "info")
    const hot = i === focus
    rows.push(ui.row({
      key: `gt-${i}`,
      w: "full",
      gap: 10,
      align: "center",
      px: 4,
      py: 2,
      radius: 6,
      fill: hot ? "surface-2" : undefined,
      cursor: "pointer",
      role: "button",
      focusable: true,
      selected: i === pinned ? true : undefined,
      label: `${plain(t.label)}: ${fmtMoment(t.start as number, dates)} to ${fmtMoment(t.end as number, dates)}`,
      onHover: hoverHandler(env, p, i),
      onPress: handler(env, () => setS(env, p, "pin", getS<number>(env, p, "pin", () => -1) === i ? -1 : i)),
    }, [
      ui.text(plain(t.label), { size: 12, color: hot ? "text-strong" : "text-base", weight: hot ? "medium" : undefined, w: "30%", truncate: true }),
      ui.row({ grow: 1, shrink: true, h: 14, radius: 4, fill: "surface-3" }, [
        ui.box({ w: `${s.toFixed(2)}%` as `${number}%` }),
        ui.box({
          w: `${Math.min(w, 100 - s).toFixed(2)}%` as `${number}%`,
          h: "full",
          radius: 4,
          fill: t.status ? lv.fg : "accent",
          outline: hot ? "text-strong" : undefined,
        }),
      ]),
    ]))
  })
  const ft = focus >= 0 ? tasks[focus] : undefined
  const detail = ft
    ? ui.row({ w: "full", gap: 8, align: "center", wrap: true, minH: 20 }, [
      ui.box({ w: 8, h: 8, radius: 2, fill: ft.status ? level(ft.status).fg : "accent" }),
      ui.text(plain(ft.label), { size: 12, weight: "semibold", color: "text-strong", truncate: true, maxW: 240 }),
      ui.text(`${fmtMoment(ft.start as number, dates)} → ${fmtMoment(ft.end as number, dates)}`, { size: 12, color: "text-base", tabular: true }),
      ui.text(fmtDuration((ft.end as number) - (ft.start as number), dates), { size: 12, color: "text-weak", tabular: true }),
      ft.status ? ui.badge({ text: ft.status, variant: level(ft.status).badge }) : null,
      ft.group ? ui.text(plain(ft.group), WEAKER, { truncate: true, maxW: 160 }) : null,
    ])
    : hint("Hover or click a task for its dates")
  rows.push(ui.row({ w: "full", gap: 10, px: 4 }, [
    ui.box({ w: "30%" }),
    ui.row({ grow: 1, shrink: true }, [
      ui.text(fmtTime(lo, dates, span), WEAKER, WRAP),
      ui.spacer(),
      ui.text(fmtTime(hi, dates, span), WEAKER, WRAP),
    ]),
  ]))
  return titled(sf(d, "title"), [], [ui.col({ w: "full", gap: 4 }, rows), detail])
}
