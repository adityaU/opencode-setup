// Structured-view widgets: JSON tree, log viewer, split diff body, comparison table, kanban board,
// countdown and command box. Styles live in widgetsStructured.css.

import { For, Index, Show, createEffect, createMemo, createSignal, on, onCleanup, type JSX } from "solid-js"
import { InlineMd } from "./markdown.js"
import { sf, sfOr, type RenderContext } from "./types.js"
import { CheckIcon, ChevronIcon, CopyButton, CopyIcon, FilterField, SearchIcon, plainText, sortValue } from "./widgetControls.js"

interface WidgetProps {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}

// ── Shared helpers ──────────────────────────────────────────────────

const svgBase = {
  width: 13,
  height: 13,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.4",
  "stroke-linecap": "round" as const,
  "stroke-linejoin": "round" as const,
  "aria-hidden": "true" as const,
}

function ExpandAllIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="m4.5 6 3.5-3.5L11.5 6M4.5 10l3.5 3.5 3.5-3.5" />
    </svg>
  )
}

function CollapseAllIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="m4.5 2.5 3.5 3.5 3.5-3.5M4.5 13.5 8 10l3.5 3.5" />
    </svg>
  )
}

function PathIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="M6.5 9.5 9.5 6.5M7 4.5l1.3-1.3a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5l-1.3 1.3a2.5 2.5 0 0 1-3.5-3.5L5.5 8" />
    </svg>
  )
}

function WrapIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="M2.5 4h11M2.5 8h9a2 2 0 0 1 0 4H8.5M10 10.5 8.5 12l1.5 1.5M2.5 12h3" />
    </svg>
  )
}

function JumpIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="M8 2.5v8M4.5 7.5 8 11l3.5-3.5M3.5 13.5h9" />
    </svg>
  )
}

function CrossIcon(props: { readonly class?: string }): JSX.Element {
  return (
    <svg {...svgBase} class={props.class}>
      <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
    </svg>
  )
}

function BoolCheckIcon(props: { readonly class?: string }): JSX.Element {
  return (
    <svg {...svgBase} stroke-width="1.8" class={props.class}>
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  )
}

function MoveIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="M2.5 8h11M10.5 5l3 3-3 3M5.5 5l-3 3 3 3" />
    </svg>
  )
}

function SentIcon(): JSX.Element {
  return (
    <svg
      class="ocui-btn-sent-icon"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2.2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  )
}

function SectionTitle(props: { readonly text: string; readonly rc: RenderContext }): JSX.Element {
  return (
    <Show when={props.text}>
      <div class="ocui-section-title">
        <InlineMd text={props.text} rc={props.rc} />
      </div>
    </Show>
  )
}

function numField(data: Record<string, unknown>, key: string): number | undefined {
  const v = data[key]
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}

function reducedMotion(el: Element | null | undefined): boolean {
  if (el?.closest('[data-motion="reduce"]')) return true
  return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches
}

function writeClipboard(text: string): Promise<void> {
  return navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject(new Error("Clipboard unavailable"))
}

/** A key that stays set for a moment, for "Copied" and highlight flashes. Clears its timer on unmount. */
function createFlash(ms: number): readonly [() => string | undefined, (key: string) => void] {
  const [key, setKey] = createSignal<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => timer && clearTimeout(timer))
  const flash = (k: string): void => {
    setKey(k)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => setKey(undefined), ms)
  }
  return [key, flash]
}

interface TextPart {
  readonly text: string
  readonly hit: boolean
}

function splitMatches(text: string, query: string): readonly TextPart[] {
  const q = query.toLowerCase()
  if (!q || !text) return [{ text, hit: false }]
  const lower = text.toLowerCase()
  // Case folding can change length for a few scripts; fall back to no highlight there.
  if (lower.length !== text.length) return [{ text, hit: false }]
  const out: TextPart[] = []
  let from = 0
  for (let at = lower.indexOf(q, from); at >= 0; at = lower.indexOf(q, from)) {
    if (at > from) out.push({ text: text.slice(from, at), hit: false })
    out.push({ text: text.slice(at, at + q.length), hit: true })
    from = at + q.length
  }
  if (from < text.length) out.push({ text: text.slice(from), hit: false })
  return out
}

function Highlight(props: { readonly text: string; readonly query: string }): JSX.Element {
  const parts = createMemo(() => splitMatches(props.text, props.query))
  return <For each={parts()}>{(p) => (p.hit ? <mark class="ocui-st-hl">{p.text}</mark> : p.text)}</For>
}

// ── JSON tree ───────────────────────────────────────────────────────

type JKind = "object" | "array" | "string" | "number" | "boolean" | "null"

interface JNode {
  /** Access path from the root, e.g. `items[2].name`; the root is "". */
  readonly path: string
  readonly parent: JNode | undefined
  readonly key: string | number | undefined
  readonly value: unknown
  readonly kind: JKind
  readonly depth: number
  readonly children: readonly JNode[]
  /** What a primitive shows; empty for objects and arrays. */
  readonly text: string
}

interface JMore {
  readonly more: true
  readonly node: JNode
  readonly hidden: number
}

type JRow = JNode | JMore

const JSON_MAX_DEPTH = 64
/** Arrays longer than this show a preview with "Show N more". */
const JSON_LARGE_AT = 100
const JSON_PREVIEW = 50
const IDENT_RE = /^[A-Za-z_$][\w$]*$/

function jsonKind(v: unknown): JKind {
  if (Array.isArray(v)) return "array"
  switch (typeof v) {
    case "string":
      return "string"
    case "number":
    case "bigint":
      return "number"
    case "boolean":
      return "boolean"
    case "object":
      return v === null ? "null" : "object"
    default:
      return "null"
  }
}

function childPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`
  if (IDENT_RE.test(key)) return parent ? `${parent}.${key}` : key
  return `${parent}[${JSON.stringify(key)}]`
}

function buildJsonTree(value: unknown): JNode {
  const make = (v: unknown, key: string | number | undefined, parent: JNode | undefined, path: string, depth: number): JNode => {
    const kind = jsonKind(v)
    const children: JNode[] = []
    const text = kind === "string" ? JSON.stringify(v) : kind === "object" || kind === "array" ? "" : String(v ?? null)
    const node: JNode = { path, parent, key, value: v, kind, depth, children, text }
    if (depth < JSON_MAX_DEPTH) {
      if (Array.isArray(v)) {
        v.forEach((item, i) => children.push(make(item, i, node, childPath(path, i), depth + 1)))
      } else if (kind === "object") {
        for (const [k, item] of Object.entries(v as Record<string, unknown>)) {
          children.push(make(item, k, node, childPath(path, k), depth + 1))
        }
      }
    }
    return node
  }
  return make(value, undefined, undefined, "", 0)
}

function isContainer(n: JNode): boolean {
  return n.kind === "object" || n.kind === "array"
}

function isMore(r: JRow): r is JMore {
  return "more" in r
}

function rowKey(r: JRow): string {
  return isMore(r) ? `${r.node.path}\u0000more` : r.path
}

function stringifyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? "null"
  } catch {
    return String(value)
  }
}

type JsonInput = { readonly value: unknown } | { readonly error: string; readonly raw: string }

function readJsonInput(data: Record<string, unknown>): JsonInput {
  if (data.data !== undefined) return { value: data.data }
  const content = data.content ?? data.json ?? data.text
  if (content === undefined) return { error: "Nothing to show.", raw: "" }
  if (typeof content !== "string") return { value: content }
  const raw = content.trim()
  if (!raw) return { error: "Nothing to show.", raw: "" }
  try {
    return { value: JSON.parse(raw) as unknown }
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Invalid JSON.", raw }
  }
}

function countLabel(n: JNode): string {
  const c = n.children.length
  return n.kind === "array" ? (c === 1 ? "1 item" : `${c} items`) : c === 1 ? "1 key" : `${c} keys`
}

export function JsonBlock(props: WidgetProps): JSX.Element {
  const title = sf(props.data, "title")
  const input = readJsonInput(props.data)
  if ("error" in input) {
    return (
      <div class="ocui-json">
        <SectionTitle text={title} rc={props.rc} />
        <div class="ocui-json-error" role="alert">{`Couldn't read the JSON: ${input.error}`}</div>
        <Show when={input.raw}>
          <pre class="ocui-json-raw">{input.raw}</pre>
        </Show>
      </div>
    )
  }
  const depth = numField(props.data, "expanded_depth")
  return <JsonTree title={title} value={input.value} openDepth={depth === undefined ? 2 : Math.max(0, Math.floor(depth))} rc={props.rc} />
}

function JsonTree(props: {
  readonly title: string
  readonly value: unknown
  readonly openDepth: number
  readonly rc: RenderContext
}): JSX.Element {
  const root = buildJsonTree(props.value)
  const allNodes: JNode[] = []
  const collect = (n: JNode): void => {
    allNodes.push(n)
    n.children.forEach(collect)
  }
  collect(root)
  const containers = allNodes.filter((n) => isContainer(n) && n.children.length > 0)

  const [open, setOpen] = createSignal<ReadonlySet<string>>(
    new Set(containers.filter((n) => n.depth < props.openDepth).map((n) => n.path)),
  )
  const [showAll, setShowAll] = createSignal<ReadonlySet<string>>(new Set())
  const [query, setQuery] = createSignal("")
  const [focusKey, setFocusKey] = createSignal(root.path)
  const [copied, flashCopied] = createFlash(1400)
  const moreRows = new Map<string, JMore>()
  let treeEl: HTMLDivElement | undefined

  const match = createMemo(() => {
    const q = query().trim().toLowerCase()
    if (!q) return undefined
    const hits = new Set<string>()
    const ancestors = new Set<string>()
    for (const n of allNodes) {
      const keyHit = typeof n.key === "string" && n.key.toLowerCase().includes(q)
      const valueHit = n.text !== "" && n.text.toLowerCase().includes(q)
      if (!keyHit && !valueHit) continue
      hits.add(n.path)
      for (let p = n.parent; p && !ancestors.has(p.path); p = p.parent) ancestors.add(p.path)
    }
    return { q, hits, ancestors }
  })

  // Searching opens the ancestors of every match; the reader can still collapse them afterwards.
  createEffect(
    on(match, (m) => {
      if (!m || m.ancestors.size === 0) return
      setOpen((prev) => {
        const next = new Set(prev)
        for (const p of m.ancestors) next.add(p)
        return next
      })
    }),
  )

  const rows = createMemo((): readonly JRow[] => {
    const o = open()
    const all = showAll()
    const m = match()
    const out: JRow[] = []
    const walk = (n: JNode, inHit: boolean): void => {
      out.push(n)
      if (!n.children.length || !o.has(n.path)) return
      const kids = m && !inHit ? n.children.filter((k) => m.hits.has(k.path) || m.ancestors.has(k.path)) : n.children
      const limited = !m && n.kind === "array" && kids.length > JSON_LARGE_AT && !all.has(n.path)
      const shown = limited ? kids.slice(0, JSON_PREVIEW) : kids
      for (const k of shown) walk(k, inHit || (m?.hits.has(k.path) ?? false))
      if (limited) {
        let more = moreRows.get(n.path)
        if (!more) {
          more = { more: true, node: n, hidden: kids.length - shown.length }
          moreRows.set(n.path, more)
        }
        out.push(more)
      }
    }
    walk(root, m?.hits.has(root.path) ?? false)
    return out
  })

  const focusIndex = createMemo(() => {
    const k = focusKey()
    const i = rows().findIndex((r) => rowKey(r) === k)
    return i < 0 ? 0 : i
  })

  const focusAt = (i: number): void => {
    const r = rows()[i]
    if (!r) return
    setFocusKey(rowKey(r))
    treeEl?.querySelector<HTMLElement>(`[data-ji="${i}"]`)?.focus()
  }

  const toggle = (n: JNode): void => {
    setOpen((prev) => {
      const next = new Set(prev)
      if (next.has(n.path)) next.delete(n.path)
      else next.add(n.path)
      return next
    })
  }

  const revealMore = (n: JNode): void => {
    setShowAll((prev) => new Set(prev).add(n.path))
  }

  const copyValue = (n: JNode): void => {
    void writeClipboard(stringifyJson(n.value))
      .then(() => flashCopied(`v:${n.path}`))
      .catch(() => undefined)
  }

  const copyPath = (n: JNode): void => {
    void writeClipboard(n.path)
      .then(() => flashCopied(`p:${n.path}`))
      .catch(() => undefined)
  }

  const onKeyDown = (e: KeyboardEvent, i: number, r: JRow): void => {
    const list = rows()
    if (e.altKey || e.ctrlKey || e.metaKey) return
    const node = isMore(r) ? undefined : r
    switch (e.key) {
      case "ArrowDown":
        focusAt(Math.min(list.length - 1, i + 1))
        break
      case "ArrowUp":
        focusAt(Math.max(0, i - 1))
        break
      case "Home":
        focusAt(0)
        break
      case "End":
        focusAt(list.length - 1)
        break
      case "ArrowRight":
        if (node && node.children.length > 0) {
          if (!open().has(node.path)) toggle(node)
          else focusAt(i + 1)
        }
        break
      case "ArrowLeft": {
        if (node && node.children.length > 0 && open().has(node.path)) {
          toggle(node)
          break
        }
        const parent = isMore(r) ? r.node : r.parent
        if (parent) focusAt(list.indexOf(parent))
        break
      }
      case "Enter":
      case " ":
        if (isMore(r)) {
          revealMore(r.node)
          focusAt(i)
        } else if (r.children.length > 0) toggle(r)
        break
      case "c":
      case "C":
        if (!node) return
        copyValue(node)
        break
      case "p":
      case "P":
        if (!node?.path) return
        copyPath(node)
        break
      default:
        return
    }
    e.preventDefault()
  }

  const matchCount = () => match()?.hits.size ?? 0
  const treeLabel = props.title ? plainText(props.title) : "JSON"

  return (
    <div class="ocui-json">
      <div class="ocui-widget-bar">
        <SectionTitle text={props.title} rc={props.rc} />
        <div class="ocui-widget-tools">
          <Show when={match()}>
            <span class="ocui-widget-count" aria-live="polite">
              {matchCount() === 1 ? "1 match" : `${matchCount()} matches`}
            </span>
          </Show>
          <FilterField value={query()} onInput={setQuery} placeholder="Search" label="Search keys and values" />
          <Show when={containers.length > 0}>
            <button
              type="button"
              class="ocui-tool-btn"
              title="Expand all"
              aria-label="Expand all"
              onClick={() => setOpen(new Set(containers.map((n) => n.path)))}
            >
              <ExpandAllIcon />
            </button>
            <button
              type="button"
              class="ocui-tool-btn"
              title="Collapse all"
              aria-label="Collapse all"
              onClick={() => {
                setOpen(new Set([root.path]))
                setFocusKey(root.path)
              }}
            >
              <CollapseAllIcon />
            </button>
          </Show>
          <CopyButton text={() => stringifyJson(props.value)} title="Copy JSON" class="ocui-reveal" />
        </div>
      </div>
      <div ref={treeEl} class="ocui-json-tree" role="tree" aria-label={treeLabel}>
        <For each={rows()}>
          {(r, i) => {
            if (isMore(r)) {
              return (
                <div
                  role="treeitem"
                  class="ocui-json-row ocui-json-more"
                  data-ji={i()}
                  aria-level={r.node.depth + 2}
                  tabindex={focusIndex() === i() ? 0 : -1}
                  style={{ "--ocui-json-depth": String(r.node.depth + 1) }}
                  onClick={() => {
                    setFocusKey(rowKey(r))
                    revealMore(r.node)
                  }}
                  onKeyDown={(e) => onKeyDown(e, i(), r)}
                >
                  <span class="ocui-json-twisty" aria-hidden="true" />
                  <span class="ocui-json-more-label">{`Show ${r.hidden} more`}</span>
                </div>
              )
            }
            const n = r
            const expandable = n.children.length > 0
            const isOpen = () => open().has(n.path)
            const q = () => match()?.q ?? ""
            return (
              <div
                role="treeitem"
                class="ocui-json-row"
                data-ji={i()}
                data-hit={match()?.hits.has(n.path) ? "true" : undefined}
                aria-level={n.depth + 1}
                aria-expanded={expandable ? isOpen() : undefined}
                aria-keyshortcuts={n.path ? "C P" : "C"}
                tabindex={focusIndex() === i() ? 0 : -1}
                style={{ "--ocui-json-depth": String(n.depth) }}
                onClick={() => {
                  setFocusKey(n.path)
                  if (expandable) toggle(n)
                }}
                onKeyDown={(e) => onKeyDown(e, i(), n)}
              >
                <span class="ocui-json-twisty" aria-hidden="true">
                  <Show when={expandable}>
                    <ChevronIcon open={isOpen()} />
                  </Show>
                </span>
                <Show when={n.key !== undefined}>
                  <span class="ocui-json-key" data-index={typeof n.key === "number" ? "true" : undefined}>
                    <Highlight text={String(n.key)} query={typeof n.key === "string" ? q() : ""} />
                  </span>
                  <span class="ocui-json-colon">:</span>
                </Show>
                <Show
                  when={isContainer(n)}
                  fallback={
                    <span class="ocui-json-val" data-kind={n.kind} title={n.text.length > 48 ? n.text.slice(0, 2000) : undefined}>
                      <Highlight text={n.text} query={q()} />
                    </span>
                  }
                >
                  <span class="ocui-json-summary">
                    <Show when={!isOpen() || !expandable}>
                      <span class="ocui-json-brace">
                        {n.kind === "array" ? (expandable ? "[…]" : "[]") : expandable ? "{…}" : "{}"}
                      </span>
                    </Show>
                    <span class="ocui-json-count">{countLabel(n)}</span>
                  </span>
                </Show>
                <span class="ocui-json-actions">
                  <button
                    type="button"
                    tabindex="-1"
                    class="ocui-tool-btn"
                    title="Copy value (C)"
                    aria-label={copied() === `v:${n.path}` ? "Copied" : "Copy value"}
                    data-copied={copied() === `v:${n.path}` ? "true" : undefined}
                    onClick={(e) => {
                      e.stopPropagation()
                      copyValue(n)
                    }}
                  >
                    <Show when={copied() === `v:${n.path}`} fallback={<CopyIcon />}>
                      <CheckIcon />
                    </Show>
                  </button>
                  <Show when={n.path}>
                    <button
                      type="button"
                      tabindex="-1"
                      class="ocui-tool-btn"
                      title={`Copy path ${n.path} (P)`}
                      aria-label={copied() === `p:${n.path}` ? "Copied" : "Copy path"}
                      data-copied={copied() === `p:${n.path}` ? "true" : undefined}
                      onClick={(e) => {
                        e.stopPropagation()
                        copyPath(n)
                      }}
                    >
                      <Show when={copied() === `p:${n.path}`} fallback={<PathIcon />}>
                        <CheckIcon />
                      </Show>
                    </button>
                  </Show>
                </span>
              </div>
            )
          }}
        </For>
      </div>
      <Show when={match() && matchCount() === 0}>
        <div class="ocui-st-empty">{`No keys or values match “${query().trim()}”`}</div>
      </Show>
    </div>
  )
}

// ── Log viewer ──────────────────────────────────────────────────────

type LogLevel = "fatal" | "error" | "warn" | "info" | "debug" | "trace"
type LevelKey = LogLevel | "other"

interface LogLine {
  readonly idx: number
  readonly time: string
  readonly level: LogLevel | undefined
  readonly source: string
  readonly message: string
  readonly raw: string
}

const LOG_LEVELS: readonly LogLevel[] = ["fatal", "error", "warn", "info", "debug", "trace"]
const LEVEL_LABEL: Readonly<Record<LevelKey, string>> = {
  fatal: "Fatal",
  error: "Error",
  warn: "Warn",
  info: "Info",
  debug: "Debug",
  trace: "Trace",
  other: "Other",
}
const LEVEL_BADGE: Readonly<Record<LogLevel, string>> = {
  fatal: "FATAL",
  error: "ERROR",
  warn: "WARN",
  info: "INFO",
  debug: "DEBUG",
  trace: "TRACE",
}
/** Logs longer than this show their tail with "Show all". */
const LOG_TAIL = 200

const LEVEL_WORDS = "fatal|critical|crit|error|err|warning|warn|info|notice|debug|dbg|trace|verbose"
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g
const TIME_RE =
  /^\[?((?:\d{4}-\d{2}-\d{2}[T ])?\d{1,2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:\s?Z|\s?[+-]\d{2}:?\d{2})?|[A-Z][a-z]{2} {1,2}\d{1,2} \d{2}:\d{2}:\d{2}|\d{4}-\d{2}-\d{2})\]?(?:\s+|$)/
const LEVEL_START_RE = new RegExp(`^[\\[(<]?(${LEVEL_WORDS})[\\])>]?(?:\\s*[:|\\-])?(?:\\s+|$)`, "i")
// A source then an upper-case level: "api INFO ...", "[db] WARN: ...".
const SOURCE_LEVEL_RE =
  /^(\[[^\]]{1,48}\]|[\w.\-/@]{1,48}(?:\[\d+\])?:?)\s+[[(<]?(FATAL|CRITICAL|ERROR|ERR|WARNING|WARN|INFO|DEBUG|TRACE)[\])>]?(?:\s*[:|-])?(?:\s+|$)/
const SOURCE_RE = /^\[([^\]]{1,48})\]\s+|^([\w.\-/@]*[.\-/_@][\w.\-/@]*(?:\[\d+\])?|[a-z]\w*(?:\[\d+\])?):\s+/
const LEVEL_KV_RE = /\b(?:level|lvl|severity)=["']?([a-z]+)/i
const LEVEL_ANY_RE = /\b(FATAL|CRITICAL|ERROR|ERR|WARNING|WARN|INFO|DEBUG|TRACE)\b/

function normLevel(raw: string): LogLevel | undefined {
  switch (raw.trim().toLowerCase()) {
    case "fatal":
    case "critical":
    case "crit":
    case "panic":
    case "emerg":
      return "fatal"
    case "error":
    case "err":
      return "error"
    case "warning":
    case "warn":
      return "warn"
    case "info":
    case "notice":
      return "info"
    case "debug":
    case "dbg":
      return "debug"
    case "trace":
    case "verbose":
      return "trace"
    default:
      return undefined
  }
}

function parseLogText(raw: string, idx: number): LogLine {
  const clean = raw.replace(ANSI_RE, "").replace(/\r$/, "")
  let rest = clean
  let time = ""
  let level: LogLevel | undefined
  let source = ""
  const t = TIME_RE.exec(rest)
  if (t) {
    time = t[1] ?? ""
    rest = rest.slice(t[0].length)
  }
  const ls = LEVEL_START_RE.exec(rest)
  if (ls) {
    level = normLevel(ls[1] ?? "")
    rest = rest.slice(ls[0].length)
  } else {
    const sl = SOURCE_LEVEL_RE.exec(rest)
    if (sl) {
      source = (sl[1] ?? "").replace(/^\[(.*)\]$/, "$1").replace(/:$/, "")
      level = normLevel(sl[2] ?? "")
      rest = rest.slice(sl[0].length)
    }
  }
  if (level && !source) {
    const s = SOURCE_RE.exec(rest)
    if (s) {
      source = s[1] ?? s[2] ?? ""
      rest = rest.slice(s[0].length)
    }
  }
  if (!level) {
    const kv = LEVEL_KV_RE.exec(rest)
    level = kv ? normLevel(kv[1] ?? "") : undefined
    if (!level) {
      const any = LEVEL_ANY_RE.exec(rest.slice(0, 120))
      level = any ? normLevel(any[1] ?? "") : undefined
    }
  }
  return { idx, time, level, source, message: rest, raw: clean }
}

function readLogLines(data: Record<string, unknown>): readonly LogLine[] {
  const list = data.lines ?? data.entries
  if (Array.isArray(list) && list.length > 0) {
    return list.map((item, idx): LogLine => {
      if (typeof item === "string") return parseLogText(item, idx)
      if (!item || typeof item !== "object") return parseLogText(String(item ?? ""), idx)
      const obj = item as Record<string, unknown>
      const message = sfOr(obj, "message", "msg", "text").replace(ANSI_RE, "")
      const time = sfOr(obj, "time", "timestamp", "ts")
      const rawLevel = sfOr(obj, "level", "severity")
      const source = sfOr(obj, "source", "logger", "module")
      const level = rawLevel ? normLevel(rawLevel) : parseLogText(message, idx).level
      const raw = [time, level ? LEVEL_BADGE[level] : rawLevel.toUpperCase(), source && `[${source}]`, message]
        .filter(Boolean)
        .join(" ")
      return { idx, time, level, source, message, raw }
    })
  }
  const content = sfOr(data, "content", "text")
  if (!content) return []
  const split = content.replace(/\n+$/, "").split("\n")
  return split.map((line, idx) => parseLogText(line, idx))
}

export function LogBlock(props: WidgetProps): JSX.Element {
  const title = sf(props.data, "title")
  const lines = readLogLines(props.data)
  if (!lines.length) return <></>

  const counts = new Map<LevelKey, number>()
  for (const l of lines) counts.set(l.level ?? "other", (counts.get(l.level ?? "other") ?? 0) + 1)
  const chips: readonly LevelKey[] = [...LOG_LEVELS, "other" as const].filter((k) => counts.has(k))
  const hasLevels = lines.some((l) => l.level)
  const timeWidth = Math.max(0, ...lines.map((l) => l.time.length))
  const firstError = lines.find((l) => l.level === "error" || l.level === "fatal")

  const [hidden, setHidden] = createSignal<ReadonlySet<LevelKey>>(new Set())
  const [query, setQuery] = createSignal("")
  const [wrap, setWrap] = createSignal(false)
  const [showAll, setShowAll] = createSignal(false)
  const [cursor, setCursor] = createSignal(-1)
  const [flashed, flash] = createFlash(1600)
  let bodyEl: HTMLDivElement | undefined

  const filtered = createMemo(() => {
    const h = hidden()
    return h.size ? lines.filter((l) => !h.has(l.level ?? "other")) : lines
  })
  const tailed = () => !showAll() && filtered().length > LOG_TAIL
  const shown = createMemo(() => (tailed() ? filtered().slice(-LOG_TAIL) : filtered()))
  const q = () => query().trim()
  const matches = createMemo(() => {
    const s = q().toLowerCase()
    return s ? filtered().filter((l) => l.raw.toLowerCase().includes(s)) : []
  })
  createEffect(on(query, () => setCursor(-1), { defer: true }))

  const toggleLevel = (k: LevelKey): void => {
    setHidden((prev) => {
      const next = new Set(prev)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })
  }

  const jumpTo = (line: LogLine): void => {
    const key: LevelKey = line.level ?? "other"
    if (hidden().has(key)) toggleLevel(key)
    if (!shown().includes(line)) setShowAll(true)
    queueMicrotask(() => {
      const el = bodyEl?.querySelector<HTMLElement>(`[data-li="${line.idx}"]`)
      if (!el || !bodyEl) return
      bodyEl.scrollTo({
        top: Math.max(0, el.offsetTop - bodyEl.clientHeight / 3),
        behavior: reducedMotion(bodyEl) ? "auto" : "smooth",
      })
      el.focus({ preventScroll: true })
      flash(String(line.idx))
    })
  }

  const nextMatch = (dir: 1 | -1): void => {
    const list = matches()
    if (!list.length) return
    const next = (cursor() + dir + list.length) % list.length
    setCursor(next)
    const line = list[next]
    if (line) jumpTo(line)
  }

  return (
    <div class="ocui-log">
      <div class="ocui-widget-bar">
        <SectionTitle text={title} rc={props.rc} />
        <div class="ocui-widget-tools">
          <Show when={q()}>
            <span class="ocui-widget-count" aria-live="polite">
              {matches().length === 0
                ? "No matches"
                : cursor() >= 0
                  ? `${cursor() + 1} of ${matches().length}`
                  : matches().length === 1
                    ? "1 match"
                    : `${matches().length} matches`}
            </span>
          </Show>
          <label class="ocui-filter">
            <SearchIcon />
            <input
              type="search"
              value={query()}
              placeholder="Search"
              aria-label="Search log lines (Enter for next match)"
              onInput={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" && query()) {
                  e.preventDefault()
                  setQuery("")
                } else if (e.key === "Enter") {
                  e.preventDefault()
                  nextMatch(e.shiftKey ? -1 : 1)
                }
              }}
            />
          </label>
          <button
            type="button"
            class="ocui-tool-btn"
            title="Wrap long lines"
            aria-label="Wrap long lines"
            aria-pressed={wrap()}
            data-on={wrap() ? "true" : undefined}
            onClick={() => setWrap((v) => !v)}
          >
            <WrapIcon />
          </button>
          <Show when={firstError}>
            {(err) => (
              <button
                type="button"
                class="ocui-tool-btn"
                title="Jump to the first error"
                onClick={() => jumpTo(err())}
              >
                <JumpIcon />
                <span>First error</span>
              </button>
            )}
          </Show>
          <CopyButton text={() => shown().map((l) => l.raw).join("\n")} title="Copy visible lines" />
        </div>
      </div>
      <Show when={chips.length > 1 || (chips.length === 1 && hasLevels)}>
        <div class="ocui-log-chips" role="group" aria-label="Show levels">
          <For each={chips}>
            {(k) => (
              <button
                type="button"
                class="ocui-log-chip"
                data-level={k}
                aria-pressed={!hidden().has(k)}
                title={hidden().has(k) ? `Show ${LEVEL_LABEL[k].toLowerCase()} lines` : `Hide ${LEVEL_LABEL[k].toLowerCase()} lines`}
                onClick={() => toggleLevel(k)}
              >
                <span class="ocui-log-chip-dot" aria-hidden="true" />
                {LEVEL_LABEL[k]}
                <span class="ocui-log-chip-count">{counts.get(k) ?? 0}</span>
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={filtered().length > LOG_TAIL}>
        <div class="ocui-log-tail">
          <span>{tailed() ? `Showing the last ${LOG_TAIL} of ${filtered().length} lines` : `Showing all ${filtered().length} lines`}</span>
          <button type="button" class="ocui-show-more" onClick={() => setShowAll((v) => !v)}>
            {tailed() ? `Show all ${filtered().length}` : `Show last ${LOG_TAIL}`}
          </button>
        </div>
      </Show>
      <div
        ref={bodyEl}
        class="ocui-log-body"
        role="log"
        aria-live="off"
        aria-label={title ? plainText(title) : "Log"}
        data-wrap={wrap() ? "true" : undefined}
        style={{ "--ocui-log-time-w": `${timeWidth}ch` }}
      >
        <For each={shown()}>
          {(l) => (
            <div
              class="ocui-log-row"
              data-li={l.idx}
              data-level={l.level}
              data-flash={flashed() === String(l.idx) ? "true" : undefined}
              tabindex="-1"
            >
              <Show when={timeWidth > 0}>
                <span class="ocui-log-time">
                  <Highlight text={l.time} query={q()} />
                </span>
              </Show>
              <Show when={hasLevels}>
                <span class="ocui-log-level" data-level={l.level}>
                  {l.level ? LEVEL_BADGE[l.level] : ""}
                </span>
              </Show>
              <span class="ocui-log-text">
                <Show when={l.source}>
                  <span class="ocui-log-src">
                    <Highlight text={l.source} query={q()} />
                  </span>{" "}
                </Show>
                <span class="ocui-log-msg">
                  <Highlight text={l.message} query={q()} />
                </span>
              </span>
            </div>
          )}
        </For>
        <Show when={shown().length === 0}>
          <div class="ocui-st-empty">No lines at the selected levels</div>
        </Show>
      </div>
    </div>
  )
}

// ── Split diff ──────────────────────────────────────────────────────

interface SideLine {
  readonly no: number
  readonly text: string
  readonly type: "add" | "del" | "ctx"
}

type SplitRow =
  | { readonly kind: "meta"; readonly text: string }
  | { readonly kind: "hunk"; readonly text: string }
  | { readonly kind: "pair"; readonly left: SideLine | undefined; readonly right: SideLine | undefined }

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/
const FILE_META_RE = /^(diff |index |new file mode|deleted file mode|old mode|new mode|similarity index|rename from|rename to|Binary files)/

/** Pairs a unified diff's deletions with its additions, with real old/new line numbers. */
export function splitDiffRows(lines: readonly string[]): readonly SplitRow[] {
  const out: SplitRow[] = []
  let oldNo = 1
  let newNo = 1
  let inHunk = true
  let dels: SideLine[] = []
  let adds: SideLine[] = []
  const flush = (): void => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) {
      out.push({ kind: "pair", left: dels[i], right: adds[i] })
    }
    dels = []
    adds = []
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ""
    const hunk = HUNK_RE.exec(line)
    if (hunk) {
      flush()
      oldNo = Number(hunk[1])
      newNo = Number(hunk[2])
      inHunk = true
      out.push({ kind: "hunk", text: line })
    } else if (FILE_META_RE.test(line)) {
      flush()
      inHunk = false
      out.push({ kind: "meta", text: line })
    } else if (line.startsWith("--- ") && (lines[i + 1] ?? "").startsWith("+++ ")) {
      flush()
      inHunk = false
      out.push({ kind: "meta", text: line }, { kind: "meta", text: lines[i + 1] ?? "" })
      i++
    } else if (!inHunk || line.startsWith("\\")) {
      flush()
      out.push({ kind: "meta", text: line })
    } else if (line.startsWith("-")) {
      dels.push({ no: oldNo++, text: line.slice(1), type: "del" })
    } else if (line.startsWith("+")) {
      adds.push({ no: newNo++, text: line.slice(1), type: "add" })
    } else {
      flush()
      const text = line.startsWith(" ") ? line.slice(1) : line
      out.push({
        kind: "pair",
        left: { no: oldNo++, text, type: "ctx" },
        right: { no: newNo++, text, type: "ctx" },
      })
    }
  }
  flush()
  return out
}

function SplitSide(props: { readonly side: SideLine | undefined; readonly which: "old" | "new" }): JSX.Element {
  return (
    <>
      <td class="ocui-sdiff-ln" data-type={props.side?.type ?? "empty"}>
        {props.side ? props.side.no : ""}
      </td>
      <td class="ocui-sdiff-code" data-type={props.side?.type ?? "empty"} data-side={props.which}>
        <Show when={props.side?.type === "del" || props.side?.type === "add"}>
          <span class="ocui-st-sr">{props.side?.type === "del" ? "removed: " : "added: "}</span>
        </Show>
        {props.side?.text ?? ""}
      </td>
    </>
  )
}

/** The side-by-side body of a diff widget: old file on the left, new file on the right. */
export function SplitDiffView(props: { readonly lines: readonly string[] }): JSX.Element {
  const rows = createMemo(() => splitDiffRows(props.lines))
  return (
    <div class="ocui-sdiff-wrap">
      <table class="ocui-sdiff">
        <colgroup>
          <col class="ocui-sdiff-col-ln" />
          <col />
          <col class="ocui-sdiff-col-ln" />
          <col />
        </colgroup>
        <thead class="ocui-st-sr">
          <tr>
            <th scope="col">Old line</th>
            <th scope="col">Old</th>
            <th scope="col">New line</th>
            <th scope="col">New</th>
          </tr>
        </thead>
        <tbody>
          <For each={rows()}>
            {(row) =>
              row.kind === "pair" ? (
                <tr class="ocui-sdiff-row">
                  <SplitSide side={row.left} which="old" />
                  <SplitSide side={row.right} which="new" />
                </tr>
              ) : (
                <tr class="ocui-sdiff-row">
                  <td colSpan={4} class={row.kind === "hunk" ? "ocui-sdiff-hunk" : "ocui-sdiff-meta"}>
                    {row.text}
                  </td>
                </tr>
              )
            }
          </For>
        </tbody>
      </table>
    </div>
  )
}

// ── Comparison ──────────────────────────────────────────────────────

type CompareValue = string | number | boolean | null

interface CompareOption {
  readonly name: string
  readonly badge: string
  readonly summary: string
}

interface CompareCriterion {
  readonly label: string
  readonly values: readonly CompareValue[]
  readonly better: "higher" | "lower" | undefined
}

function compareValue(v: unknown): CompareValue {
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v
  if (v === null || v === undefined) return null
  return JSON.stringify(v) ?? null
}

function numericOf(v: CompareValue): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v !== "string") return undefined
  const s = sortValue(v)
  return typeof s === "number" && Number.isFinite(s) ? s : undefined
}

function sameKey(v: CompareValue): string {
  return typeof v === "string" ? plainText(v).toLowerCase() : String(v ?? "")
}

/** Indices of the best cells in a row, or none when the row can't be ranked. */
function bestCells(c: CompareCriterion, count: number): ReadonlySet<number> {
  if (!c.better) return new Set()
  const nums: Array<readonly [number, number]> = []
  for (let i = 0; i < count; i++) {
    const n = numericOf(c.values[i] ?? null)
    if (n !== undefined) nums.push([i, n])
  }
  if (nums.length < 2) return new Set()
  const vals = nums.map(([, n]) => n)
  const best = c.better === "higher" ? Math.max(...vals) : Math.min(...vals)
  if (vals.every((n) => n === best)) return new Set()
  return new Set(nums.filter(([, n]) => n === best).map(([i]) => i))
}

export function ComparisonBlock(props: WidgetProps): JSX.Element {
  const title = sf(props.data, "title")
  const cbId = sf(props.data, "callback_id")
  const options: readonly CompareOption[] = (Array.isArray(props.data.options) ? props.data.options : [])
    .map((o): CompareOption | undefined => {
      if (typeof o === "string" || typeof o === "number") return { name: String(o), badge: "", summary: "" }
      if (!o || typeof o !== "object") return undefined
      const obj = o as Record<string, unknown>
      return { name: sfOr(obj, "name", "label", "title"), badge: sf(obj, "badge"), summary: sfOr(obj, "summary", "description") }
    })
    .filter((o): o is CompareOption => Boolean(o?.name))
  const criteria: readonly CompareCriterion[] = (Array.isArray(props.data.criteria) ? props.data.criteria : [])
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object" && !Array.isArray(c))
    .map((c) => {
      const better = sf(c, "better").toLowerCase()
      return {
        label: sfOr(c, "label", "name", "title"),
        values: Array.isArray(c.values) ? c.values.map(compareValue) : [],
        better: better === "higher" || better === "lower" ? better : undefined,
      }
    })
  if (!options.length) return <></>

  const recommendedName = sf(props.data, "recommended").trim().toLowerCase()
  const recIndex = options.findIndex((o) => o.name.trim().toLowerCase() === recommendedName)
  const best = criteria.map((c) => bestCells(c, options.length))
  const uniform = criteria.map((c) => {
    const first = sameKey(c.values[0] ?? null)
    return options.every((_, i) => sameKey(c.values[i] ?? null) === first)
  })
  const sameCount = uniform.filter(Boolean).length

  const [diffOnly, setDiffOnly] = createSignal(false)
  const [hoverCol, setHoverCol] = createSignal(-1)
  const [chosen, setChosen] = createSignal<string>()
  const visibleRows = createMemo(() => criteria.map((c, i) => ({ c, i })).filter(({ i }) => !diffOnly() || !uniform[i]))

  const choose = (name: string): void => {
    if (!cbId || chosen() !== undefined) return
    setChosen(name)
    props.rc.onCallback(cbId, null, `Chose: ${name}`)
  }

  const cell = (v: CompareValue): JSX.Element => {
    if (v === true) {
      return (
        <span class="ocui-compare-bool" data-value="yes">
          <BoolCheckIcon />
          <span class="ocui-st-sr">Yes</span>
        </span>
      )
    }
    if (v === false) {
      return (
        <span class="ocui-compare-bool" data-value="no">
          <CrossIcon />
          <span class="ocui-st-sr">No</span>
        </span>
      )
    }
    if (v === null || v === "") return <span class="ocui-compare-empty">—</span>
    return typeof v === "number" ? <>{String(v)}</> : <InlineMd text={v} rc={props.rc} />
  }

  const colState = (i: number) => ({
    "data-rec": i === recIndex ? "true" : undefined,
    "data-hover": hoverCol() === i ? "true" : undefined,
    "data-chosen": chosen() === options[i]?.name ? "true" : undefined,
  })

  return (
    <div class="ocui-compare">
      <div class="ocui-widget-bar">
        <SectionTitle text={title} rc={props.rc} />
        <div class="ocui-widget-tools">
          <Show when={sameCount > 0 && criteria.length > 1}>
            <Show when={diffOnly()}>
              <span class="ocui-widget-count">{sameCount === 1 ? "1 identical row hidden" : `${sameCount} identical rows hidden`}</span>
            </Show>
            <button
              type="button"
              class="ocui-tool-btn ocui-st-toggle"
              aria-pressed={diffOnly()}
              data-on={diffOnly() ? "true" : undefined}
              onClick={() => setDiffOnly((v) => !v)}
            >
              Differences only
            </button>
          </Show>
        </div>
      </div>
      <div class="ocui-compare-wrap">
        <table class="ocui-compare-table">
          <thead>
            <tr>
              <td class="ocui-compare-corner" />
              <For each={options}>
                {(o, i) => (
                  <th
                    scope="col"
                    class="ocui-compare-head"
                    {...colState(i())}
                    onMouseEnter={() => setHoverCol(i())}
                    onMouseLeave={() => setHoverCol(-1)}
                    onFocusIn={() => setHoverCol(i())}
                    onFocusOut={() => setHoverCol(-1)}
                  >
                    <div class="ocui-compare-head-inner">
                      <Show when={i() === recIndex}>
                        <span class="ocui-compare-rec">Recommended</span>
                      </Show>
                      <span class="ocui-compare-name">
                        <InlineMd text={o.name} rc={props.rc} />
                      </span>
                      <Show when={o.badge}>
                        <span class="ocui-compare-badge">{o.badge}</span>
                      </Show>
                      <Show when={o.summary}>
                        <span class="ocui-compare-summary">
                          <InlineMd text={o.summary} rc={props.rc} />
                        </span>
                      </Show>
                      <Show when={cbId}>
                        <div class="ocui-compare-choose">
                          <props.rc.ctx.ui.Button
                            size="small"
                            variant={i() === recIndex ? "contrast" : "neutral"}
                            disabled={chosen() !== undefined}
                            onClick={() => choose(o.name)}
                          >
                            <Show
                              when={chosen() === o.name}
                              fallback={
                                <>
                                  Choose<span class="ocui-st-sr">{` ${plainText(o.name)}`}</span>
                                </>
                              }
                            >
                              <SentIcon />
                              Chosen<span class="ocui-st-sr">{`: ${plainText(o.name)}`}</span>
                            </Show>
                          </props.rc.ctx.ui.Button>
                        </div>
                      </Show>
                    </div>
                  </th>
                )}
              </For>
            </tr>
          </thead>
          <tbody>
            <For each={visibleRows()}>
              {({ c, i: row }) => (
                <tr>
                  <th scope="row" class="ocui-compare-label">
                    <InlineMd text={c.label} rc={props.rc} />
                    <Show when={c.better}>
                      <span class="ocui-st-sr">{c.better === "higher" ? " (higher is better)" : " (lower is better)"}</span>
                    </Show>
                  </th>
                  <For each={options}>
                    {(_, col) => {
                      const isBest = best[row]?.has(col()) ?? false
                      return (
                        <td class="ocui-compare-cell" data-best={isBest ? "true" : undefined} {...colState(col())}>
                          {cell(c.values[col()] ?? null)}
                          <Show when={isBest}>
                            <span class="ocui-compare-best" title={c.better === "higher" ? "Highest" : "Lowest"}>
                              <BoolCheckIcon />
                              <span class="ocui-st-sr"> (best)</span>
                            </span>
                          </Show>
                        </td>
                      )
                    }}
                  </For>
                </tr>
              )}
            </For>
            <Show when={visibleRows().length === 0 && criteria.length > 0}>
              <tr>
                <td class="ocui-st-empty" colSpan={options.length + 1}>
                  Every criterion is the same for all options
                </td>
              </tr>
            </Show>
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ── Kanban ──────────────────────────────────────────────────────────

interface KCard {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly tags: readonly string[]
}

interface KColumn {
  readonly title: string
  readonly cards: readonly KCard[]
}

function readKanban(data: Record<string, unknown>): readonly KColumn[] {
  let next = 0
  const raw = Array.isArray(data.columns) ? data.columns : []
  return raw
    .filter((c): c is Record<string, unknown> => Boolean(c) && typeof c === "object" && !Array.isArray(c))
    .map((c) => ({
      title: sfOr(c, "title", "name", "label"),
      cards: (Array.isArray(c.cards) ? c.cards : Array.isArray(c.items) ? c.items : [])
        .map((card): KCard | undefined => {
          if (typeof card === "string") return { id: `k${next++}`, title: card, description: "", tags: [] }
          if (!card || typeof card !== "object") return undefined
          const obj = card as Record<string, unknown>
          const tags = Array.isArray(obj.tags) ? obj.tags.filter((t): t is string | number => typeof t === "string" || typeof t === "number").map(String) : []
          return { id: `k${next++}`, title: sfOr(obj, "title", "name", "label"), description: sfOr(obj, "description", "body"), tags }
        })
        .filter((card): card is KCard => Boolean(card?.title)),
    }))
}

interface DropTarget {
  readonly col: number
  readonly index: number
}

export function KanbanBlock(props: WidgetProps): JSX.Element {
  const title = sf(props.data, "title")
  const cbId = sf(props.data, "callback_id")
  const initial = readKanban(props.data)
  if (!initial.length) return <></>

  const [cols, setCols] = createSignal<readonly KColumn[]>(initial)
  const [dragging, setDragging] = createSignal<string>()
  const [drop, setDrop] = createSignal<DropTarget>()
  const [menuFor, setMenuFor] = createSignal<string>()
  const [announce, setAnnounce] = createSignal("")
  let rootEl: HTMLDivElement | undefined

  const locate = (cardId: string): { readonly col: number; readonly index: number } | undefined => {
    const list = cols()
    for (let col = 0; col < list.length; col++) {
      const index = list[col]?.cards.findIndex((k) => k.id === cardId) ?? -1
      if (index >= 0) return { col, index }
    }
    return undefined
  }

  const move = (cardId: string, toCol: number, toIndex: number): boolean => {
    const from = locate(cardId)
    const list = cols()
    const fromCol = from ? list[from.col] : undefined
    const targetCol = list[toCol]
    const card = from ? fromCol?.cards[from.index] : undefined
    if (!from || !fromCol || !targetCol || !card) return false
    let index = Math.max(0, Math.min(toIndex, targetCol.cards.length))
    if (from.col === toCol) {
      if (index > from.index) index--
      if (index === from.index) return false
    }
    setCols(
      list.map((c, ci) => {
        let cards = ci === from.col ? c.cards.filter((k) => k.id !== cardId) : c.cards
        if (ci === toCol) cards = [...cards.slice(0, index), card, ...cards.slice(index)]
        return cards === c.cards ? c : { title: c.title, cards }
      }),
    )
    if (from.col !== toCol) {
      setAnnounce(`Moved "${plainText(card.title)}" to ${plainText(targetCol.title)}`)
      if (cbId) props.rc.onCallback(cbId, null, `Moved "${plainText(card.title)}" from ${plainText(fromCol.title)} to ${plainText(targetCol.title)}`)
    }
    return true
  }

  /** Where a drop lands in a column, from the pointer's height over its cards. */
  const dropIndex = (listEl: HTMLElement, y: number): number => {
    const cards = Array.from(listEl.querySelectorAll<HTMLElement>("[data-card-id]"))
    const at = cards.findIndex((el) => {
      const r = el.getBoundingClientRect()
      return y < r.top + r.height / 2
    })
    return at < 0 ? cards.length : at
  }

  /** A drop that would leave the card where it is shows no indicator. */
  const showsDropAt = (col: number, index: number): boolean => {
    const d = drop()
    if (!d || d.col !== col || d.index !== index) return false
    const id = dragging()
    const from = id ? locate(id) : undefined
    return !(from && from.col === col && (from.index === index || from.index + 1 === index))
  }

  const endDrag = (): void => {
    setDragging(undefined)
    setDrop(undefined)
  }

  const focusCardButton = (cardId: string): void => {
    queueMicrotask(() => rootEl?.querySelector<HTMLElement>(`[data-card-id="${cardId}"] .ocui-kanban-move`)?.focus())
  }

  // Close an open "Move to…" menu on any press outside it.
  createEffect(() => {
    if (!menuFor()) return
    const onDown = (e: PointerEvent): void => {
      const t = e.target
      if (t instanceof Node && rootEl?.querySelector(".ocui-kanban-menu")?.contains(t)) return
      if (t instanceof Element && t.closest(".ocui-kanban-move")) return
      setMenuFor(undefined)
    }
    document.addEventListener("pointerdown", onDown, true)
    onCleanup(() => document.removeEventListener("pointerdown", onDown, true))
  })

  const onMenuKey = (e: KeyboardEvent, cardId: string): void => {
    const items = Array.from((e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>("[role=menuitem]"))
    const at = items.indexOf(document.activeElement as HTMLElement)
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault()
      const next = (at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
      items[next]?.focus()
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault()
      items[e.key === "Home" ? 0 : items.length - 1]?.focus()
    } else if (e.key === "Escape") {
      e.preventDefault()
      setMenuFor(undefined)
      focusCardButton(cardId)
    } else if (e.key === "Tab") {
      setMenuFor(undefined)
    }
  }

  return (
    <div ref={rootEl} class="ocui-kanban">
      <SectionTitle text={title} rc={props.rc} />
      <div class="ocui-kanban-board" data-dragging={dragging() ? "true" : undefined}>
        <Index each={cols()}>
          {(col, ci) => (
            <section
              class="ocui-kanban-col"
              aria-label={`${plainText(col().title) || `Column ${ci + 1}`}, ${col().cards.length} ${col().cards.length === 1 ? "card" : "cards"}`}
              data-drop={drop()?.col === ci ? "true" : undefined}
            >
              <div class="ocui-kanban-col-head">
                <span class="ocui-kanban-col-title">
                  <InlineMd text={col().title} rc={props.rc} />
                </span>
                <span class="ocui-kanban-col-count">{col().cards.length}</span>
              </div>
              <ul
                class="ocui-kanban-list"
                onDragOver={(e) => {
                  if (!dragging()) return
                  e.preventDefault()
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move"
                  const index = dropIndex(e.currentTarget, e.clientY)
                  const d = drop()
                  if (d?.col !== ci || d.index !== index) setDrop({ col: ci, index })
                }}
                onDragLeave={(e) => {
                  const to = e.relatedTarget
                  if (to instanceof Node && e.currentTarget.contains(to)) return
                  if (drop()?.col === ci) setDrop(undefined)
                }}
                onDrop={(e) => {
                  const id = dragging()
                  const d = drop()
                  if (!id) return
                  e.preventDefault()
                  move(id, ci, d?.col === ci ? d.index : col().cards.length)
                  endDrag()
                }}
              >
                <For each={col().cards}>
                  {(card, i) => (
                    <>
                      <Show when={showsDropAt(ci, i())}>
                        <li class="ocui-kanban-drop" aria-hidden="true" />
                      </Show>
                      <li
                        class="ocui-kanban-card"
                        data-card-id={card.id}
                        data-dragging={dragging() === card.id ? "true" : undefined}
                        draggable={true}
                        onDragStart={(e) => {
                          setMenuFor(undefined)
                          setDragging(card.id)
                          if (e.dataTransfer) {
                            e.dataTransfer.effectAllowed = "move"
                            e.dataTransfer.setData("text/plain", plainText(card.title))
                          }
                        }}
                        onDragEnd={endDrag}
                      >
                        <div class="ocui-kanban-card-head">
                          <span class="ocui-kanban-card-title">
                            <InlineMd text={card.title} rc={props.rc} />
                          </span>
                          <Show when={cols().length > 1}>
                            <button
                              type="button"
                              class="ocui-tool-btn ocui-kanban-move"
                              title="Move to…"
                              aria-label={`Move "${plainText(card.title)}" to…`}
                              aria-haspopup="menu"
                              aria-expanded={menuFor() === card.id}
                              onClick={() => {
                                const opening = menuFor() !== card.id
                                setMenuFor(opening ? card.id : undefined)
                                if (opening) {
                                  queueMicrotask(() =>
                                    rootEl?.querySelector<HTMLElement>(".ocui-kanban-menu [role=menuitem]")?.focus(),
                                  )
                                }
                              }}
                            >
                              <MoveIcon />
                            </button>
                          </Show>
                        </div>
                        <Show when={card.description}>
                          <div class="ocui-kanban-card-desc">
                            <InlineMd text={card.description} rc={props.rc} />
                          </div>
                        </Show>
                        <Show when={card.tags.length > 0}>
                          <div class="ocui-kanban-tags">
                            <For each={card.tags}>{(tag) => <span class="ocui-kanban-tag">{tag}</span>}</For>
                          </div>
                        </Show>
                        <Show when={menuFor() === card.id}>
                          <div
                            class="ocui-kanban-menu"
                            role="menu"
                            aria-label={`Move "${plainText(card.title)}" to`}
                            onKeyDown={(e) => onMenuKey(e, card.id)}
                          >
                            <For each={cols()}>
                              {(target, ti) => (
                                <Show when={ti() !== ci}>
                                  <button
                                    type="button"
                                    role="menuitem"
                                    class="ocui-kanban-menu-item"
                                    tabindex="-1"
                                    onClick={() => {
                                      setMenuFor(undefined)
                                      move(card.id, ti(), target.cards.length)
                                      focusCardButton(card.id)
                                    }}
                                  >
                                    <InlineMd text={target.title || `Column ${ti() + 1}`} rc={props.rc} />
                                  </button>
                                </Show>
                              )}
                            </For>
                          </div>
                        </Show>
                      </li>
                    </>
                  )}
                </For>
                <Show when={showsDropAt(ci, col().cards.length)}>
                  <li class="ocui-kanban-drop" aria-hidden="true" />
                </Show>
                <Show when={col().cards.length === 0}>
                  <li class="ocui-kanban-empty">No cards</li>
                </Show>
              </ul>
            </section>
          )}
        </Index>
      </div>
      <div class="ocui-st-sr" aria-live="polite">
        {announce()}
      </div>
    </div>
  )
}

// ── Countdown ───────────────────────────────────────────────────────

interface CountdownSpan {
  readonly start: number | undefined
  readonly end: number
}

function readCountdown(data: Record<string, unknown>): CountdownSpan | undefined {
  const now = Date.now()
  const seconds = numField(data, "seconds")
  const target = Date.parse(sfOr(data, "target", "until", "time"))
  if (Number.isFinite(target)) {
    return { start: seconds !== undefined && seconds > 0 ? target - seconds * 1000 : undefined, end: target }
  }
  if (seconds !== undefined) return { start: now, end: now + Math.max(0, seconds) * 1000 }
  return undefined
}

function countdownParts(ms: number): ReadonlyArray<readonly [string, string, string]> {
  const total = Math.max(0, Math.ceil(ms / 1000))
  const d = Math.floor(total / 86400)
  const h = Math.floor((total % 86400) / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const parts: Array<readonly [string, string, string]> = []
  if (d > 0) parts.push([String(d), "d", d === 1 ? "day" : "days"])
  if (d > 0 || h > 0) parts.push([parts.length ? String(h).padStart(2, "0") : String(h), "h", h === 1 ? "hour" : "hours"])
  parts.push([parts.length ? String(m).padStart(2, "0") : String(m), "m", m === 1 ? "minute" : "minutes"])
  parts.push([String(s).padStart(2, "0"), "s", s === 1 ? "second" : "seconds"])
  return parts
}

export function CountdownBlock(props: WidgetProps): JSX.Element {
  const label = sfOr(props.data, "label", "title")
  const doneText = sf(props.data, "done_text") || "Done"
  const span = readCountdown(props.data)
  const [now, setNow] = createSignal(Date.now())
  const remaining = () => (span ? span.end - now() : 0)
  const done = () => remaining() <= 0

  if (span && span.end > Date.now()) {
    const timer = setInterval(() => {
      const t = Date.now()
      setNow(t)
      if (t >= span.end) clearInterval(timer)
    }, 1000)
    onCleanup(() => clearInterval(timer))
  }

  const absolute = span
    ? new Date(span.end).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
    : ""
  const percent = () => {
    if (!span || span.start === undefined || span.end <= span.start) return undefined
    return Math.min(100, Math.max(0, ((now() - span.start) / (span.end - span.start)) * 100))
  }
  const spoken = () =>
    countdownParts(remaining())
      .map(([n, , unit]) => `${Number(n)} ${unit}`)
      .join(" ")

  return (
    <div class="ocui-countdown" data-done={span && done() ? "true" : undefined} title={absolute ? `Ends ${absolute}` : undefined}>
      <Show when={label}>
        <div class="ocui-section-title">
          <InlineMd text={label} rc={props.rc} />
        </div>
      </Show>
      <Show
        when={span}
        fallback={<div class="ocui-st-empty">No valid target time</div>}
      >
        {(sp) => (
          <>
            <Show
              when={!done()}
              fallback={
                <div class="ocui-countdown-done">
                  <BoolCheckIcon class="ocui-countdown-done-icon" />
                  <span>{doneText}</span>
                </div>
              }
            >
              <div class="ocui-countdown-clock" role="timer" aria-label={`${spoken()} remaining`}>
                <For each={countdownParts(remaining())}>
                  {([n, unit]) => (
                    <span class="ocui-countdown-part" aria-hidden="true">
                      <span class="ocui-countdown-num">{n}</span>
                      <span class="ocui-countdown-unit">{unit}</span>
                    </span>
                  )}
                </For>
              </div>
            </Show>
            <Show when={percent() !== undefined}>
              <div
                class="ocui-countdown-bar"
                role="progressbar"
                aria-label="Time elapsed"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(percent() ?? 0)}
              >
                <div class="ocui-countdown-fill" style={{ width: `${percent() ?? 0}%` }} />
              </div>
            </Show>
            <time class="ocui-countdown-at" datetime={new Date(sp().end).toISOString()}>
              {done() ? `Ended ${absolute}` : `Ends ${absolute}`}
            </time>
          </>
        )}
      </Show>
      <div class="ocui-st-sr" aria-live="polite">
        {span && done() ? `${plainText(label) || "Countdown"}: ${doneText}` : ""}
      </div>
    </div>
  )
}

// ── Command ─────────────────────────────────────────────────────────

function promptSign(language: string): string {
  switch (language.toLowerCase()) {
    case "powershell":
    case "pwsh":
    case "ps1":
    case "cmd":
    case "bat":
    case "batch":
      return ">"
    case "python":
    case "py":
      return ">>>"
    default:
      return "$"
  }
}

/** Whether a line carries on onto the next, so the next gets no prompt of its own. */
function continues(line: string): boolean {
  return /(\\|`|\^|\||&&|\|\|)\s*$/.test(line)
}

export function CommandBlock(props: WidgetProps): JSX.Element {
  const command = sfOr(props.data, "command", "code", "content").replace(/\s+$/, "")
  const label = sfOr(props.data, "label", "title")
  const description = sf(props.data, "description")
  const language = sf(props.data, "language") || "bash"
  const cbId = sf(props.data, "callback_id")
  const runLabel = sf(props.data, "run_label") || "Run"
  if (!command) return <></>

  const lines = command.split("\n")
  const multi = lines.length > 1
  const sign = promptSign(language)
  const [sent, setSent] = createSignal(false)

  const run = (): void => {
    if (!cbId || sent()) return
    setSent(true)
    props.rc.onCallback(cbId, null, multi ? `Run this:\n${command}` : `Run: ${command}`)
  }

  return (
    <div class="ocui-command">
      <Show when={label || description}>
        <div class="ocui-command-head">
          <SectionTitle text={label} rc={props.rc} />
          <Show when={description}>
            <div class="ocui-command-desc">
              <InlineMd text={description} rc={props.rc} />
            </div>
          </Show>
        </div>
      </Show>
      <div class="ocui-command-row">
        <pre class="ocui-command-box" data-language={language} aria-label={`${language} command`}>
          <code>
            <For each={lines}>
              {(line, i) => (
                <span class="ocui-command-line">
                  <span class="ocui-command-prompt" aria-hidden="true">
                    {i() > 0 && continues(lines[i() - 1] ?? "") ? " ".repeat(sign.length) : sign}
                  </span>
                  {line}
                </span>
              )}
            </For>
          </code>
        </pre>
        <div class="ocui-command-actions">
          <CopyButton text={() => command} title="Copy command" />
          <Show when={cbId}>
            <props.rc.ctx.ui.Button size="small" variant="contrast" disabled={sent()} onClick={run}>
              <Show when={sent()} fallback={runLabel}>
                <SentIcon />
                Sent
              </Show>
            </props.rc.ctx.ui.Button>
          </Show>
        </div>
      </div>
    </div>
  )
}
