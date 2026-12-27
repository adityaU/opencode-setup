// The widget renderer: payload → native `ui.*` nodes. Every block renders inside its own try/catch,
// so one bad widget shows an error row instead of taking the whole reply down.

import ui from "@opencode/ui"
import { arr, childBlocks, clamp, num, rec, sf, sfOr, str, type Rec, type StreamShape, type UIBlock, type UIPayload } from "./parse"
import {
  type Child, type Env, BODY, CARD, LABEL, MONO, STACK, WEAK, WEAKER, actionButton, avatarColor, card, colorOf, copyButton, errorRow,
  getS, handler, iconNode, inFrame, level, muted, plain, px, rich, setS, stripAnsi, title, titled, WRAP,
} from "./kit"
import { chartBlock, gaugeBlock, ganttBlock, heatmapBlock, sankeyBlock, sparklineBlock, trendBadge } from "./charts"
import {
  buttonBlock, checklistBlock, commandBlock, datetimeBlock, formBlock, ratingBlock, sliderBlock, tagGroupBlock,
  toggleBlock, wizardBlock,
} from "./inputs"
import { comparisonBlock, countdownBlock, jsonBlock, kanbanBlock, logBlock } from "./structured"
import { liveRequest, renderLive } from "./live"
import { diffBlock } from "./diff"
import { previewUrl } from "./files"

const MAX_DEPTH = 12

export function renderPayload(env: Env, payload: UIPayload): UiNode {
  if (!payload.title) return renderBlocks(env, payload.blocks, "", 0)
  const body = inFrame(() => renderBlocks(env, payload.blocks, "", 0))
  return card([
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.icon("cube", { size: 15, color: "icon-weak" }),
      ui.text(plain(payload.title), { size: 14, weight: "semibold", color: "text-strong", grow: 1, shrink: true }, WRAP),
    ]),
    body,
  ], { gap: 12 })
}

/** A block that is still streaming: the widgets that have closed, then a placeholder for the next. */
export function renderStreaming(env: Env, shape: StreamShape): UiNode {
  const kids: Child[] = []
  if (shape.title) kids.push(ui.text(plain(shape.title), { size: 14, weight: "semibold", color: "text-strong" }, WRAP))
  shape.items.forEach((item, i) => {
    if (item.block) kids.push(renderBlock(env, item.block, String(i), 0))
  })
  const pending = shape.items.length ? shape.items[shape.items.length - 1] : undefined
  if (!shape.closed && (!pending || !pending.block)) {
    const what = pending && pending.type ? pending.type.replace(/[-_]/g, " ") : "widget"
    kids.push(ui.row({ w: "full", gap: 8, align: "center", px: 12, py: 10, radius: 10, fill: "surface-1", border: "border-weak" }, [
      ui.loader({ size: 13 }),
      ui.shimmer(`Building ${what}…`, { size: 12.5, color: "text-weak" }),
    ]))
  }
  return ui.col(STACK, kids)
}

export function renderBlocks(env: Env, blocks: readonly UIBlock[], path: string, depth: number): UiNode {
  if (depth > MAX_DEPTH) return muted("Nested too deeply")
  return ui.col(STACK, blocks.map((b, i) => renderBlock(env, b, path ? `${path}.${i}` : String(i), depth)))
}

export function renderBlock(env: Env, block: UIBlock, path: string, depth: number): UiNode | null {
  try {
    const req = block.data.source && typeof block.data.source === "object" ? liveRequest(env, block.data, path) : null
    if (req) return renderLive(env, block, path, req, (bound) => dispatch(env, bound, path, depth))
    return dispatch(env, block, path, depth)
  } catch (err) {
    return errorRow(block.type, err)
  }
}

function dispatch(env: Env, block: UIBlock, path: string, depth: number): UiNode | null {
  const d = block.data
  switch (block.type) {
    case "alert": return alertBlock(d)
    case "callout": return calloutBlock(env, d, path, depth)
    case "status": return statusBlock(d)
    case "card": return cardBlock(env, d, path, depth)
    case "kv": return kvBlock(env, d, path)
    case "table": return tableBlock(env, d, path)
    case "metric": return metricTile(d, true)
    case "stat-group": case "stat_group": case "stats": return statGroupBlock(env, d)
    case "progress": return progressBlock(d)
    case "badge": case "badges": return badgeBlock(d)
    case "steps": return stepsBlock(d)
    case "list": return listBlock(d)
    case "timeline": return timelineBlock(d)
    case "chart": return chartBlock(env, d, path)
    case "code": return codeBlock(env, d, path)
    case "diff": return diffBlock(env, d, path)
    case "terminal": return terminalBlock(env, d, path)
    case "file-tree": case "file_tree": case "filetree": return fileTreeBlock(env, d, path)
    case "mermaid": return mermaidBlock(env, d, path)
    case "grid": return gridBlock(env, d, path, depth)
    case "flex": return flexBlock(env, d, path, depth)
    case "tabs": return tabsBlock(env, d, path, depth)
    case "accordion": return accordionBlock(env, d, path, depth)
    case "markdown": case "text": return rich(sfOr(d, "content", "text", "body"), 14)
    case "blockquote": case "quote": return blockquoteBlock(d)
    case "divider": return dividerBlock(d)
    case "separator": return separatorBlock(d)
    case "button": return buttonBlock(env, d, path)
    case "form": return formBlock(env, d, path)
    case "toggle": return toggleBlock(env, d, path)
    case "tag-group": case "tag_group": case "tags": return tagGroupBlock(env, d, path)
    case "link": return linkBlock(env, d)
    case "image": return imageBlock(env, d)
    case "pdf": return pdfBlock(env, d)
    case "video": return videoBlock(env, d)
    case "audio": return audioBlock(env, d)
    case "avatar": return avatarBlock(env, d)
    case "gauge": return gaugeBlock(env, d)
    case "sparkline": return sparklineBlock(env, d, path)
    case "heatmap": return heatmapBlock(env, d, path)
    case "sankey": return sankeyBlock(env, d, path)
    case "gantt": return ganttBlock(env, d, path)
    case "json": return jsonBlock(env, d, path)
    case "log": case "logs": return logBlock(env, d, path)
    case "comparison": case "compare": return comparisonBlock(env, d, path)
    case "kanban": return kanbanBlock(env, d, path)
    case "countdown": return countdownBlock(env, d, Date.now(), path)
    case "command": return commandBlock(env, d, path)
    case "slider": return sliderBlock(env, d, path)
    case "checklist": return checklistBlock(env, d, path)
    case "rating": return ratingBlock(env, d, path)
    case "datetime": case "date": return datetimeBlock(env, d, path)
    case "wizard": return wizardBlock(env, d, path)
    default: return muted(`Unsupported widget: ${block.type}`)
  }
}

// ── Status ─────────────────────────────────────────────────────────

function banner(lvName: string, heading: string, body: Child[], fallback: "info" | "neutral" = "info", icon?: unknown): UiNode {
  const lv = level(lvName, fallback)
  return ui.row({ w: "full", gap: 10, px: 12, py: 10, radius: 10, fill: lv.bg, align: "start" }, [
    (icon ? iconNode(icon, 16, lv.fg) : null) || ui.icon(lv.icon, { size: 16, color: lv.fg, mt: 1 }),
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
      heading ? ui.text(plain(heading), { size: 13, weight: "semibold", color: "text-strong", w: "full" }, WRAP) : null,
      ...body,
    ]),
  ])
}

function alertBlock(d: Rec): UiNode {
  return banner(sf(d, "level") || sf(d, "variant"), sf(d, "title"), [rich(sfOr(d, "message", "content", "body", "text"), 13)])
}

function calloutBlock(env: Env, d: Rec, path: string, depth: number): UiNode {
  const variant = (sf(d, "variant") || sf(d, "level") || "info").toLowerCase()
  const kids = childBlocks(d)
  return banner(variant, sf(d, "title"), [
    rich(sfOr(d, "body", "content", "text"), 13),
    kids.length ? inFrame(() => renderBlocks(env, kids, path, depth + 1)) : null,
  ], variant === "note" ? "neutral" : "info", d.icon)
}

function statusBlock(d: Rec): UiNode {
  const lv = level(sf(d, "level") || sf(d, "status"))
  return ui.row({ w: "full", gap: 10, px: 12, py: 9, radius: 10, fill: "surface-1", border: "border-weak", align: "start" }, [
    ui.box({ w: 8, h: 8, radius: 4, fill: lv.fg, mt: 5 }),
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
      ui.text(plain(sf(d, "label") || sf(d, "title")), { size: 13, weight: "medium", color: "text-strong", w: "full" }, WRAP),
      sfOr(d, "detail", "message", "description")
        ? rich(sfOr(d, "detail", "message", "description"), 12.5, "text-weak")
        : null,
    ]),
  ])
}

function progressBlock(d: Rec): UiNode {
  const pct = clamp(num(d.percent !== undefined ? d.percent : d.percentage !== undefined ? d.percentage : d.value) ?? 0, 0, 100)
  const lvName = sf(d, "level")
  return ui.col({ w: "full", gap: 6 }, [
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(plain(sf(d, "label")), { size: 12.5, color: "text-base", grow: 1, shrink: true, truncate: true }),
      ui.text(`${Number.isInteger(pct) ? pct : pct.toFixed(1)}%`, { size: 12, color: "text-weak", tabular: true }, WRAP),
    ]),
    ui.progressBar({ value: pct, max: 100, tone: lvName ? level(lvName).bar : "accent", height: 6, w: "full", label: plain(sf(d, "label")) }),
    sf(d, "description") ? ui.text(plain(sf(d, "description")), WEAKER, WRAP) : null,
  ])
}

function badgeBlock(d: Rec): UiNode | null {
  const list = Array.isArray(d.badges) ? d.badges : [d]
  const badges = list.map((b) => {
    const r = typeof b === "string" ? { label: b } : rec(b)
    const text = sfOr(r, "label", "text")
    if (!text) return null
    const v = sf(r, "variant").toLowerCase()
    return ui.badge({ text: plain(text), variant: v ? level(v, "neutral").badge : "neutral", standard: true })
  })
  if (!badges.some(Boolean)) return null
  return ui.row({ w: "full", gap: 6, wrap: true }, badges)
}

// ── Containers ─────────────────────────────────────────────────────

function cardBlock(env: Env, d: Rec, path: string, depth: number): UiNode {
  const kids = childBlocks(d)
  const heading = sf(d, "title")
  const icon = iconNode(d.icon, 16, "icon-base")
  return card([
    heading || icon ? ui.row({ w: "full", gap: 8, align: "center" }, [icon, title(heading, 14)]) : null,
    sf(d, "subtitle") ? ui.text(plain(sf(d, "subtitle")), WEAK, WRAP) : null,
    rich(sfOr(d, "body", "content", "text"), 13),
    kids.length ? inFrame(() => renderBlocks(env, kids, path, depth + 1)) : null,
  ])
}

function gapOf(raw: unknown, fallback = 10): number {
  const s = str(raw).trim()
  const rem = /^(\d+(?:\.\d+)?)rem$/.exec(s)
  if (rem) return Number(rem[1]) * 16
  return px(raw) ?? fallback
}

function gridBlock(env: Env, d: Rec, path: string, depth: number): UiNode | null {
  const kids = childBlocks(d)
  if (!kids.length) return null
  // On a phone only small tiles share a row
  const asked = clamp(Math.round(num(d.columns) ?? 2), 1, 6)
  const cols = env.narrow ? Math.min(asked, kids.every((b) => SMALL_TYPES.has(b.type)) ? 2 : 1) : asked
  const gap = gapOf(d.gap)
  const rows: Child[] = []
  for (let i = 0; i < kids.length; i += cols) {
    const cells: Child[] = []
    for (let j = 0; j < cols; j++) {
      const b = kids[i + j]
      cells.push(b ? ui.col({ w: "full", gap }, [renderBlock(env, b, `${path}.${i + j}`, depth + 1)]) : ui.box({}))
    }
    rows.push(ui.row({ w: "full", cols, gap, align: "stretch" }, cells))
  }
  return ui.col({ w: "full", gap }, rows)
}

const ALIGN: Record<string, UiAlign> = { start: "start", "flex-start": "start", center: "center", end: "end", "flex-end": "end", stretch: "stretch", baseline: "start" }
const JUSTIFY: Record<string, UiJustify> = { start: "start", "flex-start": "start", center: "center", end: "end", "flex-end": "end", between: "between", "space-between": "between", "space-around": "between", "space-evenly": "between" }

/** Widgets that still read well at half a phone's width. */
const SMALL_TYPES = new Set(["metric", "gauge", "status", "progress", "badge", "badges", "sparkline", "countdown", "avatar"])

/** Widgets that size to their content in a row, as buttons and badges do in CSS flex. */
const INLINE_TYPES = new Set(["button", "badge", "badges", "avatar"])

function flexBlock(env: Env, d: Rec, path: string, depth: number): UiNode | null {
  const kids = childBlocks(d)
  if (!kids.length) return null
  const column = /^col/.test(sf(d, "direction").toLowerCase())
  const gap = gapOf(d.gap)
  const props: UiBoxProps = {
    w: "full",
    gap,
    align: ALIGN[sf(d, "align").toLowerCase()],
    justify: JUSTIFY[sf(d, "justify").toLowerCase()],
    wrap: d.wrap === true,
  }
  const children = kids.map((b, i) => {
    const node = renderBlock(env, b, `${path}.${i}`, depth + 1)
    if (column || INLINE_TYPES.has(b.type)) return node
    return ui.col({ grow: 1, shrink: true, minW: d.wrap === true ? 160 : undefined }, [node])
  })
  return column ? ui.col(props, children) : ui.row(props, children)
}

function tabsBlock(env: Env, d: Rec, path: string, depth: number): UiNode | null {
  const tabs = arr(d.tabs).map(rec)
  if (!tabs.length) return null
  const initial = clamp(Math.round(num(d.active) ?? 0), 0, tabs.length - 1)
  const active = clamp(getS(env, path, "tab", () => initial), 0, tabs.length - 1)
  const tab = tabs[active]
  const kids = childBlocks(tab)
  return card([
    // More tabs than fit scroll sideways inside the card
    ui.box({ w: "full", scrollX: true, clip: true }, [ui.tabs({
      items: tabs.slice(0, 64).map((t, i) => ({ id: String(i), label: plain(sfOr(t, "label", "title") || `Tab ${i + 1}`), badge: sf(t, "badge") || undefined })),
      value: String(active),
      variant: "underline",
      size: "small",
      w: "full",
      onChange: handler(env, (ev) => {
        const next = Number(ev.value)
        if (Number.isFinite(next)) setS(env, path, "tab", next)
      }),
    })]),
    // Keyed by tab, so each tab's panel (and the widget state under it) is its own.
    ui.col({ key: `${path}:panel${active}`, w: "full", gap: 10, enter: "fade", role: "region", label: plain(sfOr(tab, "label", "title") || `Tab ${active + 1}`) }, [
      rich(sfOr(tab, "content", "body", "text"), 13),
      kids.length ? inFrame(() => renderBlocks(env, kids, `${path}.t${active}`, depth + 1)) : null,
    ]),
  ], { pt: 8 })
}

function accordionBlock(env: Env, d: Rec, path: string, depth: number): UiNode {
  const open = getS(env, path, "open", () => d.open === true)
  const kids = childBlocks(d)
  return ui.collapsible({
    title: plain(sfOr(d, "title", "label") || "Details"),
    open,
    badge: sf(d, "badge") || undefined,
    w: "full",
    onToggle: handler(env, (ev) => setS(env, path, "open", typeof ev.open === "boolean" ? ev.open : !open)),
  }, open ? [
    ui.col({ w: "full", gap: 10, pt: 6 }, [
      rich(sfOr(d, "content", "text", "body"), 13),
      kids.length ? inFrame(() => renderBlocks(env, kids, path, depth + 1)) : null,
    ]),
  ] : [])
}

// ── Data ───────────────────────────────────────────────────────────

const watched = new WeakSet<Editor>()

/** A search field for a list: the lowercased query and the field. Each edit re-renders through block state. */
function filterField(env: Env, path: string, placeholder: string): { readonly q: string; readonly node: UiNode | null } {
  const ed = env.host.editor(`${env.key}|${path}|filter`, "")
  if (!ed) return { q: "", node: null }
  if (!watched.has(ed)) {
    watched.add(ed)
    try {
      // Hosts without the signal still filter on Enter.
      if (ed.Changed) ed.Changed.Connect((text) => setS(env, path, "q", text))
    } catch (err) {
      console.warn("[inline-ui] filter field can't follow typing", String(err))
    }
  }
  const q = ed.Text().trim().toLowerCase()
  return {
    q,
    node: ui.field({
      key: `${path}:filter`,
      editor: ed,
      w: "full",
      size: "small",
      icon: "magnifying-glass",
      placeholder,
      clearable: q.length > 0,
      onSubmit: handler(env, (ev) => setS(env, path, "q", ev.text || "")),
    }),
  }
}

/** "Show all N" / "Show fewer" under a list cut short. */
function moreButton(env: Env, path: string, expanded: boolean, total: number, noun: string): UiNode {
  return ui.row({ w: "full", justify: "center" }, [actionButton({
    text: expanded ? "Show fewer" : `Show all ${total} ${noun}`,
    tone: "ghost",
    small: true,
    icon: expanded ? "arrow-up" : "chevron-down",
    onPress: handler(env, () => setS(env, path, "all", !expanded)),
  })])
}

function kvBlock(env: Env, d: Rec, path: string): UiNode | null {
  const raw = Array.isArray(d.items) ? d.items : Array.isArray(d.pairs) ? d.pairs : null
  let items: { key: string; value: string }[]
  if (raw) {
    items = raw.map((it) => {
      const r = rec(it)
      const v = r.value !== undefined ? r.value : r.text
      return { key: sfOr(r, "key", "label", "name"), value: v !== null && typeof v === "object" ? JSON.stringify(v) : str(v) }
    })
  } else {
    // A plain object of facts: { "Host": "nas", "Uptime": "4d" }.
    const src = rec(d.data !== undefined ? d.data : d.values)
    items = Object.keys(src).map((k) => ({ key: k, value: str(src[k]) }))
  }
  if (!items.length) return null
  const filter = items.length > 8 ? filterField(env, path, `Filter ${items.length} items`) : { q: "", node: null }
  const shown = filter.q
    ? items.filter((it) => it.key.toLowerCase().includes(filter.q) || it.value.toLowerCase().includes(filter.q))
    : items
  const rows: Child[] = []
  shown.forEach((it, i) => {
    if (i > 0) rows.push(ui.divider())
    const oneWord = /\S{40,}/.test(it.value) && !/\s/.test(it.value.trim())
    if (env.narrow) {
      // The label above its value, so a sentence gets the whole width
      rows.push(ui.col({ key: `kv${i}:${it.key}`, w: "full", gap: 2, py: 8 }, [
        ui.text(plain(it.key), { size: 12, weight: "medium", color: "text-weak" }, WRAP),
        oneWord
          ? ui.text(it.value, { size: 12.5, mono: true, color: "text-base", wrap: true, selectable: true })
          : rich(it.value, 13.5) || ui.text("—", WEAKER, WRAP),
      ]))
      return
    }
    rows.push(ui.row({ key: `kv${i}:${it.key}`, w: "full", gap: 12, py: 7, align: "start", hoverGroup: true }, [
      ui.text(plain(it.key), { size: 12.5, color: "text-weak", w: "36%", shrink: true }, WRAP),
      ui.col({ grow: 1, shrink: true, minW: 0 }, [oneWord
        ? ui.text(it.value, { size: 12.5, mono: true, color: "text-base", truncate: true, selectable: true, help: it.value })
        : rich(it.value, 13) || ui.text("—", WEAKER, WRAP)]),
      it.value ? ui.box({ revealOnHover: true, mt: -3 }, [copyButton(env, plain(it.value), `Copy ${plain(it.key) || "value"}`)]) : null,
    ]))
  })
  if (filter.q && !shown.length) rows.push(ui.text(`Nothing matches "${filter.q}"`, WEAK, { wrap: true, py: 8 }))
  return titled(sf(d, "title"), [
    filter.q ? ui.text(`${shown.length} of ${items.length}`, { size: 11, color: "text-weaker", tabular: true }) : null,
  ], [filter.node, ui.col({ w: "full", gap: 0 }, rows)], { py: 8 })
}

function cellStr(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

const DURATION_UNITS: Record<string, number> = { ms: 0.001, s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400 }
const SIZE_UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 }

/** A cell's sort value: numbers (separators, %, currency), durations ("3h 12m"), sizes, ISO dates, else text. */
function sortValue(cell: string): number | string | undefined {
  const t = cell.trim()
  if (!t || t === "—" || t === "-") return undefined
  const dur = /^(\d+(?:\.\d+)?)\s*(ms|sec|min|hr|s|m|h|d)(?:\s+(\d+(?:\.\d+)?)\s*(ms|sec|min|s|m|h))?$/i.exec(t)
  if (dur) {
    const first = Number(dur[1]) * (DURATION_UNITS[dur[2].toLowerCase()] || 1)
    return first + (dur[3] ? Number(dur[3]) * (DURATION_UNITS[(dur[4] || "").toLowerCase()] || 1) : 0)
  }
  const size = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|kib|mib|gib)$/i.exec(t)
  if (size) return Number(size[1]) * (SIZE_UNITS[size[2].toLowerCase()] || 1)
  const n = /^[^\d+\-−]{0,3}([+\-−]?\d[\d,]*(?:\.\d+)?)\s*(%|[a-z]{0,3})?$/i.exec(t)
  if (n) return Number(n[1].replace(/,/g, "").replace("−", "-"))
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    const time = Date.parse(t)
    if (Number.isFinite(time)) return time
  }
  return t.toLowerCase()
}

/** Ascending order for two cells: numbers before text, empty cells last. */
function compareCells(a: string, b: string): number {
  const va = sortValue(a)
  const vb = sortValue(b)
  if (va === undefined || vb === undefined) return va === vb ? 0 : va === undefined ? 1 : -1
  if (typeof va === "number" && typeof vb === "number") return va - vb
  if (typeof va === "number") return -1
  if (typeof vb === "number") return 1
  return va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" })
}

const TABLE_PREVIEW_ROWS = 15

function tableBlock(env: Env, d: Rec, path: string): UiNode {
  const heading = sfOr(d, "title", "caption")
  let cols = arr(d.columns !== undefined ? d.columns : d.headers).map((c) =>
    c && typeof c === "object" ? sfOr(rec(c), "title", "label", "name", "key") : str(c))
  const rawRows = arr(d.rows)
  if (!cols.length && rawRows.length && rawRows.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
    cols = Object.keys(rec(rawRows[0]))
  }
  const rows = rawRows.slice(0, 2000).map((r) => {
    if (Array.isArray(r)) return r.map(cellStr)
    if (r && typeof r === "object") return cols.map((c) => cellStr((r as Rec)[c]))
    return [cellStr(r)]
  })
  const n = Math.max(cols.length, ...rows.map((r) => r.length), 1)
  const numeric = Array.from({ length: n }, (_, i) =>
    rows.length > 0 && rows.every((r) => !r[i] || /^[\s$€£₹+\-−]*[\d,.]+\s*(%|ms|s|[kKmMgGtT][bB]?|x)?\s*$/.test(r[i])))
  const sort = getS<{ col: number; dir: "asc" | "desc" } | null>(env, path, "sort", () => null)

  interface RowEntry {
    readonly id: string
    readonly raw: string[]
    readonly plain: string[]
  }
  const all: RowEntry[] = rows.map((r, ri) => {
    const rawCells: string[] = []
    const plainCells: string[] = []
    for (let i = 0; i < n; i++) {
      const cell = r[i] || ""
      rawCells.push(cell)
      plainCells.push(plain(cell))
    }
    return { id: `r${ri}`, raw: rawCells, plain: plainCells }
  })
  const searchOpen = rows.length > 6 || getS<boolean>(env, path, "searchOpen", () => false)
  const filter = searchOpen ? filterField(env, path, `Filter ${rows.length} rows`) : { q: "", node: null }
  const records = filter.q
    ? all.filter((o) => o.plain.some((c) => c.toLowerCase().includes(filter.q)))
    : all.slice()
  if (sort && sort.col >= 0 && sort.col < n) {
    const sign = sort.dir === "asc" ? 1 : -1
    const colIdx = sort.col
    records.sort((a, b) => sign * compareCells(a.plain[colIdx] || "", b.plain[colIdx] || ""))
  }

  const expanded = getS(env, path, "all", () => false)
  const long = records.length > TABLE_PREVIEW_ROWS
  const shown = long && !expanded ? records.slice(0, TABLE_PREVIEW_ROWS) : records.slice(0, 200)

  // Proportional column widths from typical text length so narrow columns stay tight and long text gets generous room.
  const sample = all.slice(0, 200)
  const weights = Array.from({ length: n }, (_, i) => {
    let w = plain(cols[i] || "").length + 2
    for (const r of sample) w = Math.max(w, r.plain[i].length)
    return clamp(w, 8, 56)
  })
  const total = weights.reduce((s, w) => s + w, 0) || 1
  const wide = n > 6
  const colWidths: UiSize[] = Array.from({ length: n }, (_, i): UiSize =>
    wide
      ? clamp(weights[i] * 7, 100, 300)
      : n === 1
        ? "full"
        : `${Math.max(8, Math.round((weights[i] / total) * 1000) / 10)}%`,
  )

  const clean = (c: string): string => plain(c).replace(/[\t\n]+/g, " ")
  const tsv = (): string => [cols].concat(rows).filter((r) => r.length).map((r) => r.map(clean).join("\t")).join("\n")
  const mdCell = (c: string): string => clean(c).replace(/\|/g, "\\|")
  const md = (): string => [
    `| ${Array.from({ length: n }, (_, i) => mdCell(cols[i] || "")).join(" | ")} |`,
    `| ${Array.from({ length: n }, (_, i) => (numeric[i] ? "---:" : "---")).join(" | ")} |`,
    ...rows.map((r) => `| ${Array.from({ length: n }, (_, i) => mdCell(r[i] || "")).join(" | ")} |`),
  ].join("\n")
  const count = filter.q
    ? ui.text(`${records.length} of ${rows.length}`, { size: 11, color: "text-weaker", tabular: true, noWrap: true })
    : rows.length > TABLE_PREVIEW_ROWS ? ui.text(`${rows.length} rows`, { size: 11, color: "text-weaker", tabular: true, noWrap: true }) : null

  if (env.narrow) {
    const menuKey = `${env.key}|${path}|table-menu`
    const openMenu = async (): Promise<void> => {
      const picked = await env.host.menu(menuKey, "Table options", [
        ...(rows.length > 1 ? [{ id: "filter", title: searchOpen ? "Hide filter" : "Filter rows", icon: "magnifying-glass" as const }] : []),
        ...(rows.length > 1 ? [{
          id: "sort", title: "Sort by", icon: "sliders" as const,
          children: Array.from({ length: n }, (_, i): MenuEntry => ({
            id: `sort:${i}`, title: plain(cols[i] || `Column ${i + 1}`), checked: sort?.col === i,
            detail: sort?.col === i ? (sort.dir === "asc" ? "A to Z" : "Z to A") : undefined,
          })),
        }] : []),
        { kind: "separator" },
        { id: "tsv", title: "Copy for a spreadsheet", icon: "copy" },
        { id: "md", title: "Copy as Markdown", icon: "copy" },
      ])
      if (picked === "filter") setS(env, path, "searchOpen", !searchOpen)
      else if (picked === "tsv") env.host.copy(tsv())
      else if (picked === "md") env.host.copy(md())
      else if (picked?.startsWith("sort:")) {
        const col = Number(picked.slice(5))
        setS(env, path, "sort", { col, dir: sort?.col === col && sort.dir === "asc" ? "desc" : "asc" })
      }
    }
    // A small table still fits as one; anything wider reads better a row at a time
    const fits = n <= 3 && total <= 40
    return titled(heading, [
      count,
      ui.iconButton({ key: menuKey, icon: "outline-dots", variant: "ghost", label: "Table options", onPress: handler(env, () => void openMenu()) }),
    ], [
      filter.node,
      !records.length
        ? ui.text(`No rows match "${filter.q}"`, WEAK, { wrap: true, py: 6 })
        : fits ? tableFrame() : rowCards(shown.map((r) => r.raw), cols, numeric),
      long ? moreButton(env, path, expanded, records.length, "rows") : null,
    ], { pad: 14, gap: 6 })
  }

  const sortable = rows.length > 1
  function tableFrame(): UiNode {
    const headerRow = ui.row({ w: wide ? undefined : "full", fill: "surface-2", align: "stretch", gap: 0 },
      Array.from({ length: n }, (_, i) => {
        const active = sort !== null && sort.col === i
        const nextDir: "asc" | "desc" = active && sort.dir === "asc" ? "desc" : "asc"
        const titleText = plain(cols[i] || `Column ${i + 1}`)
        return ui.row(
          {
            key: `th${i}`,
            w: colWidths[i],
            minW: wide ? undefined : 0,
            px: 10,
            py: 7,
            gap: 4,
            align: "center",
            justify: numeric[i] ? "end" : "start",
            cursor: sortable ? "pointer" : undefined,
            hover: sortable ? "surface-hover" : undefined,
            role: sortable ? "button" : undefined,
            label: sortable ? `Sort by ${titleText}` : undefined,
            onPress: sortable ? handler(env, () => setS(env, path, "sort", { col: i, dir: nextDir })) : undefined,
          },
          [
            ui.text(titleText, {
              size: 11.5,
              weight: "semibold",
              color: active ? "text-strong" : "text-weak",
              shrink: true,
              wrap: true,
            }),
            active ? ui.text(sort.dir === "asc" ? "↑" : "↓", { size: 10.5, color: "accent", weight: "semibold" }) : null,
          ],
        )
      }),
    )

    const striped = shown.length > 4
    const bodyRows: Child[] = shown.map((row, ri) =>
      ui.col({ key: row.id, w: wide ? undefined : "full", gap: 0 }, [
        ui.box({ w: "full", h: 1, fill: "border-weak" }),
        ui.row(
          {
            w: wide ? undefined : "full",
            align: "start",
            gap: 0,
            fill: striped && ri % 2 === 1 ? "surface-2" : undefined,
          },
          Array.from({ length: n }, (_, ci) => {
            const cellRaw = row.raw[ci] || ""
            const content: Child = !cellRaw
              ? ui.text("—", WEAKER)
              : numeric[ci]
                ? ui.text(row.plain[ci], {
                    size: 12.5,
                    color: "text-base",
                    tabular: true,
                    wrap: true,
                    selectable: true,
                  })
                : rich(cellRaw, 12.5, "text-base")
            return ui.row(
              {
                key: `c${ci}`,
                w: colWidths[ci],
                minW: wide ? undefined : 0,
                px: 10,
                py: 7,
                justify: numeric[ci] ? "end" : "start",
              },
              [content],
            )
          }),
        ),
      ]),
    )

    return ui.col(
      {
        w: "full",
        radius: 8,
        border: "border-weak",
        clip: true,
        gap: 0,
        scrollX: wide,
        maxH: expanded && shown.length > 20 ? 520 : undefined,
        scrollY: expanded && shown.length > 20,
      },
      [headerRow, ...bodyRows],
    )
  }

  return titled(heading, [
    count,
    rows.length > 1 && rows.length <= 6
      ? actionButton({
          text: "Filter",
          tone: searchOpen ? "primary" : "ghost",
          small: true,
          icon: "magnifying-glass",
          help: searchOpen ? "Hide table filter" : "Filter rows",
          onPress: handler(env, () => setS(env, path, "searchOpen", !searchOpen)),
        })
      : null,
    actionButton({ text: "TSV", tone: "ghost", small: true, icon: "copy", help: "Copy as tab-separated values", onPress: handler(env, () => env.host.copy(tsv())) }),
    actionButton({ text: "Markdown", tone: "ghost", small: true, icon: "copy", help: "Copy as a Markdown table", onPress: handler(env, () => env.host.copy(md())) }),
  ], [
    filter.node,
    records.length ? tableFrame() : ui.text(`No rows match "${filter.q}"`, WEAK, { wrap: true, py: 6 }),
    long ? moreButton(env, path, expanded, records.length, "rows") : null,
  ], { pad: 12, gap: 8 })
}

/** A table for a narrow window: each row under its first cell, its other cells labelled by column. */
function rowCards(rows: readonly (readonly string[])[], cols: readonly string[], numeric: readonly boolean[]): UiNode {
  const short = cols.map((_, i) => numeric[i] || rows.every((r) => plain(r[i] || "").length <= 16))
  const pair = cols.length === 2
  const labelled = (r: readonly string[], i: number): UiNode => ui.col({ key: `f${i}`, gap: 1, minW: 0, w: short[i] ? undefined : "full" }, [
    ui.text(plain(cols[i] || `Column ${i + 1}`), { size: 11.5, color: "text-weaker" }, WRAP),
    numeric[i]
      ? ui.text(plain(r[i]), { size: 13, color: "text-base", tabular: true, selectable: true })
      : short[i]
        ? ui.text(plain(r[i]), { size: 13, color: "text-base", selectable: true })
        : rich(r[i], 13),
  ])
  return ui.col({ w: "full", gap: 0 }, rows.map((r, ri) => {
    const fields: Child[] = []
    let run: Child[] = []
    const flush = (): void => {
      if (run.length) fields.push(ui.row({ w: "full", gap: 20, wrap: true }, run))
      run = []
    }
    for (let i = 1; i < cols.length; i++) {
      if (!r[i]) continue
      // With two columns the second reads as the first one's text and needs no label
      if (pair) fields.push(rich(r[i], 13))
      else if (short[i]) run.push(labelled(r, i))
      else {
        flush()
        fields.push(labelled(r, i))
      }
    }
    flush()
    return ui.col({ key: `row${ri}`, w: "full", gap: 0 }, [
      ri > 0 ? ui.box({ w: "full", h: 1, fill: "border-weak" }) : null,
      ui.col({ w: "full", gap: pair ? 3 : 8, py: 11 }, [
        ui.text(plain(r[0] || "—"), { size: 13.5, weight: "semibold", color: "text-strong", selectable: true }, WRAP),
        ...fields,
      ]),
    ])
  }))
}

function metricTile(d: Rec, framed: boolean): UiNode {
  const value = sf(d, "value")
  const n = num(value)
  const unit = sf(d, "unit")
  const valueNode = n !== undefined
    ? ui.metric({ value: n, text: value, size: 22, weight: "semibold", color: "text-strong" })
    : ui.text(value || "—", { size: 22, weight: "semibold", color: "text-strong", tabular: true }, WRAP)
  const kids: Child[] = [
    ui.text(plain(sf(d, "label")), { size: 12, color: "text-weak", truncate: true, help: plain(sf(d, "label")) || undefined }),
    ui.row({ w: "full", gap: 6, align: "end", wrap: true }, [
      valueNode,
      unit ? ui.text(unit, { size: 12, color: "text-weak", pb: 3 }, WRAP) : null,
      trendBadge(sf(d, "trend")),
    ]),
    sf(d, "description") ? ui.text(plain(sf(d, "description")), { size: 11.5, color: "text-weaker" }, WRAP) : null,
  ]
  return framed ? ui.col(CARD, { gap: 4, pad: 12 }, kids) : ui.col({ grow: 1, shrink: true, gap: 4, pad: 12, radius: 10, fill: "surface-1", border: "border-weak" }, kids)
}

function statGroupBlock(env: Env, d: Rec): UiNode | null {
  const stats = arr(d.stats !== undefined ? d.stats : d.items).map(rec)
  if (!stats.length) return null
  const cols = Math.min(stats.length, env.narrow ? 2 : 4)
  const rows: Child[] = []
  for (let i = 0; i < stats.length; i += cols) {
    const cells: Child[] = stats.slice(i, i + cols).map((s) => metricTile(s, false))
    while (cells.length < cols) cells.push(ui.box({}))
    rows.push(ui.row({ w: "full", cols, gap: 8, align: "stretch" }, cells))
  }
  return ui.col({ w: "full", gap: 8 }, [title(sf(d, "title")), ...rows])
}

function stepIcon(status: string): UiNode {
  const s = status.toLowerCase()
  if (s === "done" || s === "complete" || s === "completed" || s === "success") return ui.icon("circle-check", { size: 16, color: "status-success" })
  if (s === "error" || s === "failed" || s === "fail") return ui.icon("circle-x", { size: 16, color: "status-danger" })
  if (s === "active" || s === "running" || s === "in-progress" || s === "current") {
    return ui.box({ w: 16, h: 16, radius: 8, border: "accent", borderWidth: 2, center: true }, [ui.box({ w: 6, h: 6, radius: 3, fill: "accent" })])
  }
  if (s === "skipped") return ui.icon("dash", { size: 16, color: "icon-weaker" })
  return ui.box({ w: 16, h: 16, radius: 8, border: "border-base", borderWidth: 1.5 })
}

function stepsBlock(d: Rec): UiNode | null {
  const items = arr(d.items !== undefined ? d.items : d.steps).map((it) => (typeof it === "string" ? { label: it } : rec(it)))
  if (!items.length) return null
  const done = items.filter((it) => /^(done|complete|completed|success)$/i.test(sf(it, "status"))).length
  const heading = sf(d, "title")
  return titled(heading, [heading ? ui.text(`${done}/${items.length}`, { size: 12, color: "text-weak", tabular: true }) : null], [
    ui.col({ w: "full", gap: 8 }, items.map((it, i) => {
      const st = sf(it, "status") || "pending"
      const active = /^(active|running|in-progress|current)$/i.test(st)
      const detail = sfOr(it, "detail", "description")
      return ui.row({ key: `st${i}`, w: "full", gap: 10, align: "start" }, [
        ui.box({ pt: 1 }, [stepIcon(st)]),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
          ui.text(plain(sfOr(it, "label", "title", "text")), {
            size: 13,
            color: /^(pending|skipped)$/i.test(st) ? "text-weak" : "text-strong",
            weight: active ? "semibold" : "regular",
          }, WRAP),
          detail ? ui.text(plain(detail), { size: 12, color: "text-weak" }, WRAP) : null,
        ]),
      ])
    })),
  ])
}

function listItems(items: unknown[], ordered: boolean, depth: number): Child[] {
  return items.map((raw, i) => {
    const r = typeof raw === "string" ? { text: raw } : rec(raw)
    const text = sfOr(r, "text", "label", "title")
    const desc = sf(r, "description")
    const kids = arr(r.items !== undefined ? r.items : r.children)
    const marker = iconNode(r.icon, 13, "icon-weak") ||
      ui.text(ordered ? `${i + 1}.` : depth % 2 ? "◦" : "•", { size: 13, color: "text-weak", w: ordered ? 18 : 10, tabular: true }, WRAP)
    return ui.col({ key: `li${depth}-${i}`, w: "full", gap: 4 }, [
      ui.row({ w: "full", gap: 8, align: "start" }, [
        ui.box({ pt: 1 }, [marker]),
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
          rich(text, 13) || ui.text("", BODY, WRAP),
          desc ? ui.text(plain(desc), { size: 12, color: "text-weak" }, WRAP) : null,
        ]),
      ]),
      kids.length && depth < 6 ? ui.col({ w: "full", gap: 4, pl: 18 }, listItems(kids, ordered, depth + 1)) : null,
    ])
  })
}

function listBlock(d: Rec): UiNode | null {
  const items = arr(d.items)
  if (!items.length) return null
  const heading = sf(d, "title")
  const body = ui.col({ w: "full", gap: 6 }, listItems(items, d.ordered === true, 0))
  return heading ? ui.col({ w: "full", gap: 8 }, [title(heading), body]) : body
}

function timelineBlock(d: Rec): UiNode | null {
  const items = arr(d.items !== undefined ? d.items : d.entries).map(rec)
  if (!items.length) return null
  return titled(sf(d, "title"), [], [ui.col({ w: "full", gap: 0 }, items.map((it, i) => {
    const st = sf(it, "status")
    const lv = level(st || "neutral", "neutral")
    const color: Color = st ? lv.fg : "accent"
    const last = i === items.length - 1
    const icon = iconNode(it.icon, 11, color)
    return ui.row({ key: `tl${i}`, w: "full", gap: 12, align: "stretch" }, [
      ui.col({ w: 14, align: "center", gap: 0 }, [
        icon ? ui.box({ w: 14, h: 14, mt: 3, center: true }, [icon]) : ui.box({ w: 10, h: 10, radius: 5, mt: 5, fill: color }),
        last ? null : ui.box({ w: 2, grow: 1, minH: 12, fill: "border-weak", mt: 3 }),
      ]),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2, pb: last ? 0 : 14 }, [
        sfOr(it, "date", "time") ? ui.text(sfOr(it, "date", "time"), { size: 11, color: "text-weaker", tabular: true }, WRAP) : null,
        ui.text(plain(sfOr(it, "label", "title")), { size: 13, weight: "medium", color: "text-strong" }, WRAP),
        rich(sfOr(it, "description", "body"), 12.5, "text-weak"),
      ]),
    ])
  }))])
}

// ── Code ───────────────────────────────────────────────────────────

function codeSurface(node: UiNode): UiNode {
  return ui.box({ w: "full", radius: 8, clip: true }, [node])
}

const CODE_PREVIEW_LINES = 30

/** A small toggle in a widget's header, lit while on. */
function toggleChip(env: Env, path: string, name: string, on: boolean, text: string, help: string): UiNode {
  return actionButton({ text, tone: on ? "primary" : "ghost", small: true, help, onPress: handler(env, () => setS(env, path, name, !on)) })
}

function codeBlock(env: Env, d: Rec, path: string): UiNode {
  const code = sfOr(d, "code", "content", "text").replace(/\n+$/, "")
  const lang = sf(d, "language") || sf(d, "lang")
  const lines = code ? code.split("\n").length : 0
  const wrap = getS(env, path, "wrap", () => d.wrap === true)
  const long = lines > CODE_PREVIEW_LINES
  const expanded = long && getS(env, path, "all", () => false)
  const wide = code.split("\n").some((l) => l.length > 80)
  return titled(sf(d, "title") || sf(d, "filename"), [
    lang ? ui.badge({ text: lang, variant: "subtle", mono: true }) : null,
    lines > 1 ? ui.text(`${lines} lines`, { size: 11, color: "text-weaker", tabular: true }) : null,
    wide || wrap ? toggleChip(env, path, "wrap", wrap, "Wrap", wrap ? "Keep long lines on one line" : "Wrap long lines") : null,
    copyButton(env, code, "Copy code"),
  ], [
    codeSurface(ui.code({
      content: code,
      language: lang || undefined,
      lineNumbers: lines > 4,
      wrap,
      maxLines: long && !expanded ? CODE_PREVIEW_LINES : undefined,
      w: "full",
    })),
    long ? moreButton(env, path, expanded, lines, "lines") : null,
  ], { pad: 12, gap: 8 })
}

interface Sgr {
  readonly color?: Color
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
}

/** A terminal's 16 colors as theme inks: red is the theme's danger, green its success, and so on. */
function ansiColor(code: number): Color | undefined {
  switch (code >= 90 ? code - 60 : code) {
    case 30: return "text-weaker"
    case 31: return "status-danger"
    case 32: return "status-success"
    case 33: return "status-warning"
    case 34: return "status-info"
    case 35: return colorOf("purple", 0)
    case 36: return colorOf("cyan", 0)
    case 37: return "text-strong"
    default: return undefined
  }
}

function applySgr(cur: Sgr, params: string): Sgr {
  const codes = params ? params.split(";").map((p) => Number(p) || 0) : [0]
  let s: { -readonly [K in keyof Sgr]: Sgr[K] } = { ...cur }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (c === 0) s = {}
    else if (c === 1) s.bold = true
    else if (c === 2) s.dim = true
    else if (c === 22) s = { ...s, bold: false, dim: false }
    else if (c === 3) s.italic = true
    else if (c === 23) s.italic = false
    else if (c === 4) s.underline = true
    else if (c === 24) s.underline = false
    else if (c === 39) s.color = undefined
    else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) s.color = ansiColor(c)
    else if (c === 38 || c === 48) {
      // Extended colors: 38;5;n (256) or 38;2;r;g;b. Backgrounds (48) are skipped.
      const mode = codes[i + 1]
      if (mode === 5) {
        const n = codes[i + 2] ?? -1
        if (c === 38) s.color = n >= 0 && n < 8 ? ansiColor(30 + n) : n >= 8 && n < 16 ? ansiColor(82 + n) : undefined
        i += 2
      } else if (mode === 2) {
        if (c === 38) {
          const h = (v: number | undefined): string => clamp(Math.round(v ?? 0), 0, 255).toString(16).padStart(2, "0")
          s.color = ui.hex(`#${h(codes[i + 2])}${h(codes[i + 3])}${h(codes[i + 4])}`)
        }
        i += 4
      }
    }
  }
  return s
}

/** Terminal output as lines of styled segments, following SGR color and weight codes across lines. */
function ansiLines(raw: string): UiRichSegment[][] {
  const out: UiRichSegment[][] = [[]]
  let st: Sgr = {}
  const push = (chunk: string): void => {
    stripAnsi(chunk).split("\n").forEach((part, i) => {
      if (i > 0) out.push([])
      if (!part) return
      const line = out[out.length - 1]
      line.push({
        text: part,
        mono: true,
        color: st.color || (st.dim ? "text-weak" : undefined),
        bold: st.bold || undefined,
        italic: st.italic || undefined,
        underline: st.underline || undefined,
      })
    })
  }
  const text = raw.replace(/\r\n?/g, "\n")
  let last = 0
  for (const m of text.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const at = m.index ?? last
    push(text.slice(last, at))
    st = applySgr(st, m[1] || "")
    last = at + m[0].length
  }
  push(text.slice(last))
  while (out.length > 1 && !out[out.length - 1].some((s) => /\S/.test(String(s.text)))) out.pop()
  return out
}

const TERMINAL_TALL_LINES = 20
const TERMINAL_MAX_LINES = 400

function terminalBlock(env: Env, d: Rec, path: string): UiNode {
  const raw = sfOr(d, "content", "text", "output")
  const text = stripAnsi(raw).replace(/\s+$/, "")
  const prompt = sf(d, "prompt")
  const marker = prompt || "$"
  const lines = text ? ansiLines(raw) : []
  const wrap = getS(env, path, "wrap", () => true)
  const tall = lines.length > TERMINAL_TALL_LINES
  const expanded = tall && getS(env, path, "all", () => false)
  const shown = lines.slice(expanded ? -TERMINAL_MAX_LINES * 10 : -TERMINAL_MAX_LINES)
  const lineProps: UiTextProps = { size: 12, selectable: true, wrap, noWrap: !wrap }
  const kids: Child[] = []
  let buf: string[] = []
  const flush = (): void => {
    if (buf.length) kids.push(ui.text(buf.join("\n"), MONO, lineProps))
    buf = []
  }
  for (const segs of shown) {
    const line = segs.map((s) => String(s.text)).join("")
    const isCmd = line.startsWith(`${marker} `) || (line.startsWith("$ ") && !prompt)
    if (isCmd) {
      flush()
      const m = line.startsWith(`${marker} `) ? marker : "$"
      kids.push(ui.rich([
        { text: `${m} `, color: "status-success", mono: true, bold: true },
        { text: line.slice(m.length + 1), mono: true, color: "text-strong" },
      ], lineProps))
    } else if (segs.some((s) => s.color || s.bold || s.italic || s.underline)) {
      // Colored lines draw on their own; plain runs stay one text node.
      flush()
      kids.push(ui.rich(segs, lineProps))
    } else {
      buf.push(line)
    }
  }
  flush()
  if (prompt && !kids.length) kids.push(ui.text(`${prompt} `, MONO, { wrap: true, color: "status-success" }))
  const wide = shown.some((segs) => segs.reduce((n, s) => n + String(s.text).length, 0) > 80)
  return ui.col({ w: "full", radius: 10, fill: "bg-strong", border: "border-weak", clip: true }, [
    ui.row({ w: "full", gap: 6, px: 12, py: 7, align: "center", fill: "surface-1" }, [
      ui.box({ w: 9, h: 9, radius: 5, fill: "avatar-red" }),
      ui.box({ w: 9, h: 9, radius: 5, fill: "avatar-yellow" }),
      ui.box({ w: 9, h: 9, radius: 5, fill: "avatar-green" }),
      ui.text(plain(sf(d, "title") || "Terminal"), { size: 12, color: "text-weak", ml: 6, grow: 1, shrink: true, truncate: true }),
      lines.length > shown.length
        ? ui.text(`last ${shown.length} of ${lines.length} lines`, { size: 11, color: "text-weaker", tabular: true })
        : lines.length > 1 ? ui.text(`${lines.length} lines`, { size: 11, color: "text-weaker", tabular: true }) : null,
      wide || !wrap ? toggleChip(env, path, "wrap", wrap, "Wrap", wrap ? "Keep long lines on one line" : "Wrap long lines") : null,
      tall ? toggleChip(env, path, "all", expanded, expanded ? "Collapse" : "Expand", expanded ? "Scroll inside a short box" : "Show all of the output") : null,
      copyButton(env, text, "Copy output"),
    ]),
    ui.col({
      w: "full",
      gap: 2,
      px: 12,
      py: 10,
      maxH: expanded ? undefined : 380,
      scrollY: !expanded,
      scrollX: !wrap,
      stickBottom: !expanded,
    }, kids),
  ])
}

interface TreeItem {
  readonly name: string
  readonly dir: boolean
  readonly status: string
  readonly kids: TreeItem[]
}

function readTree(raw: unknown, depth: number): TreeItem[] {
  if (depth > 20) return []
  return arr(raw).map((it) => {
    if (typeof it === "string") return { name: it, dir: it.endsWith("/"), status: "", kids: [] }
    const r = rec(it)
    const kids = readTree(r.items !== undefined ? r.items : r.children, depth + 1)
    const type = sf(r, "type").toLowerCase()
    return { name: sfOr(r, "name", "path", "label"), dir: type === "dir" || type === "directory" || type === "folder" || kids.length > 0, status: sf(r, "status").toLowerCase(), kids }
  }).filter((t) => t.name)
}

interface FileStatus {
  readonly text: string
  readonly word: string
  readonly variant: UiBadgeProps["variant"]
  readonly ink: Color
}

const ADDED: FileStatus = { text: "A", word: "added", variant: "success", ink: "status-success" }
const MODIFIED: FileStatus = { text: "M", word: "modified", variant: "warning", ink: "status-warning" }
const DELETED: FileStatus = { text: "D", word: "deleted", variant: "danger", ink: "status-danger" }
const RENAMED: FileStatus = { text: "R", word: "renamed", variant: "accent", ink: "status-info" }

const FILE_STATUS: Record<string, FileStatus> = {
  added: ADDED, new: ADDED, a: ADDED, untracked: ADDED,
  modified: MODIFIED, changed: MODIFIED, m: MODIFIED,
  deleted: DELETED, removed: DELETED, d: DELETED,
  renamed: RENAMED, moved: RENAMED, r: RENAMED,
}

function fileTreeBlock(env: Env, d: Rec, path: string): UiNode | null {
  const items = readTree(d.items !== undefined ? d.items : d.tree, 0)
  if (!items.length) return null
  const closed = getS<string[]>(env, path, "closed", () => [])
  const dirs: string[] = []
  const counts = new Map<FileStatus, number>()
  const survey = (list: TreeItem[], base: string): void => {
    for (const it of list) {
      const id = `${base}/${it.name}`
      if (it.dir) dirs.push(id)
      const st = FILE_STATUS[it.status]
      if (st && !it.dir) counts.set(st, (counts.get(st) || 0) + 1)
      survey(it.kids, id)
    }
  }
  survey(items, "")
  const rows: Child[] = []
  const walk = (list: TreeItem[], depth: number, base: string): void => {
    for (const it of list) {
      if (rows.length >= 500) return
      const id = `${base}/${it.name}`
      const open = closed.indexOf(id) < 0
      const st = FILE_STATUS[it.status]
      const name = it.name.replace(/\/$/, "")
      const gone = st === DELETED
      // A file opens in the app (a workspace path) unless it was deleted or its name is not a path.
      const file = id.replace(/^\/+/, "").replace(/\/{2,}/g, "/")
      const openable = !it.dir && !gone && /^[^\s<>|*?"]+$/.test(file)
      rows.push(ui.row({
        key: `ft${id}`,
        w: "full",
        gap: 6,
        px: 6,
        py: 3,
        pl: 6 + depth * 16,
        radius: 5,
        align: "center",
        hover: it.dir || openable ? "surface-hover" : undefined,
        cursor: it.dir || openable ? "pointer" : undefined,
        role: it.dir ? "button" : openable ? "link" : "listitem",
        label: it.dir ? `${name}, ${open ? "expanded" : "collapsed"}` : st ? `${name}, ${st.word}` : name,
        help: openable ? `Open ${file}` : undefined,
        focusable: it.dir || openable,
        onPress: it.dir
          ? handler(env, () => {
            const cur = getS<string[]>(env, path, "closed", () => [])
            setS(env, path, "closed", cur.indexOf(id) >= 0 ? cur.filter((x) => x !== id) : cur.concat([id]))
          })
          : openable ? handler(env, () => env.host.open(file)) : undefined,
      }, [
        it.dir ? ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak" }) : ui.box({ w: 12 }),
        ui.icon(it.dir ? "folder" : `file:${name}`, { size: 14, color: it.dir ? "icon-base" : undefined }),
        gone
          ? ui.rich([{ text: name, strike: true, color: "status-danger", mono: true }], { size: 12.5, grow: 1, shrink: true, truncate: true, opacity: 0.8 })
          : ui.text(name, {
            size: 12.5,
            color: st ? st.ink : it.dir ? "text-strong" : "text-base",
            grow: 1,
            shrink: true,
            truncate: true,
            mono: !it.dir,
          }),
        st ? ui.badge({ text: st.text, variant: st.variant, mono: true, label: st.word }) : null,
      ]))
      if (it.dir && open) walk(it.kids, depth + 1, id)
    }
  }
  walk(items, 0, "")
  const allOpen = !dirs.some((x) => closed.indexOf(x) >= 0)
  const summary: Child[] = [ADDED, MODIFIED, DELETED, RENAMED].map((st) => {
    const c = counts.get(st)
    return c ? ui.text(`${st.text === "D" ? "−" : st.text === "A" ? "+" : st.text === "M" ? "~" : "→"}${c}`, {
      size: 12, weight: "medium", color: st.ink, tabular: true, help: `${c} ${st.word}`,
    }) : null
  })
  return titled(sf(d, "title"), [
    ...summary,
    dirs.length > 1 ? actionButton({
      text: allOpen ? "Collapse all" : "Expand all",
      tone: "ghost",
      small: true,
      onPress: handler(env, () => setS(env, path, "closed", allOpen ? dirs.slice() : [])),
    }) : null,
  ], [ui.col({ w: "full", gap: 0, role: "list" }, rows)], { pad: 10, gap: 6 })
}

const MERMAID_ZOOM_MIN = 0.5
const MERMAID_ZOOM_MAX = 3
/** Where a pan drag started, by diagram: pointer fraction and the transform origin then. */
const pans = new Map<string, { readonly fx: number; readonly fy: number; readonly ox: number; readonly oy: number }>()

function mermaidBlock(env: Env, d: Rec, path: string): UiNode {
  const code = sfOr(d, "content", "text", "code").trim()
  const heading = sf(d, "title")
  if (!code) return titled(heading, [], [muted("Empty diagram")])
  const zoom = getS(env, path, "zoom", () => 1)
  const origin = getS<{ x: number; y: number }>(env, path, "origin", () => ({ x: 0.5, y: 0 }))
  const source = getS(env, path, "source", () => false)
  const zoomTo = (z: number): void => setS(env, path, "zoom", clamp(Math.round(z * 20) / 20, MERMAID_ZOOM_MIN, MERMAID_ZOOM_MAX))
  const panKey = `${env.key}|${path}`
  // Zoomed in, the diagram scales about its transform origin; dragging moves that origin, which pans
  // across exactly the diagram's extent (origin 0 shows its start, 1 its end).
  const body = source
    ? codeSurface(ui.code({ content: code, language: "mermaid", lineNumbers: code.split("\n").length > 4, maxLines: 30, w: "full" }))
    : ui.box({
      key: `${path}:viewport`,
      w: "full",
      clip: 8,
      cursor: zoom > 1 ? "grab" : undefined,
      help: zoom > 1 ? "Drag to pan" : undefined,
      onDrag: zoom > 1 ? handler(env, (ev) => {
        const fx = ev.fx ?? 0.5
        const fy = ev.fy ?? 0.5
        if (ev.phase === "down") {
          pans.set(panKey, { fx, fy, ox: origin.x, oy: origin.y })
          return
        }
        const start = pans.get(panKey)
        if (!start) return
        if (ev.phase === "up") pans.delete(panKey)
        const k = zoom - 1
        setS(env, path, "origin", { x: clamp(start.ox - (fx - start.fx) / k, 0, 1), y: clamp(start.oy - (fy - start.fy) / k, 0, 1) })
      }) : undefined,
    }, [
      ui.box({ w: "full", scale: zoom, origin: zoom > 1 ? origin : { x: 0.5, y: 0 } }, [
        ui.markdown({ source: "```mermaid\n" + code + "\n```", w: "full" }),
      ]),
    ])
  return titled(heading, [
    source ? null : actionButton({ text: "−", tone: "ghost", small: true, help: "Zoom out", disabled: zoom <= MERMAID_ZOOM_MIN, onPress: handler(env, () => zoomTo(zoom - 0.25)) }),
    source ? null : actionButton({
      text: `${Math.round(zoom * 100)}%`,
      tone: "ghost",
      small: true,
      help: "Reset zoom",
      onPress: handler(env, () => {
        setS(env, path, "origin", { x: 0.5, y: 0 })
        zoomTo(1)
      }),
    }),
    source ? null : actionButton({ text: "+", tone: "ghost", small: true, help: "Zoom in", disabled: zoom >= MERMAID_ZOOM_MAX, onPress: handler(env, () => zoomTo(zoom + 0.25)) }),
    toggleChip(env, path, "source", source, "Source", source ? "Show the diagram" : "Show the Mermaid source"),
    copyButton(env, code, "Copy diagram source"),
  ], [body], { pad: 12, gap: 8 })
}

// ── Text ───────────────────────────────────────────────────────────

function blockquoteBlock(d: Rec): UiNode {
  const attr = sfOr(d, "attribution", "author", "cite")
  return ui.row({ w: "full", gap: 12, align: "stretch", py: 2 }, [
    ui.box({ w: 3, radius: 2, fill: "border-base" }),
    ui.col({ grow: 1, shrink: true, minW: 0, gap: 4 }, [
      rich(sfOr(d, "content", "text"), 13.5, "text-weak"),
      attr ? ui.text(`— ${plain(attr)}`, { size: 12, color: "text-weaker" }, WRAP) : null,
    ]),
  ])
}

function dividerBlock(d: Rec): UiNode {
  const label = sf(d, "label")
  if (!label) return ui.divider({ my: 2 })
  return ui.row({ w: "full", gap: 10, align: "center", my: 2 }, [
    ui.box({ grow: 1, h: 1, fill: "border-weak" }),
    ui.text(plain(label), { size: 11, color: "text-weaker", weight: "medium" }, WRAP),
    ui.box({ grow: 1, h: 1, fill: "border-weak" }),
  ])
}

function separatorBlock(d: Rec): UiNode {
  const label = sf(d, "label")
  const icon = sfOr(d, "icon", "emoji")
  const style = sf(d, "style").toLowerCase()
  const rule = (): UiNode => style === "dashed" || style === "dotted"
    ? ui.canvas({ grow: 1, h: 2, viewBox: [400, 2], shapes: [{ kind: "line", from: [0, 1], to: [400, 1], color: "border-base", width: 1, dash: style === "dotted" ? [1.5, 3] : [6, 4] }] })
    : ui.box({ grow: 1, h: 1, fill: "border-weak" })
  if (!label && !icon) return ui.row({ w: "full", my: 4 }, [rule()])
  return ui.row({ w: "full", gap: 10, align: "center", my: 4 }, [
    rule(),
    iconNode(icon, 13, "icon-weak"),
    label ? ui.text(plain(label), { size: 11, color: "text-weaker", weight: "medium" }, WRAP) : null,
    rule(),
  ])
}

// ── Media ──────────────────────────────────────────────────────────

function isWeb(url: string): boolean {
  return /^(https?:|mailto:)/i.test(url.trim())
}

function linkBlock(env: Env, d: Rec): UiNode {
  const url = sfOr(d, "url", "href")
  const label = sfOr(d, "label", "text", "title") || url
  const desc = sf(d, "description")
  return ui.row({
    w: "full",
    gap: 10,
    px: 12,
    py: 10,
    radius: 10,
    fill: "surface-1",
    border: "border-weak",
    hover: "surface-hover",
    cursor: "pointer",
    align: "center",
    role: "link",
    label: plain(label),
    help: url,
    focusable: Boolean(url),
    hoverGroup: true,
    onPress: url ? handler(env, () => env.host.open(url)) : undefined,
  }, [
    ui.icon(isWeb(url) ? "globe" : "open-file", { size: 15, color: "icon-weak" }),
    ui.col({ grow: 1, shrink: true, gap: 2 }, [
      ui.text(plain(label), { size: 13, weight: "medium", color: "text-interactive", truncate: true }),
      desc ? ui.text(plain(desc), { size: 12, color: "text-weak" }, WRAP) : null,
      label !== url ? ui.text(url, { size: 11, color: "text-weaker", truncate: true }) : null,
    ]),
    url ? ui.box({ revealOnHover: true }, [copyButton(env, url, "Copy link")]) : null,
    ui.icon(isWeb(url) ? "arrow-up-right" : "chevron-right", { size: 13, color: "icon-weaker" }),
  ])
}

function imageBlock(env: Env, d: Rec): UiNode | null {
  const url = sfOr(d, "url", "src")
  if (!url) return null
  const alt = sf(d, "alt")
  const caption = sf(d, "caption")
  const name = url.split(/[\\/]/).pop() || "image"
  env.st.images.push(url)
  const ref = env.host.image(url)
  const w = px(d.width)
  const h = px(d.height)
  const label = alt || caption || name
  const openable = isWeb(url) || /^(\/|~\/|file:)/i.test(url.trim())
  const openOriginal = (): UiNode => actionButton({
    text: "Open",
    tone: "ghost",
    small: true,
    icon: isWeb(url) ? "arrow-up-right" : "open-file",
    help: url,
    onPress: handler(env, () => env.host.open(url)),
  })
  let body: UiNode
  if (!ref.id || (ref.state && ref.state.status === "failed")) {
    // A failed or unsupported image keeps its words: name, alt text, the reason, and a way to the original.
    const why = !ref.id ? "Unsupported image source" : ref.state && ref.state.error ? ref.state.error : ""
    body = ui.row({ w: "full", gap: 10, px: 12, py: 10, radius: 8, fill: "surface-2", border: "border-weak", align: "center", role: "img", label }, [
      ui.icon("outline-photo", { size: 18, color: "icon-weak" }),
      ui.col({ grow: 1, shrink: true, gap: 2 }, [
        ui.text(!ref.id ? `Can't show ${name}` : `Couldn't load ${name}`, { size: 12.5, color: "text-base" }, WRAP),
        alt && alt !== name ? ui.text(plain(alt), WEAK, WRAP) : null,
        why ? ui.text(why, WEAKER, WRAP) : null,
      ]),
      openable ? openOriginal() : null,
    ])
  } else if (!ref.state || ref.state.status === "loading") {
    body = ui.col({ w: "full", maxW: w, h: h || 160, radius: 8, fill: "surface-2", center: true }, [ui.shimmer("Loading image…", WEAK)])
  } else {
    // Sized to fit the card: never wider than asked for (or than the image itself), keeping its shape.
    const nw = ref.state.width || 800
    const nh = ref.state.height || 450
    const natural = nw / Math.max(1, nh)
    const aspect = w && h ? w / h : natural
    const maxW = w || (h ? h * aspect : Math.min(nw, 760))
    body = ui.box({ w: "full", maxW: Math.max(48, maxW), aspect, hoverGroup: true }, [
      // `preview` opens the app's image viewer, with zoom; Escape flies it back.
      ui.image({ image: ref.id, w: "full", h: "full", fit: "contain", radius: 8, preview: true, label, help: "Click to zoom" }),
      openable ? ui.box({ pin: { top: 6, right: 6 }, revealOnHover: true, radius: 7, fill: "bg-base", shadow: "floating" }, [openOriginal()]) : null,
    ])
  }
  return ui.col({ w: "full", gap: 6 }, [body, caption ? ui.text(plain(caption), { size: 12, color: "text-weak" }, WRAP) : null])
}

function videoBlock(env: Env, d: Rec): UiNode | null {
  const url = sfOr(d, "url", "src")
  if (!url) return null
  const src = env.host.video(url, env.st)
  if (src === null) return mediaLink(env, d, "outline-video", "Video")
  const w = px(d.width)
  const h = px(d.height)
  return ui.col({ w: "full", maxW: w || 760, radius: 10, clip: true, fill: "surface-1", border: "border-weak" }, [
    ui.box({ w: "full", aspect: w && h ? w / h : 16 / 9, fill: "#000000", center: true }, [
      src
        ? ui.video({ src, w: "full", h: "full", controls: true, playing: false, muted: false, loop: false, fit: "contain", poster: sf(d, "poster") || undefined, label: mediaName(d, url, "Video") })
        : ui.shimmer("Loading video…", WEAK),
    ]),
    mediaRow(env, d, null, "Video"),
  ])
}

function audioBlock(env: Env, d: Rec): UiNode | null {
  const url = sfOr(d, "url", "src")
  const player = url ? env.host.audio(env.view, url, env.st) : null
  if (!player) return mediaLink(env, d, "outline-audio", "Audio")
  return ui.col({ w: "full", radius: 10, clip: true, fill: "surface-1", border: "border-weak" }, [
    ui.box({ w: "full", h: 330 }, [player]),
    mediaRow(env, d, null, "Audio"),
  ])
}

/** Where an embedded web view can read a PDF: https and loopback directly, files on the session's machine through
 *  its web proxy's preview route. Empty when the web view's URL policy would refuse it. */
function embeddableUrl(url: string): string {
  const u = url.trim()
  if (/^https:\/\//i.test(u) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(u)) return u
  let path = ""
  if (u.startsWith("file://")) {
    try {
      path = decodeURIComponent(u.slice(7).replace(/^localhost/, ""))
    } catch {
      path = ""
    }
  } else if (u.startsWith("/") && !u.startsWith("//")) {
    path = u
  }
  return path ? previewUrl(path) : ""
}

function pdfBlock(env: Env, d: Rec): UiNode | null {
  const url = sfOr(d, "url", "src")
  if (!url) return null
  const name = sfOr(d, "title", "label", "caption") || decodeURIComponent(url.split(/[\\/]/).pop() || "") || "PDF"
  const height = clamp(px(d.height) || 480, 200, 1200)
  const target = embeddableUrl(url)
  const view = target ? env.host.embed(target, height, env.st) : null
  const side = target || url
  let body: UiNode
  if (view && view.id && view.status !== "error" && view.status !== "unavailable") {
    body = ui.box({ w: "full", h: height, radius: 8, clip: true, border: "border-weak", fill: "surface-2" }, [
      ui.embed({ embed: view.id, w: "full", h: "full", radius: 8, label: name }),
      view.status === "loading"
        ? ui.row({ pin: { top: 8, left: 8 }, gap: 6, px: 8, py: 4, radius: 6, fill: "bg-base", align: "center" }, [
            ui.loader({ size: 12 }), ui.text("Loading…", WEAK),
          ])
        : null,
    ])
  } else if (view && (view.status === "creating" || view.status === "loading")) {
    body = ui.col({ w: "full", h: Math.min(height, 200), radius: 8, fill: "surface-2", center: true, gap: 8 }, [
      ui.loader({ size: 16 }), ui.shimmer("Opening the PDF…", WEAK),
    ])
  } else {
    const why = !target
      ? "This address can't be shown inline (only https, this machine, and local files can)."
      : view && view.status === "unavailable"
        ? "This build has no embedded web view."
        : `The PDF didn't load${view && view.error ? `: ${view.error}` : "."}`
    body = ui.row({ w: "full", gap: 8, px: 10, py: 8, radius: 8, fill: "surface-2", align: "center" }, [
      ui.icon("info", { size: 13, color: "icon-weak" }),
      ui.text(why, WEAK, { wrap: true, grow: 1, shrink: true }),
    ])
  }
  return titled(name, [
    actionButton({ text: "Side panel", small: true, icon: "window-analytics", help: "Open in the browser beside the session", onPress: handler(env, () => env.host.openSide(side)) }),
    actionButton({ text: "Open", small: true, icon: isWeb(url) ? "arrow-up-right" : "open-file", help: url, onPress: handler(env, () => env.host.open(url)) }),
    copyButton(env, url, "Copy PDF link"),
  ], [body], { pad: 12, gap: 8 })
}

const mediaName = (d: Rec, url: string, kind: string): string =>
  sfOr(d, "title", "label", "caption") || url.split(/[\\/]/).pop() || kind

function mediaLink(env: Env, d: Rec, icon: IconName, kind: string): UiNode | null {
  if (!sfOr(d, "url", "src")) return null
  return ui.box({ w: "full", radius: 10, fill: "surface-1", border: "border-weak" }, [mediaRow(env, d, icon, kind)])
}

/** A file's name with Copy and Open. The icon opens it too: a video's looks like a play button. */
function mediaRow(env: Env, d: Rec, icon: IconName | null, kind: string): UiNode {
  const url = sfOr(d, "url", "src")
  const name = mediaName(d, url, kind)
  const open = handler(env, () => env.host.open(url))
  return ui.row({ w: "full", gap: 10, px: 12, py: 10, align: "center" }, [
    icon ? ui.box({
      w: 32, h: 32, radius: 8, fill: "surface-2", hover: "surface-hover", press: "surface-press", center: true,
      cursor: "pointer", role: "button", label: `Open ${plain(name)}`, focusable: true, onPress: open,
    }, [ui.icon(icon, { size: 16, color: "icon-base" })]) : null,
    ui.col({ grow: 1, shrink: true, gap: 2 }, [
      ui.text(plain(name), LABEL, { truncate: true }),
      ui.text(`${kind} · ${url}`, { size: 11, color: "text-weaker", truncate: true }),
    ]),
    copyButton(env, url, `Copy ${kind.toLowerCase()} link`),
    actionButton({ text: "Open", tone: "neutral", small: true, icon: isWeb(url) ? "arrow-up-right" : "open-file", help: url, onPress: open }),
  ])
}

const AVATAR_SIZE: Record<string, number> = { sm: 24, md: 32, lg: 44, small: 24, medium: 32, large: 44 }

function avatarNode(env: Env, r: Rec, size: number): UiNode {
  const name = sf(r, "name")
  const src = sfOr(r, "src", "url")
  const initials = sf(r, "initials") || (name ? name.split(/\s+/).filter(Boolean).map((w) => w[0]).join("").slice(0, 2).toUpperCase() : "?")
  if (src) {
    env.st.images.push(src)
    const ref = env.host.image(src)
    if (ref.id && ref.state && ref.state.status === "loaded") {
      return ui.image({ image: ref.id, w: size, h: size, radius: size / 2, fit: "cover", label: name || initials })
    }
  }
  return ui.box({ w: size, h: size, radius: size / 2, fill: avatarColor(name || initials), border: "avatar-ring", center: true, help: name || undefined }, [
    ui.text(initials, { size: Math.round(size * 0.4), weight: "semibold", color: "avatar-text" }, WRAP),
  ])
}

function avatarBlock(env: Env, d: Rec): UiNode {
  const size = AVATAR_SIZE[sf(d, "size").toLowerCase()] || 32
  const list = arr(d.avatars).map(rec)
  if (list.length) {
    return ui.row({ gap: 6, align: "center", wrap: true }, list.map((a) => avatarNode(env, a, size)))
  }
  const name = sf(d, "name")
  return ui.row({ gap: 10, align: "center" }, [
    avatarNode(env, d, size),
    name ? ui.col({ gap: 1 }, [
      ui.text(plain(name), LABEL, WRAP),
      sf(d, "subtitle") || sf(d, "description") ? ui.text(plain(sfOr(d, "subtitle", "description")), WEAK, WRAP) : null,
    ]) : null,
  ])
}
