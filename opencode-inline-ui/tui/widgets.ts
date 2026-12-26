// 1-to-1 interactive TUI data, visualization, structured, form/wizard/slider, and media widgets.
// All controls support mouse click/drag, hover feedback, keyboard activation, and synced Answers.

import {
  BoxRenderable,
  ImageRenderable,
  InputRenderable,
  RenderableEvents,
  SliderRenderable,
  TextareaRenderable,
  TextAttributes,
  TextRenderable,
  TextTableRenderable,
  type KeyEvent,
  type MouseEvent,
  type Renderable,
  type RGBA,
  type TextChunk,
  type TextTableCellContent,
} from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import { arr, clamp, num, rec, sf, sfOr, str, type Rec, type UIBlock } from "../gui/parse.ts"
import { callbackMessage, type FormReply } from "../gui/reply.ts"
import type { TuiAnswers } from "./answers.ts"
import { linkHandlers } from "./links.ts"
import {
  barString,
  bold,
  chunk,
  dim,
  fmtNum,
  formatCountdown,
  initialFieldValue,
  inlineRichChunks,
  isWebUrl,
  levelColors,
  normalizeLevel,
  parseFields,
  replyFieldValue,
  resolveImageSource,
  seriesColor,
  sparkString,
  styled,
  trendSymbol,
  validateField,
  type FieldValue,
  type InputField,
  type TuiPalette,
} from "./theme.ts"

export interface TuiRenderEnv {
  readonly ctx: Plugin.Context
  readonly palette: TuiPalette
  readonly syntaxStyle: import("@opentui/core").SyntaxStyle
  readonly treeSitterClient?: import("@opentui/core").TreeSitterClient
  readonly state: Map<string, unknown>
  readonly answers: TuiAnswers
  readonly key: string
  readonly cwd?: string
  readonly sendReply: (label: string, payload?: unknown) => void
  readonly openTarget: (target: string) => void
  readonly copyText: (text: string, label?: string) => void
  readonly renderBlock: (block: UIBlock, path: string, depth: number) => Renderable
}

// ── Shared Interactive Primitives ──────────────────────────────────

export function clearChildren(parent: BoxRenderable): void {
  for (const child of [...parent.getChildren()]) {
    parent.remove(child)
    child.destroyRecursively()
  }
}

export function isActivateKey(key: KeyEvent): boolean {
  return key.name === "return" || key.name === "enter" || key.name === "space"
}

export function makeText(
  env: TuiRenderEnv,
  content: string | readonly TextChunk[],
  opts?: { fg?: RGBA; wrapMode?: "none" | "char" | "word"; attributes?: number; onClick?: () => void },
): TextRenderable {
  const text: TextRenderable = new TextRenderable(env.ctx.renderer, {
    content: typeof content === "string" ? content : styled(content),
    fg: opts?.fg ?? env.palette.text,
    wrapMode: opts?.wrapMode ?? "word",
    attributes: opts?.attributes,
    ...(typeof content === "string"
      ? {}
      : linkHandlers({ renderer: env.ctx.renderer, open: env.openTarget, self: () => text, chunks: content })),
    ...(opts?.onClick
      ? {
          onMouseUp: (ev: MouseEvent) => {
            ev.stopPropagation()
            opts.onClick?.()
          },
        }
      : {}),
  })
  return text
}

/** Renders inline Markdown (`**bold**`, `*italic*`, `` `code` ``, `[links](url)`, local file paths). */
export function makeRichText(env: TuiRenderEnv, source: string, baseFg?: RGBA): TextRenderable {
  const chunks = inlineRichChunks(env.palette, source, baseFg)
  return makeText(env, chunks.length ? chunks : source, { fg: baseFg ?? env.palette.text })
}

export function makeCardBox(
  env: TuiRenderEnv,
  opts?: {
    title?: string
    titleColor?: RGBA
    borderColor?: RGBA
    backgroundColor?: RGBA
    border?: boolean | ("top" | "right" | "bottom" | "left")[]
    borderStyle?: "single" | "double" | "rounded" | "heavy"
    paddingX?: number
    paddingY?: number
    gap?: number
    flexDirection?: "row" | "column"
    flexWrap?: "no-wrap" | "wrap"
    width?: number | "auto" | `${number}%`
  },
): BoxRenderable {
  return new BoxRenderable(env.ctx.renderer, {
    border: opts?.border ?? true,
    borderStyle: opts?.borderStyle ?? "rounded",
    borderColor: opts?.borderColor ?? env.palette.border,
    backgroundColor: opts?.backgroundColor,
    title: opts?.title ? ` ${opts.title} ` : undefined,
    titleColor: opts?.titleColor ?? env.palette.text,
    paddingX: opts?.paddingX ?? 1,
    paddingY: opts?.paddingY ?? 0,
    gap: opts?.gap ?? 0,
    flexDirection: opts?.flexDirection ?? "column",
    flexWrap: opts?.flexWrap,
    width: opts?.width ?? "100%",
  })
}

/** Interactive button with mouse click, hover highlight, and keyboard Enter/Space activation. */
export function makeButton(
  env: TuiRenderEnv,
  label: string,
  variant: string,
  onClick: () => void,
  disabled = false,
): BoxRenderable {
  const { palette } = env
  const v = variant.trim().toLowerCase()
  const bordered = v !== "ghost"
  const fg = disabled
    ? palette.faint
    : v === "danger"
      ? palette.error
      : v === "primary"
        ? palette.accent
        : v === "ghost"
          ? palette.muted
          : palette.text
  const bg = disabled
    ? palette.raised
    : v === "danger"
      ? palette.errorBg
      : v === "primary"
        ? palette.infoBg
        : v === "ghost"
          ? undefined
          : palette.raisedHigh
  const baseBorder = disabled ? palette.border : fg

  // NOTE: OpenTUI's BoxRenderable enables borders whenever borderStyle/borderColor is passed,
  // so ghost buttons must omit all border props to stay 1-row borderless.
  const btn = new BoxRenderable(env.ctx.renderer, {
    ...(bordered
      ? {
          border: true,
          borderStyle: "rounded" as const,
          borderColor: baseBorder,
          focusedBorderColor: palette.accent,
        }
      : {}),
    backgroundColor: bg,
    paddingX: 1,
    paddingY: 0,
    focusable: !disabled,
    onMouseOver: disabled
      ? undefined
      : () => {
          btn.backgroundColor = palette.raisedHigh
          if (bordered) btn.borderColor = palette.accent
          btn.requestRender()
        },
    onMouseOut: disabled
      ? undefined
      : () => {
          btn.backgroundColor = bg
          if (bordered) btn.borderColor = baseBorder
          btn.requestRender()
        },
    onMouseUp: disabled
      ? undefined
      : (ev) => {
          ev.stopPropagation()
          onClick()
        },
    onKeyDown: disabled
      ? undefined
      : (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            onClick()
          }
        },
  })
  btn.add(makeText(env, [v === "ghost" ? chunk(label, { fg }) : bold(label, fg)], { fg, wrapMode: "none" }))
  return btn
}

/** Compact 1-row borderless toolbar action chip (Filter, Sort, Copy, Wrap, etc.). */
export function makeActionChip(
  env: TuiRenderEnv,
  label: string,
  onClick: () => void,
  opts?: { readonly active?: boolean; readonly fg?: RGBA },
): BoxRenderable {
  const { palette } = env
  const active = opts?.active === true
  const fg = opts?.fg ?? (active ? palette.accent : palette.muted)
  const baseBg = active ? palette.raisedHigh : undefined
  const chip = new BoxRenderable(env.ctx.renderer, {
    paddingX: 1,
    backgroundColor: baseBg,
    focusable: true,
    onMouseOver: () => {
      chip.backgroundColor = palette.raisedHigh
      chip.requestRender()
    },
    onMouseOut: () => {
      chip.backgroundColor = baseBg
      chip.requestRender()
    },
    onMouseUp: (ev) => {
      ev.stopPropagation()
      onClick()
    },
    onKeyDown: (key) => {
      if (isActivateKey(key)) {
        key.preventDefault()
        key.stopPropagation()
        onClick()
      }
    },
  })
  chip.add(makeText(env, [active ? bold(label, fg) : chunk(label, { fg })], { fg, wrapMode: "none" }))
  return chip
}

/** Compact 1-row inline search bar (never recreated while typing). */
export function makeCompactSearchBar(
  env: TuiRenderEnv,
  opts: {
    readonly value?: string
    readonly placeholder?: string
    readonly onChange: (value: string) => void
    readonly onClose?: () => void
  },
): { readonly box: BoxRenderable; readonly input: InputRenderable } {
  const { palette } = env
  let lastVal = opts.value ?? ""
  const icon = makeText(env, [chunk("⌕", { fg: lastVal ? palette.accent : palette.muted })], { wrapMode: "none" })
  const clearText = makeText(env, [dim(lastVal || opts.onClose ? "✕" : "", palette.muted)], {
    wrapMode: "none",
    onClick: () => {
      if (input.value) {
        input.value = ""
        lastVal = ""
        updateDecorations("")
        opts.onChange("")
        input.focus()
      } else if (opts.onClose) {
        opts.onClose()
      }
    },
  })
  const updateDecorations = (val: string): void => {
    icon.content = styled([chunk("⌕", { fg: val ? palette.accent : palette.muted })])
    clearText.content = styled([dim(val || opts.onClose ? "✕" : "", palette.muted)])
    icon.requestRender()
    clearText.requestRender()
  }
  const input = new InputRenderable(env.ctx.renderer, {
    value: lastVal,
    placeholder: opts.placeholder ?? "Filter…",
    backgroundColor: palette.raised,
    focusedBackgroundColor: palette.raisedHigh,
    textColor: palette.text,
    focusedTextColor: palette.text,
    placeholderColor: palette.faint,
    flexGrow: 1,
    onContentChange: () => {
      const next = input.value
      if (next === lastVal) return
      lastVal = next
      updateDecorations(next)
      opts.onChange(next)
    },
    onKeyDown: (key) => {
      if (key.name === "escape") {
        key.preventDefault()
        key.stopPropagation()
        if (input.value) {
          input.value = ""
          lastVal = ""
          updateDecorations("")
          opts.onChange("")
        } else if (opts.onClose) {
          opts.onClose()
        }
      }
    },
  })
  const box = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    alignItems: "center",
    gap: 1,
    paddingX: 1,
    backgroundColor: palette.raised,
    width: "100%",
    onMouseDown: (ev) => {
      ev.stopPropagation()
      input.focus()
    },
  })
  box.add(icon)
  box.add(input)
  box.add(clearText)
  return { box, input }
}

/** Persistent, click-to-focus single-line input box (used by inline filters and inline forms). */
export function makeInlineInput(
  env: TuiRenderEnv,
  opts: {
    readonly value?: string
    readonly placeholder?: string
    readonly width?: number | "auto" | `${number}%`
    readonly onChange: (value: string) => void
    readonly onSubmit?: (value: string) => void
  },
): { readonly box: BoxRenderable; readonly input: InputRenderable } {
  const { palette } = env
  const input = new InputRenderable(env.ctx.renderer, {
    value: opts.value ?? "",
    placeholder: opts.placeholder ?? "",
    backgroundColor: palette.bg,
    focusedBackgroundColor: palette.raised,
    textColor: palette.text,
    focusedTextColor: palette.text,
    placeholderColor: palette.faint,
    width: "100%",
    onContentChange: () => {
      opts.onChange(input.value)
    },
    onKeyDown: (key) => {
      if ((key.name === "return" || key.name === "enter") && opts.onSubmit) {
        key.preventDefault()
        key.stopPropagation()
        opts.onSubmit(input.value)
      }
    },
  })
  const box = new BoxRenderable(env.ctx.renderer, {
    border: true,
    borderStyle: "rounded",
    borderColor: palette.border,
    focusedBorderColor: palette.accent,
    backgroundColor: palette.bg,
    paddingX: 1,
    width: opts.width ?? "100%",
    onMouseDown: (ev) => {
      ev.stopPropagation()
      input.focus()
    },
  })
  box.add(input)
  return { box, input }
}

export function answerKey(env: TuiRenderEnv, path: string): string {
  return `${env.key}|${path}`
}

function bindAnswers(env: TuiRenderEnv, container: BoxRenderable, redraw: () => void): void {
  const unsub = env.answers.subscribe(() => {
    redraw()
    container.requestRender()
  })
  container.once(RenderableEvents.DESTROYED, unsub)
}

// ── Charts & Visualizations (1-to-1 with gui/charts.ts) ────────────

export function chartBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const chartType = sfOr(d, "chart_type", "chartType", "kind").toLowerCase() || "bar"
  const title = sf(d, "title")
  const unit = sf(d, "unit")
  const stacked = d.stacked === true
  const box = makeCardBox(env, { title: title || `Chart (${chartType})`, gap: 0 })

  const valuesRaw = arr(d.values)
  const labelsRaw = arr(d.labels).map((x) => str(x))
  const datasetsRaw = arr(d.datasets).map((x) => rec(x))

  if (chartType === "pie" || chartType === "donut") {
    const items = valuesRaw
      .map((raw, i) => {
        const r = rec(raw)
        const val = num(r.value) ?? 0
        return { label: sfOr(r, "label", "name") || `Item ${i + 1}`, value: Math.max(0, val), color: sf(r, "color") }
      })
      .filter((it) => it.value > 0)
    const total = items.reduce((s, it) => s + it.value, 0)
    if (total <= 0) {
      box.add(makeText(env, [dim("No chart data", palette.faint)]))
      return box
    }
    const barChunks: TextChunk[] = []
    const barW = 36
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const segW = Math.max(1, Math.round((it.value / total) * barW))
      barChunks.push(chunk("█".repeat(segW), { fg: seriesColor(palette, i, it.color) }))
    }
    box.add(makeText(env, barChunks, { wrapMode: "none" }))
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const pct = ((it.value / total) * 100).toFixed(1)
      box.add(
        makeText(env, [
          chunk("■ ", { fg: seriesColor(palette, i, it.color) }),
          chunk(`${it.label}: `, { fg: palette.text }),
          bold(`${fmtNum(it.value)}${unit ? ` ${unit}` : ""}`, palette.text),
          dim(` (${pct}%)`, palette.muted),
        ]),
      )
    }
    if (chartType === "donut") {
      box.add(makeText(env, [dim(`Total: ${fmtNum(total)}${unit ? ` ${unit}` : ""}`, palette.faint)]))
    }
    return box
  }

  if (chartType === "histogram" && valuesRaw.length > 0 && typeof valuesRaw[0] === "number") {
    const nums = valuesRaw.map((v) => num(v)).filter((v): v is number => v !== undefined)
    if (nums.length === 0) {
      box.add(makeText(env, [dim("No histogram values", palette.faint)]))
      return box
    }
    const binCount = clamp(Math.floor(num(d.bins) ?? 8), 2, 16)
    const min = Math.min(...nums)
    const max = Math.max(...nums)
    const span = max - min || 1
    const counts = Array.from({ length: binCount }, () => 0)
    for (const v of nums) {
      const idx = Math.min(binCount - 1, Math.floor(((v - min) / span) * binCount))
      counts[idx]++
    }
    const maxCount = Math.max(1, ...counts)
    for (let i = 0; i < binCount; i++) {
      const lo = min + (span * i) / binCount
      const hi = min + (span * (i + 1)) / binCount
      const rangeLabel = `${fmtNum(lo)}–${fmtNum(hi)}${unit}`.padEnd(14)
      box.add(
        makeText(
          env,
          [
            dim(rangeLabel, palette.muted),
            chunk(" ", {}),
            chunk(barString(counts[i] / maxCount, 24), { fg: seriesColor(palette, 0) }),
            chunk(` ${counts[i]}`, { fg: palette.text }),
          ],
          { wrapMode: "none" },
        ),
      )
    }
    return box
  }

  if (chartType === "scatter" && datasetsRaw.length > 0) {
    const allPts: { x: number; y: number; color: RGBA }[] = []
    datasetsRaw.forEach((ds, i) => {
      const col = seriesColor(palette, i, sf(ds, "color"))
      for (const rawP of arr(ds.points)) {
        const p = rec(rawP)
        const x = num(p.x)
        const y = num(p.y)
        if (x !== undefined && y !== undefined) allPts.push({ x, y, color: col })
      }
    })
    if (allPts.length > 0) {
      const minX = Math.min(...allPts.map((p) => p.x))
      const maxX = Math.max(...allPts.map((p) => p.x))
      const minY = Math.min(...allPts.map((p) => p.y))
      const maxY = Math.max(...allPts.map((p) => p.y))
      const spanX = maxX - minX || 1
      const spanY = maxY - minY || 1
      const W = 36
      const H = 8
      const grid: (RGBA | null)[][] = Array.from({ length: H }, () => Array.from({ length: W }, () => null))
      for (const p of allPts) {
        const gx = clamp(Math.round(((p.x - minX) / spanX) * (W - 1)), 0, W - 1)
        const gy = clamp(H - 1 - Math.round(((p.y - minY) / spanY) * (H - 1)), 0, H - 1)
        grid[gy][gx] = p.color
      }
      const yLbl = sf(d, "y_label")
      const xLbl = sf(d, "x_label")
      for (let r = 0; r < H; r++) {
        const yTick = r === 0 ? fmtNum(maxY) : r === H - 1 ? fmtNum(minY) : ""
        const rowChunks: TextChunk[] = [dim(yTick.padStart(6) + " │", palette.faint)]
        for (let c = 0; c < W; c++) {
          const cell = grid[r][c]
          rowChunks.push(cell ? chunk("●", { fg: cell }) : chunk(" ", {}))
        }
        box.add(makeText(env, rowChunks, { wrapMode: "none" }))
      }
      box.add(makeText(env, [dim("       └" + "─".repeat(W), palette.faint)], { wrapMode: "none" }))
      const xAxis = `        ${fmtNum(minX)}${" ".repeat(Math.max(1, W - fmtNum(minX).length - fmtNum(maxX).length))}${fmtNum(maxX)}`
      box.add(makeText(env, [dim(xAxis, palette.faint)], { wrapMode: "none" }))
      if (xLbl || yLbl) {
        box.add(makeText(env, [dim(`  X: ${xLbl || "x"}  ·  Y: ${yLbl || "y"}`, palette.muted)]))
      }
      return box
    }
  }

  if (chartType === "line" || chartType === "area" || chartType === "scatter") {
    if (datasetsRaw.length === 0 && valuesRaw.length > 0) {
      const vals = valuesRaw.map((raw) => (typeof raw === "number" ? raw : num(rec(raw).value) ?? 0))
      const min = Math.min(...vals)
      const max = Math.max(...vals)
      box.add(makeText(env, [chunk(sparkString(vals, 44), { fg: seriesColor(palette, 0) })], { wrapMode: "none" }))
      box.add(makeText(env, [dim(`min ${fmtNum(min)} · max ${fmtNum(max)} · ${vals.length} pts`, palette.muted)]))
      return box
    }
    if (stacked && datasetsRaw.length > 1) {
      const len = Math.max(...datasetsRaw.map((ds) => arr(ds.data).length))
      const totals = Array.from({ length: len }, (_, idx) =>
        datasetsRaw.reduce((sum, ds) => sum + Math.max(0, num(arr(ds.data)[idx]) ?? 0), 0),
      )
      box.add(makeText(env, [bold("Stacked total ", palette.text), chunk(sparkString(totals, 40), { fg: palette.accent })], { wrapMode: "none" }))
    }
    for (let i = 0; i < datasetsRaw.length; i++) {
      const ds = datasetsRaw[i]
      const col = seriesColor(palette, i, sf(ds, "color"))
      const dsLabel = sf(ds, "label") || `Series ${i + 1}`
      const pts = arr(ds.points)
      const nums = pts.length > 0 ? pts.map((p) => num(rec(p).y) ?? 0) : arr(ds.data).map((v) => num(v) ?? 0)
      if (nums.length === 0) continue
      const min = Math.min(...nums)
      const max = Math.max(...nums)
      const latest = nums[nums.length - 1]
      box.add(
        makeText(env, [
          chunk("● ", { fg: col }),
          bold(dsLabel, palette.text),
          dim(`  ${fmtNum(min)}..${fmtNum(max)} (last ${fmtNum(latest)}${unit})`, palette.muted),
        ]),
      )
      box.add(makeText(env, [chunk(`  ${sparkString(nums, 44)}`, { fg: col })], { wrapMode: "none" }))
    }
    if (labelsRaw.length > 0) {
      const first = labelsRaw[0]
      const last = labelsRaw[labelsRaw.length - 1]
      box.add(makeText(env, [dim(`  ${first}${labelsRaw.length > 1 ? ` ──▶ ${last}` : ""}`, palette.faint)]))
    }
    return box
  }

  // Bar chart (values or datasets, grouped or stacked)
  if (valuesRaw.length > 0) {
    const items = valuesRaw.map((raw, i) => {
      const r = rec(raw)
      return {
        label: sfOr(r, "label", "name") || labelsRaw[i] || `#${i + 1}`,
        value: num(r.value) ?? 0,
        color: sf(r, "color"),
      }
    })
    const maxVal = Math.max(1e-9, ...items.map((it) => Math.abs(it.value)))
    const maxLabel = Math.min(20, Math.max(4, ...items.map((it) => it.label.length)))
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const lbl = it.label.slice(0, maxLabel).padEnd(maxLabel)
      box.add(
        makeText(
          env,
          [
            dim(lbl, palette.muted),
            chunk(" ", {}),
            chunk(barString(Math.max(0, it.value) / maxVal, 24), { fg: seriesColor(palette, i, it.color) }),
            chunk(` ${fmtNum(it.value)}${unit}`, { fg: palette.text }),
          ],
          { wrapMode: "none" },
        ),
      )
    }
    return box
  }

  if (datasetsRaw.length > 0) {
    const count = Math.max(labelsRaw.length, ...datasetsRaw.map((ds) => arr(ds.data).length))
    if (datasetsRaw.length > 1) {
      const legend: TextChunk[] = []
      datasetsRaw.forEach((ds, i) => {
        if (i > 0) legend.push(chunk("  ", {}))
        legend.push(chunk("■ ", { fg: seriesColor(palette, i, sf(ds, "color")) }))
        legend.push(dim(sf(ds, "label") || `Series ${i + 1}`, palette.muted))
      })
      box.add(makeText(env, legend))
    }
    const maxLabel = Math.min(18, Math.max(4, ...labelsRaw.map((l) => l.length)))
    if (stacked && datasetsRaw.length > 1) {
      const totals = Array.from({ length: count }, (_, r) =>
        datasetsRaw.reduce((sum, ds) => sum + Math.max(0, num(arr(ds.data)[r]) ?? 0), 0),
      )
      const maxTotal = Math.max(1e-9, ...totals)
      const barW = 28
      for (let r = 0; r < count; r++) {
        const lbl = (labelsRaw[r] || `#${r + 1}`).slice(0, maxLabel).padEnd(maxLabel)
        const rowChunks: TextChunk[] = [dim(lbl + " ", palette.muted)]
        let used = 0
        datasetsRaw.forEach((ds, i) => {
          const val = Math.max(0, num(arr(ds.data)[r]) ?? 0)
          const w = val > 0 ? Math.max(1, Math.round((val / maxTotal) * barW)) : 0
          used += w
          if (w > 0) rowChunks.push(chunk("█".repeat(w), { fg: seriesColor(palette, i, sf(ds, "color")) }))
        })
        if (used < barW) rowChunks.push(dim("░".repeat(barW - used), palette.faint))
        rowChunks.push(chunk(` ${fmtNum(totals[r])}${unit}`, { fg: palette.text }))
        box.add(makeText(env, rowChunks, { wrapMode: "none" }))
      }
      return box
    }

    const allNums = datasetsRaw.flatMap((ds) => arr(ds.data).map((v) => Math.abs(num(v) ?? 0)))
    const maxVal = Math.max(1e-9, ...allNums)
    for (let r = 0; r < count; r++) {
      const lbl = (labelsRaw[r] || `#${r + 1}`).slice(0, maxLabel).padEnd(maxLabel)
      for (let i = 0; i < datasetsRaw.length; i++) {
        const val = num(arr(datasetsRaw[i].data)[r]) ?? 0
        const prefix = i === 0 ? lbl : " ".repeat(maxLabel)
        box.add(
          makeText(
            env,
            [
              dim(prefix, palette.muted),
              chunk(" ", {}),
              chunk(barString(Math.max(0, val) / maxVal, 24), { fg: seriesColor(palette, i, sf(datasetsRaw[i], "color")) }),
              chunk(` ${fmtNum(val)}${unit}`, { fg: palette.text }),
            ],
            { wrapMode: "none" },
          ),
        )
      }
    }
    return box
  }

  box.add(makeText(env, [dim("No chart data", palette.faint)]))
  return box
}

export function sparklineBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const label = sf(d, "label")
  const unit = sf(d, "unit")
  const trend = sf(d, "trend")
  const desc = sf(d, "description")
  const vals = arr(d.data).map((v) => num(v)).filter((v): v is number => v !== undefined)
  const valStr = sf(d, "value") || (vals.length > 0 ? `${fmtNum(vals[vals.length - 1])}${unit}` : "—")

  const chunks: TextChunk[] = []
  if (label) chunks.push(bold(`${label} `, palette.text))
  chunks.push(chunk(sparkString(vals, 28), { fg: palette.accent }))
  chunks.push(bold(`  ${valStr}`, palette.text))
  if (trend) {
    const tr = trendSymbol(trend)
    const tText = tr.label ? `${tr.symbol} ${tr.label}`.trim() : tr.symbol
    chunks.push(chunk(` ${tText}`, { fg: levelColors(palette, tr.level).fg }))
  }

  const box = makeCardBox(env, { border: true, paddingX: 1 })
  box.add(makeText(env, chunks))
  if (desc) box.add(makeRichText(env, desc, palette.muted))
  return box
}

export function gaugeBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const label = sf(d, "label") || "Gauge"
  const min = num(d.min) ?? 0
  const max = num(d.max) ?? 100
  const value = num(d.value) ?? min
  const unit = sf(d, "unit")
  const desc = sf(d, "description")
  const ratio = max > min ? (value - min) / (max - min) : 0

  let lvl = normalizeLevel(sf(d, "level") || "info")
  for (const raw of arr(d.thresholds)) {
    const t = rec(raw)
    const tv = num(t.value)
    if (tv !== undefined && value >= tv) lvl = normalizeLevel(sf(t, "level"))
  }
  const lc = levelColors(palette, lvl)
  const box = makeCardBox(env, { title: label })
  box.add(
    makeText(
      env,
      [
        chunk(barString(ratio, 28), { fg: lc.fg }),
        bold(` ${fmtNum(value)}${unit}`, lc.fg),
        dim(` (${fmtNum(min)}–${fmtNum(max)}${unit})`, palette.faint),
      ],
      { wrapMode: "none" },
    ),
  )
  if (desc) box.add(makeRichText(env, desc, palette.muted))
  return box
}

export function heatmapBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Heatmap"
  const xLabels = arr(d.x_labels).map((x) => str(x))
  const yLabels = arr(d.y_labels).map((y) => str(y))
  const rows = arr(d.values).map((r) => arr(r).map((v) => num(v) ?? 0))
  const flat = rows.flat()
  const min = flat.length ? Math.min(...flat) : 0
  const max = flat.length ? Math.max(...flat) : 1
  const span = max - min || 1
  const shades = ["░", "▒", "▓", "█"] as const
  const accent = seriesColor(palette, 0, sf(d, "color"))

  const box = makeCardBox(env, { title })
  const yPad = Math.min(12, Math.max(4, ...yLabels.map((l) => l.length)))
  if (xLabels.length > 0) {
    const header = " ".repeat(yPad + 1) + xLabels.map((x) => x.slice(0, 3).padEnd(4)).join("")
    box.add(makeText(env, [dim(header, palette.faint)], { wrapMode: "none" }))
  }
  rows.forEach((row, r) => {
    const chunks: TextChunk[] = [dim((yLabels[r] || `#${r + 1}`).slice(0, yPad).padEnd(yPad) + " ", palette.muted)]
    row.forEach((v) => {
      const ratio = clamp((v - min) / span, 0, 1)
      const shade = shades[Math.min(shades.length - 1, Math.floor(ratio * shades.length))]
      chunks.push(chunk(`${shade}${shade}  `, { fg: ratio > 0.5 ? accent : palette.muted }))
    })
    box.add(makeText(env, chunks, { wrapMode: "none" }))
  })
  box.add(makeText(env, [dim(`░ ${fmtNum(min)}  ▒  ▓  █ ${fmtNum(max)}${sf(d, "unit")}`, palette.faint)]))
  return box
}

export function sankeyBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Flow"
  const unit = sf(d, "unit")
  const links = arr(d.links).map((raw) => {
    const r = rec(raw)
    return { source: sf(r, "source"), target: sf(r, "target"), value: num(r.value) ?? 0 }
  })
  const maxVal = Math.max(1e-9, ...links.map((l) => l.value))
  const box = makeCardBox(env, { title })
  links.forEach((l, i) => {
    box.add(
      makeText(env, [
        bold(l.source, palette.text),
        chunk(` ${barString(l.value / maxVal, 10)}▶ `, { fg: seriesColor(palette, i) }),
        bold(l.target, palette.text),
        dim(`  ${fmtNum(l.value)}${unit ? ` ${unit}` : ""}`, palette.muted),
      ]),
    )
  })
  return box
}

export function ganttBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Schedule"
  const tasks = arr(d.tasks).map((raw) => {
    const r = rec(raw)
    const startMs = Date.parse(sf(r, "start"))
    const endMs = Date.parse(sf(r, "end"))
    return {
      label: sf(r, "label") || "Task",
      group: sf(r, "group"),
      start: Number.isFinite(startMs) ? startMs : num(r.start) ?? 0,
      end: Number.isFinite(endMs) ? endMs : num(r.end) ?? 1,
      status: sf(r, "status"),
    }
  })
  const minT = tasks.length ? Math.min(...tasks.map((t) => t.start)) : 0
  const maxT = tasks.length ? Math.max(...tasks.map((t) => t.end)) : 1
  const span = Math.max(1e-9, maxT - minT)
  const trackW = 28
  const labelW = Math.min(18, Math.max(6, ...tasks.map((t) => t.label.length)))

  const box = makeCardBox(env, { title })
  let lastGroup = ""
  for (const t of tasks) {
    if (t.group && t.group !== lastGroup) {
      lastGroup = t.group
      box.add(makeText(env, [bold(t.group, palette.accent)]))
    }
    const sIdx = clamp(Math.floor(((t.start - minT) / span) * trackW), 0, trackW - 1)
    const eIdx = clamp(Math.ceil(((t.end - minT) / span) * trackW), sIdx + 1, trackW)
    const lc = levelColors(palette, normalizeLevel(t.status || "info"))
    const track = "·".repeat(sIdx) + "█".repeat(Math.max(1, eIdx - sIdx)) + "·".repeat(Math.max(0, trackW - eIdx))
    box.add(
      makeText(
        env,
        [dim(t.label.slice(0, labelW).padEnd(labelW) + " ", palette.muted), chunk(track, { fg: lc.fg })],
        { wrapMode: "none" },
      ),
    )
  }
  return box
}

// ── Structured Blocks (Comparison, Kanban, Countdown, Command) ─────

function comparisonCellText(v: unknown): string {
  if (v === true) return "✓"
  if (v === false) return "✗"
  if (v === null || v === undefined || v === "") return "—"
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

export function comparisonBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Comparison"
  const recommended = sf(d, "recommended").trim().toLowerCase()
  const callbackId = sf(d, "callback_id")
  const options = arr(d.options)
    .map((raw) => {
      if (typeof raw === "string" || typeof raw === "number") return { name: String(raw), badge: "", summary: "" }
      const r = rec(raw)
      return { name: sfOr(r, "name", "label", "title"), badge: sf(r, "badge"), summary: sfOr(r, "summary", "description") }
    })
    .filter((o) => o.name)
  const criteria = arr(d.criteria).map((raw) => {
    const r = rec(raw)
    const better = sf(r, "better").toLowerCase()
    return {
      label: sfOr(r, "label", "name", "title"),
      values: arr(r.values),
      better: better === "higher" || better === "lower" ? better : "",
    }
  })

  const diffKey = `${env.key}:${path}:diffOnly`
  const aKey = answerKey(env, path)
  const box = makeCardBox(env, { title, gap: 1 })

  const draw = (): void => {
    clearChildren(box)
    const diffOnly = env.state.get(diffKey) === true
    const chosen = env.answers.get(aKey) ?? ""

    const differs = (c: { values: unknown[] }) => new Set(options.map((_, i) => comparisonCellText(c.values[i]))).size > 1
    const diffCount = criteria.filter(differs).length
    if (criteria.length > 1 && diffCount < criteria.length) {
      const topBar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
      topBar.add(
        makeActionChip(
          env,
          diffOnly ? "Differences only ●" : "Differences only",
          () => {
            env.state.set(diffKey, !diffOnly)
            draw()
            box.requestRender()
          },
          { active: diffOnly },
        ),
      )
      box.add(topBar)
    }

    const listed = criteria.filter((c) => !diffOnly || differs(c))
    const header: TextTableCellContent[] = [
      [bold("Criterion", palette.muted)],
      ...options.map((o) => {
        const isRec = recommended !== "" && o.name.trim().toLowerCase() === recommended
        const parts: TextChunk[] = [bold(isRec ? `★ ${o.name}` : o.name, isRec ? palette.success : palette.text)]
        if (o.badge) parts.push(dim(` (${o.badge})`, palette.muted))
        if (o.summary) parts.push(dim(`\n${o.summary}`, palette.faint))
        return parts
      }),
    ]
    const rows: TextTableCellContent[][] = [header]
    for (const c of listed) {
      const best = new Set<number>()
      if (c.better) {
        const nums = options.map((_, i) => num(c.values[i]))
        const known = nums.filter((v): v is number => v !== undefined)
        if (known.length > 1 && new Set(known).size > 1) {
          const top = c.better === "higher" ? Math.max(...known) : Math.min(...known)
          nums.forEach((v, i) => {
            if (v === top) best.add(i)
          })
        }
      }
      const arrow = c.better === "higher" ? " ↑" : c.better === "lower" ? " ↓" : ""
      rows.push([
        [bold(c.label, palette.text), ...(arrow ? [dim(arrow, palette.faint)] : [])],
        ...options.map((_, i) => {
          const v = c.values[i]
          const isBest = best.has(i)
          const txt = comparisonCellText(v) + (isBest ? " ✓" : "")
          const fg = v === true || isBest ? palette.success : v === false ? palette.error : palette.text
          return [isBest ? bold(txt, fg) : chunk(txt, { fg })]
        }),
      ])
    }

    box.add(
      new TextTableRenderable(env.ctx.renderer, {
        content: rows,
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        cellPaddingX: 1,
        wrapMode: "word",
        columnWidthMode: "full",
      }),
    )

    if (callbackId && options.length > 0) {
      const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
      for (const o of options) {
        const isChosen = chosen === o.name
        const isRec = recommended !== "" && o.name.trim().toLowerCase() === recommended
        actions.add(
          makeButton(
            env,
            isChosen ? `✓ ${o.name}` : `Choose ${o.name}`,
            isChosen || isRec ? "primary" : "neutral",
            () => {
              void env.answers.claim(aKey, o.name).then((ok) => {
                draw()
                box.requestRender()
                if (ok) env.sendReply(`Chose: ${o.name}`)
              })
            },
            Boolean(chosen) && !isChosen,
          ),
        )
      }
      if (chosen) {
        actions.add(
          makeButton(env, "Reopen", "ghost", () => {
            env.answers.set(aKey, undefined)
            draw()
            box.requestRender()
          }),
        )
      }
      box.add(actions)
    }
  }

  draw()
  bindAnswers(env, box, draw)
  return box
}

interface KCard {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly tags: string[]
}

interface KColumn {
  readonly title: string
  readonly cards: KCard[]
}

function readKanban(d: Rec): KColumn[] {
  return arr(d.columns).map((raw, ci) => {
    const c = rec(raw)
    return {
      title: sfOr(c, "title", "name", "label") || `Column ${ci + 1}`,
      cards: arr(c.cards !== undefined ? c.cards : c.items)
        .map((k, ki) => {
          const r = rec(k)
          return {
            id: `${ci}.${ki}`,
            title: typeof k === "string" ? k : sfOr(r, "title", "label", "name", "text"),
            description: sf(r, "description"),
            tags: arr(r.tags).map(str).filter(Boolean),
          }
        })
        .filter((k) => k.title),
    }
  })
}

function kanbanLayout(cols: readonly KColumn[]): string {
  return cols.map((c) => c.cards.map((k) => k.id).join(",")).join(";")
}

function arrangeKanban(cols: KColumn[], layout: string): KColumn[] {
  const places = layout.split(";").map((ids) => ids.split(",").filter(Boolean))
  const cards = new Map(cols.flatMap((c) => c.cards).map((k) => [k.id, k]))
  const placed = places.reduce((n, ids) => n + ids.filter((id) => cards.has(id)).length, 0)
  if (places.length !== cols.length || placed !== cards.size) return cols
  return cols.map((c, i) => ({
    title: c.title,
    cards: (places[i] ?? []).map((id) => cards.get(id)).filter((k): k is KCard => k !== undefined),
  }))
}

export function kanbanBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Board"
  const callbackId = sf(d, "callback_id")
  const stateKey = `${env.key}:${path}:cols`
  const aKey = answerKey(env, path)

  const initialCols = (): KColumn[] => {
    const base = readKanban(d)
    const saved = env.answers.get(aKey)
    return saved ? arrangeKanban(base, saved) : base
  }
  if (!env.state.has(stateKey)) env.state.set(stateKey, initialCols())

  const outer = makeCardBox(env, { title, gap: 1 })
  const draw = (): void => {
    clearChildren(outer)
    const saved = env.answers.get(aKey)
    const cols = saved ? arrangeKanban(readKanban(d), saved) : (env.state.get(stateKey) as KColumn[])
    const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1, width: "100%" })

    const moveCard = (cardId: string, fromCol: number, toCol: number): void => {
      const moved = cols[fromCol]?.cards.find((c) => c.id === cardId)
      if (!moved || !cols[toCol] || fromCol === toCol) return
      const next = cols.map((c, i) => ({
        title: c.title,
        cards: i === fromCol ? c.cards.filter((x) => x.id !== cardId) : i === toCol ? [...c.cards, moved] : c.cards,
      }))
      env.state.set(stateKey, next)
      if (callbackId) {
        env.answers.set(aKey, kanbanLayout(next))
        env.sendReply(`Moved "${moved.title}" from ${cols[fromCol].title} to ${cols[toCol].title}`)
      }
      draw()
      outer.requestRender()
    }

    cols.forEach((col, ci) => {
      const colBox = new BoxRenderable(env.ctx.renderer, {
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        title: ` ${col.title} (${col.cards.length}) `,
        titleColor: palette.accent,
        paddingX: 1,
        gap: 1,
        flexDirection: "column",
        flexGrow: 1,
        minWidth: 22,
      })
      for (const card of col.cards) {
        const cardBox = new BoxRenderable(env.ctx.renderer, {
          border: ["left"],
          borderColor: palette.accent,
          backgroundColor: palette.raised,
          paddingX: 1,
          flexDirection: "column",
        })
        cardBox.add(makeText(env, [bold(card.title, palette.text)]))
        if (card.description) cardBox.add(makeRichText(env, card.description, palette.muted))
        if (card.tags.length > 0) {
          cardBox.add(makeText(env, [dim(card.tags.map((t) => `#${t}`).join(" "), palette.info)]))
        }
        if (cols.length > 1) {
          const moveRow = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
          if (ci > 0) moveRow.add(makeActionChip(env, `◀ ${cols[ci - 1].title}`, () => moveCard(card.id, ci, ci - 1)))
          if (ci < cols.length - 1) moveRow.add(makeActionChip(env, `${cols[ci + 1].title} ▶`, () => moveCard(card.id, ci, ci + 1)))
          cardBox.add(moveRow)
        }
        colBox.add(cardBox)
      }
      row.add(colBox)
    })
    outer.add(row)
  }

  draw()
  bindAnswers(env, outer, draw)
  return outer
}

export function countdownBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const label = sfOr(d, "label", "title") || "Countdown"
  const targetStr = sf(d, "target")
  const targetMs = Date.parse(targetStr)
  const seconds = num(d.seconds)
  const doneText = sf(d, "done_text") || "Done"
  const desc = sf(d, "description")

  const startKey = `${env.key}:${path}:start`
  if (!env.state.has(startKey)) env.state.set(startKey, Date.now())
  const startedAt = Number(env.state.get(startKey) ?? Date.now())

  const box = makeCardBox(env, { border: true, paddingX: 1 })
  let destroyed = false
  let timer: ReturnType<typeof setInterval> | null = null

  const computeRemainingSec = (): number => {
    if (Number.isFinite(targetMs)) return Math.floor((targetMs - Date.now()) / 1000)
    if (seconds !== undefined) return Math.floor(seconds - (Date.now() - startedAt) / 1000)
    return 0
  }

  const draw = (): void => {
    if (destroyed) return
    clearChildren(box)
    const remSec = computeRemainingSec()
    const done = remSec <= 0
    const text = formatCountdown("", remSec, Date.now(), doneText)
    const chunks: TextChunk[] = [
      chunk(done ? "✓ " : "⏱ ", { fg: done ? palette.success : palette.info }),
      bold(label, palette.text),
      dim(" · ", palette.faint),
      bold(text, done ? palette.success : palette.accent),
    ]
    if (Number.isFinite(targetMs)) {
      chunks.push(dim(` (${new Date(targetMs).toISOString().replace("T", " ").slice(0, 16)} UTC)`, palette.faint))
    }
    box.add(makeText(env, chunks))
    if (desc) box.add(makeRichText(env, desc, palette.muted))
    if (done && timer) {
      clearInterval(timer)
      timer = null
    }
  }

  draw()
  if (computeRemainingSec() > 0) {
    timer = setInterval(() => {
      if (destroyed) return
      draw()
      box.requestRender()
    }, 1000)
  }
  box.once(RenderableEvents.DESTROYED, () => {
    destroyed = true
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  })
  return box
}

export function commandBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const cmd = sf(d, "command")
  const label = sf(d, "label") || "Command"
  const desc = sf(d, "description")
  const runLabel = sf(d, "run_label") || "▶ Run"
  const callbackId = sf(d, "callback_id")
  const aKey = answerKey(env, path)

  const box = makeCardBox(env, { title: label, backgroundColor: palette.raised, gap: 0 })
  const draw = (): void => {
    clearChildren(box)
    const ran = Boolean(env.answers.get(aKey))
    box.add(makeText(env, [chunk("$ ", { fg: palette.success }), bold(cmd, palette.text)]))
    if (desc) box.add(makeRichText(env, desc, palette.muted))
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, marginTop: 1 })
    if (callbackId) {
      actions.add(
        makeButton(
          env,
          ran ? `✓ ${runLabel}` : runLabel,
          "primary",
          () => {
            void env.answers.claim(aKey, cmd).then((ok) => {
              draw()
              box.requestRender()
              if (ok) env.sendReply(cmd)
            })
          },
          ran,
        ),
      )
      if (ran) {
        actions.add(
          makeButton(env, "Run again", "ghost", () => {
            env.answers.set(aKey, undefined)
            draw()
            box.requestRender()
          }),
        )
      }
    }
    actions.add(makeButton(env, "Copy", "ghost", () => env.copyText(cmd, "command")))
    box.add(actions)
  }
  draw()
  bindAnswers(env, box, draw)
  return box
}

// ── Interactive Input Widgets (Native OpenTUI Controls + Synced Answers) ──

export function buttonBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const label = sf(d, "label") || "Action"
  const variant = sf(d, "variant") || "neutral"
  const aKey = answerKey(env, path)
  const container = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })

  const draw = (): void => {
    clearChildren(container)
    const done = Boolean(env.answers.get(aKey))
    container.add(
      makeButton(
        env,
        done ? `✓ ${label}` : label,
        variant,
        () => {
          void env.answers.claim(aKey, label).then((ok) => {
            draw()
            container.requestRender()
            if (ok) env.sendReply(label, d.payload)
          })
        },
        done,
      ),
    )
    if (done) {
      container.add(
        makeButton(env, "Reopen", "ghost", () => {
          env.answers.set(aKey, undefined)
          draw()
          container.requestRender()
        }),
      )
    }
  }
  draw()
  bindAnswers(env, container, draw)
  return container
}

export function toggleBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const label = sf(d, "label") || "Toggle"
  const desc = sf(d, "description")
  const callbackId = sf(d, "callback_id")
  const stateKey = `${env.key}:${path}:checked`
  const aKey = answerKey(env, path)
  if (!env.state.has(stateKey)) {
    const saved = env.answers.get(aKey)
    env.state.set(stateKey, saved ? saved === "true" : Boolean(d.checked ?? d.value ?? false))
  }

  const container = new BoxRenderable(env.ctx.renderer, {
    border: true,
    borderStyle: "rounded",
    borderColor: palette.border,
    focusedBorderColor: palette.accent,
    paddingX: 1,
    flexDirection: "column",
    focusable: true,
  })

  const flip = (): void => {
    const saved = env.answers.get(aKey)
    const on = saved !== undefined ? saved === "true" : env.state.get(stateKey) === true
    const next = !on
    env.state.set(stateKey, next)
    if (callbackId) {
      env.answers.set(aKey, String(next))
      env.sendReply(`${label}: ${next ? "ON" : "OFF"}`, { checked: next })
    }
    draw()
    container.requestRender()
  }

  container.onKeyDown = (key) => {
    if (isActivateKey(key)) {
      key.preventDefault()
      key.stopPropagation()
      flip()
    }
  }
  container.onMouseOver = () => {
    container.borderColor = palette.accent
    container.requestRender()
  }
  container.onMouseOut = () => {
    container.borderColor = palette.border
    container.requestRender()
  }

  const draw = (): void => {
    clearChildren(container)
    const saved = env.answers.get(aKey)
    const on = saved !== undefined ? saved === "true" : env.state.get(stateKey) === true
    const row = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      gap: 1,
      onMouseUp: (ev) => {
        ev.stopPropagation()
        flip()
      },
    })
    row.add(
      makeText(env, [
        bold(on ? "[● ON ]" : "[○ OFF]", on ? palette.success : palette.muted),
        chunk(` ${label}`, { fg: palette.text }),
      ]),
    )
    container.add(row)
    if (desc) container.add(makeRichText(env, desc, palette.muted))
  }
  draw()
  bindAnswers(env, container, draw)
  return container
}

export function tagGroupBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const callbackId = sf(d, "callback_id")
  const tags = arr(d.tags).map((raw) => {
    const r = typeof raw === "string" ? { label: raw } : rec(raw)
    return { label: sf(r, "label") || str(raw), selected: Boolean(r.selected), variant: sf(r, "variant") }
  })
  const stateKey = `${env.key}:${path}:tags`
  const aKey = answerKey(env, path)
  if (!env.state.has(stateKey)) {
    const saved = env.answers.get(aKey)
    if (saved) {
      try {
        const parsed = JSON.parse(saved)
        if (Array.isArray(parsed)) env.state.set(stateKey, new Set(parsed.map(str)))
      } catch {
        // ignore
      }
    }
    if (!env.state.has(stateKey)) {
      env.state.set(stateKey, new Set(tags.filter((t) => t.selected).map((t) => t.label)))
    }
  }

  const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
  const draw = (): void => {
    clearChildren(row)
    const selected = env.state.get(stateKey) as Set<string>
    for (const t of tags) {
      const isOn = selected.has(t.label)
      const lc = t.variant ? levelColors(palette, normalizeLevel(t.variant)) : { fg: palette.accent, bg: palette.infoBg }
      const toggle = (): void => {
        if (selected.has(t.label)) selected.delete(t.label)
        else selected.add(t.label)
        if (callbackId) {
          const list = [...selected]
          env.answers.set(aKey, JSON.stringify(list))
          env.sendReply(t.label, { all_selected: list })
        }
        draw()
        row.requestRender()
      }
      const pill = new BoxRenderable(env.ctx.renderer, {
        border: true,
        borderStyle: "rounded",
        borderColor: isOn ? lc.fg : palette.border,
        focusedBorderColor: palette.accent,
        backgroundColor: isOn ? lc.bg : palette.raised,
        paddingX: 1,
        focusable: true,
        onMouseUp: (ev) => {
          ev.stopPropagation()
          toggle()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            toggle()
          }
        },
      })
      pill.add(makeText(env, [chunk(isOn ? `✓ ${t.label}` : t.label, { fg: isOn ? lc.fg : palette.muted })], { wrapMode: "none" }))
      row.add(pill)
    }
  }
  draw()
  bindAnswers(env, row, draw)
  return row
}

export function checklistBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Checklist"
  const callbackId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Submit"
  const items = arr(d.items).map((raw) => {
    const r = typeof raw === "string" ? { label: raw } : rec(raw)
    return { label: sfOr(r, "label", "text"), checked: Boolean(r.checked), desc: sf(r, "description") }
  })
  const stateKey = `${env.key}:${path}:checks`
  const aKey = answerKey(env, path)
  if (!env.state.has(stateKey)) env.state.set(stateKey, items.map((it) => it.checked))

  const box = makeCardBox(env, { title, gap: 0 })
  const draw = (): void => {
    clearChildren(box)
    const checks = env.state.get(stateKey) as boolean[]
    const submitted = env.answers.get(aKey)
    items.forEach((it, idx) => {
      const checked = Boolean(checks[idx])
      const toggleItem = (): void => {
        checks[idx] = !checked
        draw()
        box.requestRender()
      }
      const row = new BoxRenderable(env.ctx.renderer, {
        flexDirection: "column",
        focusable: true,
        onMouseUp: (ev) => {
          ev.stopPropagation()
          toggleItem()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            toggleItem()
          }
        },
      })
      row.add(
        makeText(env, [
          bold(checked ? "☑ " : "☐ ", checked ? palette.success : palette.muted),
          chunk(it.label, { fg: palette.text }),
        ]),
      )
      if (it.desc) row.add(makeRichText(env, `  ${it.desc}`, palette.muted))
      box.add(row)
    })
    if (callbackId) {
      const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, marginTop: 1 })
      actions.add(
        makeButton(
          env,
          submitted ? `✓ ${submitLabel}` : submitLabel,
          "primary",
          () => {
            const picked = items.filter((_, i) => checks[i]).map((it) => it.label)
            void env.answers.claim(aKey, JSON.stringify(picked)).then((ok) => {
              draw()
              box.requestRender()
              if (ok) env.sendReply(title, { all_selected: picked })
            })
          },
          Boolean(submitted),
        ),
      )
      if (submitted) {
        actions.add(
          makeButton(env, "Reopen", "ghost", () => {
            env.answers.set(aKey, undefined)
            draw()
            box.requestRender()
          }),
        )
      }
      box.add(actions)
    }
  }
  draw()
  bindAnswers(env, box, draw)
  return box
}

export function ratingBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const label = sf(d, "label") || "Rating"
  const style = sf(d, "style").toLowerCase() || "stars"
  const max = clamp(Math.floor(num(d.max) ?? 5), 2, 10)
  const callbackId = sf(d, "callback_id")
  const stateKey = `${env.key}:${path}:rating`
  const aKey = answerKey(env, path)
  if (!env.state.has(stateKey)) env.state.set(stateKey, num(d.value) ?? 0)

  const box = makeCardBox(env, { title: label })
  const draw = (): void => {
    clearChildren(box)
    const saved = env.answers.get(aKey)
    const current = saved !== undefined ? Number(saved) || 0 : Number(env.state.get(stateKey) ?? 0)
    const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, alignItems: "center" })
    if (style === "thumbs") {
      for (const [val, txt] of [
        [1, "👍 Yes"],
        [-1, "👎 No"],
      ] as const) {
        row.add(
          makeButton(env, txt, current === val ? "primary" : "neutral", () => {
            env.state.set(stateKey, val)
            if (callbackId) {
              void env.answers.claim(aKey, String(val)).then((ok) => {
                draw()
                box.requestRender()
                if (ok) env.sendReply(label, val === 1 ? "Thumbs up" : "Thumbs down")
              })
            } else {
              draw()
              box.requestRender()
            }
          }),
        )
      }
    } else {
      for (let i = 1; i <= max; i++) {
        const filled = i <= current
        const pick = (): void => {
          env.state.set(stateKey, i)
          if (callbackId) {
            void env.answers.claim(aKey, String(i)).then((ok) => {
              draw()
              box.requestRender()
              if (ok) env.sendReply(label, `${i}/${max}`)
            })
          } else {
            draw()
            box.requestRender()
          }
        }
        const star = new BoxRenderable(env.ctx.renderer, {
          focusable: true,
          onMouseUp: (ev) => {
            ev.stopPropagation()
            pick()
          },
          onKeyDown: (key) => {
            if (isActivateKey(key)) {
              key.preventDefault()
              key.stopPropagation()
              pick()
            }
          },
        })
        star.add(makeText(env, [bold(filled ? "★" : "☆", filled ? palette.warning : palette.faint)], { wrapMode: "none" }))
        row.add(star)
      }
      if (current > 0) row.add(makeText(env, [dim(` ${current}/${max}`, palette.muted)], { wrapMode: "none" }))
    }
    if (saved) {
      row.add(
        makeButton(env, "Reopen", "ghost", () => {
          env.answers.set(aKey, undefined)
          draw()
          box.requestRender()
        }),
      )
    }
    box.add(row)
  }
  draw()
  bindAnswers(env, box, draw)
  return box
}

/** Quantizes a continuous slider value onto step increments. */
function snapStep(value: number, min: number, max: number, step: number): number {
  const snapped = min + Math.round((value - min) / step) * step
  return clamp(Number(snapped.toFixed(6)), min, max)
}

export function sliderBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const label = sf(d, "label") || "Value"
  const min = num(d.min) ?? 0
  const max = num(d.max) ?? 100
  const step = Math.max(1e-6, num(d.step) ?? 1)
  const unit = sf(d, "unit")
  const callbackId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Apply"
  const stateKey = `${env.key}:${path}:slider`
  const aKey = answerKey(env, path)
  if (!env.state.has(stateKey)) env.state.set(stateKey, clamp(num(d.value) ?? min, min, max))

  const box = makeCardBox(env, { title: label, gap: 0 })
  const valueText = makeText(env, [bold(`${fmtNum(Number(env.state.get(stateKey) ?? min))}${unit}`, palette.accent)], { wrapMode: "none" })

  const slider = new SliderRenderable(env.ctx.renderer, {
    orientation: "horizontal",
    min,
    max: Math.max(min + step, max),
    value: Number(env.state.get(stateKey) ?? min),
    width: 24,
    height: 1,
    backgroundColor: palette.raisedHigh,
    foregroundColor: palette.accent,
    onChange: (raw) => {
      const next = snapStep(raw, min, max, step)
      env.state.set(stateKey, next)
      valueText.content = styled([bold(`${fmtNum(next)}${unit}`, palette.accent)])
      valueText.requestRender()
    },
  })

  const setVal = (next: number): void => {
    const snapped = snapStep(next, min, max, step)
    env.state.set(stateKey, snapped)
    slider.value = snapped
    valueText.content = styled([bold(`${fmtNum(snapped)}${unit}`, palette.accent)])
    box.requestRender()
  }

  const controls = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, alignItems: "center", flexWrap: "wrap" })
  controls.add(makeButton(env, "-", "neutral", () => setVal(Number(env.state.get(stateKey) ?? min) - step)))
  controls.add(slider)
  controls.add(makeButton(env, "+", "neutral", () => setVal(Number(env.state.get(stateKey) ?? min) + step)))
  controls.add(valueText)
  box.add(controls)

  const marks = arr(d.marks)
  if (marks.length > 0) {
    const mRow = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, flexWrap: "wrap" })
    for (const m of marks) {
      const mv = typeof m === "object" && m ? num(rec(m).value) : num(m)
      const ml = typeof m === "object" && m ? sfOr(rec(m), "label", "value") : str(m)
      if (mv !== undefined) {
        mRow.add(makeButton(env, ml || String(mv), "ghost", () => setVal(mv)))
      }
    }
    box.add(mRow)
  }

  const footer = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, marginTop: 1 })
  const drawFooter = (): void => {
    clearChildren(footer)
    const saved = env.answers.get(aKey)
    if (callbackId) {
      footer.add(
        makeButton(
          env,
          saved ? `✓ Applied (${saved})` : submitLabel,
          "primary",
          () => {
            const out = `${fmtNum(Number(env.state.get(stateKey) ?? min))}${unit}`
            void env.answers.claim(aKey, out).then((ok) => {
              drawFooter()
              footer.requestRender()
              if (ok) env.sendReply(label, out)
            })
          },
          Boolean(saved),
        ),
      )
      if (saved) {
        footer.add(
          makeButton(env, "Reopen", "ghost", () => {
            env.answers.set(aKey, undefined)
            drawFooter()
            footer.requestRender()
          }),
        )
      }
    }
  }
  drawFooter()
  if (callbackId) box.add(footer)
  bindAnswers(env, box, drawFooter)
  return box
}

// ── Live Inline Interactive Forms, Wizards & Datetime Pickers ──────

async function promptSingleFieldDialog(env: TuiRenderEnv, title: string, field: InputField, current?: FieldValue): Promise<FieldValue | undefined> {
  const def = current !== undefined ? current : initialFieldValue(field)
  while (true) {
    let val: FieldValue | undefined
    if (field.type === "checkbox") {
      val = await env.ctx.ui.dialog.confirm({
        title: `${title} — ${field.label}`,
        message: field.description || field.placeholder || field.label,
        label: { confirm: "Yes", cancel: "No" },
      })
    } else if (field.type === "select" || field.type === "radio") {
      val = await env.ctx.ui.dialog.select({
        title: `${title} — ${field.label}`,
        placeholder: field.description || undefined,
        options: field.options.map((o) => ({ title: o.label, value: o.value })),
        current: typeof def === "string" && def ? def : undefined,
      })
    } else {
      val = await env.ctx.ui.dialog.prompt({
        title: `${title} — ${field.label}`,
        description: field.description || undefined,
        placeholder: field.placeholder || undefined,
        value: typeof def === "string" ? def : undefined,
      })
    }
    if (val === undefined) return undefined
    const err = validateField(field, val)
    if (!err) return val
    env.ctx.ui.toast.show({ title: field.label, message: err, variant: "warning" })
  }
}

function buildInlineFieldControl(
  env: TuiRenderEnv,
  field: InputField,
  values: Map<string, FieldValue>,
  errors: Map<string, string>,
  onErrorRefresh: () => void,
): BoxRenderable {
  const { palette } = env
  const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  const reqMark = field.required ? " *" : ""
  const headerChunks: TextChunk[] = [bold(`${field.label}${reqMark}`, palette.text)]
  if (field.description) headerChunks.push(dim(` — ${field.description}`, palette.muted))
  row.add(makeText(env, headerChunks))

  const cur = values.get(field.key) ?? initialFieldValue(field)
  values.set(field.key, cur)

  const errText = makeText(env, [chunk(errors.get(field.key) ?? "", { fg: palette.error })])
  const updateErr = (): void => {
    const msg = errors.get(field.key) ?? ""
    errText.content = msg ? styled([chunk(`⚠ ${msg}`, { fg: palette.error })]) : ""
    errText.requestRender()
  }

  if (field.type === "checkbox") {
    const toggleWrap = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
    const drawCheck = (): void => {
      clearChildren(toggleWrap)
      const on = values.get(field.key) === true
      toggleWrap.add(
        makeButton(env, on ? "☑ Yes" : "☐ No", on ? "primary" : "neutral", () => {
          values.set(field.key, !on)
          errors.delete(field.key)
          drawCheck()
          updateErr()
          toggleWrap.requestRender()
        }),
      )
    }
    drawCheck()
    row.add(toggleWrap)
  } else if (field.type === "select" || field.type === "radio") {
    const pills = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    const drawPills = (): void => {
      clearChildren(pills)
      const selected = String(values.get(field.key) ?? "")
      for (const opt of field.options) {
        const active = selected === opt.value
        pills.add(
          makeButton(env, active ? `● ${opt.label}` : `○ ${opt.label}`, active ? "primary" : "neutral", () => {
            values.set(field.key, opt.value)
            errors.delete(field.key)
            drawPills()
            updateErr()
            pills.requestRender()
          }),
        )
      }
    }
    drawPills()
    row.add(pills)
  } else if (field.type === "range") {
    const min = num(field.min) ?? 0
    const max = num(field.max) ?? 100
    const step = Math.max(1e-6, num(field.step) ?? 1)
    const initVal = clamp(num(cur) ?? min, min, max)
    const valText = makeText(env, [bold(`${fmtNum(initVal)}${field.unit ? ` ${field.unit}` : ""}`, palette.accent)], { wrapMode: "none" })
    const slider = new SliderRenderable(env.ctx.renderer, {
      orientation: "horizontal",
      min,
      max: Math.max(min + step, max),
      value: initVal,
      width: 22,
      height: 1,
      backgroundColor: palette.raisedHigh,
      foregroundColor: palette.accent,
      onChange: (raw) => {
        const next = snapStep(raw, min, max, step)
        values.set(field.key, String(next))
        errors.delete(field.key)
        valText.content = styled([bold(`${fmtNum(next)}${field.unit ? ` ${field.unit}` : ""}`, palette.accent)])
        valText.requestRender()
        updateErr()
      },
    })
    const setN = (n: number): void => {
      const next = snapStep(n, min, max, step)
      values.set(field.key, String(next))
      slider.value = next
      valText.content = styled([bold(`${fmtNum(next)}${field.unit ? ` ${field.unit}` : ""}`, palette.accent)])
      valText.requestRender()
    }
    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, alignItems: "center" })
    bar.add(makeButton(env, "-", "neutral", () => setN((num(values.get(field.key)) ?? min) - step)))
    bar.add(slider)
    bar.add(makeButton(env, "+", "neutral", () => setN((num(values.get(field.key)) ?? min) + step)))
    bar.add(valText)
    row.add(bar)
  } else if (field.type === "textarea") {
    const ta = new TextareaRenderable(env.ctx.renderer, {
      initialValue: String(cur ?? ""),
      placeholder: field.placeholder || `Enter ${field.label.toLowerCase()}…`,
      backgroundColor: palette.bg,
      focusedBackgroundColor: palette.raised,
      textColor: palette.text,
      focusedTextColor: palette.text,
      placeholderColor: palette.faint,
      height: 3,
      width: "100%",
      onContentChange: () => {
        values.set(field.key, ta.plainText)
        errors.delete(field.key)
        updateErr()
      },
    })
    const taBox = new BoxRenderable(env.ctx.renderer, {
      border: true,
      borderStyle: "rounded",
      borderColor: palette.border,
      focusedBorderColor: palette.accent,
      paddingX: 1,
      width: "100%",
      onMouseDown: (ev) => {
        ev.stopPropagation()
        ta.focus()
      },
    })
    taBox.add(ta)
    row.add(taBox)
  } else {
    const hint =
      field.placeholder ||
      (field.type === "date" ? "YYYY-MM-DD" : field.type === "time" ? "HH:MM" : field.type === "datetime" ? "YYYY-MM-DD HH:MM" : `Enter ${field.label.toLowerCase()}…`)
    const { box: inBox } = makeInlineInput(env, {
      value: String(cur ?? ""),
      placeholder: hint,
      onChange: (v) => {
        values.set(field.key, v)
        errors.delete(field.key)
        updateErr()
      },
      onSubmit: () => onErrorRefresh(),
    })
    row.add(inBox)
  }

  updateErr()
  row.add(errText)
  return row
}

export function formOrWizardBlock(env: TuiRenderEnv, d: Rec, kind: "form" | "wizard" | "datetime", path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || sf(d, "label") || (kind === "wizard" ? "Wizard" : kind === "datetime" ? "Date / Time" : "Form")
  const submitLabel = sf(d, "submit_label") || "Submit"
  const aKey = answerKey(env, path)

  interface StepDef {
    readonly title: string
    readonly description: string
    readonly fields: readonly InputField[]
  }

  let steps: StepDef[]
  if (kind === "wizard") {
    steps = arr(d.steps).map((raw, si) => {
      const s = rec(raw)
      return {
        title: sfOr(s, "title", "label") || `Step ${si + 1}`,
        description: sf(s, "description"),
        fields: parseFields(s.fields, `s${si}:`),
      }
    })
  } else if (kind === "datetime") {
    const mode = sf(d, "mode").toLowerCase() || "date"
    const fields =
      mode === "range"
        ? parseFields([
            { name: "start", label: "Start", type: "date", required: true, min: d.min, max: d.max, default: d.value },
            { name: "end", label: "End", type: "date", required: true, min: d.min, max: d.max, default: d.end_value },
          ])
        : parseFields([
            { name: "value", label: sf(d, "label") || "Date", type: mode === "time" || mode === "datetime" ? mode : "date", required: true, min: d.min, max: d.max, default: d.value },
          ])
    steps = [{ title: "", description: "", fields }]
  } else {
    steps = [{ title: "", description: "", fields: parseFields(d.fields) }]
  }
  if (steps.length === 0) steps = [{ title: "", description: "", fields: [] }]
  const allFields = steps.flatMap((s) => s.fields)

  const valKey = `${env.key}:${path}:formVals`
  const errKey = `${env.key}:${path}:formErrs`
  const stepKey = `${env.key}:${path}:wizardStep`
  if (!env.state.has(valKey)) {
    const initMap = new Map<string, FieldValue>()
    for (const f of allFields) initMap.set(f.key, initialFieldValue(f))
    env.state.set(valKey, initMap)
  }
  if (!env.state.has(errKey)) env.state.set(errKey, new Map<string, string>())
  if (!env.state.has(stepKey)) env.state.set(stepKey, 0)

  const box = makeCardBox(env, { title, gap: 1 })
  const draw = (): void => {
    clearChildren(box)
    const values = env.state.get(valKey) as Map<string, FieldValue>
    const errors = env.state.get(errKey) as Map<string, string>
    const saved = env.answers.get(aKey)

    if (saved) {
      box.add(makeText(env, [bold("✓ Submitted", palette.success)]))
      box.add(makeText(env, [dim(saved, palette.muted)]))
      const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
      row.add(
        makeButton(env, "Edit / Reopen", "ghost", () => {
          env.answers.set(aKey, undefined)
          draw()
          box.requestRender()
        }),
      )
      box.add(row)
      return
    }

    const curStepIdx = clamp(Number(env.state.get(stepKey) ?? 0), 0, steps.length - 1)
    const step = steps[curStepIdx]
    if (steps.length > 1) {
      box.add(
        makeText(env, [
          bold(`Step ${curStepIdx + 1}/${steps.length}`, palette.accent),
          ...(step.title ? [bold(` · ${step.title}`, palette.text)] : []),
        ]),
      )
      if (step.description) box.add(makeRichText(env, step.description, palette.muted))
    }

    const validateSubset = (subset: readonly InputField[]): boolean => {
      errors.clear()
      let ok = true
      for (const f of subset) {
        const err = validateField(f, values.get(f.key))
        if (err) {
          errors.set(f.key, err)
          ok = false
        }
      }
      return ok
    }

    const submitAll = (): void => {
      if (!validateSubset(allFields)) {
        draw()
        box.requestRender()
        env.ctx.ui.toast.show({ title, message: "Please fix highlighted fields.", variant: "warning" })
        return
      }
      const reply: FormReply = {
        kind: "form",
        title,
        entries: allFields.map((f) => [f.label, replyFieldValue(f, values.get(f.key))] as const),
      }
      const text = callbackMessage(title, reply)
      void env.answers.claim(aKey, text).then((ok) => {
        draw()
        box.requestRender()
        if (ok) env.sendReply(text)
      })
    }

    for (const f of step.fields) {
      box.add(buildInlineFieldControl(env, f, values, errors, () => {}))
    }

    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    if (steps.length > 1 && curStepIdx > 0) {
      actions.add(
        makeButton(env, "◀ Back", "neutral", () => {
          env.state.set(stepKey, curStepIdx - 1)
          draw()
          box.requestRender()
        }),
      )
    }
    if (steps.length > 1 && curStepIdx < steps.length - 1) {
      actions.add(
        makeButton(env, "Next ▶", "primary", () => {
          if (!validateSubset(step.fields)) {
            draw()
            box.requestRender()
            return
          }
          env.state.set(stepKey, curStepIdx + 1)
          draw()
          box.requestRender()
        }),
      )
    } else {
      actions.add(makeButton(env, submitLabel, "primary", submitAll))
    }
    actions.add(
      makeButton(env, "Dialog…", "ghost", () => {
        void (async () => {
          for (const f of allFields) {
            const val = await promptSingleFieldDialog(env, title, f, values.get(f.key))
            if (val === undefined) return
            values.set(f.key, val)
          }
          submitAll()
        })()
      }),
    )
    box.add(actions)
  }

  draw()
  bindAnswers(env, box, draw)
  return box
}

// ── Media & Identity (Clickable File/Web Open + Kitty Graphics) ────

export function linkBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const url = sfOr(d, "url", "href")
  const label = sfOr(d, "label", "text", "title") || url
  const desc = sf(d, "description")
  const web = isWebUrl(url)
  const box = makeCardBox(env, { border: true, backgroundColor: palette.raised, gap: 0 })
  const row = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    gap: 1,
    alignItems: "center",
    focusable: Boolean(url),
    onMouseUp: url
      ? (ev) => {
          ev.stopPropagation()
          env.openTarget(url)
        }
      : undefined,
    onKeyDown: url
      ? (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            env.openTarget(url)
          }
        }
      : undefined,
  })
  row.add(
    makeText(env, [
      chunk(web ? "↗ " : "📄 ", { fg: palette.info }),
      chunk(label, { fg: palette.info, attributes: TextAttributes.UNDERLINE, link: web ? url : undefined }),
      ...(label !== url && url ? [dim(` (${url})`, palette.faint)] : []),
    ]),
  )
  box.add(row)
  if (desc) box.add(makeRichText(env, desc, palette.muted))
  return box
}

export function imageBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const url = sfOr(d, "url", "src")
  const alt = sf(d, "alt")
  const caption = sf(d, "caption")
  const src = resolveImageSource(url)
  const box = makeCardBox(env, { title: alt || "Image", gap: 0 })

  if (src) {
    const img = new ImageRenderable(env.ctx.renderer, {
      source: src,
      width: clamp(Math.floor(num(d.width) ?? 48), 12, 80),
      height: clamp(Math.floor(num(d.height) ?? 16), 6, 32),
      fit: "fit",
      protocol: "auto",
      onError: () => {
        box.add(makeText(env, [dim(`Could not load image: ${url}`, palette.error)]))
        box.requestRender()
      },
    })
    box.add(img)
  } else {
    box.add(makeText(env, [dim(url || "Missing image URL", palette.muted)]))
  }
  if (caption) box.add(makeRichText(env, caption, palette.muted))
  if (url) {
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
    actions.add(makeButton(env, "Open", "ghost", () => env.openTarget(url)))
    actions.add(makeButton(env, "Copy link", "ghost", () => env.copyText(url, "image URL")))
    box.add(actions)
  }
  return box
}

export function mediaCardBlock(env: TuiRenderEnv, d: Rec, kind: "PDF" | "Video" | "Audio"): Renderable {
  const { palette } = env
  const url = sfOr(d, "url", "src")
  const title = sfOr(d, "title", "caption", "label") || kind
  const icon = kind === "PDF" ? "📄" : kind === "Video" ? "🎬" : "🔊"
  const box = makeCardBox(env, { title: `${icon} ${title}`, borderColor: palette.border, gap: 0 })
  box.add(
    makeText(env, [
      chunk(`${kind}: `, { fg: palette.muted }),
      chunk(url || "(no source)", {
        fg: palette.info,
        attributes: url ? TextAttributes.UNDERLINE : 0,
        link: isWebUrl(url) ? url : undefined,
      }),
    ]),
  )
  if (url) {
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, marginTop: 1 })
    actions.add(makeButton(env, "Open", "primary", () => env.openTarget(url)))
    actions.add(makeButton(env, "Copy link", "ghost", () => env.copyText(url, `${kind} link`)))
    box.add(actions)
  }
  return box
}

export function avatarBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const list = arr(d.avatars).map(rec)
  if (list.length > 0) {
    const chunks: TextChunk[] = []
    list.forEach((a, i) => {
      if (i > 0) chunks.push(chunk("  ", {}))
      const name = sfOr(a, "name", "label") || "?"
      const initials =
        sf(a, "initials") ||
        name
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((w) => w[0]?.toUpperCase() ?? "")
          .join("")
      chunks.push(bold(`[${initials || "?"}]`, seriesColor(palette, i)))
      chunks.push(chunk(` ${name}`, { fg: palette.text }))
    })
    return makeText(env, chunks)
  }
  const name = sfOr(d, "name", "label") || "User"
  const role = sfOr(d, "role", "subtitle", "description")
  const initials =
    sf(d, "initials") ||
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("")
  return makeText(env, [
    bold(`[${initials || "?"}]`, palette.accent),
    bold(` ${name}`, palette.text),
    ...(role ? [dim(` · ${role}`, palette.muted)] : []),
  ])
}
