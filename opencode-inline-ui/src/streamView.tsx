import { For, Index, Show, createMemo, createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { InlineMd } from "./markdown.js"
import { UIBlockView, isSelfFramedType } from "./renderer.js"
import { scanPartialPayload, type StreamShape } from "./streamParse.js"
import { normalizeBlock, parseUIPayload, type RenderContext } from "./types.js"

export const UI_LANGUAGES: ReadonlySet<string> = new Set(["ui", "opman-ui", "a2ui"])

/** How long a finished block keeps its streamed view while the host's final render arrives. */
const HANDOFF_TIMEOUT_MS = 2500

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
    case "terminal":
    case "diff":
      return (
        <Frame tone="sunken">
          <Lines widths={CODE_LINES} />
        </Frame>
      )
    case "mermaid":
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

function Skeleton(props: { readonly type: string | undefined }): JSX.Element {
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

// ── Stream view ────────────────────────────────────────────────────────────

function CompletedItem(props: { readonly source: string; readonly rc: RenderContext }): JSX.Element {
  const block = createMemo(() => {
    try {
      return normalizeBlock(JSON.parse(props.source))
    } catch {
      return undefined
    }
  })
  return (
    <Show when={block()}>
      {(b) => <UIBlockView block={b()} rc={props.rc} />}
    </Show>
  )
}

function CutOffNote(): JSX.Element {
  return (
    <div class="ocui-stream-cut" role="note">
      The rest of this widget didn’t arrive.
    </div>
  )
}

function StreamView(props: {
  readonly shape: StreamShape
  readonly rc: RenderContext
  /** The message ended before the block closed: no shimmer, just what arrived and a note. */
  readonly truncated: boolean
}): JSX.Element {
  const items = () => props.shape.items
  const frameless = () =>
    !props.shape.title && items().every((item) => item.type === undefined || isSelfFramedType(item.type))
  return (
    <div
      class="ocui-root ocui-stream"
      data-frameless={frameless() ? "true" : undefined}
      data-truncated={props.truncated ? "true" : undefined}
      aria-busy={props.truncated ? undefined : "true"}
    >
      <Show when={props.shape.title}>
        {(title) => (
          <div class="ocui-header">
            <span class="ocui-header-icon" aria-hidden="true">
              <props.rc.ctx.ui.Icon name="cube" size="small" />
            </span>
            <span>
              <InlineMd text={title()} rc={props.rc} />
            </span>
          </div>
        )}
      </Show>
      <div class="ocui-blocks">
        <Show when={items().length > 0} fallback={props.truncated ? <CutOffNote /> : <Skeleton type={undefined} />}>
          <Index each={items()}>
            {(item) => (
              <Show
                when={item().source}
                keyed
                fallback={props.truncated ? <CutOffNote /> : <Skeleton type={item().type} />}
              >
                {(source) => <CompletedItem source={source} rc={props.rc} />}
              </Show>
            )}
          </Index>
          <Show when={props.truncated && items().every((item) => item.source)}>
            <CutOffNote />
          </Show>
        </Show>
      </div>
    </div>
  )
}

// ── DOM enhancer ───────────────────────────────────────────────────────────

interface StreamViewState {
  readonly shape: StreamShape
  readonly truncated: boolean
}

interface StreamState {
  readonly mount: HTMLDivElement
  readonly dispose: () => void
  readonly setView: (view: StreamViewState) => void
  source: string
  finishedAt: number | undefined
  truncated: boolean
}

export function detectUiLanguage(container: HTMLElement): string | undefined {
  const dsLang = container.dataset.language?.trim().toLowerCase()
  if (dsLang && UI_LANGUAGES.has(dsLang)) return dsLang
  const codeEl = container.querySelector<HTMLElement>("pre > code")
  if (!codeEl) return undefined
  for (const cls of codeEl.classList) {
    if (cls.startsWith("language-")) {
      const lang = cls.slice(9).trim().toLowerCase()
      if (UI_LANGUAGES.has(lang)) return lang
    }
  }
  return undefined
}

/**
 * A block streams while its code-mode block says so, or (live mode, which sets no completion flag)
 * while the message's markdown root is marked as streaming.
 */
function isStreaming(container: HTMLElement): boolean {
  const complete = container.closest<HTMLElement>("[data-markdown-block]")?.dataset.markdownComplete
  if (complete !== undefined) return complete === "false"
  return container.closest("[data-component=\"markdown\"]")?.hasAttribute("data-streaming") ?? false
}

/**
 * A finished block whose JSON never closed: the message ended mid-widget. A block that closed but
 * doesn't parse is a real error and keeps showing its code.
 */
function cutOffShape(source: string): StreamShape | undefined {
  const shape = scanPartialPayload(source)
  return shape && !shape.closed ? shape : undefined
}

/** True once the final widget (Web adapter mount or Desktop CodeBlock render) is in place. */
function hasFinalRender(container: HTMLElement, state: StreamState): boolean {
  for (const root of container.querySelectorAll(".ocui-root")) {
    if (!state.mount.contains(root)) return true
  }
  return false
}

/**
 * While a ```ui block streams, hides its raw JSON and shows the widgets instead: finished ones render
 * as they will in the end, and the one still arriving shows a shimmer shaped like its type.
 */
export function startUiStreamEnhancer(rc: RenderContext): () => void {
  const states = new Map<HTMLElement, StreamState>()

  const release = (container: HTMLElement): void => {
    const state = states.get(container)
    if (!state) return
    state.dispose()
    state.mount.remove()
    container.classList.remove("ocui-stream-host")
    states.delete(container)
  }

  const attach = (container: HTMLElement, shape: StreamShape, source: string, truncated: boolean): void => {
    const mount = document.createElement("div")
    mount.className = "ocui-stream-mount"
    const [current, setView] = createSignal<StreamViewState>({ shape, truncated })
    const dispose = render(
      () => <StreamView shape={current().shape} truncated={current().truncated} rc={rc} />,
      mount,
    )
    container.classList.add("ocui-stream-host")
    container.appendChild(mount)
    states.set(container, { mount, dispose, setView, source, finishedAt: undefined, truncated })
  }

  // Finished blocks already checked for being cut off, by their source.
  const checked = new WeakMap<HTMLElement, string>()

  const update = (container: HTMLElement): void => {
    const code = container.querySelector<HTMLElement>("pre > code")
    const source = code?.textContent ?? ""
    const streaming = isStreaming(container)
    const state = states.get(container)

    if (!streaming) {
      if (!state) {
        if (checked.get(container) === source) return
        checked.set(container, source)
        const cut = cutOffShape(source)
        if (cut) attach(container, cut, source, true)
        return
      }
      if (state.truncated) {
        if (state.source === source) return
        release(container)
        return update(container)
      }
      if (hasFinalRender(container, state)) return release(container)
      if (state.finishedAt === undefined) {
        // Finished: show every widget until the final render takes over. A block that never closed
        // keeps what arrived plus a note; anything else invalid shows its raw code.
        const payload = parseUIPayload(source)
        if (!payload) {
          const cut = cutOffShape(source)
          if (!cut) return release(container)
          state.truncated = true
          state.source = source
          state.setView({ shape: cut, truncated: true })
          return
        }
        state.finishedAt = Date.now()
        state.setView({
          shape: { title: payload.title, items: scanPartialPayload(source)?.items ?? [], closed: true },
          truncated: false,
        })
      } else if (Date.now() - state.finishedAt > HANDOFF_TIMEOUT_MS) {
        release(container)
      }
      return
    }

    if (state && state.source === source && state.mount.isConnected) return
    const shape = scanPartialPayload(source)
    if (!shape) return release(container)
    if (state && state.mount.isConnected && !state.truncated) {
      state.source = source
      state.setView({ shape, truncated: false })
    } else {
      if (state) release(container)
      attach(container, shape, source, false)
    }
  }

  const scan = (): void => {
    // Streaming blocks, and finished ones that may have been cut off before their closing fence.
    for (const container of document.querySelectorAll<HTMLElement>('[data-component="markdown-code"]')) {
      if (!states.has(container) && detectUiLanguage(container)) update(container)
    }
    for (const container of [...states.keys()]) {
      if (!container.isConnected) release(container)
      else update(container)
    }
  }

  let frame = 0
  let handoffTimer: ReturnType<typeof setTimeout> | undefined
  const schedule = (): void => {
    if (frame) return
    frame = window.requestAnimationFrame(() => {
      frame = 0
      scan()
      // Re-check finished blocks after the handoff window even if the DOM goes quiet.
      if (handoffTimer) clearTimeout(handoffTimer)
      const pending = [...states.values()].some((s) => s.finishedAt !== undefined)
      handoffTimer = pending ? setTimeout(schedule, HANDOFF_TIMEOUT_MS + 50) : undefined
    })
  }

  const observer = new MutationObserver(schedule)
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["data-markdown-complete", "data-streaming", "class"],
  })
  scan()

  return () => {
    observer.disconnect()
    if (frame) window.cancelAnimationFrame(frame)
    if (handoffTimer) clearTimeout(handoffTimer)
    for (const container of [...states.keys()]) release(container)
  }
}
