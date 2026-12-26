// 1-to-1 interactive TUI core, live-filtered kv/table/json/log, unified/split diff,
// wrap-toggle code/terminal, interactive file-tree, keyboard tabs/accordions, live-data, and streaming.

import {
  BoxRenderable,
  CodeRenderable,
  DiffRenderable,
  ImageRenderable,
  RenderableEvents,
  TextAttributes,
  type Renderable,
  type TextChunk,
  type TextTableCellContent,
} from "@opentui/core"
import { isRexAvailable } from "./files.ts"
import {
  arr,
  childBlocks,
  clamp,
  num,
  rec,
  sf,
  sfOr,
  str,
  type Rec,
  type StreamShape,
  type UIBlock,
  type UIPayload,
} from "../gui/parse.ts"
import { parseLiveRequest, renderLiveBlock } from "./live.ts"
import {
  ansiSpansToChunks,
  barString,
  bold,
  buildValidUnifiedDiff,
  chunk,
  compareCells,
  dim,
  inlineRichChunks,
  italic,
  levelColors,
  LOG_LEVELS,
  looksLikeFilePath,
  normalizeLevel,
  parseAnsiLines,
  readLogLines,
  resolveHighlightFiletype,
  stripAnsi,
  trendSymbol,
} from "./theme.ts"
import {
  avatarBlock,
  buttonBlock,
  chartBlock,
  checklistBlock,
  clearChildren,
  commandBlock,
  comparisonBlock,
  countdownBlock,
  formOrWizardBlock,
  gaugeBlock,
  ganttBlock,
  heatmapBlock,
  imageBlock,
  isActivateKey,
  kanbanBlock,
  linkBlock,
  makeActionChip,
  makeCardBox,
  makeCompactSearchBar,
  makeRichText,
  makeText,
  mediaCardBlock,
  ratingBlock,
  sankeyBlock,
  sliderBlock,
  sparklineBlock,
  tagGroupBlock,
  toggleBlock,
  type TuiRenderEnv,
} from "./widgets.ts"
import { makeLinkedMarkdown, makeLinkedTable } from "./links.ts"

const MAX_DEPTH = 10
const TABLE_PREVIEW_ROWS = 15
const CODE_PREVIEW_LINES = 30
const TERMINAL_PREVIEW_LINES = 20
const LOG_PREVIEW_LINES = 60

// ── Core & Status ──────────────────────────────────────────────────

function alertBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const lc = levelColors(palette, normalizeLevel(sf(d, "level") || sf(d, "variant") || "info"))
  const title = sf(d, "title")
  const message = sfOr(d, "message", "content", "body", "text")
  const box = makeCardBox(env, {
    border: ["left", "top", "right", "bottom"],
    borderStyle: "rounded",
    borderColor: lc.fg,
    backgroundColor: lc.bg,
    paddingX: 1,
  })
  if (title) {
    box.add(makeText(env, [bold(`${lc.icon} ${title}`, lc.fg)]))
    if (message) box.add(makeRichText(env, message, palette.text))
  } else {
    const rich = inlineRichChunks(palette, message, palette.text)
    box.add(
      makeText(env, [bold(`${lc.icon} `, lc.fg), ...rich]),
    )
  }
  return box
}

function calloutBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const { palette } = env
  const variant = (sf(d, "variant") || sf(d, "level") || "info").toLowerCase()
  const lc = levelColors(palette, normalizeLevel(variant))
  const title = sf(d, "title") || variant.toUpperCase()
  const body = sfOr(d, "body", "content", "text")
  const nested = childBlocks(d)

  const box = makeCardBox(env, {
    border: ["left"],
    borderStyle: "heavy",
    borderColor: lc.fg,
    backgroundColor: lc.bg,
    paddingX: 1,
    gap: 0,
  })
  box.add(makeText(env, [bold(`${lc.icon} ${title}`, lc.fg)]))
  if (body) box.add(makeRichText(env, body, palette.text))
  appendNested(env, box, nested, path, depth)
  return box
}

function statusBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const lc = levelColors(palette, normalizeLevel(sf(d, "level") || sf(d, "status") || "info"))
  const label = sfOr(d, "label", "title") || "Status"
  const detail = sfOr(d, "detail", "message", "description")
  const box = makeCardBox(env, {
    border: ["left"],
    borderColor: lc.fg,
    backgroundColor: palette.raised,
    paddingX: 1,
  })
  if (detail) {
    const rich = inlineRichChunks(palette, detail, palette.muted)
    box.add(
      makeText(env, [bold(`● ${label}`, lc.fg), dim(" — ", palette.faint), ...rich]),
    )
  } else {
    box.add(makeText(env, [bold(`● ${label}`, lc.fg)]))
  }
  return box
}

function cardBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const { palette } = env
  const icon = sf(d, "icon")
  const title = sf(d, "title")
  const subtitle = sf(d, "subtitle")
  const header = icon && title ? `${icon} ${title}` : title || icon || undefined
  const body = sfOr(d, "body", "content", "text")
  const nested = childBlocks(d)

  const box = makeCardBox(env, { title: header, titleColor: palette.text, gap: 1 })
  if (subtitle) box.add(makeRichText(env, subtitle, palette.muted))
  if (body) box.add(makeRichText(env, body, palette.text))
  appendNested(env, box, nested, path, depth)
  return box
}

function markdownBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const content = sfOr(d, "content", "text", "body")
  return makeLinkedMarkdown(env.ctx.renderer, env.openTarget, {
    content,
    syntaxStyle: env.syntaxStyle,
    treeSitterClient: env.treeSitterClient,
    conceal: true,
    fg: env.palette.text,
  }, { color: env.palette.cyan, cwd: env.cwd })
}

function blockquoteBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const content = sfOr(d, "content", "text")
  const attribution = sfOr(d, "attribution", "author", "cite")
  const box = makeCardBox(env, {
    border: ["left"],
    borderColor: palette.accent,
    paddingX: 1,
  })
  box.add(makeText(env, [italic(content, palette.text)]))
  if (attribution) box.add(makeText(env, [dim(`— ${attribution}`, palette.muted)]))
  return box
}

function dividerBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const label = sf(d, "label")
  const icon = sfOr(d, "icon", "emoji")
  const style = sf(d, "style").toLowerCase()
  const ch = style === "dashed" ? "┄" : style === "dotted" ? "·" : "─"
  const text = icon && label ? `${icon} ${label}` : label || icon
  if (!text) return makeText(env, [dim(ch.repeat(48), palette.border)], { wrapMode: "none" })
  return makeText(env, [dim(`${ch.repeat(4)} `, palette.border), bold(text, palette.muted), dim(` ${ch.repeat(24)}`, palette.border)], {
    wrapMode: "none",
  })
}

// ── Live-Filtered KV & Sortable/Filterable Table ───────────────────

function kvBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const rawList = Array.isArray(d.items) ? d.items : Array.isArray(d.pairs) ? d.pairs : null
  const items: { key: string; value: string }[] = rawList
    ? rawList.map((it) => {
        const r = rec(it)
        const v = r.value !== undefined ? r.value : r.text
        return { key: sfOr(r, "key", "label", "name"), value: v !== null && typeof v === "object" ? JSON.stringify(v) : str(v) }
      })
    : Object.entries(rec(d.data !== undefined ? d.data : d.values)).map(([k, v]) => ({ key: k, value: str(v) }))

  if (items.length === 0) return makeText(env, [dim("(empty)", palette.faint)])

  const title = sf(d, "title")
  const qKey = `${env.key}:${path}:kvQ`
  const searchOpenKey = `${env.key}:${path}:kvSearchOpen`
  if (!env.state.has(searchOpenKey)) env.state.set(searchOpenKey, items.length > 8)

  const outer = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  const headerBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", alignItems: "center", gap: 1, width: "100%" })
  const searchSlot = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  const resultsBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })

  let searchInput: import("@opentui/core").InputRenderable | null = null

  const syncSearchBar = (focus = false): void => {
    const open = env.state.get(searchOpenKey) === true
    if (open && !searchInput) {
      const built = makeCompactSearchBar(env, {
        value: String(env.state.get(qKey) ?? ""),
        placeholder: `Filter ${items.length} items…`,
        onChange: (val) => {
          env.state.set(qKey, val)
          drawHeader()
          drawResults()
          headerBox.requestRender()
          resultsBox.requestRender()
        },
        onClose:
          items.length <= 8
            ? () => {
                env.state.set(qKey, "")
                env.state.set(searchOpenKey, false)
                syncSearchBar(false)
                drawHeader()
                drawResults()
                outer.requestRender()
              }
            : undefined,
      })
      searchInput = built.input
      searchSlot.add(built.box)
    } else if (!open && searchInput) {
      clearChildren(searchSlot)
      searchInput = null
    }
    if (focus && searchInput) searchInput.focus()
  }

  const drawHeader = (): void => {
    clearChildren(headerBox)
    const q = String(env.state.get(qKey) ?? "").trim().toLowerCase()
    const shownCount = q
      ? items.filter((it) => it.key.toLowerCase().includes(q) || it.value.toLowerCase().includes(q)).length
      : items.length
    const open = env.state.get(searchOpenKey) === true
    const hasFilterToggle = items.length > 1 && items.length <= 8
    if (!title && !q && !hasFilterToggle) return

    if (title) headerBox.add(makeText(env, [bold(title, palette.text)], { wrapMode: "none" }))
    if (q) headerBox.add(makeText(env, [dim(`${shownCount} of ${items.length}`, palette.faint)], { wrapMode: "none" }))
    if (hasFilterToggle) {
      headerBox.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))
      headerBox.add(
        makeActionChip(
          env,
          "⌕ Filter",
          () => {
            const next = !open
            env.state.set(searchOpenKey, next)
            if (!next) env.state.set(qKey, "")
            syncSearchBar(next)
            drawHeader()
            drawResults()
            outer.requestRender()
          },
          { active: open || Boolean(q) },
        ),
      )
    }
  }

  const drawResults = (): void => {
    clearChildren(resultsBox)
    const q = String(env.state.get(qKey) ?? "").trim().toLowerCase()
    const shown = q ? items.filter((it) => it.key.toLowerCase().includes(q) || it.value.toLowerCase().includes(q)) : items
    if (shown.length === 0) {
      resultsBox.add(makeText(env, [dim(`Nothing matches "${q}"`, palette.faint)]))
      return
    }
    const rows: TextTableCellContent[][] = shown.map((it) => [
      [bold(it.key, palette.muted)],
      inlineRichChunks(palette, it.value || "—", palette.text),
    ])
    resultsBox.add(
      makeLinkedTable(env.ctx.renderer, env.openTarget, {
        content: rows,
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        cellPaddingX: 1,
        wrapMode: "word",
        columnWidthMode: "full",
      }),
    )
  }

  syncSearchBar(false)
  drawHeader()
  drawResults()
  outer.add(headerBox)
  outer.add(searchSlot)
  outer.add(resultsBox)
  return outer
}

function cellStr(v: unknown): string {
  if (v === null || v === undefined) return ""
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

function tableBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sfOr(d, "title", "caption")
  let cols = arr(d.columns !== undefined ? d.columns : d.headers).map((c) =>
    c && typeof c === "object" ? sfOr(rec(c), "title", "label", "name", "key") : str(c),
  )
  const rawRows = arr(d.rows)
  if (!cols.length && rawRows.length && rawRows.every((r) => r && typeof r === "object" && !Array.isArray(r))) {
    cols = Object.keys(rec(rawRows[0]))
  }
  const rows = rawRows.slice(0, 1000).map((r) => {
    if (Array.isArray(r)) return r.map(cellStr)
    if (r && typeof r === "object") return cols.map((c) => cellStr((r as Rec)[c]))
    return [cellStr(r)]
  })
  const n = Math.max(cols.length, ...rows.map((r) => r.length), 1)
  const numeric = Array.from({ length: n }, (_, i) =>
    rows.length > 0 && rows.every((r) => !r[i] || /^[\s$€£₹+\-−]*[\d,.]+\s*(%|ms|s|[kKmMgGtT][bB]?|x)?\s*$/.test(r[i])),
  )

  const sortKey = `${env.key}:${path}:sort`
  const allKey = `${env.key}:${path}:all`
  const qKey = `${env.key}:${path}:tableQ`
  const searchOpenKey = `${env.key}:${path}:tableSearchOpen`
  if (!env.state.has(searchOpenKey)) env.state.set(searchOpenKey, rows.length > 6)

  const outer = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  const headerBox = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: 1,
    width: "100%",
  })
  const searchSlot = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  const tableBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })

  const toTsv = (): string => [cols, ...rows].filter((r) => r.length).map((r) => r.join("\t")).join("\n")
  const toMd = (): string =>
    [
      `| ${Array.from({ length: n }, (_, i) => cols[i] || "").join(" | ")} |`,
      `| ${Array.from({ length: n }, (_, i) => (numeric[i] ? "---:" : "---")).join(" | ")} |`,
      ...rows.map((r) => `| ${Array.from({ length: n }, (_, i) => r[i] || "").join(" | ")} |`),
    ].join("\n")

  const toggleSortColumn = (colIdx: number): void => {
    const cur = (env.state.get(sortKey) as { col: number; dir: "asc" | "desc" } | undefined) ?? null
    if (cur?.col === colIdx && cur.dir === "desc") {
      env.state.delete(sortKey)
    } else {
      const nextDir: "asc" | "desc" = cur?.col === colIdx && cur.dir === "asc" ? "desc" : "asc"
      env.state.set(sortKey, { col: colIdx, dir: nextDir })
    }
    drawTable()
    tableBox.requestRender()
  }

  let searchInput: import("@opentui/core").InputRenderable | null = null

  const syncSearchBar = (focus = false): void => {
    const open = env.state.get(searchOpenKey) === true
    if (open && !searchInput) {
      const built = makeCompactSearchBar(env, {
        value: String(env.state.get(qKey) ?? ""),
        placeholder: `Filter ${rows.length} rows…`,
        onChange: (val) => {
          env.state.set(qKey, val)
          drawHeader()
          drawTable()
          headerBox.requestRender()
          tableBox.requestRender()
        },
        onClose:
          rows.length <= 6
            ? () => {
                env.state.set(qKey, "")
                env.state.set(searchOpenKey, false)
                syncSearchBar(false)
                drawHeader()
                drawTable()
                outer.requestRender()
              }
            : undefined,
      })
      searchInput = built.input
      searchSlot.add(built.box)
    } else if (!open && searchInput) {
      clearChildren(searchSlot)
      searchInput = null
    }
    if (focus && searchInput) searchInput.focus()
  }

  const getFiltered = (): { readonly filtered: string[][]; readonly q: string; readonly sort: { col: number; dir: "asc" | "desc" } | null } => {
    const sort = (env.state.get(sortKey) as { col: number; dir: "asc" | "desc" } | undefined) ?? null
    const q = String(env.state.get(qKey) ?? "").trim().toLowerCase()
    const filtered = q ? rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q))) : rows.slice()
    if (sort && sort.col >= 0 && sort.col < n) {
      const sign = sort.dir === "asc" ? 1 : -1
      filtered.sort((a, b) => sign * compareCells(a[sort.col] ?? "", b[sort.col] ?? ""))
    }
    return { filtered, q, sort }
  }

  const drawHeader = (): void => {
    clearChildren(headerBox)
    const { filtered, q } = getFiltered()
    const searchOpen = env.state.get(searchOpenKey) === true
    const long = filtered.length > TABLE_PREVIEW_ROWS

    if (title) headerBox.add(makeText(env, [bold(title, palette.text)], { wrapMode: "none" }))
    if (q) headerBox.add(makeText(env, [dim(`${filtered.length} of ${rows.length}`, palette.faint)], { wrapMode: "none" }))
    else if (long) headerBox.add(makeText(env, [dim(`${rows.length} rows`, palette.faint)], { wrapMode: "none" }))

    headerBox.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))

    if (rows.length > 1 && rows.length <= 6) {
      headerBox.add(
        makeActionChip(
          env,
          "⌕ Filter",
          () => {
            const next = !searchOpen
            env.state.set(searchOpenKey, next)
            if (!next) env.state.set(qKey, "")
            syncSearchBar(next)
            drawHeader()
            drawTable()
            outer.requestRender()
          },
          { active: searchOpen || Boolean(q) },
        ),
      )
    }
    headerBox.add(makeActionChip(env, "TSV", () => env.copyText(toTsv(), "TSV")))
    headerBox.add(makeActionChip(env, "MD", () => env.copyText(toMd(), "Markdown table")))
  }

  const drawTable = (): void => {
    clearChildren(tableBox)
    const { filtered, q, sort } = getFiltered()
    const expanded = env.state.get(allKey) === true
    const long = filtered.length > TABLE_PREVIEW_ROWS
    const shown = long && !expanded ? filtered.slice(0, TABLE_PREVIEW_ROWS) : filtered.slice(0, 200)

    if (shown.length === 0) {
      tableBox.add(makeText(env, [dim(`No rows match "${q}"`, palette.faint)]))
      return
    }

    const hasHeader = cols.length > 0
    const content: TextTableCellContent[][] = []
    if (hasHeader) {
      content.push(
        cols.map((c, ci) => {
          const active = sort?.col === ci
          const arrow = active ? (sort.dir === "asc" ? " ↑" : " ↓") : ""
          return [bold(`${c}${arrow}`, active ? palette.accent : palette.text)]
        }),
      )
    }
    for (const r of shown) {
      const rowCells: TextTableCellContent[] = []
      for (let i = 0; i < n; i++) {
        const cell = r[i] ?? ""
        rowCells.push(cell ? inlineRichChunks(palette, cell, palette.text) : [dim("—", palette.faint)])
      }
      content.push(rowCells)
    }

    const table = makeLinkedTable(
      env.ctx.renderer,
      env.openTarget,
      {
        content,
        columnAlignments: numeric.map((isNum) => (isNum ? "right" : "left")),
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        cellPaddingX: 1,
        wrapMode: "word",
        columnWidthMode: "full",
      },
      hasHeader && rows.length > 1
        ? (cell) => {
            if (cell.rowIdx !== 0 || cell.colIdx >= cols.length) return false
            toggleSortColumn(cell.colIdx)
            return true
          }
        : undefined,
    )
    tableBox.add(table)

    if (long) {
      const moreRow = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
      moreRow.add(
        makeActionChip(env, expanded ? "Show fewer" : `Show all ${filtered.length} rows`, () => {
          env.state.set(allKey, !expanded)
          drawTable()
          tableBox.requestRender()
        }),
      )
      tableBox.add(moreRow)
    }
  }

  syncSearchBar(false)
  drawHeader()
  drawTable()
  outer.add(headerBox)
  outer.add(searchSlot)
  outer.add(tableBox)
  return outer
}

// ── Metrics, Progress, Badges, Steps, Lists, Timeline ──────────────

function metricTile(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const label = sf(d, "label")
  const value = sf(d, "value")
  const unit = sf(d, "unit")
  const trend = sf(d, "trend")
  const desc = sf(d, "description")

  const tile = new BoxRenderable(env.ctx.renderer, {
    border: true,
    borderStyle: "rounded",
    borderColor: palette.border,
    backgroundColor: palette.raised,
    paddingX: 1,
    flexDirection: "column",
    flexGrow: 1,
    minWidth: 16,
  })
  if (label) tile.add(makeText(env, [dim(label, palette.muted)]))
  const valChunks: TextChunk[] = [bold(value || "—", palette.text)]
  if (unit) valChunks.push(dim(` ${unit}`, palette.muted))
  if (trend) {
    const tr = trendSymbol(trend)
    const tText = tr.label ? `${tr.symbol} ${tr.label}`.trim() : tr.symbol
    valChunks.push(chunk(` ${tText}`, { fg: levelColors(palette, tr.level).fg }))
  }
  tile.add(makeText(env, valChunks))
  if (desc) tile.add(makeRichText(env, desc, palette.faint))
  return tile
}

function statGroupBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const stats = arr(d.stats !== undefined ? d.stats : d.items).map((s) => rec(s))
  const row = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 1,
    width: "100%",
  })
  for (const s of stats) row.add(metricTile(env, s))
  const title = sf(d, "title")
  if (!title) return row
  const box = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  box.add(makeText(env, [bold(title, env.palette.text)]))
  box.add(row)
  return box
}

function progressBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const label = sf(d, "label")
  const pct = clamp(num(d.percent !== undefined ? d.percent : d.percentage !== undefined ? d.percentage : d.value) ?? 0, 0, 100)
  const desc = sf(d, "description")
  const lc = levelColors(palette, normalizeLevel(sf(d, "level") || "info"))
  const box = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  if (label) box.add(makeText(env, [bold(label, palette.text), dim(` (${Math.round(pct)}%)`, palette.muted)]))
  box.add(makeText(env, [chunk(barString(pct / 100, 32), { fg: lc.fg }), bold(` ${Math.round(pct)}%`, lc.fg)], { wrapMode: "none" }))
  if (desc) box.add(makeRichText(env, desc, palette.muted))
  return box
}

function badgeBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const items = Array.isArray(d.badges) ? d.badges.map((b) => (typeof b === "string" ? { label: b } : rec(b))) : [d]
  const chunks: TextChunk[] = []
  items.forEach((b, i) => {
    const label = sfOr(b, "label", "text")
    if (!label) return
    const lc = levelColors(palette, normalizeLevel(sf(b, "variant") || "neutral"))
    if (i > 0) chunks.push(chunk(" ", {}))
    chunks.push(chunk(` ${label} `, { fg: lc.fg, bg: lc.bg, attributes: TextAttributes.BOLD }))
  })
  return makeText(env, chunks)
}

function stepsBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const title = sf(d, "title")
  const items = (arr(d.items).length > 0 ? arr(d.items) : arr(d.steps)).map((s) => (typeof s === "string" ? { label: s } : rec(s)))
  const doneCount = items.filter((s) => /^(done|complete|completed|success)$/i.test(sf(s, "status"))).length
  const header = title ? `${title} (${doneCount}/${items.length})` : undefined
  const box = makeCardBox(env, { title: header, gap: 0 })
  for (const s of items) {
    const status = sf(s, "status").toLowerCase() || "pending"
    const icon =
      status === "done" || status === "complete" || status === "completed" || status === "success"
        ? "✓"
        : status === "active" || status === "running" || status === "in-progress" || status === "current"
          ? "◉"
          : status === "error" || status === "failed" || status === "fail"
            ? "✕"
            : status === "skipped"
              ? "–"
              : "○"
    const lc = levelColors(palette, normalizeLevel(status))
    const label = sfOr(s, "label", "title", "text")
    const detail = sfOr(s, "detail", "description")
    box.add(makeText(env, [bold(`${icon} `, lc.fg), bold(label, status === "pending" || status === "skipped" ? palette.muted : palette.text)]))
    if (detail) box.add(makeRichText(env, `  ${detail}`, palette.muted))
  }
  return box
}

function listBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const ordered = Boolean(d.ordered)
  const title = sf(d, "title")
  const box = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  if (title) box.add(makeText(env, [bold(title, palette.text)]))
  const addItems = (items: unknown[], indent: number): void => {
    items.forEach((raw, i) => {
      const r = typeof raw === "string" ? { text: raw } : rec(raw)
      const text = sfOr(r, "text", "label", "title")
      const icon = sf(r, "icon")
      const desc = sf(r, "description")
      const pad = "  ".repeat(indent)
      const marker = icon ? `${icon} ` : ordered ? `${i + 1}. ` : indent % 2 ? "◦ " : "• "
      const rich = inlineRichChunks(palette, text, palette.text)
      box.add(
        makeText(env, [dim(pad, palette.faint), bold(marker, palette.accent), ...rich]),
      )
      if (desc) box.add(makeRichText(env, `${pad}  ${desc}`, palette.muted))
      const nested = arr(r.items !== undefined ? r.items : r.children)
      if (nested.length > 0 && indent < 6) addItems(nested, indent + 1)
    })
  }
  addItems(arr(d.items), 0)
  return box
}

function timelineBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const items = (arr(d.items).length > 0 ? arr(d.items) : arr(d.entries)).map((e) => rec(e))
  const box = makeCardBox(env, { title: sf(d, "title") || undefined })
  items.forEach((item, idx) => {
    const lc = levelColors(palette, normalizeLevel(sf(item, "status") || "info"))
    const label = sfOr(item, "label", "title")
    const date = sfOr(item, "date", "time")
    const desc = sfOr(item, "description", "body")
    const chunks: TextChunk[] = [bold("● ", lc.fg), bold(label, palette.text)]
    if (date) chunks.push(dim(`  ${date}`, palette.faint))
    box.add(makeText(env, chunks))
    const rail = idx < items.length - 1 ? "│ " : "  "
    if (desc) {
      const rich = inlineRichChunks(palette, desc, palette.muted)
      box.add(
        makeText(env, [dim(rail, palette.border), ...rich]),
      )
    }
  })
  return box
}

// ── Code, Diff (Unified/Split Toggle), ANSI Terminal, File Tree ────

function codeBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sfOr(d, "title", "filename")
  const lang = sfOr(d, "language", "lang")
  const content = sfOr(d, "code", "content", "text").replace(/\n+$/, "")
  const allLines = content ? content.split("\n") : []
  const long = allLines.length > CODE_PREVIEW_LINES
  const allKey = `${env.key}:${path}:codeAll`
  const wrapKey = `${env.key}:${path}:codeWrap`
  if (!env.state.has(wrapKey)) env.state.set(wrapKey, d.wrap === true)

  const box = makeCardBox(env, {
    title: title ? (lang ? `${title} (${lang})` : title) : lang || "Code",
    backgroundColor: palette.raised,
  })
  const draw = (): void => {
    clearChildren(box)
    const expanded = env.state.get(allKey) === true
    const wrap = env.state.get(wrapKey) === true
    const shown = long && !expanded ? allLines.slice(0, CODE_PREVIEW_LINES).join("\n") : content
    box.add(
      new CodeRenderable(env.ctx.renderer, {
        content: shown,
        filetype: resolveHighlightFiletype(title, lang),
        syntaxStyle: env.syntaxStyle,
        treeSitterClient: env.treeSitterClient,
        conceal: false,
        wrapMode: wrap ? "word" : "none",
        fg: palette.text,
      }),
    )
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    if (long) {
      actions.add(
        makeActionChip(env, expanded ? "Show fewer lines" : `Show all ${allLines.length} lines`, () => {
          env.state.set(allKey, !expanded)
          draw()
          box.requestRender()
        }),
      )
    }
    actions.add(
      makeActionChip(
        env,
        wrap ? "Wrap ●" : "Wrap",
        () => {
          env.state.set(wrapKey, !wrap)
          draw()
          box.requestRender()
        },
        { active: wrap },
      ),
    )
    if (title && looksLikeFilePath(title, true)) {
      actions.add(makeActionChip(env, `Open ${title}`, () => env.openTarget(title)))
    }
    actions.add(makeActionChip(env, "Copy", () => env.copyText(content, "code")))
    box.add(actions)
  }
  draw()
  return box
}

function diffBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Diff"
  const diff = sfOr(d, "content", "text", "diff")
  const lang = sf(d, "language")
  const viewKey = `${env.key}:${path}:diffView`
  if (!env.state.has(viewKey)) env.state.set(viewKey, sf(d, "view").toLowerCase() === "split" ? "split" : "unified")

  const box = makeCardBox(env, { title })
  const draw = (): void => {
    clearChildren(box)
    const view = env.state.get(viewKey) === "split" ? "split" : "unified"
    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    bar.add(
      makeActionChip(
        env,
        "Unified",
        () => {
          env.state.set(viewKey, "unified")
          draw()
          box.requestRender()
        },
        { active: view === "unified" },
      ),
    )
    bar.add(
      makeActionChip(
        env,
        "Split",
        () => {
          env.state.set(viewKey, "split")
          draw()
          box.requestRender()
        },
        { active: view === "split" },
      ),
    )
    bar.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))
    if (title && looksLikeFilePath(title, true)) {
      bar.add(makeActionChip(env, `Open ${title}`, () => env.openTarget(title)))
    }
    bar.add(makeActionChip(env, "Copy diff", () => env.copyText(diff, "diff")))
    box.add(bar)

    box.add(
      new DiffRenderable(env.ctx.renderer, {
        diff: buildValidUnifiedDiff(diff.replace(/\r\n/g, "\n").split("\n"), title) || diff,
        view,
        filetype: resolveHighlightFiletype(title, lang),
        syntaxStyle: env.syntaxStyle,
        treeSitterClient: env.treeSitterClient,
        conceal: false,
        fg: palette.text,
        addedBg: palette.diffAddedBg,
        removedBg: palette.diffRemovedBg,
        contextBg: palette.diffContextBg,
        addedSignColor: palette.diffAddedSign,
        removedSignColor: palette.diffRemovedSign,
        lineNumberFg: palette.diffLineNumber,
        showLineNumbers: true,
      }),
    )
  }
  draw()
  return box
}

function terminalBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Terminal"
  const prompt = sf(d, "prompt")
  const marker = prompt || "$"
  const raw = sfOr(d, "content", "text", "output")
  const plainText = stripAnsi(raw).replace(/\s+$/, "")
  const lines = plainText ? parseAnsiLines(raw) : []
  const tall = lines.length > TERMINAL_PREVIEW_LINES
  const allKey = `${env.key}:${path}:termAll`
  const wrapKey = `${env.key}:${path}:termWrap`
  if (!env.state.has(wrapKey)) env.state.set(wrapKey, true)

  const box = makeCardBox(env, { title: `${title}${lines.length > 1 ? ` (${lines.length} lines)` : ""}`, backgroundColor: palette.raised })
  const draw = (): void => {
    clearChildren(box)
    const expanded = env.state.get(allKey) === true
    const wrap = env.state.get(wrapKey) !== false
    const shown = tall && !expanded ? lines.slice(-TERMINAL_PREVIEW_LINES) : lines.slice(-400)
    if (shown.length === 0 && prompt) {
      box.add(makeText(env, [bold(`${prompt} `, palette.success)]))
    }
    for (const segs of shown) {
      const fullLine = segs.map((s) => s.text).join("")
      if (fullLine.startsWith(`${marker} `) || (!prompt && fullLine.startsWith("$ "))) {
        const m = fullLine.startsWith(`${marker} `) ? marker : "$"
        box.add(makeText(env, [bold(`${m} `, palette.success), bold(fullLine.slice(m.length + 1), palette.text)], { wrapMode: wrap ? "char" : "none" }))
      } else {
        box.add(makeText(env, ansiSpansToChunks(palette, segs), { wrapMode: wrap ? "char" : "none" }))
      }
    }
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    if (tall) {
      actions.add(
        makeActionChip(env, expanded ? "Collapse" : `Show all ${lines.length} lines`, () => {
          env.state.set(allKey, !expanded)
          draw()
          box.requestRender()
        }),
      )
    }
    actions.add(
      makeActionChip(
        env,
        wrap ? "Wrap ●" : "Wrap",
        () => {
          env.state.set(wrapKey, !wrap)
          draw()
          box.requestRender()
        },
        { active: wrap },
      ),
    )
    if (plainText) actions.add(makeActionChip(env, "Copy", () => env.copyText(plainText, "terminal output")))
    box.add(actions)
  }
  draw()
  return box
}

interface TreeNode {
  readonly name: string
  readonly dir: boolean
  readonly status: string
  readonly kids: TreeNode[]
}

function readTree(raw: unknown, depth: number): TreeNode[] {
  if (depth > 20) return []
  return arr(raw)
    .map((it) => {
      if (typeof it === "string") return { name: it, dir: it.endsWith("/"), status: "", kids: [] }
      const r = rec(it)
      const kids = readTree(r.items !== undefined ? r.items : r.children, depth + 1)
      const t = sf(r, "type").toLowerCase()
      return {
        name: sfOr(r, "name", "path", "label"),
        dir: t === "dir" || t === "directory" || t === "folder" || kids.length > 0,
        status: sf(r, "status").toLowerCase(),
        kids,
      }
    })
    .filter((n) => n.name)
}

function fileTreeBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Files"
  const roots = readTree(d.items !== undefined ? d.items : d.tree, 0)
  const closedKey = `${env.key}:${path}:closed`
  if (!env.state.has(closedKey)) env.state.set(closedKey, new Set<string>())

  const allDirs: string[] = []
  const counts = { added: 0, modified: 0, deleted: 0, renamed: 0 }
  const survey = (list: TreeNode[], base: string): void => {
    for (const it of list) {
      const id = base ? `${base}/${it.name.replace(/\/$/, "")}` : it.name.replace(/\/$/, "")
      if (it.dir) allDirs.push(id)
      else if (/^(added|new|a|untracked)$/.test(it.status)) counts.added++
      else if (/^(modified|changed|m)$/.test(it.status)) counts.modified++
      else if (/^(deleted|removed|d)$/.test(it.status)) counts.deleted++
      else if (/^(renamed|moved|r)$/.test(it.status)) counts.renamed++
      survey(it.kids, id)
    }
  }
  survey(roots, "")

  const summaryParts = [
    counts.added ? `+${counts.added}` : "",
    counts.modified ? `~${counts.modified}` : "",
    counts.deleted ? `-${counts.deleted}` : "",
    counts.renamed ? `→${counts.renamed}` : "",
  ].filter(Boolean)

  const box = makeCardBox(env, { title: summaryParts.length ? `${title} (${summaryParts.join(" ")})` : title })
  const draw = (): void => {
    clearChildren(box)
    const closed = env.state.get(closedKey) as Set<string>

    if (allDirs.length > 1) {
      const allOpen = !allDirs.some((id) => closed.has(id))
      const top = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
      top.add(
        makeActionChip(env, allOpen ? "Collapse all" : "Expand all", () => {
          closed.clear()
          if (allOpen) for (const id of allDirs) closed.add(id)
          draw()
          box.requestRender()
        }),
      )
      box.add(top)
    }

    const walk = (nodes: TreeNode[], prefix: string, base: string, depth: number): void => {
      nodes.forEach((n, idx) => {
        const isLast = idx === nodes.length - 1
        const branch = isLast ? "└─ " : "├─ "
        const cleanName = n.name.replace(/\/$/, "")
        const fullRel = base ? `${base}/${cleanName}` : cleanName
        const isOpen = !closed.has(fullRel)
        const isDeleted = /^(deleted|removed|d)$/.test(n.status)
        const chunks: TextChunk[] = [
          dim(`${prefix}${branch}`, palette.border),
          chunk(n.dir ? (isOpen ? "▾ " : "▸ ") : "  ", { fg: palette.accent }),
          chunk(n.dir ? `${cleanName}/` : cleanName, {
            fg: isDeleted ? palette.error : n.dir ? palette.accent : palette.cyan,
            attributes: isDeleted ? TextAttributes.STRIKETHROUGH : !n.dir ? TextAttributes.UNDERLINE : 0,
          }),
        ]
        if (n.status) {
          const badge = /^(added|new|a|untracked)$/.test(n.status)
            ? { t: " A", c: palette.success }
            : isDeleted
              ? { t: " D", c: palette.error }
              : /^(renamed|moved|r)$/.test(n.status)
                ? { t: " R", c: palette.info }
                : { t: " M", c: palette.warning }
          chunks.push(bold(badge.t, badge.c))
        }
        box.add(
          makeText(env, chunks, {
            wrapMode: "none",
            onClick: n.dir
              ? () => {
                  if (closed.has(fullRel)) closed.delete(fullRel)
                  else closed.add(fullRel)
                  draw()
                  box.requestRender()
                }
              : !isDeleted
                ? () => env.openTarget(fullRel)
                : undefined,
          }),
        )
        if (n.dir && isOpen && n.kids.length > 0 && depth < 8) {
          walk(n.kids, prefix + (isLast ? "   " : "│  "), fullRel, depth + 1)
        }
      })
    }
    walk(roots, "", "", 0)
  }
  draw()
  return box
}

function mermaidBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Mermaid Diagram"
  const code = sfOr(d, "content", "text", "code").trim()
  const srcKey = `${env.key}:${path}:mermaidSrc`

  const box = makeCardBox(env, { title, backgroundColor: palette.raised })
  const draw = (): void => {
    clearChildren(box)
    const showSource = env.state.get(srcKey) === true
    if (showSource) {
      box.add(
        new CodeRenderable(env.ctx.renderer, {
          content: code,
          filetype: "mermaid",
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          fg: palette.text,
        }),
      )
    } else {
      const edges = code
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !/^(graph|flowchart|sequenceDiagram|stateDiagram|classDiagram|erDiagram|subgraph|end)\b/i.test(l))
      if (edges.length > 0 && edges.some((e) => /-->|->|==>|--/.test(e))) {
        for (const e of edges) {
          const pretty = e.replace(/-->/g, " ──▶ ").replace(/==>/g, " ══▶ ").replace(/->/g, " ─▶ ")
          box.add(makeText(env, [chunk("  ", {}), chunk(pretty, { fg: palette.accent })]))
        }
      } else {
        box.add(
          new CodeRenderable(env.ctx.renderer, {
            content: code,
            filetype: "mermaid",
            syntaxStyle: env.syntaxStyle,
            treeSitterClient: env.treeSitterClient,
            fg: palette.text,
          }),
        )
      }
    }
    const actions = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
    actions.add(
      makeActionChip(
        env,
        showSource ? "Diagram view" : "Source",
        () => {
          env.state.set(srcKey, !showSource)
          draw()
          box.requestRender()
        },
        { active: showSource },
      ),
    )
    actions.add(makeActionChip(env, "Copy", () => env.copyText(code, "Mermaid source")))
    box.add(actions)
  }
  draw()
  return box
}

// ── Live-Searched Collapsible JSON Tree ────────────────────────────

function jsonBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "JSON"
  let value: unknown
  let raw = ""
  let parseErr = ""
  if (d.data !== undefined) {
    value = d.data
    try {
      raw = JSON.stringify(value, null, 2) ?? "null"
    } catch {
      raw = String(value)
    }
  } else {
    raw = sfOr(d, "content", "text", "json")
    try {
      value = JSON.parse(raw)
    } catch (err) {
      parseErr = err instanceof Error ? err.message : String(err)
    }
  }
  if (parseErr) return codeBlock(env, { title: `${title} (parse error)`, language: "json", code: raw }, path)

  const openDepth = num(d.expanded_depth) ?? 2
  const openKey = `${env.key}:${path}:jsonOpen`
  const rawKey = `${env.key}:${path}:jsonRaw`
  const qKey = `${env.key}:${path}:jsonQ`

  const containers: { path: string; depth: number }[] = []
  const collect = (v: unknown, p: string, depth: number): void => {
    if (depth > 32 || containers.length > 500) return
    if (Array.isArray(v) && v.length > 0) {
      containers.push({ path: p, depth })
      v.forEach((item, i) => collect(item, `${p}[${i}]`, depth + 1))
    } else if (v && typeof v === "object" && Object.keys(v as Rec).length > 0) {
      containers.push({ path: p, depth })
      for (const [k, item] of Object.entries(v as Rec)) collect(item, `${p}.${k}`, depth + 1)
    }
  }
  collect(value, "$", 0)
  if (!env.state.has(openKey)) {
    env.state.set(openKey, new Set(containers.filter((c) => c.depth < openDepth).map((c) => c.path)))
  }

  const box = makeCardBox(env, { title, backgroundColor: palette.raised, gap: 0 })
  const bodyBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })

  const { box: searchBox } = makeCompactSearchBar(env, {
    value: String(env.state.get(qKey) ?? ""),
    placeholder: "Filter JSON keys & values…",
    onChange: (val) => {
      env.state.set(qKey, val)
      drawBody()
      bodyBox.requestRender()
    },
  })
  box.add(searchBox)

  const matchesSubtree = (v: unknown, keyLabel: string | undefined, q: string, depth: number): boolean => {
    if (!q || depth > 24) return true
    if (keyLabel && keyLabel.toLowerCase().includes(q)) return true
    if (v === null || typeof v !== "object") return String(v).toLowerCase().includes(q)
    if (Array.isArray(v)) return v.some((item, i) => matchesSubtree(item, String(i), q, depth + 1))
    return Object.entries(v as Rec).some(([k, item]) => matchesSubtree(item, k, q, depth + 1))
  }

  const drawBody = (): void => {
    clearChildren(bodyBox)
    const rawView = env.state.get(rawKey) === true
    const open = env.state.get(openKey) as Set<string>
    const q = String(env.state.get(qKey) ?? "").trim().toLowerCase()

    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1, flexWrap: "wrap" })
    if (!rawView && containers.length > 0) {
      bar.add(
        makeActionChip(env, "Expand all", () => {
          for (const c of containers) open.add(c.path)
          drawBody()
          bodyBox.requestRender()
        }),
      )
      bar.add(
        makeActionChip(env, "Collapse all", () => {
          open.clear()
          open.add("$")
          drawBody()
          bodyBox.requestRender()
        }),
      )
    }
    bar.add(
      makeActionChip(
        env,
        rawView ? "Tree" : "Raw",
        () => {
          env.state.set(rawKey, !rawView)
          drawBody()
          bodyBox.requestRender()
        },
        { active: rawView },
      ),
    )
    bar.add(makeActionChip(env, "Copy", () => env.copyText(raw, "JSON")))
    bodyBox.add(bar)

    if (rawView) {
      bodyBox.add(
        new CodeRenderable(env.ctx.renderer, {
          content: raw,
          filetype: "json",
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
        }),
      )
      return
    }

    let rendered = 0
    const walk = (v: unknown, keyLabel: string | undefined, p: string, depth: number): void => {
      if (rendered >= 150) return
      if (q && !matchesSubtree(v, keyLabel, q, depth)) return
      rendered++
      const indent = "  ".repeat(depth)
      const isArr = Array.isArray(v)
      const isObj = !isArr && v !== null && typeof v === "object"
      const isContainer = isArr || isObj
      const entries: [string, unknown][] = isArr
        ? (v as unknown[]).map((x, i) => [String(i), x])
        : isObj
          ? Object.entries(v as Rec)
          : []

      if (isContainer) {
        const isOpen = open.has(p) || Boolean(q)
        const countStr = isArr ? `${entries.length} items` : `${entries.length} keys`
        const summary = isOpen ? (isArr ? "[" : "{") : isArr ? `[…] (${countStr})` : `{…} (${countStr})`
        const chunks: TextChunk[] = [
          dim(indent, palette.faint),
          chunk(isOpen ? "▾ " : "▸ ", { fg: palette.accent }),
          ...(keyLabel !== undefined ? [bold(keyLabel, palette.text), dim(": ", palette.faint)] : []),
          dim(summary, palette.muted),
        ]
        bodyBox.add(
          makeText(env, chunks, {
            onClick: () => {
              if (open.has(p)) open.delete(p)
              else open.add(p)
              drawBody()
              bodyBox.requestRender()
            },
          }),
        )
        if (isOpen) {
          for (const [k, item] of entries.slice(0, 60)) {
            walk(item, isArr ? `[${k}]` : k, isArr ? `${p}[${k}]` : `${p}.${k}`, depth + 1)
          }
          if (entries.length > 60) {
            bodyBox.add(makeText(env, [dim(`${indent}  … ${entries.length - 60} more`, palette.faint)]))
          }
        }
      } else {
        const fg =
          typeof v === "string"
            ? palette.success
            : typeof v === "number"
              ? palette.info
              : typeof v === "boolean"
                ? palette.warning
                : palette.faint
        const valText = typeof v === "string" ? JSON.stringify(v) : String(v ?? "null")
        bodyBox.add(
          makeText(env, [
            dim(`${indent}  `, palette.faint),
            ...(keyLabel !== undefined ? [bold(keyLabel, palette.text), dim(": ", palette.faint)] : []),
            chunk(valText, { fg }),
          ]),
        )
      }
    }
    walk(value, undefined, "$", 0)
    if (rendered === 0) bodyBox.add(makeText(env, [dim(`No JSON matches for "${q}"`, palette.faint)]))
  }

  drawBody()
  box.add(bodyBox)
  return box
}

// ── Live-Searched & Level-Filtered Log Block ───────────────────────

function logBlock(env: TuiRenderEnv, d: Rec, path: string): Renderable {
  const { palette } = env
  const title = sf(d, "title") || "Log"
  const lines = readLogLines(d)
  if (lines.length === 0) return makeText(env, [dim("(empty log)", palette.faint)])

  const counts: Record<string, number> = {}
  for (const l of lines) counts[l.level || "other"] = (counts[l.level || "other"] || 0) + 1
  const hiddenKey = `${env.key}:${path}:logHidden`
  const allKey = `${env.key}:${path}:logAll`
  const wrapKey = `${env.key}:${path}:logWrap`
  const qKey = `${env.key}:${path}:logQ`
  if (!env.state.has(hiddenKey)) env.state.set(hiddenKey, new Set<string>())
  if (!env.state.has(wrapKey)) env.state.set(wrapKey, true)

  const box = makeCardBox(env, { title: `${title} (${lines.length})`, backgroundColor: palette.raised, gap: 0 })
  const bodyBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })

  const { box: searchBox } = makeCompactSearchBar(env, {
    value: String(env.state.get(qKey) ?? ""),
    placeholder: "Search log lines…",
    onChange: (val) => {
      env.state.set(qKey, val)
      drawBody()
      bodyBox.requestRender()
    },
  })
  box.add(searchBox)

  const plainLog = lines.map((l) => [l.time, l.level.toUpperCase(), l.source, l.message].filter(Boolean).join(" ")).join("\n")

  const drawBody = (): void => {
    clearChildren(bodyBox)
    const hidden = env.state.get(hiddenKey) as Set<string>
    const showAll = env.state.get(allKey) === true
    const wrap = env.state.get(wrapKey) !== false
    const q = String(env.state.get(qKey) ?? "").trim().toLowerCase()

    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    const presentLevels = [...LOG_LEVELS, "other"].filter((k) => counts[k])
    if (presentLevels.length > 1) {
      for (const lv of presentLevels) {
        const off = hidden.has(lv)
        bar.add(
          makeActionChip(
            env,
            `${off ? "○" : "●"} ${lv} ${counts[lv]}`,
            () => {
              if (hidden.has(lv)) hidden.delete(lv)
              else hidden.add(lv)
              drawBody()
              bodyBox.requestRender()
            },
            { active: !off },
          ),
        )
      }
    }
    bar.add(
      makeActionChip(
        env,
        wrap ? "Wrap ●" : "Wrap",
        () => {
          env.state.set(wrapKey, !wrap)
          drawBody()
          bodyBox.requestRender()
        },
        { active: wrap },
      ),
    )
    bar.add(makeActionChip(env, "Copy", () => env.copyText(plainLog, "log")))
    bodyBox.add(bar)

    const filtered = lines.filter((l) => {
      if (hidden.has(l.level || "other")) return false
      if (!q) return true
      return (
        l.message.toLowerCase().includes(q) ||
        l.source.toLowerCase().includes(q) ||
        l.time.toLowerCase().includes(q) ||
        l.level.includes(q)
      )
    })
    const visible = showAll ? filtered : filtered.slice(-LOG_PREVIEW_LINES)
    if (visible.length === 0) {
      bodyBox.add(makeText(env, [dim(q ? `No lines match "${q}"` : "Every level is filtered out", palette.faint)]))
    }
    for (const l of visible) {
      const lc = levelColors(palette, normalizeLevel(l.level || "neutral"))
      const chunks: TextChunk[] = []
      if (l.time) chunks.push(dim(`${l.time} `, palette.faint))
      if (l.level) chunks.push(bold(`${l.level.toUpperCase().padEnd(5)} `, lc.fg))
      if (l.source) chunks.push(dim(`[${l.source}] `, palette.muted))
      chunks.push(chunk(l.message, { fg: l.level === "error" || l.level === "fatal" ? palette.error : palette.text }))
      bodyBox.add(makeText(env, chunks, { wrapMode: wrap ? "word" : "none" }))
    }

    if (filtered.length > LOG_PREVIEW_LINES) {
      const more = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", gap: 1 })
      more.add(
        makeActionChip(env, showAll ? "Show recent" : `Show all ${filtered.length} lines`, () => {
          env.state.set(allKey, !showAll)
          drawBody()
          bodyBox.requestRender()
        }),
      )
      bodyBox.add(more)
    }
  }

  drawBody()
  box.add(bodyBox)
  return box
}

// ── Layout Containers (Grid, Flex, Keyboard Tabs & Accordion) ──────

function appendNested(env: TuiRenderEnv, parent: BoxRenderable, blocks: readonly UIBlock[], path: string, depth: number): void {
  if (depth >= MAX_DEPTH) return
  blocks.forEach((b, i) => {
    parent.add(env.renderBlock(b, `${path}.${i}`, depth + 1))
  })
}

function gridBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const blocks = childBlocks(d)
  const cols = clamp(Math.floor(num(d.columns) ?? 2), 1, 4)
  const row = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 1,
    width: "100%",
  })
  blocks.forEach((b, i) => {
    const cell = new BoxRenderable(env.ctx.renderer, {
      flexGrow: 1,
      minWidth: cols >= 3 ? 20 : 28,
      flexDirection: "column",
    })
    cell.add(env.renderBlock(b, `${path}.g${i}`, depth + 1))
    row.add(cell)
  })
  return row
}

function flexBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const direction = /^row/i.test(sf(d, "direction")) ? "row" : "column"
  const wrap = d.wrap === false ? "no-wrap" : "wrap"
  const box = new BoxRenderable(env.ctx.renderer, {
    flexDirection: direction,
    flexWrap: direction === "row" ? wrap : undefined,
    gap: 1,
    width: "100%",
  })
  appendNested(env, box, childBlocks(d), `${path}.f`, depth)
  return box
}

function tabsBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const { palette } = env
  const tabs = arr(d.tabs).map((t) => rec(t))
  if (tabs.length === 0) return makeText(env, [dim("(empty tabs)", palette.faint)])

  const stateKey = `${env.key}:${path}:tab`
  if (!env.state.has(stateKey)) env.state.set(stateKey, clamp(Math.floor(num(d.active) ?? 0), 0, tabs.length - 1))

  const outer = makeCardBox(env, { gap: 1 })
  const draw = (): void => {
    clearChildren(outer)
    const active = clamp(Number(env.state.get(stateKey) ?? 0), 0, tabs.length - 1)
    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1 })
    const selectTab = (idx: number): void => {
      const clamped = ((idx % tabs.length) + tabs.length) % tabs.length
      if (clamped === active) return
      env.state.set(stateKey, clamped)
      draw()
      outer.requestRender()
    }
    tabs.forEach((t, i) => {
      const isCur = i === active
      const lbl = sfOr(t, "label", "title") || `Tab ${i + 1}`
      const badge = sf(t, "badge")
      const fullLabel = badge ? `${lbl} (${badge})` : lbl
      const tabBtn = new BoxRenderable(env.ctx.renderer, {
        border: ["bottom"],
        borderColor: isCur ? palette.accent : palette.border,
        focusedBorderColor: palette.accent,
        backgroundColor: isCur ? palette.raisedHigh : undefined,
        paddingX: 1,
        focusable: true,
        onMouseOver: () => {
          if (!isCur) {
            tabBtn.backgroundColor = palette.raised
            tabBtn.requestRender()
          }
        },
        onMouseOut: () => {
          if (!isCur) {
            tabBtn.backgroundColor = undefined
            tabBtn.requestRender()
          }
        },
        onMouseUp: (ev) => {
          ev.stopPropagation()
          selectTab(i)
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            selectTab(i)
          } else if (key.name === "right") {
            key.preventDefault()
            key.stopPropagation()
            selectTab(active + 1)
          } else if (key.name === "left") {
            key.preventDefault()
            key.stopPropagation()
            selectTab(active - 1)
          }
        },
      })
      tabBtn.add(makeText(env, [isCur ? bold(fullLabel, palette.accent) : dim(fullLabel, palette.muted)], { wrapMode: "none" }))
      bar.add(tabBtn)
    })
    outer.add(bar)

    const current = tabs[active]
    const content = sfOr(current, "content", "body", "text")
    if (content) outer.add(makeRichText(env, content, palette.text))
    appendNested(env, outer, childBlocks(current), `${path}.t${active}`, depth)
  }
  draw()
  return outer
}

function accordionBlock(env: TuiRenderEnv, d: Rec, path: string, depth: number): Renderable {
  const { palette } = env
  const title = sfOr(d, "title", "label") || "Details"
  const badge = sf(d, "badge")
  const stateKey = `${env.key}:${path}:open`
  if (!env.state.has(stateKey)) env.state.set(stateKey, Boolean(d.open))

  const outer = makeCardBox(env, { gap: 0 })
  const draw = (): void => {
    clearChildren(outer)
    const open = env.state.get(stateKey) === true
    const toggle = (): void => {
      env.state.set(stateKey, !open)
      draw()
      outer.requestRender()
    }
    const header = new BoxRenderable(env.ctx.renderer, {
      focusable: true,
      onMouseOver: () => {
        header.backgroundColor = palette.raised
        header.requestRender()
      },
      onMouseOut: () => {
        header.backgroundColor = undefined
        header.requestRender()
      },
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
    header.add(
      makeText(env, [
        bold(`${open ? "▾" : "▸"} ${title}`, palette.accent),
        ...(badge ? [dim(` (${badge})`, palette.muted)] : []),
      ]),
    )
    outer.add(header)
    if (open) {
      const content = sfOr(d, "content", "text", "body")
      if (content) outer.add(makeRichText(env, content, palette.text))
      appendNested(env, outer, childBlocks(d), `${path}.a`, depth)
    }
  }
  draw()
  return outer
}

// ── Dispatch (including Live Data wrapper) & Envelope ──────────────

function mcpAppBlock(env: TuiRenderEnv, d: Rec): Renderable {
  const { palette } = env
  const session = sfOr(d, "session", "session_id", "sessionID")
  const message = sfOr(d, "message", "message_id", "messageID")
  const call = sfOr(d, "call", "call_id", "callID")
  const title = sf(d, "title") || sf(d, "tool") || "MCP App"
  const server = sf(d, "server") || "mcp"
  const proxy = (process.env.OPENCODE_PROXY_URL || "http://127.0.0.1:4096").replace(/\/+$/, "")
  const explicitUrl = sf(d, "url")
  const theme = env.ctx.themeMode === "light" ? "light" : "dark"
  const destLabel = isRexAvailable() ? "Rex" : "browser"

  const params = session && message && call ? new URLSearchParams({ session, message, call }) : null
  const popoutUrl = explicitUrl || (params ? `${proxy}/_inline-ui/mcp-app/view?${params.toString()}` : "")
  const snapUrl = params
    ? `${proxy}/_inline-ui/mcp-app/snapshot?${params.toString()}&theme=${theme}&w=900`
    : ""

  if (!popoutUrl) {
    return makeText(env, [dim("MCP App widget requires session, message, and call IDs (or url).", palette.muted)])
  }

  const card = makeCardBox(env, { title: `\uF484 ${title}`, borderColor: palette.border, gap: 0 })
  let destroyed = false
  let controller: AbortController | null = null
  let bytes: Uint8Array | null = null
  let imgW = 900
  let imgH = 450
  let loading = false
  let errMsg = ""

  const openLive = (): void => env.openTarget(popoutUrl)

  const draw = (): void => {
    if (destroyed) return
    clearChildren(card)
    if (bytes) {
      const cols = 64
      const rows = Math.min(24, Math.max(6, Math.round(cols * (imgH / Math.max(1, imgW)) * 0.5)))
      const imgWrap = new BoxRenderable(env.ctx.renderer, {
        focusable: true,
        onMouseOver: () => {
          card.borderColor = palette.accent
          card.requestRender()
        },
        onMouseOut: () => {
          card.borderColor = palette.border
          card.requestRender()
        },
        onMouseUp: (ev) => {
          ev.stopPropagation()
          openLive()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            openLive()
          }
        },
      })
      imgWrap.add(
        new ImageRenderable(env.ctx.renderer, {
          source: bytes,
          width: cols,
          height: rows,
          fit: "fit",
          protocol: "auto",
          onMouseUp: (ev) => {
            ev.stopPropagation()
            openLive()
          },
        }),
      )
      card.add(imgWrap)
    } else if (loading) {
      card.add(makeText(env, [dim(`◌ Rendering ${title} snapshot…`, palette.muted)]))
    } else if (errMsg) {
      card.add(makeText(env, [dim(`Preview unavailable (${errMsg.slice(0, 90)}) · Click below to open in ${destLabel}`, palette.muted)]))
    }

    const bar = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", flexWrap: "wrap", gap: 1, alignItems: "center" })
    bar.add(makeText(env, [chunk(server, { fg: palette.accent }), dim(bytes ? ` · Click preview to open in ${destLabel}` : "", palette.faint)], { wrapMode: "none", onClick: openLive }))
    bar.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))
    bar.add(makeActionChip(env, isRexAvailable() ? "↗ Pop out in Rex" : "↗ Open in Browser", openLive, { active: true }))
    if (snapUrl) bar.add(makeActionChip(env, "↻ Refresh", () => void load(true)))
    card.add(bar)
  }

  const load = async (refresh: boolean): Promise<void> => {
    if (destroyed || !snapUrl) return
    controller?.abort()
    controller = new AbortController()
    loading = true
    errMsg = ""
    draw()
    card.requestRender()
    try {
      const res = await fetch(refresh ? `${snapUrl}&refresh=1` : snapUrl, { signal: controller.signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      bytes = new Uint8Array(await res.arrayBuffer())
      imgW = Number(res.headers.get("x-ocui-preview-width")) || 900
      imgH = Number(res.headers.get("x-ocui-preview-height")) || 450
    } catch (err) {
      if (!destroyed && !(err instanceof Error && err.name === "AbortError")) {
        errMsg = err instanceof Error ? err.message : String(err)
      }
    } finally {
      loading = false
      if (!destroyed) {
        draw()
        card.requestRender()
      }
    }
  }

  card.once(RenderableEvents.DESTROYED, () => {
    destroyed = true
    controller?.abort()
  })

  draw()
  if (snapUrl) void load(false)
  return card
}

function dispatchBlock(env: TuiRenderEnv, block: UIBlock, path: string, depth: number): Renderable {
  const d = block.data
  switch (block.type) {
    case "alert": return alertBlock(env, d)
    case "callout": return calloutBlock(env, d, path, depth)
    case "status": return statusBlock(env, d)
    case "card": return cardBlock(env, d, path, depth)
    case "kv": return kvBlock(env, d, path)
    case "table": return tableBlock(env, d, path)
    case "metric": return metricTile(env, d)
    case "stat-group":
    case "stat_group":
    case "stats":
      return statGroupBlock(env, d)
    case "progress": return progressBlock(env, d)
    case "badge":
    case "badges":
      return badgeBlock(env, d)
    case "steps": return stepsBlock(env, d)
    case "list": return listBlock(env, d)
    case "timeline": return timelineBlock(env, d)
    case "chart": return chartBlock(env, d)
    case "code": return codeBlock(env, d, path)
    case "diff": return diffBlock(env, d, path)
    case "terminal": return terminalBlock(env, d, path)
    case "file-tree":
    case "file_tree":
    case "filetree":
      return fileTreeBlock(env, d, path)
    case "mermaid": return mermaidBlock(env, d, path)
    case "grid": return gridBlock(env, d, path, depth)
    case "flex":
    case "stack":
      return flexBlock(env, d, path, depth)
    case "tabs": return tabsBlock(env, d, path, depth)
    case "accordion": return accordionBlock(env, d, path, depth)
    case "markdown":
    case "text":
      return markdownBlock(env, d)
    case "blockquote":
    case "quote":
      return blockquoteBlock(env, d)
    case "divider":
    case "separator":
      return dividerBlock(env, d)
    case "button": return buttonBlock(env, d, path)
    case "form": return formOrWizardBlock(env, d, "form", path)
    case "toggle": return toggleBlock(env, d, path)
    case "tag-group":
    case "tag_group":
    case "tags":
      return tagGroupBlock(env, d, path)
    case "link": return linkBlock(env, d)
    case "image": return imageBlock(env, d)
    case "pdf": return mediaCardBlock(env, d, "PDF")
    case "video": return mediaCardBlock(env, d, "Video")
    case "audio": return mediaCardBlock(env, d, "Audio")
    case "mcp-app":
    case "mcp_app":
      return mcpAppBlock(env, d)
    case "avatar": return avatarBlock(env, d)
    case "gauge": return gaugeBlock(env, d)
    case "sparkline": return sparklineBlock(env, d)
    case "heatmap": return heatmapBlock(env, d)
    case "sankey": return sankeyBlock(env, d)
    case "gantt": return ganttBlock(env, d)
    case "json": return jsonBlock(env, d, path)
    case "log":
    case "logs":
      return logBlock(env, d, path)
    case "comparison":
    case "compare":
      return comparisonBlock(env, d, path)
    case "kanban": return kanbanBlock(env, d, path)
    case "countdown": return countdownBlock(env, d, path)
    case "command": return commandBlock(env, d, path)
    case "slider": return sliderBlock(env, d, path)
    case "checklist": return checklistBlock(env, d, path)
    case "rating": return ratingBlock(env, d, path)
    case "datetime":
    case "date":
      return formOrWizardBlock(env, d, "datetime", path)
    case "wizard": return formOrWizardBlock(env, d, "wizard", path)
    default: {
      const box = makeCardBox(env, { title: `Widget: ${block.type}`, borderColor: env.palette.border })
      box.add(makeText(env, [dim(str(d.message ?? d.body ?? JSON.stringify(d)), env.palette.muted)]))
      return box
    }
  }
}

export function renderSingleBlock(env: TuiRenderEnv, block: UIBlock, path: string, depth: number): Renderable {
  const req = parseLiveRequest(block.data)
  if (req) {
    return renderLiveBlock(env, block, path, req, (bound) => dispatchBlock(env, bound, path, depth))
  }
  return dispatchBlock(env, block, path, depth)
}

export function renderPayload(env: TuiRenderEnv, payload: UIPayload): Renderable {
  if (!payload.title && payload.blocks.length === 1) {
    return env.renderBlock(payload.blocks[0], "0", 0)
  }
  const container = payload.title
    ? makeCardBox(env, { title: payload.title, gap: 1 })
    : new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 1, width: "100%" })
  payload.blocks.forEach((b, i) => {
    container.add(env.renderBlock(b, String(i), 0))
  })
  return container
}

export function renderStreaming(env: TuiRenderEnv, shape: StreamShape): Renderable {
  const { palette } = env
  const container = shape.title
    ? makeCardBox(env, { title: shape.title, gap: 1 })
    : new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 1, width: "100%" })

  if (shape.items.length === 0) {
    container.add(makeText(env, [dim("◌ Building widget…", palette.muted)]))
    return container
  }
  shape.items.forEach((item, i) => {
    if (item.block) {
      container.add(env.renderBlock(item.block, `s${i}`, 0))
    } else {
      const label = item.type ? `Building ${item.type.replace(/[-_]/g, " ")}…` : "Building widget…"
      container.add(makeText(env, [dim(`◌ ${label}`, palette.muted)]))
    }
  })
  return container
}
