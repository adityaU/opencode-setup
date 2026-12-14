import { For, Show, type JSX } from "solid-js"

/** Shimmer placeholders shaped like each widget type, for streaming and live-data loading. */

// ── Skeletons ──────────────────────────────────────────────────────────────

function Bar(props: { readonly w: string; readonly h?: number; readonly strong?: boolean }): JSX.Element {
  return (
    <span
      class="ocui-skel-bar"
      data-strong={props.strong ? "true" : undefined}
      style={{ width: props.w, height: `${props.h ?? 9}px` }}
    />
  )
}

function Dot(props: { readonly size?: number }): JSX.Element {
  const size = `${props.size ?? 12}px`
  return <span class="ocui-skel-bar ocui-skel-dot" style={{ width: size, height: size }} />
}

function Frame(props: { readonly children: JSX.Element; readonly tone?: "plain" | "sunken" }): JSX.Element {
  return (
    <div class="ocui-skel-frame" data-tone={props.tone}>
      {props.children}
    </div>
  )
}

function Lines(props: { readonly widths: readonly string[] }): JSX.Element {
  return (
    <div class="ocui-skel-col">
      <For each={props.widths}>{(w) => <Bar w={w} />}</For>
    </div>
  )
}

function RowsWithDot(props: { readonly widths: readonly string[] }): JSX.Element {
  return (
    <div class="ocui-skel-col ocui-skel-col-loose">
      <For each={props.widths}>
        {(w) => (
          <div class="ocui-skel-row">
            <Dot />
            <Bar w={w} />
          </div>
        )}
      </For>
    </div>
  )
}

const TABLE_ROWS = [
  ["70%", "45%", "60%"],
  ["55%", "65%", "40%"],
  ["80%", "35%", "55%"],
] as const

const CHART_BARS = [42, 68, 54, 86, 61, 74, 48] as const

const CODE_LINES = ["38%", "72%", "64%", "51%", "28%"] as const

function SkeletonBody(props: { readonly type: string | undefined }): JSX.Element {
  switch (props.type) {
    case "table":
    case "comparison":
      return (
        <div class="ocui-skel-table">
          <div class="ocui-skel-trow ocui-skel-thead">
            <Bar w="50%" strong />
            <Bar w="40%" strong />
            <Bar w="45%" strong />
          </div>
          <For each={TABLE_ROWS}>
            {(row) => (
              <div class="ocui-skel-trow">
                <For each={row}>{(w) => <Bar w={w} />}</For>
              </div>
            )}
          </For>
        </div>
      )
    case "kv":
      return (
        <Frame>
          <div class="ocui-skel-col ocui-skel-col-loose">
            <For each={["58%", "44%", "66%", "38%"]}>
              {(w) => (
                <div class="ocui-skel-kv">
                  <Bar w="70%" />
                  <Bar w={w} strong />
                </div>
              )}
            </For>
          </div>
        </Frame>
      )
    case "chart":
    case "gauge":
    case "sparkline":
    case "heatmap":
      return (
        <Frame>
          <Bar w="30%" strong />
          <div class="ocui-skel-chart">
            <For each={CHART_BARS}>{(h) => <span class="ocui-skel-bar ocui-skel-col-bar" style={{ height: `${h}%` }} />}</For>
          </div>
        </Frame>
      )
    case "stat-group":
    case "stat_group":
      return (
        <div class="ocui-skel-tiles">
          <For each={[0, 1, 2]}>
            {() => (
              <Frame>
                <Bar w="45%" />
                <Bar w="60%" h={16} strong />
              </Frame>
            )}
          </For>
        </div>
      )
    case "metric":
    case "countdown":
      return (
        <Frame>
          <Bar w="30%" />
          <Bar w="40%" h={18} strong />
        </Frame>
      )
    case "alert":
    case "callout":
      return (
        <Frame>
          <div class="ocui-skel-row ocui-skel-row-top">
            <Dot size={14} />
            <div class="ocui-skel-col ocui-skel-grow">
              <Bar w="34%" strong />
              <Bar w="88%" />
              <Bar w="62%" />
            </div>
          </div>
        </Frame>
      )
    case "status":
      return (
        <Frame>
          <div class="ocui-skel-row">
            <Dot size={10} />
            <Bar w="28%" strong />
            <Bar w="36%" />
          </div>
        </Frame>
      )
    case "card":
    case "accordion":
      return (
        <Frame>
          <Bar w="36%" strong />
          <Lines widths={["92%", "84%", "58%"]} />
        </Frame>
      )
    case "steps":
    case "checklist":
    case "gantt":
      return (
        <Frame>
          <RowsWithDot widths={["46%", "62%", "38%"]} />
        </Frame>
      )
    case "timeline":
      // Not self-framed: it sits directly in the root's frame, like the final widget.
      return <RowsWithDot widths={["46%", "62%", "38%"]} />
    case undefined:
      // The type hasn't arrived yet.
      return (
        <Frame>
          <Lines widths={["42%", "86%", "64%"]} />
        </Frame>
      )
    case "list":
      return <RowsWithDot widths={["64%", "52%", "71%"]} />
    case "file-tree":
    case "file_tree":
      return (
        <Frame>
          <div class="ocui-skel-col ocui-skel-col-loose">
            <For each={[0, 1, 1, 2, 1]}>
              {(indent, i) => (
                <div class="ocui-skel-row" style={{ "padding-inline-start": `${indent * 16}px` }}>
                  <Dot size={10} />
                  <Bar w={`${30 + ((i() * 17) % 30)}%`} />
                </div>
              )}
            </For>
          </div>
        </Frame>
      )
    case "code":
    case "json":
    case "log":
    case "command":
    case "terminal":
    case "diff":
      return (
        <Frame tone="sunken">
          <Lines widths={CODE_LINES} />
        </Frame>
      )
    case "mermaid":
    case "sankey":
      return (
        <Frame>
          <div class="ocui-skel-diagram">
            <Bar w="22%" h={28} />
            <span class="ocui-skel-bar ocui-skel-link" />
            <Bar w="22%" h={28} />
            <span class="ocui-skel-bar ocui-skel-link" />
            <Bar w="22%" h={28} />
          </div>
        </Frame>
      )
    case "progress":
    case "slider":
      return (
        <div class="ocui-skel-col">
          <Bar w="32%" />
          <Bar w="100%" h={6} />
        </div>
      )
    case "button":
      return <Bar w="128px" h={28} />
    case "badge":
    case "tag-group":
    case "rating":
    case "tag_group":
      return (
        <div class="ocui-skel-row ocui-skel-wrap">
          <For each={["64px", "84px", "56px", "72px"]}>{(w) => <Bar w={w} h={20} />}</For>
        </div>
      )
    case "toggle":
      return (
        <Frame>
          <div class="ocui-skel-row">
            <div class="ocui-skel-col ocui-skel-grow">
              <Bar w="40%" strong />
              <Bar w="62%" />
            </div>
            <Bar w="36px" h={20} />
          </div>
        </Frame>
      )
    case "form":
    case "wizard":
    case "datetime":
      return (
        <Frame>
          <div class="ocui-skel-col ocui-skel-col-loose">
            <Bar w="22%" />
            <Bar w="100%" h={28} />
            <Bar w="28%" />
            <Bar w="100%" h={28} />
            <Bar w="96px" h={28} strong />
          </div>
        </Frame>
      )
    case "image":
    case "video":
    case "pdf":
      return <span class="ocui-skel-bar ocui-skel-media" />
    case "audio":
      return <Bar w="100%" h={40} />
    case "link":
      return (
        <Frame>
          <Bar w="40%" strong />
          <Bar w="64%" />
        </Frame>
      )
    case "avatar":
      return <Dot size={32} />
    case "divider":
    case "separator":
      return <Bar w="100%" h={1} />
    case "grid":
    case "kanban":
    case "flex":
      return (
        <div class="ocui-skel-tiles">
          <For each={[0, 1]}>
            {() => (
              <Frame>
                <Bar w="40%" strong />
                <Lines widths={["86%", "64%"]} />
              </Frame>
            )}
          </For>
        </div>
      )
    case "tabs":
      return (
        <Frame>
          <div class="ocui-skel-row">
            <Bar w="72px" h={14} strong />
            <Bar w="64px" h={14} />
            <Bar w="80px" h={14} />
          </div>
          <Lines widths={["90%", "76%", "52%"]} />
        </Frame>
      )
    case "markdown":
    case "blockquote":
      return <Lines widths={["94%", "88%", "61%"]} />
    default:
      // A type we don't know renders inside the root's frame.
      return <Lines widths={["42%", "86%", "64%"]} />
  }
}

/** Stands in for a type that hasn't arrived yet; `Show` treats an empty string as false. */
const PENDING_TYPE = "\u0000pending"

export function Skeleton(props: { readonly type: string | undefined }): JSX.Element {
  const label = () => (props.type ? `Loading ${props.type.replace(/[-_]/g, " ")}` : "Loading widget")
  return (
    <div class="ocui-skel" role="status" aria-label={label()} data-type={props.type}>
      {/* Keyed on the type so the shape switches once the type string arrives. */}
      <Show when={props.type ?? PENDING_TYPE} keyed>
        {(type) => <SkeletonBody type={type === PENDING_TYPE ? undefined : type} />}
      </Show>
    </div>
  )
}
