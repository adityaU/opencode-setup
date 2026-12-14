import { For, Index, Show, createMemo, createSignal, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { InlineMd } from "./markdown.js"
import { Skeleton } from "./skeletons.js"
import { UIBlockView, isSelfFramedType } from "./renderer.js"
import { scanPartialPayload, type StreamShape } from "./streamParse.js"
import { normalizeBlock, parseUIPayload, type RenderContext } from "./types.js"

export const UI_LANGUAGES: ReadonlySet<string> = new Set(["ui", "opman-ui", "a2ui"])

/** How long a finished block keeps its streamed view while the host's final render arrives. */
const HANDOFF_TIMEOUT_MS = 2500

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

function CutOffNote(props: { readonly rc: RenderContext; readonly title?: string }): JSX.Element {
  const [sent, setSent] = createSignal(false)
  const retry = (): void => {
    if (sent()) return
    setSent(true)
    const msg = props.title
      ? `Continue and resend the cut-off "${props.title}" widget with valid JSON.`
      : "Continue and resend the cut-off widget with valid JSON."
    props.rc.onCallback("ui_stream_continue", null, msg)
  }
  return (
    <div class="ocui-stream-cut" role="note">
      <span>The rest of this widget didn’t arrive.</span>
      <button type="button" class="ocui-link-btn ocui-stream-cut-btn" disabled={sent()} onClick={retry}>
        {sent() ? "Sent" : "Continue"}
      </button>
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
        <Show
          when={items().length > 0}
          fallback={props.truncated ? <CutOffNote rc={props.rc} title={props.shape.title} /> : <Skeleton type={undefined} />}
        >
          <Index each={items()}>
            {(item) => (
              <Show
                when={item().source}
                keyed
                fallback={props.truncated ? <CutOffNote rc={props.rc} title={props.shape.title} /> : <Skeleton type={item().type} />}
              >
                {(source) => <CompletedItem source={source} rc={props.rc} />}
              </Show>
            )}
          </Index>
          <Show when={props.truncated && items().every((item) => item.source)}>
            <CutOffNote rc={props.rc} title={props.shape.title} />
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
