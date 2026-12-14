import { Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js"
import { bindWidgetData } from "./liveBind.js"
import { Skeleton } from "./skeletons.js"
import { getCapturedAuthHeader } from "./toolStore.js"
import type { UIBlock } from "./types.js"

/** Widgets read live data through the local proxy, which holds the credentials. */
function proxyEndpoint(path: string): string {
  if (typeof window !== "undefined") {
    const loc = window.location
    if ((loc.protocol === "http:" || loc.protocol === "https:") && loc.port !== "49374") return path
  }
  return `http://127.0.0.1:4096${path}`
}

const MIN_REFRESH_S = 5
/** Identical requests within this window share one response (e.g. the streamed and final render). */
const SHARE_MS = 2000

interface FetchResult {
  readonly data: unknown
  readonly fetchedAt: number
}

const recent = new Map<string, Promise<FetchResult>>()

async function fetchSource(body: Record<string, unknown>): Promise<FetchResult> {
  const key = JSON.stringify(body)
  const hit = recent.get(key)
  if (hit) return hit
  const promise = (async (): Promise<FetchResult> => {
    const headers: Record<string, string> = { "Content-Type": "application/json", "X-OpenCode-Widget": "1" }
    const auth = getCapturedAuthHeader()
    if (auth) headers.Authorization = auth
    const res = await fetch(proxyEndpoint("/_inline-ui/source/fetch"), {
      method: "POST",
      headers,
      body: key,
      credentials: "same-origin",
      redirect: "error",
    })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error(res.ok ? "The proxy returned something that isn't JSON" : `Proxy error ${res.status}`)
    }
    if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : `Proxy error ${res.status}`)
    if (json?.ok !== true || !Object.hasOwn(json, "data")) throw new Error("Invalid live response from the proxy")
    return { data: json.data, fetchedAt: Date.now() }
  })()
  recent.set(key, promise)
  void promise.then(
    () => window.setTimeout(() => recent.delete(key), SHARE_MS),
    () => recent.delete(key),
  )
  return promise
}

// These renderers track changes to their data without recreating their controls.
const REACTIVE_WIDGETS = new Set(["table", "kv", "chart", "log"])

function describeSource(source: Record<string, unknown>): string {
  return `${String(source.connection ?? "?")} · ${String(source.operation ?? "?")}`
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 5) return "just now"
  if (s < 60) return `${s}s ago`
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  return `${Math.floor(s / 3600)}h ago`
}

function RefreshIcon(props: { readonly spinning: boolean }): JSX.Element {
  return (
    <svg
      class="ocui-live-refresh-icon"
      data-spinning={props.spinning ? "true" : undefined}
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      stroke-width="1.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.45-3.72M13.5 2.5v2.75h-2.75" />
    </svg>
  )
}

/**
 * A widget whose data comes from a live API: `data.source` says what to call and `data.bind` how to
 * map the response onto the widget's fields.
 */
export function LiveBlock(props: {
  readonly block: UIBlock
  readonly renderBlock: (block: UIBlock) => JSX.Element
}): JSX.Element {
  const source = createMemo(() => {
    const s = props.block.data.source
    return typeof s === "object" && s !== null && !Array.isArray(s) ? (s as Record<string, unknown>) : {}
  })
  const refreshS = createMemo(() => {
    const r = Number(source().refresh)
    return Number.isFinite(r) && r > 0 ? Math.min(86_400, Math.max(MIN_REFRESH_S, r)) : undefined
  })
  const requestBody = createMemo(() => ({ connection: source().connection, operation: source().operation }))
  const [result, setResult] = createSignal<FetchResult | undefined>()
  const [error, setError] = createSignal<string | undefined>()
  const [loading, setLoading] = createSignal(false)
  const [paused, setPaused] = createSignal(false)
  const [visible, setVisible] = createSignal(!("IntersectionObserver" in window))
  const [tabVisible, setTabVisible] = createSignal(!document.hidden)
  const [now, setNow] = createSignal(Date.now())
  const reactive = REACTIVE_WIDGETS.has(props.block.type)
  let root: HTMLDivElement | undefined
  let seq = 0

  const load = async (): Promise<void> => {
    if (typeof source().connection !== "string" || typeof source().operation !== "string") {
      setError("Select a configured connection and operation.")
      return
    }
    const mine = ++seq
    setLoading(true)
    try {
      const r = await fetchSource(requestBody())
      if (mine !== seq) return
      setResult(r)
      setNow(Date.now())
      setError(undefined)
    } catch (e) {
      if (mine === seq) setError(e instanceof Error ? e.message : String(e))
    } finally {
      if (mine === seq) setLoading(false)
    }
  }

  createEffect(() => {
    // Hidden historical widgets do not make credentialed requests until they enter view.
    requestBody()
    if (visible() && tabVisible()) void load()
  })

  // Refresh on the interval while visible, the tab is shown and the user hasn't paused it.
  createEffect(() => {
    const every = refreshS()
    if (!every || paused() || !visible() || !tabVisible()) return
    const id = window.setInterval(() => {
      if (!document.hidden && !loading() && (reactive || !root?.matches(":focus-within"))) void load()
    }, every * 1000)
    onCleanup(() => window.clearInterval(id))
  })

  onMount(() => {
    const visibility = () => setTabVisible(!document.hidden)
    document.addEventListener("visibilitychange", visibility)
    const tick = window.setInterval(() => setNow(Date.now()), 10_000)
    onCleanup(() => {
      ++seq
      document.removeEventListener("visibilitychange", visibility)
      window.clearInterval(tick)
    })
    if (root && "IntersectionObserver" in window) {
      const io = new IntersectionObserver((entries) => setVisible(entries.some((e) => e.isIntersecting)))
      io.observe(root)
      onCleanup(() => io.disconnect())
    }
  })

  const bound = createMemo((): UIBlock | undefined => {
    const r = result()
    if (!r) return undefined
    try {
      return { type: props.block.type, data: bindWidgetData(props.block.data, props.block.data.bind, r.data) }
    } catch {
      return undefined
    }
  }, undefined, {
    equals: (previous, next) => previous === next || (
      previous !== undefined && next !== undefined
      && previous.type === next.type
      && JSON.stringify(previous.data) === JSON.stringify(next.data)
    ),
  })

  return (
    <div ref={root} class="ocui-live" data-state={error() ? "error" : loading() ? "loading" : "ok"}>
        <Show
          when={bound()}
          keyed
          fallback={
            <Show when={error()} fallback={<Skeleton type={props.block.type} />}>
              <div class="ocui-live-error" role="alert">
                <span>{`Couldn't load live data: ${error()}`}</span>
                <button type="button" class="ocui-show-more" onClick={() => void load()}>
                  Try again
                </button>
              </div>
            </Show>
          }
        >
          {(block) => props.renderBlock(block)}
        </Show>
      <div class="ocui-live-bar">
        <span class="ocui-live-dot" aria-hidden="true" />
        <span class="ocui-live-source" title={describeSource(source())}>
          {`Live · ${String(source().connection ?? "?")}`}
        </span>
        <Show when={result()}>
          {(r) => <span class="ocui-live-age">{`updated ${ago(now() - r().fetchedAt)}`}</span>}
        </Show>
        <Show when={error() && result()}>
          <span class="ocui-live-stale" title={error()}>
            Refresh failed
          </span>
        </Show>
        <span class="ocui-live-actions">
          <Show when={refreshS()}>
            <button
              type="button"
              class="ocui-tool-btn"
              aria-pressed={paused()}
              title={paused() ? `Resume refreshing every ${refreshS()}s` : `Pause (refreshes every ${refreshS()}s)`}
              onClick={() => setPaused((p) => !p)}
            >
              {paused() ? "Resume" : `Every ${refreshS()}s`}
            </button>
          </Show>
            <button
              type="button"
              class="ocui-tool-btn"
              title="Refresh now"
              aria-label="Refresh now"
              disabled={loading()}
              onClick={() => void load()}
            >
              <RefreshIcon spinning={loading()} />
            </button>
        </span>
      </div>
    </div>
  )
}
