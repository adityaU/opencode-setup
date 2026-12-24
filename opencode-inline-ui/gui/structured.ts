// Structured widgets: json, log, comparison, kanban and countdown.

import ui from "@opencode/ui"
import { arr, num, rec, sf, sfOr, str, type Rec } from "./parse"
import {
  type Child, type Env, MONO, WEAK, WEAKER, actionButton, adopt, answered, copyButton, getS, handler, level, plain, replyOnce, rich, setAnswered, setS, stripAnsi,
  titled, WRAP,
} from "./kit"

// ── Shared: search fields and keys ─────────────────────────────────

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

// Editors redraw their block as the user types: each is wired once, to whichever block drew it last.
const searchTargets = new WeakMap<Editor, Env>()

function searchEditor(env: Env, path: string): Editor | null {
  const ed = env.host.editor(`${env.key}|${path}|search`, "")
  if (!ed) return null
  const wired = searchTargets.has(ed)
  searchTargets.set(ed, env)
  if (!wired) {
    try {
      ed.Changed.Connect(() => {
        const target = searchTargets.get(ed)
        if (target) target.host.bump(target.st)
      })
    } catch {
      // Without the signal the field still filters on Enter.
    }
  }
  return ed
}

function searchField(env: Env, ed: Editor | null, query: string, placeholder: string): UiNode | null {
  if (!ed) return null
  return ui.field({
    key: "search",
    editor: ed,
    grow: 1,
    shrink: true,
    size: "small",
    icon: "magnifying-glass",
    placeholder,
    clearable: query.length > 0,
    onSubmit: handler(env, () => env.host.bump(env.st)),
  })
}

/** Text split around case-insensitive matches of `q`, matches drawn as highlights. */
function marked(text: string, q: string, color: Color, extra?: Partial<UiRichSegment>): UiRichSegment[] {
  const base: UiRichSegment = Object.assign({ text, color }, extra)
  if (!q) return [base]
  const lower = text.toLowerCase()
  const out: UiRichSegment[] = []
  let at = 0
  for (let i = lower.indexOf(q); i >= 0 && out.length < 40; i = lower.indexOf(q, at)) {
    if (i > at) out.push(Object.assign({}, base, { text: text.slice(at, i) }))
    out.push(Object.assign({}, base, { text: text.slice(i, i + q.length), color: "accent" as Color, weight: "bold" as const, underline: true }))
    at = i + q.length
  }
  if (at < text.length) out.push(Object.assign({}, base, { text: text.slice(at) }))
  return out
}

function toggleButton(env: Env, text: string, on: boolean, onPress: () => void, help?: string, icon?: IconName): UiNode {
  return actionButton({ text, icon, tone: on ? "primary" : "neutral", small: true, help, onPress: handler(env, onPress) })
}

// ── JSON ───────────────────────────────────────────────────────────

type JKind = "object" | "array" | "string" | "number" | "boolean" | "null"

interface JNode {
  readonly path: string
  readonly key: string | number | undefined
  readonly value: unknown
  readonly kind: JKind
  readonly depth: number
  readonly children: JNode[]
  /** A primitive as JSON text; empty for objects and arrays. */
  readonly text: string
  /** The parent's index in `all`, -1 at the root. An index, not a reference: the host refuses cyclic values. */
  readonly parent: number
}

const JSON_MAX_NODES = 5000
const JSON_LARGE_AT = 100
const JSON_PREVIEW = 50
const JSON_MAX_ROWS = 600
const IDENT_RE = /^[A-Za-z_$][\w$]*$/

function jsonKind(v: unknown): JKind {
  if (Array.isArray(v)) return "array"
  if (typeof v === "string") return "string"
  if (typeof v === "number" || typeof v === "bigint") return "number"
  if (typeof v === "boolean") return "boolean"
  if (v && typeof v === "object") return "object"
  return "null"
}

function childPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`
  if (IDENT_RE.test(key)) return parent ? `${parent}.${key}` : key
  return `${parent}[${JSON.stringify(key)}]`
}

function buildJson(value: unknown): { root: JNode; all: JNode[] } {
  const all: JNode[] = []
  const make = (v: unknown, key: string | number | undefined, parent: number, path: string, depth: number): JNode => {
    const kind = jsonKind(v)
    const text = kind === "string" ? JSON.stringify(v) : kind === "object" || kind === "array" ? "" : String(v ?? null)
    const node: JNode = { path, key, value: v, kind, depth, children: [], text, parent }
    const index = all.length
    all.push(node)
    if (depth < 64) {
      const entries: [string | number, unknown][] = Array.isArray(v)
        ? v.map((item, i): [number, unknown] => [i, item])
        : kind === "object" ? Object.entries(v as Rec) : []
      for (const [k, item] of entries) {
        if (all.length >= JSON_MAX_NODES) break
        node.children.push(make(item, k, index, childPath(path, k), depth + 1))
      }
    }
    return node
  }
  return { root: make(value, undefined, -1, "", 0), all }
}

function stringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2) ?? "null"
  } catch {
    return String(v)
  }
}

const VALUE_INK: Record<JKind, Color> = {
  string: "markdown-code", number: "status-info", boolean: "status-warning", null: "text-weak", object: "text-weaker", array: "text-weaker",
}

function countLabel(n: JNode): string {
  const c = n.children.length
  return n.kind === "array" ? (c === 1 ? "1 item" : `${c} items`) : c === 1 ? "1 key" : `${c} keys`
}

type JRow = { readonly node: JNode } | { readonly more: JNode; readonly hidden: number }

export function jsonBlock(env: Env, d: Rec, path?: string): UiNode {
  const p = blockPath(d, path, "json")
  let value: unknown
  let error = ""
  let raw = ""
  if (d.data !== undefined) {
    value = d.data
  } else {
    raw = sfOr(d, "content", "text", "json")
    try {
      value = JSON.parse(raw)
    } catch (err) {
      error = String(err instanceof Error ? err.message : err)
    }
  }
  const heading = sf(d, "title") || "JSON"
  if (error) {
    return titled(heading, [copyButton(env, raw, "Copy text")], [
      ui.text(`Couldn't read the JSON: ${error}`, { size: 12, color: "status-danger" }, WRAP),
      raw ? ui.box({ w: "full", radius: 8, fill: "bg-base", border: "border-weak", px: 10, py: 8 }, [
        ui.code({ content: raw, language: "json", maxLines: 24, w: "full" }),
      ]) : null,
    ])
  }
  const text = stringify(value)
  const { root, all } = buildJson(value)
  const containers = all.filter((n) => n.children.length > 0)
  const depthRaw = num(d.expanded_depth)
  const openDepth = depthRaw === undefined ? 2 : Math.max(0, Math.floor(depthRaw))
  const open = getS<string[]>(env, p, "open", () => containers.filter((n) => n.depth < openDepth).map((n) => n.path))
  const openSet = new Set(open)
  const rawView = getS<boolean>(env, p, "raw", () => false)
  const showAll = getS<string[]>(env, p, "more", () => [])
  const ed = rawView ? null : searchEditor(env, p)
  const q = ed ? ed.Text().trim().toLowerCase() : ""

  // Searching shows the matches and the way down to them, opening their ancestors for this view.
  let hits: Set<string> | null = null
  let ancestors: Set<string> | null = null
  if (q) {
    hits = new Set()
    ancestors = new Set()
    for (const n of all) {
      const keyHit = typeof n.key === "string" && n.key.toLowerCase().includes(q)
      const valueHit = n.text !== "" && n.text.toLowerCase().includes(q)
      if (!keyHit && !valueHit) continue
      hits.add(n.path)
      for (let a = all[n.parent]; a && !ancestors.has(a.path); a = all[a.parent]) ancestors.add(a.path)
    }
  }
  const isOpen = (n: JNode): boolean => openSet.has(n.path) || (ancestors !== null && ancestors.has(n.path))
  const rows: JRow[] = []
  let clipped = 0
  const walk = (n: JNode, inHit: boolean): void => {
    if (rows.length >= JSON_MAX_ROWS) {
      clipped++
      return
    }
    if (n !== root || !n.children.length) rows.push({ node: n })
    if (!n.children.length || (n !== root && !isOpen(n))) return
    const kids = hits && ancestors && !inHit ? n.children.filter((k) => (hits as Set<string>).has(k.path) || (ancestors as Set<string>).has(k.path)) : n.children
    const limited = !q && n.kind === "array" && kids.length > JSON_LARGE_AT && showAll.indexOf(n.path) < 0
    const shown = limited ? kids.slice(0, JSON_PREVIEW) : kids
    for (const k of shown) walk(k, inHit || (hits !== null && hits.has(k.path)))
    if (limited) rows.push({ more: n, hidden: kids.length - shown.length })
  }
  walk(root, false)

  const toggle = (n: JNode): void => {
    const cur = getS<string[]>(env, p, "open", () => [])
    setS(env, p, "open", cur.indexOf(n.path) >= 0 ? cur.filter((x) => x !== n.path) : cur.concat([n.path]))
  }
  const indentOf = (depth: number): number => Math.max(0, depth - 1) * 14 + 4

  const treeRows = rows.map((r) => {
    if ("more" in r) {
      return ui.row({ key: `jm:${r.more.path}`, w: "full", pl: indentOf(r.more.depth + 1) + 16, py: 2 }, [
        actionButton({
          text: `Show ${r.hidden} more`,
          tone: "ghost",
          small: true,
          onPress: handler(env, () => setS(env, p, "more", getS<string[]>(env, p, "more", () => []).concat([r.more.path]))),
        }),
      ])
    }
    const n = r.node
    const container = n.children.length > 0
    const opened = container && isOpen(n)
    const hit = hits !== null && hits.has(n.path)
    const segs: UiRichItem[] = []
    if (n.key !== undefined) {
      if (typeof n.key === "number") segs.push({ text: String(n.key), color: "text-weaker" })
      else segs.push(...marked(n.key, hit ? q : "", "text-strong", { weight: "medium" }))
      segs.push({ text: ": ", color: "text-weaker" })
    }
    if (n.kind === "object" || n.kind === "array") {
      const brackets = n.kind === "array" ? (n.children.length ? "[…]" : "[]") : n.children.length ? "{…}" : "{}"
      segs.push({ text: opened ? (n.kind === "array" ? "[" : "{") : brackets, color: "text-weaker" })
      segs.push({ text: `  ${countLabel(n)}`, color: "text-weaker", size: 11 })
    } else {
      segs.push(...marked(n.text, hit ? q : "", VALUE_INK[n.kind], n.kind === "null" ? { italic: true } : undefined))
    }
    return ui.row({
      key: `j:${n.path}`,
      w: "full",
      gap: 4,
      pl: indentOf(n.depth),
      pr: 4,
      py: 1,
      radius: 4,
      align: "start",
      hover: "surface-hover",
      hoverGroup: true,
      cursor: container ? "pointer" : undefined,
      role: container ? "button" : undefined,
      label: container ? `${opened ? "Collapse" : "Expand"} ${n.path || "root"}` : undefined,
      onPress: container ? handler(env, () => toggle(n)) : undefined,
    }, [
      container
        ? ui.icon(opened ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weak", mt: 3 })
        : ui.box({ w: 12, h: 12 }),
      ui.rich(segs, { size: 12, mono: true, lineHeight: 18, wrap: true, grow: 1, shrink: true, maxLines: 8, selectable: !container }),
      // Out of flow, so the hover buttons don't make every row as tall as a button.
      ui.row({ revealOnHover: true, gap: 0, align: "center", pin: { right: 2, top: -3 }, fill: "surface-hover", radius: 4 }, [
        n.path ? ui.iconButton({ icon: "link", size: "small", label: `Copy path ${n.path}`, help: `Copy path: ${n.path}`, onPress: handler(env, () => env.host.copy(n.path)) }) : null,
        ui.iconButton({ icon: "copy", size: "small", label: "Copy value", help: "Copy value", onPress: handler(env, () => env.host.copy(stringify(n.value))) }),
      ]),
    ])
  })

  const toolbar = ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
    rawView ? ui.spacer() : searchField(env, ed, q, "Filter keys and values"),
    rawView || !containers.length ? null : actionButton({
      text: "Expand all",
      tone: "ghost",
      small: true,
      icon: "chevron-down",
      onPress: handler(env, () => setS(env, p, "open", containers.map((n) => n.path))),
    }),
    rawView || !containers.length ? null : actionButton({
      text: "Collapse all",
      tone: "ghost",
      small: true,
      icon: "chevron-right",
      onPress: handler(env, () => setS(env, p, "open", [])),
    }),
    toggleButton(env, "Raw", rawView, () => setS(env, p, "raw", !getS<boolean>(env, p, "raw", () => false)), "Show the JSON text", "code"),
  ])
  const count = root.children.length ? countLabel(root) : root.kind
  const body: Child[] = rawView
    ? [ui.box({ w: "full", radius: 8, fill: "bg-base", border: "border-weak", px: 10, py: 8 }, [
      ui.code({ content: text, language: "json", maxLines: 24, w: "full" }),
    ])]
    : [
      q ? ui.text(hits && hits.size ? `${hits.size} match${hits.size === 1 ? "" : "es"}` : "No matches", WEAKER, WRAP) : null,
      ui.col({ w: "full", maxH: 420, scrollY: true, radius: 8, fill: "bg-base", border: "border-weak", px: 4, py: 6, gap: 0 }, [
        ...treeRows,
        clipped ? ui.text(`${clipped}+ more rows not shown: narrow them with the filter`, WEAKER, { wrap: true, pl: 8, pt: 4 }) : null,
      ]),
    ]
  return titled(heading, [ui.text(count, WEAKER, WRAP), copyButton(env, text, "Copy JSON")], [toolbar, ...body])
}

const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"]
/** Lines shown before "Show all". */
const LOG_PREVIEW = 200
const LEVEL_ALIAS: Record<string, string> = { warning: "warn", err: "error", critical: "fatal", crit: "fatal", dbg: "debug", inf: "info", notice: "info" }

interface LogLine {
  readonly time: string
  readonly level: string
  readonly source: string
  readonly message: string
}

function normLevel(raw: string): string {
  const l = raw.trim().toLowerCase()
  const a = LEVEL_ALIAS[l] || l
  return LOG_LEVELS.indexOf(a) >= 0 ? a : ""
}

function readLog(d: Rec): LogLine[] {
  const out: LogLine[] = []
  for (const raw of arr(d.lines)) {
    if (typeof raw === "string") {
      out.push(parseLine(raw))
      continue
    }
    const r = rec(raw)
    out.push({ time: sfOr(r, "time", "timestamp", "ts"), level: normLevel(sf(r, "level")), source: sf(r, "source"), message: sfOr(r, "message", "text", "msg") })
  }
  if (!out.length) {
    for (const line of stripAnsi(sfOr(d, "content", "text")).split("\n")) if (line.trim()) out.push(parseLine(line))
  }
  return out.slice(-1000)
}

function parseLine(line: string): LogLine {
  const m = /^\s*(\[?\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\]?|\[?\d{2}:\d{2}:\d{2}(?:\.\d+)?\]?)?\s*\[?(trace|debug|info|warn(?:ing)?|error|err|fatal|critical)\]?:?\s*(.*)$/i.exec(line)
  if (m) return { time: (m[1] || "").replace(/[[\]]/g, ""), level: normLevel(m[2]), source: "", message: m[3] }
  return { time: "", level: "", source: "", message: line }
}

function logColor(lv: string): Color {
  if (lv === "error" || lv === "fatal") return "status-danger"
  if (lv === "warn") return "status-warning"
  if (lv === "info") return "status-info"
  return "text-weaker"
}

export function logBlock(env: Env, d: Rec, path: string): UiNode | null {
  const lines = readLog(d)
  if (!lines.length) return null
  const counts: Record<string, number> = {}
  for (const l of lines) counts[l.level || "other"] = (counts[l.level || "other"] || 0) + 1
  const hidden = getS<string[]>(env, path, "hidden", () => [])
  const wrap = getS<boolean>(env, path, "wrap", () => true)
  const all = getS<boolean>(env, path, "all", () => false)
  const ed = searchEditor(env, path)
  const q = ed ? ed.Text().trim().toLowerCase() : ""
  const matches = (l: LogLine): boolean =>
    !q || l.message.toLowerCase().includes(q) || l.source.toLowerCase().includes(q) || l.time.toLowerCase().includes(q) || l.level.includes(q)
  const shown = lines.filter((l) => hidden.indexOf(l.level || "other") < 0 && matches(l))
  const chips = LOG_LEVELS.concat(["other"]).filter((k) => counts[k]).map((k) => {
    const off = hidden.indexOf(k) >= 0
    return ui.row({
      key: `lv-${k}`,
      px: 8,
      py: 2,
      gap: 5,
      radius: 99,
      align: "center",
      fill: off ? "bg-base" : "surface-2",
      border: "border-weak",
      opacity: off ? 0.55 : 1,
      hover: "surface-hover",
      cursor: "pointer",
      label: `Toggle ${k}`,
      onPress: handler(env, () => {
        const cur = getS<string[]>(env, path, "hidden", () => [])
        setS(env, path, "hidden", cur.indexOf(k) >= 0 ? cur.filter((x) => x !== k) : cur.concat([k]))
      }),
    }, [
      ui.box({ w: 6, h: 6, radius: 3, fill: logColor(k) }),
      ui.text(`${k} ${counts[k]}`, { size: 11, color: "text-weak", tabular: true }, WRAP),
    ])
  })
  const timeW = Math.min(170, Math.max(0, ...lines.map((l) => l.time.length)) * 7)
  const limit = all ? 1000 : LOG_PREVIEW
  const visible = shown.slice(-limit)
  const rows = visible.map((l, i) => ui.row({ key: `l${shown.length - visible.length + i}`, w: "full", gap: 8, px: 10, py: 2, align: "start", fill: l.level === "error" || l.level === "fatal" ? "status-danger-bg" : undefined }, [
    timeW ? ui.text(l.time, MONO, { color: "text-weaker", w: timeW, noWrap: true, size: 11.5 }) : null,
    l.level ? ui.text(l.level.toUpperCase(), MONO, { wrap: true, color: logColor(l.level), w: 44, size: 11, weight: "semibold" }) : null,
    l.source ? ui.text(l.source, MONO, { color: "text-weak", size: 11.5, noWrap: true }) : null,
    q
      ? ui.rich(marked(l.message, q, "text-base"), MONO, { grow: 1, shrink: wrap, wrap, noWrap: !wrap, selectable: true, size: 11.5 })
      : ui.text(l.message, MONO, { grow: 1, shrink: wrap, wrap, noWrap: !wrap, selectable: true, size: 11.5 }),
  ]))
  const text = lines.map((l) => [l.time, l.level ? l.level.toUpperCase() : "", l.source, l.message].filter(Boolean).join(" ")).join("\n")
  const earlier = shown.length - visible.length
  return titled(sf(d, "title") || "Log", [ui.text(`${shown.length}/${lines.length}`, WEAKER, WRAP), copyButton(env, text, "Copy log")], [
    ui.row({ w: "full", gap: 6, align: "center" }, [
      searchField(env, ed, q, "Search the log"),
      ed ? null : ui.spacer(),
      toggleButton(env, "Wrap", wrap, () => setS(env, path, "wrap", !getS<boolean>(env, path, "wrap", () => true)), "Wrap long lines"),
    ]),
    chips.length > 1 ? ui.row({ w: "full", gap: 6, wrap: true }, chips) : null,
    earlier > 0 || (all && shown.length > LOG_PREVIEW)
      ? ui.row({ w: "full", gap: 8, align: "center" }, [
        ui.text(all ? `Showing all ${visible.length} lines` : `${earlier} earlier line${earlier === 1 ? "" : "s"} hidden`, WEAKER, { truncate: true, shrink: true }),
        ui.spacer(),
        actionButton({
          text: all ? "Show recent" : "Show all",
          tone: "ghost",
          small: true,
          onPress: handler(env, () => setS(env, path, "all", !getS<boolean>(env, path, "all", () => false))),
        }),
      ])
      : null,
    ui.col({ w: "full", maxH: 340, scrollY: true, scrollX: !wrap, stickBottom: true, radius: 8, fill: "bg-base", border: "border-weak", py: 6 }, rows.length ? rows : [
      ui.text(q ? "No lines match the search" : "Every level is filtered out", WEAKER, { wrap: true, px: 10 }),
    ]),
  ])
}

// ── Comparison ─────────────────────────────────────────────────────

function cellText(v: unknown): string {
  if (v === true) return "✓"
  if (v === false) return "✗"
  if (v === null || v === undefined || v === "") return "—"
  if (typeof v === "object") return JSON.stringify(v)
  return String(v)
}

export function comparisonBlock(env: Env, d: Rec, path: string): UiNode | null {
  const cbId = sf(d, "callback_id")
  const options = arr(d.options).map((o) => {
    if (typeof o === "string" || typeof o === "number") return { name: String(o), badge: "", summary: "" }
    const r = rec(o)
    return { name: sfOr(r, "name", "label", "title"), badge: sf(r, "badge"), summary: sfOr(r, "summary", "description") }
  }).filter((o) => o.name)
  if (!options.length) return null
  const criteria = arr(d.criteria).map(rec).map((c) => {
    const better = sf(c, "better").toLowerCase()
    return { label: sfOr(c, "label", "name", "title"), values: arr(c.values), better: better === "higher" || better === "lower" ? better : "" }
  })
  const rec_ = sf(d, "recommended").trim().toLowerCase()
  const chosen = answered(env, path) ?? ""
  const diffOnly = getS<boolean>(env, path, "diff", () => false)
  const hoverCol = getS<number>(env, path, "col", () => -1)
  const n = options.length
  // Hovering any cell of an option's column tints the whole column.
  const colHover = (i: number): UiHandler => handler(env, (ev) => {
    const cur = getS<number>(env, path, "col", () => -1)
    if (ev.entered === false) {
      if (cur === i) setS(env, path, "col", -1)
    } else if (cur !== i) setS(env, path, "col", i)
  })
  const colFill = (i: number): Color | undefined => (i === hoverCol ? "surface-2" : undefined)
  const head = ui.row({ w: "full", cols: n + 1, gap: 8, align: "stretch", pb: 4 }, [
    ui.box({}),
    ...options.map((o, i) => {
      const isRec = o.name.trim().toLowerCase() === rec_
      return ui.col({ key: `oh-${i}`, gap: 3, pad: 8, radius: 8, fill: isRec ? "accent-subtle" : colFill(i), border: isRec ? "accent" : undefined, onHover: colHover(i) }, [
        ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
          ui.text(plain(o.name), { size: 13, weight: "semibold", color: "text-strong", shrink: true }, WRAP),
          isRec ? ui.badge({ text: "Recommended", variant: "accent" }) : null,
          o.badge && !(isRec && /^recommended$/i.test(o.badge.trim())) ? ui.badge({ text: o.badge, variant: "subtle" }) : null,
        ]),
        o.summary ? ui.text(plain(o.summary), { size: 12, color: isRec ? "text-base" : "text-weak", lineHeight: 17 }, WRAP) : null,
      ])
    }),
  ])
  // A criterion differs when its options don't all read the same.
  const differs = (c: { values: unknown[] }): boolean => new Set(options.map((_, i) => cellText(c.values[i]))).size > 1
  const diffCount = criteria.filter(differs).length
  const listed = criteria.map((c, ci) => ({ c, ci })).filter(({ c }) => !diffOnly || differs(c))
  const rows: Child[] = listed.map(({ c, ci }) => {
    // Every option tied for the best number wins the highlight; nothing does when all are equal.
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
    return ui.col({ key: `cr-${ci}`, w: "full", gap: 0 }, [
      ui.divider(),
      ui.row({ w: "full", cols: n + 1, gap: 8, align: "stretch" }, [
        ui.row({ py: 7, gap: 4, align: "center" }, [
          ui.text(plain(c.label), { size: 12.5, color: "text-weak", shrink: true }, WRAP),
          c.better ? ui.text(c.better === "higher" ? "↑" : "↓", { size: 11, color: "text-weaker", help: `${c.better === "higher" ? "Higher" : "Lower"} is better` }) : null,
        ]),
        ...options.map((_, i) => {
          const v = c.values[i]
          const isBest = best.has(i)
          return ui.row({ key: `cc-${ci}-${i}`, py: 7, px: 6, gap: 4, align: "center", radius: 6, fill: colFill(i), onHover: colHover(i) }, [
            ui.text(plain(cellText(v)), {
              size: 12.5,
              color: v === true || isBest ? "status-success" : v === false ? "status-danger" : "text-base",
              weight: isBest ? "semibold" : "regular",
              tabular: true,
              shrink: true,
            }, WRAP),
            isBest ? ui.icon("check", { size: 11, color: "status-success", label: "Best" }) : null,
          ])
        }),
      ]),
    ])
  })
  if (diffOnly && !rows.length) rows.push(ui.col({ w: "full", gap: 0 }, [ui.divider(), ui.text("Every criterion is the same across options", WEAKER, { wrap: true, py: 8 })]))
  const actions = cbId ? ui.row({ w: "full", cols: n + 1, gap: 8, pt: 4 }, [
    ui.box({}),
    ...options.map((o) => actionButton({
      text: chosen === o.name ? "Chosen" : "Choose",
      icon: chosen === o.name ? "check" : undefined,
      tone: chosen === o.name ? "primary" : "neutral",
      small: true,
      disabled: Boolean(chosen) && chosen !== o.name,
      onPress: chosen ? undefined : handler(env, () => {
        if (answered(env, path) === undefined) replyOnce(env, path, o.name, `Chose: ${o.name}`, null)
      }),
    })),
  ]) : null
  const trailing: Child[] = criteria.length > 1 && diffCount < criteria.length
    ? [toggleButton(env, "Differences only", diffOnly, () => setS(env, path, "diff", !getS<boolean>(env, path, "diff", () => false)),
      `${criteria.length - diffCount} of ${criteria.length} criteria are the same for every option`)]
    : []
  return titled(sf(d, "title"), trailing, [ui.col({ w: "full", gap: 0, scrollX: n > 4 }, [head, ...rows, actions])])
}

// ── Kanban ─────────────────────────────────────────────────────────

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
      cards: arr(c.cards !== undefined ? c.cards : c.items).map((k, ki) => {
        const r = rec(k)
        return {
          id: `${ci}.${ki}`,
          title: typeof k === "string" ? k : sfOr(r, "title", "label", "name", "text"),
          description: sf(r, "description"),
          tags: arr(r.tags).map(str).filter(Boolean),
        }
      }).filter((k) => k.title),
    }
  })
}

/** Where every card is, as the ids in each column: "0.0,1.2;0.1;". */
const layoutOf = (cols: readonly KColumn[]): string => cols.map((c) => c.cards.map((k) => k.id).join(",")).join(";")

/** The board with its cards where `layout` says; as written when the two don't fit. */
function arrange(cols: KColumn[], layout: string): KColumn[] {
  const places = layout.split(";").map((ids) => ids.split(",").filter(Boolean))
  const cards = new Map(cols.reduce((all, c) => all.concat(c.cards), [] as KCard[]).map((k) => [k.id, k]))
  const placed = places.reduce((n, ids) => n + ids.filter((id) => cards.has(id)).length, 0)
  if (places.length !== cols.length || placed !== cards.size) return cols
  return cols.map((c, i) => ({ title: c.title, cards: (places[i] ?? []).map((id) => cards.get(id)).filter((k): k is KCard => k !== undefined) }))
}

export function kanbanBlock(env: Env, d: Rec, path: string): UiNode | null {
  const cbId = sf(d, "callback_id")
  adopt(env, path, (layout) => { env.st.ui[`${path}:cols`] = arrange(readKanban(d), layout) })
  const cols = getS<KColumn[]>(env, path, "cols", () => readKanban(d))
  if (!cols.length) return null
  const group = `${env.key}:${path}`
  const move = (cardId: string, toCol: number): void => {
    const list = getS<KColumn[]>(env, path, "cols", () => [])
    let fromCol = -1
    let card: KCard | undefined
    list.forEach((c, i) => {
      const k = c.cards.find((x) => x.id === cardId)
      if (k) {
        fromCol = i
        card = k
      }
    })
    if (!card || fromCol < 0 || fromCol === toCol || !list[toCol]) return
    const moved = card
    const next = list.map((c, i) => ({
      title: c.title,
      cards: i === fromCol ? c.cards.filter((x) => x.id !== cardId) : i === toCol ? c.cards.concat([moved]) : c.cards,
    }))
    setS(env, path, "cols", next)
    if (!cbId) return
    setAnswered(env, path, layoutOf(next))
    env.host.send(`Moved "${plain(moved.title)}" from ${plain(list[fromCol].title)} to ${plain(list[toCol].title)}`, null)
  }
  const columns = cols.map((c, ci) => ui.dropZone({
    key: `kc-${ci}`,
    group,
    onDrop: handler(env, (ev) => {
      if (ev.data) move(ev.data, ci)
    }),
  }, [
    ui.col({ w: "full", minH: 80, gap: 6, pad: 8, radius: 8, fill: "bg-base", border: "border-weak" }, [
      ui.row({ w: "full", gap: 6, align: "center", pb: 2 }, [
        ui.text(plain(c.title), { size: 12, weight: "semibold", color: "text-strong" }, WRAP),
        ui.text(String(c.cards.length), { size: 11, color: "text-weaker", tabular: true }, WRAP),
      ]),
      ...c.cards.map((k) => ui.dragItem({ key: `kk-${k.id}`, group, data: k.id, label: plain(k.title) }, [
        ui.col({ w: "full", gap: 4, pad: 8, radius: 6, fill: "surface-1", border: "border-weak", hover: "surface-hover" }, [
          ui.text(plain(k.title), { size: 12.5, color: "text-strong", weight: "medium" }, WRAP),
          k.description ? ui.text(plain(k.description), { size: 11.5, color: "text-weak" }, WRAP) : null,
          k.tags.length ? ui.row({ gap: 4, wrap: true }, k.tags.map((t) => ui.badge({ text: t, variant: "subtle" }))) : null,
        ]),
      ])),
    ]),
  ]))
  return titled(sf(d, "title"), [ui.text(cbId ? "Drag cards between columns" : "", WEAKER, WRAP)], [
    ui.row({ w: "full", cols: Math.min(cols.length, 6), gap: 8, align: "start" }, columns),
  ])
}

// ── Countdown ──────────────────────────────────────────────────────

function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  if (d) return `${d}d ${h}h ${m}m`
  if (h) return `${h}h ${m}m`
  if (m) return `${m}m ${sec}s`
  return `${sec}s`
}

// One pending redraw per countdown, keyed by block and widget.
const ticking = new Set<string>()

/** Redraws the countdown when its shown text next changes: every second in the last hour, else on the minute. */
function scheduleTick(env: Env, path: string, remaining: number): void {
  const k = `${env.key}|${path}`
  if (ticking.has(k) || typeof task === "undefined" || !task || typeof task.delay !== "function") return
  const secs = remaining < 3_600_000 ? 1 : Math.min(60, Math.max(1, ((remaining % 60_000) / 1000) + 0.05))
  ticking.add(k)
  try {
    task.delay(secs, () => {
      ticking.delete(k)
      setS(env, path, "tick", getS<number>(env, path, "tick", () => 0) + 1)
    })
  } catch {
    ticking.delete(k)
  }
}

export function countdownBlock(env: Env, d: Rec, now: number, path?: string): UiNode {
  const p = blockPath(d, path, "countdown")
  const label = sfOr(d, "label", "title") || "Countdown"
  const target = Date.parse(sf(d, "target"))
  const seconds = num(d.seconds)
  // A `seconds` countdown starts when it is first drawn.
  const started = getS<number>(env, p, "start", () => now)
  const remaining = Number.isFinite(target) ? target - now : seconds !== undefined ? seconds * 1000 - (now - started) : 0
  const done = remaining <= 0
  if (!done) scheduleTick(env, p, remaining)
  const lv = level(done ? "success" : "info")
  return titled("", [], [
    ui.row({ w: "full", gap: 12, align: "center" }, [
      ui.icon(done ? "circle-check" : "clock", { size: 18, color: lv.fg }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
        ui.text(plain(label), WEAK, WRAP),
        ui.text(done ? sf(d, "done_text") || "Done" : span(remaining), { size: 20, weight: "semibold", color: "text-strong", tabular: true }, WRAP),
      ]),
      Number.isFinite(target) ? ui.text(new Date(target).toISOString().replace("T", " ").slice(0, 16) + " UTC", WEAKER, WRAP) : null,
    ]),
    rich(sf(d, "description"), 12, "text-weak"),
  ], { py: 12 })
}
