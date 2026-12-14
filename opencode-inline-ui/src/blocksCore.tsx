import { For, Show, createMemo, createSignal, type JSX } from "solid-js"
import type { AppIconName } from "@opencode/plugin/gui"
import { AutoMd, InlineMd } from "./markdown.js"
import { CopyButton, FilterField, SortIcon, compareCells, plainText } from "./widgetControls.js"
import { childBlocks, sf, sfOr, type RenderContext, type UIBlock } from "./types.js"

export type ChildRenderFn = (blocks: readonly UIBlock[]) => JSX.Element

export function levelIconName(level: string): AppIconName {
  switch (level.toLowerCase()) {
    case "success":
    case "tip":
      return "circle-check"
    case "warning":
      return "warning"
    case "error":
    case "danger":
      return "circle-exclamation"
    default:
      return "info"
  }
}

export function CardBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const title = sf(props.data, "title")
  const icon = sf(props.data, "icon")
  const body = sfOr(props.data, "body", "content")
  const kids = childBlocks(props.data)

  return (
    <div class="ocui-card">
      <Show when={title}>
        <div class="ocui-card-header">
          <Show when={icon}>
            <span class="ocui-card-icon">{icon}</span>
          </Show>
          <span>
            <InlineMd text={title} rc={props.rc} />
          </span>
        </div>
      </Show>
      <Show when={body || kids.length > 0}>
        <div class="ocui-card-body">
          <Show when={body}>
            <props.rc.ctx.ui.Markdown text={body} class="ocui-md" />
          </Show>
          <Show when={kids.length > 0}>{props.renderChildren(kids)}</Show>
        </div>
      </Show>
    </div>
  )
}

export function TableBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const title = sfOr(props.data, "title", "caption")
  const rawCols = props.data.columns ?? props.data.headers
  const cols = Array.isArray(rawCols) ? rawCols.map(String) : []
  const rawRows = props.data.rows
  const rows = Array.isArray(rawRows)
    ? rawRows.map((row) => (Array.isArray(row) ? row.map((c) => (c == null ? "" : String(c))) : [String(row)]))
    : []

  const [sort, setSort] = createSignal<{ readonly col: number; readonly dir: "asc" | "desc" } | undefined>()
  const [query, setQuery] = createSignal("")
  const [expanded, setExpanded] = createSignal(false)

  // Header click cycles ascending, descending, then back to the original order.
  const cycleSort = (col: number): void => {
    const cur = sort()
    setSort(cur?.col !== col ? { col, dir: "asc" } : cur.dir === "asc" ? { col, dir: "desc" } : undefined)
  }

  const visibleRows = createMemo(() => {
    const q = query().trim().toLowerCase()
    const filtered = q ? rows.filter((row) => row.some((cell) => plainText(cell).toLowerCase().includes(q))) : rows
    const s = sort()
    if (!s) return filtered
    const sign = s.dir === "asc" ? 1 : -1
    return [...filtered].sort((a, b) => sign * compareCells(a[s.col] ?? "", b[s.col] ?? ""))
  })
  const collapsible = () => visibleRows().length > TABLE_COLLAPSE_AT && !query()
  const shownRows = createMemo(() =>
    collapsible() && !expanded() ? visibleRows().slice(0, TABLE_PREVIEW_ROWS) : visibleRows(),
  )
  const asTsv = (): string =>
    [cols, ...visibleRows()]
      .filter((row) => row.length > 0)
      .map((row) => row.map((cell) => plainText(cell).replace(/[\t\n]+/g, " ")).join("\t"))
      .join("\n")
  const sortable = cols.length > 0 && rows.length > 1

  return (
    <div class="ocui-table-section">
      <div class="ocui-widget-bar">
        <Show when={title}>
          <div class="ocui-section-title">
            <InlineMd text={title} rc={props.rc} />
          </div>
        </Show>
        <div class="ocui-widget-tools">
          <Show when={query()}>
            <span class="ocui-widget-count">{`${visibleRows().length} of ${rows.length}`}</span>
          </Show>
          <Show when={rows.length > TABLE_FILTER_AT}>
            <FilterField value={query()} onInput={setQuery} placeholder="Filter rows" label="Filter table rows" />
          </Show>
          <CopyButton text={asTsv} title="Copy table (pastes into spreadsheets)" class="ocui-reveal" />
        </div>
      </div>
      <div class="ocui-table-wrap">
        <table class="ocui-table">
          <Show when={cols.length > 0}>
            <thead>
              <tr>
                <For each={cols}>
                  {(col, i) => {
                    const dir = () => (sort()?.col === i() ? sort()?.dir : undefined)
                    return (
                      <th
                        aria-sort={dir() === "asc" ? "ascending" : dir() === "desc" ? "descending" : undefined}
                      >
                        <Show when={sortable} fallback={<InlineMd text={col} rc={props.rc} />}>
                          <button
                            type="button"
                            class="ocui-th-sort"
                            data-sorted={dir() ? "true" : undefined}
                            title={`Sort by ${plainText(col)}`}
                            onClick={() => cycleSort(i())}
                          >
                            <InlineMd text={col} rc={props.rc} />
                            <SortIcon dir={dir()} />
                          </button>
                        </Show>
                      </th>
                    )
                  }}
                </For>
              </tr>
            </thead>
          </Show>
          <Show when={rows.length > 0}>
            <tbody>
              <For each={shownRows()}>
                {(row) => (
                  <tr>
                    <For each={row}>
                      {(cell) => (
                        <td>
                          <AutoMd text={cell} rc={props.rc} />
                        </td>
                      )}
                    </For>
                  </tr>
                )}
              </For>
              <Show when={visibleRows().length === 0}>
                <tr>
                  <td class="ocui-table-empty" colSpan={Math.max(1, cols.length)}>
                    {`No rows match “${query()}”`}
                  </td>
                </tr>
              </Show>
            </tbody>
          </Show>
        </table>
      </div>
      <Show when={collapsible()}>
        <button type="button" class="ocui-show-more" onClick={() => setExpanded((v) => !v)}>
          {expanded() ? "Show fewer rows" : `Show all ${visibleRows().length} rows`}
        </button>
      </Show>
    </div>
  )
}

/** Tables longer than this show a preview with "Show all". */
const TABLE_COLLAPSE_AT = 12
const TABLE_PREVIEW_ROWS = 10
/** Tables with more rows than this get a filter field. */
const TABLE_FILTER_AT = 5
/** Key-value lists with more items than this get a filter field. */
const KV_FILTER_AT = 8

export function KvBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const entries = (() => {
    const raw = props.data.items ?? props.data.pairs
    if (Array.isArray(raw)) {
      return raw
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
        .map((item) => ({
          key: sfOr(item, "key", "label", "name"),
          value: sfOr(item, "value", "text"),
        }))
        .filter((item) => item.key || item.value)
    }
    // Graceful fallback if someone passes flat key/value object in data
    return Object.entries(props.data)
      .filter(([k]) => k !== "items" && k !== "pairs")
      .map(([k, v]) => ({ key: k, value: v == null ? "" : String(v) }))
  })()

  const [query, setQuery] = createSignal("")
  const shown = createMemo(() => {
    const q = query().trim().toLowerCase()
    return q
      ? entries.filter((e) => `${plainText(e.key)} ${plainText(e.value)}`.toLowerCase().includes(q))
      : entries
  })

  return (
    <Show when={entries.length > 0}>
      <Show when={entries.length > KV_FILTER_AT}>
        <div class="ocui-widget-bar ocui-widget-bar-end">
          <div class="ocui-widget-tools">
            <Show when={query()}>
              <span class="ocui-widget-count">{`${shown().length} of ${entries.length}`}</span>
            </Show>
            <FilterField value={query()} onInput={setQuery} placeholder="Filter" label="Filter items" />
          </div>
        </div>
      </Show>
      <div class="ocui-kv">
        <For each={shown()}>
          {(item) => (
            <div class="ocui-kv-row">
              <span class="ocui-kv-key">
                <InlineMd text={item.key} rc={props.rc} />
              </span>
              <span class="ocui-kv-val">
                <AutoMd text={item.value} rc={props.rc} />
              </span>
              <Show when={item.value}>
                <CopyButton
                  text={() => plainText(item.value)}
                  title={`Copy ${plainText(item.key) || "value"}`}
                  class="ocui-kv-copy ocui-reveal"
                />
              </Show>
            </div>
          )}
        </For>
        <Show when={shown().length === 0}>
          <div class="ocui-kv-row ocui-table-empty">{`Nothing matches “${query()}”`}</div>
        </Show>
      </div>
    </Show>
  )
}

export function StatusBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const label = sf(props.data, "label")
  const level = (sf(props.data, "level") || "info").toLowerCase()
  const detail = sfOr(props.data, "detail", "message")

  return (
    <div class="ocui-status" data-level={level}>
      <span class="ocui-status-icon" aria-hidden="true">
        <props.rc.ctx.ui.Icon name={levelIconName(level)} size="small" />
      </span>
      <span class="ocui-status-label">
        <InlineMd text={label} rc={props.rc} />
      </span>
      <Show when={detail}>
        <span class="ocui-status-detail">
          <InlineMd text={detail} rc={props.rc} />
        </span>
      </Show>
    </div>
  )
}

export function AlertBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const level = (sf(props.data, "level") || "info").toLowerCase()
  const title = sf(props.data, "title")
  const message = sfOr(props.data, "message", "content", "body")

  return (
    <div role="alert" class="ocui-alert" data-level={level}>
      <span class="ocui-alert-icon" aria-hidden="true">
        <props.rc.ctx.ui.Icon name={levelIconName(level)} size="normal" />
      </span>
      <div class="ocui-alert-content">
        <Show when={title}>
          <div class="ocui-alert-title">
            <InlineMd text={title} rc={props.rc} />
          </div>
        </Show>
        <Show when={message}>
          <div class="ocui-alert-body">
            <props.rc.ctx.ui.Markdown text={message} class="ocui-md" />
          </div>
        </Show>
      </div>
    </div>
  )
}

export function CalloutBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const variant = (sf(props.data, "variant") || "info").toLowerCase()
  const title = sf(props.data, "title")
  const body = sfOr(props.data, "body", "content")
  const kids = childBlocks(props.data)

  return (
    <div class="ocui-callout" data-variant={variant}>
      <Show when={title}>
        <div class="ocui-callout-header">
          <props.rc.ctx.ui.Icon name={levelIconName(variant)} size="small" />
          <span>
            <InlineMd text={title} rc={props.rc} />
          </span>
        </div>
      </Show>
      <div class="ocui-callout-body">
        <Show when={body}>
          <props.rc.ctx.ui.Markdown text={body} class="ocui-md" />
        </Show>
        <Show when={kids.length > 0}>{props.renderChildren(kids)}</Show>
      </div>
    </div>
  )
}

export function ProgressBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const label = sf(props.data, "label")
  const rawPct = Number(props.data.percent ?? props.data.percentage ?? props.data.value ?? 0)
  const pct = Math.max(0, Math.min(100, Number.isFinite(rawPct) ? Math.round(rawPct) : 0))
  const level = sf(props.data, "level").toLowerCase()

  return (
    <div class="ocui-progress">
      <div class="ocui-progress-header">
        <span class="ocui-progress-label">
          <InlineMd text={label} rc={props.rc} />
        </span>
        <span class="ocui-progress-pct">{`${pct}%`}</span>
      </div>
      <div class="ocui-progress-track">
        <div class="ocui-progress-fill" data-level={level || undefined} style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}

export function BadgeBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const rawBadges = props.data.badges
  if (Array.isArray(rawBadges) && rawBadges.length > 0) {
    const items = rawBadges.map((b) =>
      typeof b === "string"
        ? { label: b, variant: "neutral" }
        : {
            label: sf((b ?? {}) as Record<string, unknown>, "label"),
            variant: (sf((b ?? {}) as Record<string, unknown>, "variant") || "neutral").toLowerCase(),
          },
    )
    return (
      <span class="ocui-badge-group">
        <For each={items}>
          {(b) => (
            <span class="ocui-badge" data-variant={b.variant}>
              <InlineMd text={b.label} rc={props.rc} />
            </span>
          )}
        </For>
      </span>
    )
  }

  const label = sf(props.data, "label")
  const variant = (sf(props.data, "variant") || "neutral").toLowerCase()
  return (
    <span class="ocui-badge" data-variant={variant}>
      <InlineMd text={label} rc={props.rc} />
    </span>
  )
}

export function MarkdownBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const content = sfOr(props.data, "content", "text")
  return (
    <Show when={content}>
      <props.rc.ctx.ui.Markdown text={content} class="ocui-md" />
    </Show>
  )
}

export function BlockquoteBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const text = sfOr(props.data, "content", "text")
  const attr = sfOr(props.data, "attribution", "author", "cite")
  return (
    <blockquote class="ocui-blockquote">
      <Show when={text}>
        <props.rc.ctx.ui.Markdown text={text} class="ocui-md" />
      </Show>
      <Show when={attr}>
        <div class="ocui-blockquote-attr">
          {"— "}
          <InlineMd text={attr} rc={props.rc} />
        </div>
      </Show>
    </blockquote>
  )
}

export function DividerBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const label = sf(props.data, "label")
  return (
    <div class="ocui-divider">
      <hr class="ocui-hr" />
      <Show when={label}>
        <span class="ocui-divider-label">
          <InlineMd text={label} rc={props.rc} />
        </span>
        <hr class="ocui-hr" />
      </Show>
    </div>
  )
}

export function SeparatorBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const icon = sfOr(props.data, "icon", "emoji")
  const label = sf(props.data, "label")
  const style = (sf(props.data, "style") || "solid").toLowerCase()
  return (
    <div class="ocui-separator" data-style={style}>
      <hr class="ocui-hr" />
      <Show when={icon}>
        <span class="ocui-sep-icon">{icon}</span>
      </Show>
      <Show when={label}>
        <span class="ocui-divider-label">
          <InlineMd text={label} rc={props.rc} />
        </span>
      </Show>
      <Show when={icon || label}>
        <hr class="ocui-hr" />
      </Show>
    </div>
  )
}
