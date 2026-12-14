import { For, Show, createSignal, type JSX } from "solid-js"
import { FileLink } from "./fileLinks.js"
import { AutoMd, InlineMd } from "./markdown.js"
import { avatarHue, isSafeUrl, sf, sfOr, type RenderContext } from "./types.js"
import { CopyButton } from "./widgetControls.js"
import { SplitDiffView } from "./widgetsStructured.js"

function trendInfo(trend: string): { readonly dir: "up" | "down" | "flat"; readonly text: string } | undefined {
  if (!trend) return undefined
  const t = trend.trim()
  if (t === "up") return { dir: "up", text: "↑" }
  if (t === "down") return { dir: "down", text: "↓" }
  if (t === "flat") return { dir: "flat", text: "→" }
  if (t.startsWith("+") || t.startsWith("↑")) return { dir: "up", text: t }
  if (t.startsWith("-") || t.startsWith("↓")) return { dir: "down", text: t }
  return { dir: "flat", text: t }
}

export function MetricBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const label = sf(props.data, "label")
  const value = sf(props.data, "value")
  const trend = trendInfo(sf(props.data, "trend"))
  const desc = sf(props.data, "description")

  return (
    <div class="ocui-metric">
      <span class="ocui-metric-label">
        <InlineMd text={label} rc={props.rc} />
      </span>
      <div class="ocui-metric-row">
        <span class="ocui-metric-value">{value}</span>
        <Show when={trend}>
          {(tr) => (
            <span class="ocui-trend" data-dir={tr().dir}>
              {tr().text}
            </span>
          )}
        </Show>
      </div>
      <Show when={desc}>
        <span class="ocui-metric-desc">
          <InlineMd text={desc} rc={props.rc} />
        </span>
      </Show>
    </div>
  )
}

export function StatGroupBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const stats = Array.isArray(props.data.stats)
    ? (props.data.stats as Array<Record<string, unknown>>)
    : []
  if (!stats.length) return <></>
  const cols = Math.min(4, Math.max(1, stats.length))

  return (
    <div
      class="ocui-stat-group"
      style={{ "grid-template-columns": `repeat(auto-fit, minmax(${cols >= 4 ? "130px" : "150px"}, 1fr))` }}
    >
      <For each={stats}>
        {(s) => {
          const tr = trendInfo(sf(s, "trend"))
          const desc = sf(s, "description")
          return (
            <div class="ocui-stat">
              <span class="ocui-metric-label">
                <InlineMd text={sf(s, "label")} rc={props.rc} />
              </span>
              <div class="ocui-metric-row">
                <span class="ocui-stat-value">{sf(s, "value")}</span>
                <Show when={tr}>
                  {(t) => (
                    <span class="ocui-trend" data-dir={t().dir}>
                      {t().text}
                    </span>
                  )}
                </Show>
              </div>
              <Show when={desc}>
                <span class="ocui-metric-desc">
                  <InlineMd text={desc} rc={props.rc} />
                </span>
              </Show>
            </div>
          )
        }}
      </For>
    </div>
  )
}

export function StepsBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const title = sf(props.data, "title")
  const raw = props.data.items ?? props.data.steps
  const items = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  if (!items.length) return <></>

  return (
    <div class="ocui-steps">
      <Show when={title}>
        <div class="ocui-steps-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <ol class="ocui-steps-list">
        <For each={items}>
          {(item, i) => {
            const st = (sf(item, "status") || "pending").toLowerCase()
            const detail = sfOr(item, "detail", "description")
            return (
              <li class="ocui-step" data-status={st}>
                <span class="ocui-step-icon">
                  {st === "done" || st === "completed" ? (
                    <props.rc.ctx.ui.Icon name="circle-check" size="small" />
                  ) : st === "error" ? (
                    <props.rc.ctx.ui.Icon name="circle-exclamation" size="small" />
                  ) : (
                    <span class="ocui-step-num">{i() + 1}</span>
                  )}
                </span>
                <div class="ocui-step-body">
                  <span>
                    <InlineMd text={sfOr(item, "label", "title", "text")} rc={props.rc} />
                  </span>
                  <Show when={detail}>
                    <span class="ocui-step-detail">
                      <AutoMd text={detail} rc={props.rc} />
                    </span>
                  </Show>
                </div>
              </li>
            )
          }}
        </For>
      </ol>
    </div>
  )
}

interface ListItemData {
  readonly text: string
  readonly icon?: string
  readonly description?: string
  readonly items?: readonly unknown[]
}

function normalizeListItem(raw: unknown): ListItemData {
  if (typeof raw === "string") return { text: raw }
  if (!raw || typeof raw !== "object") return { text: String(raw ?? "") }
  const obj = raw as Record<string, unknown>
  return {
    text: sfOr(obj, "text", "label", "title"),
    icon: sf(obj, "icon") || undefined,
    description: sf(obj, "description") || undefined,
    items: Array.isArray(obj.items) ? obj.items : undefined,
  }
}

function ListItems(props: {
  readonly items: readonly unknown[]
  readonly ordered?: boolean
  readonly depth: number
  readonly rc: RenderContext
}): JSX.Element {
  if (props.depth > 6 || !props.items.length) return <></>
  const normalized = props.items.map(normalizeListItem)
  const cls = props.ordered
    ? props.depth > 0
      ? "ocui-list ocui-list-ordered ocui-list-nested"
      : "ocui-list ocui-list-ordered"
    : props.depth > 0
      ? "ocui-list ocui-list-nested"
      : "ocui-list"

  const renderRows = () => (
    <For each={normalized}>
      {(item) => (
        <li class="ocui-list-item">
          <div class="ocui-list-row">
            <Show when={item.icon}>
              <span class="ocui-list-icon">{item.icon}</span>
            </Show>
            <span class="ocui-list-text">
              <AutoMd text={item.text} rc={props.rc} />
            </span>
          </div>
          <Show when={item.description}>
            {(desc) => (
              <span class="ocui-list-desc">
                <AutoMd text={desc()} rc={props.rc} />
              </span>
            )}
          </Show>
          <Show when={item.items && item.items.length > 0}>
            <ListItems items={item.items!} depth={props.depth + 1} rc={props.rc} />
          </Show>
        </li>
      )}
    </For>
  )

  return props.ordered ? <ol class={cls}>{renderRows()}</ol> : <ul class={cls}>{renderRows()}</ul>
}

export function ListBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const items = Array.isArray(props.data.items) ? props.data.items : []
  if (!items.length) return <></>
  return <ListItems items={items} ordered={Boolean(props.data.ordered)} depth={0} rc={props.rc} />
}

export function TimelineBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const raw = props.data.items ?? props.data.entries
  const items = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : []
  if (!items.length) return <></>

  return (
    <div class="ocui-timeline">
      <For each={items}>
        {(item) => {
          const st = sf(item, "status").toLowerCase()
          const date = sfOr(item, "date", "time")
          const label = sfOr(item, "label", "title")
          const desc = sfOr(item, "description", "body")
          const icon = sf(item, "icon")
          return (
            <div class="ocui-tl-entry" data-status={st || undefined}>
              <div class="ocui-tl-dot">
                {icon ? (
                  <span>{icon}</span>
                ) : st === "done" || st === "completed" ? (
                  <props.rc.ctx.ui.Icon name="circle-check" size="small" />
                ) : st === "error" ? (
                  <props.rc.ctx.ui.Icon name="circle-exclamation" size="small" />
                ) : st === "warning" ? (
                  <props.rc.ctx.ui.Icon name="warning" size="small" />
                ) : (
                  <span class="ocui-tl-dot-ring" />
                )}
              </div>
              <div class="ocui-tl-content">
                <Show when={date}>
                  <span class="ocui-tl-date">{date}</span>
                </Show>
                <Show when={label}>
                  <span class="ocui-tl-label">
                    <InlineMd text={label} rc={props.rc} />
                  </span>
                </Show>
                <Show when={desc}>
                  <span class="ocui-tl-desc">
                    <AutoMd text={desc} rc={props.rc} />
                  </span>
                </Show>
              </div>
            </div>
          )
        }}
      </For>
    </div>
  )
}

export function DiffBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc?: RenderContext
}): JSX.Element {
  const text = sfOr(props.data, "content", "text")
  const title = sf(props.data, "title")
  if (!text) return <></>
  const lines = text.split("\n")
  const adds = lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length
  const dels = lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length
  const [expanded, setExpanded] = createSignal(false)
  const [split, setSplit] = createSignal(props.data.view === "split")
  const long = lines.length > DIFF_COLLAPSE_AT
  const shown = () => (long && !expanded() ? lines.slice(0, DIFF_PREVIEW_LINES) : lines)

  return (
    <div class="ocui-diff">
      <div class="ocui-widget-bar">
        <Show when={title}>
          <div class="ocui-section-title">
            <InlineMd text={title} rc={props.rc} />
          </div>
        </Show>
        <div class="ocui-widget-tools">
          <span class="ocui-widget-count">
            <span class="ocui-delta-add">{`+${adds}`}</span> <span class="ocui-delta-del">{`−${dels}`}</span>
          </span>
          <CopyButton text={() => text} title="Copy diff" class="ocui-reveal" />
          <button type="button" class="ocui-tool-btn" aria-pressed={split()} onClick={() => setSplit((value) => !value)}>
            Split view
          </button>
        </div>
      </div>
      <Show when={!split()} fallback={<SplitDiffView lines={shown()} />}>
      <pre class="ocui-diff-pre">
        <For each={shown()}>
          {(line, i) => {
            const cls = line.startsWith("+")
              ? "ocui-diff-line ocui-diff-add"
              : line.startsWith("-")
                ? "ocui-diff-line ocui-diff-del"
                : line.startsWith("@@")
                  ? "ocui-diff-line ocui-diff-hunk"
                  : "ocui-diff-line ocui-diff-ctx"
            return (
              <span class={cls}>
                <span class="ocui-diff-ln">{i() + 1}</span>
                {line}
              </span>
            )
          }}
        </For>
      </pre>
      </Show>
      <Show when={long}>
        <button type="button" class="ocui-show-more" onClick={() => setExpanded((v) => !v)}>
          {expanded() ? "Show less" : `Show all ${lines.length} lines`}
        </button>
      </Show>
    </div>
  )
}

/** Diffs longer than this show a preview with "Show all". */
const DIFF_COLLAPSE_AT = 40
const DIFF_PREVIEW_LINES = 30

const ANSI_CLASS: Record<string, string> = {
  "1": "ocui-ansi-bold",
  "2": "ocui-ansi-dim",
  "31": "ocui-ansi-red",
  "32": "ocui-ansi-green",
  "33": "ocui-ansi-yellow",
  "34": "ocui-ansi-blue",
  "35": "ocui-ansi-magenta",
  "36": "ocui-ansi-cyan",
}

interface AnsiSpan {
  readonly text: string
  readonly cls: string
}

function parseAnsi(input: string): AnsiSpan[] {
  const parts: AnsiSpan[] = []
  const re = /\x1b\[([0-9;]+)m/g
  let lastIndex = 0
  let activeClasses: string[] = []
  let match: RegExpExecArray | null

  while ((match = re.exec(input)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: input.slice(lastIndex, match.index), cls: activeClasses.join(" ") })
    }
    const codes = match[1].split(";")
    for (const c of codes) {
      if (c === "0") {
        activeClasses = []
      } else if (ANSI_CLASS[c]) {
        activeClasses.push(ANSI_CLASS[c])
      }
    }
    lastIndex = re.lastIndex
  }
  if (lastIndex < input.length) {
    parts.push({ text: input.slice(lastIndex), cls: activeClasses.join(" ") })
  }
  return parts
}

export function TerminalBlock(props: { readonly data: Record<string, unknown> }): JSX.Element {
  const text = sfOr(props.data, "content", "text")
  const title = sf(props.data, "title") || "Terminal"
  const prompt = sf(props.data, "prompt")
  const spans = parseAnsi(text)

  return (
    <div class="ocui-terminal">
      <div class="ocui-term-bar">
        <div class="ocui-term-dots">
          <span class="ocui-term-dot ocui-term-dot-r" />
          <span class="ocui-term-dot ocui-term-dot-y" />
          <span class="ocui-term-dot ocui-term-dot-g" />
        </div>
        <span class="ocui-term-title">{title}</span>
        <CopyButton
          text={() => spans.map((sp) => sp.text).join("")}
          title="Copy output"
          class="ocui-term-copy ocui-reveal"
        />
      </div>
      <pre class="ocui-term-body">
        <Show when={prompt}>
          <span class="ocui-term-prompt">{`${prompt} `}</span>
        </Show>
        <For each={spans}>
          {(s) => (s.cls ? <span class={s.cls}>{s.text}</span> : s.text)}
        </For>
      </pre>
    </div>
  )
}

function joinPath(base: string, name: string): string {
  return base ? `${base.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}` : name
}

interface TreeNode {
  readonly name: string
  readonly type?: string
  readonly status?: string
  readonly items?: readonly TreeNode[]
  readonly children?: readonly TreeNode[]
}

function FileTreeNodes(props: {
  readonly nodes: readonly TreeNode[]
  readonly depth: number
  readonly rc: RenderContext
  /** The folders above these nodes, joined with "/". */
  readonly base: string
}): JSX.Element {
  if (props.depth > 10 || !props.nodes.length) return <></>
  return (
    <ul class="ocui-ftree-list">
      <For each={props.nodes}>
        {(node) => {
          const isDir = node.type === "dir" || node.type === "directory"
          const kids = node.items ?? node.children ?? []
          return (
            <li
              class={isDir ? "ocui-ftree-node ocui-ftree-dir" : "ocui-ftree-node"}
              data-status={node.status || undefined}
            >
              {isDir && kids.length > 0 ? (
                <details open>
                  <summary>
                    <span class="ocui-ftree-row">
                      <props.rc.ctx.ui.Icon name="folder" size="small" />
                      <span>{node.name}</span>
                      <Show when={node.status}>
                        <span class="ocui-ftree-tag">{node.status}</span>
                      </Show>
                    </span>
                  </summary>
                  <FileTreeNodes
                    nodes={kids}
                    depth={props.depth + 1}
                    rc={props.rc}
                    base={joinPath(props.base, node.name)}
                  />
                </details>
              ) : (
                <span class="ocui-ftree-row">
                  <props.rc.ctx.ui.Icon name={isDir ? "folder" : "file-document"} size="small" />
                  <Show when={!isDir && node.status !== "deleted"} fallback={<span>{node.name}</span>}>
                    <FileLink path={joinPath(props.base, node.name)} class="ocui-ftree-link">
                      {node.name}
                    </FileLink>
                  </Show>
                  <Show when={node.status}>
                    <span class="ocui-ftree-tag">{node.status}</span>
                  </Show>
                </span>
              )}
            </li>
          )
        }}
      </For>
    </ul>
  )
}

export function FileTreeBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const raw = props.data.items ?? props.data.tree
  const items = Array.isArray(raw) ? (raw as TreeNode[]) : []
  const title = sf(props.data, "title")
  if (!items.length) return <></>

  return (
    <div class="ocui-ftree">
      <Show when={title}>
        <div class="ocui-section-title" style={{ "margin-bottom": "6px" }}>
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <FileTreeNodes nodes={items} depth={0} rc={props.rc} base="" />
    </div>
  )
}

function AvatarBadge(props: { readonly item: Record<string, unknown> }): JSX.Element {
  const src = sfOr(props.item, "src", "url")
  const name = sf(props.item, "name")
  const initials =
    sf(props.item, "initials") ||
    (name
      ? name
          .split(/\s+/)
          .filter(Boolean)
          .map((w) => w[0])
          .join("")
          .slice(0, 2)
          .toUpperCase()
      : "?")
  const hue = avatarHue(name || initials)

  return src && isSafeUrl(src) ? (
    <img class="ocui-avatar" src={src} alt={name} loading="lazy" />
  ) : (
    <span class="ocui-avatar ocui-avatar-initials" style={{ background: `hsl(${hue} 52% 42%)` }}>
      {initials}
    </span>
  )
}

export function AvatarBlock(props: { readonly data: Record<string, unknown> }): JSX.Element {
  const size = (sf(props.data, "size") || "md").toLowerCase()
  const sizeCls = size === "sm" ? "ocui-avatar-sm" : size === "lg" ? "ocui-avatar-lg" : ""
  const avatars = Array.isArray(props.data.avatars)
    ? (props.data.avatars as Array<Record<string, unknown>>)
    : []

  if (avatars.length > 0) {
    return (
      <div class={`ocui-avatar-group ${sizeCls}`.trim()}>
        <For each={avatars}>{(a) => <AvatarBadge item={a} />}</For>
      </div>
    )
  }

  const name = sf(props.data, "name")
  return (
    <div class={`ocui-avatar-single ${sizeCls}`.trim()}>
      <AvatarBadge item={props.data} />
      <Show when={name}>
        <span class="ocui-avatar-name">{name}</span>
      </Show>
    </div>
  )
}

export function CodeWidgetBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const code = sfOr(props.data, "code", "content")
  const lang = sf(props.data, "language") || undefined
  const title = sf(props.data, "title")
  return (
    <div class="ocui-code-wrap">
      <Show when={title}>
        <div class="ocui-section-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <props.rc.ctx.ui.Code content={code} language={lang} />
    </div>
  )
}

const MERMAID_MIN_ZOOM = 0.4
const MERMAID_MAX_ZOOM = 3

function ZoomIcon(props: { readonly kind: "in" | "out" }): JSX.Element {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
      <path d="M3.5 8h9" />
      <Show when={props.kind === "in"}>
        <path d="M8 3.5v9" />
      </Show>
    </svg>
  )
}

export function MermaidBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const code = sfOr(props.data, "content", "text", "code")
  const title = sf(props.data, "title")
  const [scale, setScale] = createSignal(1)
  const zoomBy = (delta: number): void => {
    setScale((sc) => Math.min(MERMAID_MAX_ZOOM, Math.max(MERMAID_MIN_ZOOM, Number((sc + delta).toFixed(2)))))
  }
  let viewport: HTMLDivElement | undefined
  let drag: { x: number; y: number; left: number; top: number } | undefined
  const onPointerDown = (ev: PointerEvent): void => {
    if (ev.button !== 0 || !viewport) return
    drag = { x: ev.clientX, y: ev.clientY, left: viewport.scrollLeft, top: viewport.scrollTop }
    viewport.setPointerCapture(ev.pointerId)
    viewport.dataset.dragging = "true"
  }
  const onPointerMove = (ev: PointerEvent): void => {
    if (!drag || !viewport) return
    viewport.scrollLeft = drag.left - (ev.clientX - drag.x)
    viewport.scrollTop = drag.top - (ev.clientY - drag.y)
  }
  const endDrag = (): void => {
    drag = undefined
    if (viewport) delete viewport.dataset.dragging
  }
  const onWheel = (ev: WheelEvent): void => {
    if (!ev.ctrlKey && !ev.metaKey) return
    ev.preventDefault()
    zoomBy(ev.deltaY < 0 ? 0.1 : -0.1)
  }

  return (
    <div class="ocui-mermaid">
      <div class="ocui-mermaid-bar">
        <Show when={title}>
          <span class="ocui-section-title">
            <InlineMd text={title} rc={props.rc} />
          </span>
        </Show>
        <div class="ocui-mermaid-zoom">
          <button type="button" class="ocui-zoom-btn" title="Zoom out" aria-label="Zoom out" onClick={() => zoomBy(-0.2)}>
            <ZoomIcon kind="out" />
          </button>
          <button
            type="button"
            class="ocui-zoom-btn ocui-zoom-level"
            title="Reset zoom"
            aria-label={`Zoom ${Math.round(scale() * 100)}%, reset`}
            onClick={() => setScale(1)}
          >
            {`${Math.round(scale() * 100)}%`}
          </button>
          <button type="button" class="ocui-zoom-btn" title="Zoom in" aria-label="Zoom in" onClick={() => zoomBy(0.2)}>
            <ZoomIcon kind="in" />
          </button>
          <CopyButton text={() => code} title="Copy diagram source" />
        </div>
      </div>
      <div
        ref={viewport}
        class="ocui-mermaid-viewport"
        title="Drag to pan · Ctrl/⌘ + scroll to zoom · double-click to reset"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onWheel={onWheel}
        onDblClick={() => setScale(1)}
      >
        <div class="ocui-mermaid-scale" style={{ zoom: String(scale()) }}>
          <props.rc.ctx.ui.Code content={code} language="mermaid" />
        </div>
      </div>
    </div>
  )
}
