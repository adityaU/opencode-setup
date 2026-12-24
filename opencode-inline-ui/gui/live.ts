// Live widget data: `data.source` names a connection and operation configured in the local proxy
// (~/.config/opencode/ui-sources.json), which holds the credentials. The response is mapped onto the
// widget's fields with `data.bind` (see livebind.ts) and the widget redraws as answers land.

import ui from "@opencode/ui"
import { bindWidgetData } from "./livebind"
import { rec, str, type Rec, type UIBlock } from "./parse"
import {
  type BlockState, type Child, type Env, type LiveEntry, type LiveRequest, WEAKER, actionButton, getS, handler, setS,
} from "./kit"

const PROXY = "http://127.0.0.1:4096/_inline-ui/source/fetch"
const MIN_REFRESH_S = 5
const MAX_REFRESH_S = 86_400
/** Blocks not drawn for this long stop refreshing until they are drawn again. */
const IDLE_MS = 90_000

interface Slot {
  loading: boolean
  data: unknown
  has: boolean
  error: string
  at: number
  /** Blocks that drew this source, to redraw when an answer lands. */
  readonly readers: Set<BlockState>
  seen: number
  timer: TaskHandle | null
  refresh: number
  paused: boolean
}

export type Fetcher = (body: { connection: string; operation: string }) => Promise<unknown>

/** Fetches through the proxy with the Http service; resolves to the response's `data`. */
export function proxyFetcher(http: HttpService): Fetcher {
  return async (body) => {
    const res = await http.FetchAsync({
      url: PROXY,
      method: "POST",
      json: body,
      headers: { "X-OpenCode-Widget": "1" },
      timeout: 20,
    })
    if (res.status === 0) throw new Error(res.error || "The local web proxy isn't running (port 4096)")
    const json = res.json !== undefined ? rec(res.json) : parseJson(res.text)
    if (!res.ok) throw new Error(str(json.error) || `Proxy error ${res.status}`)
    if (json.ok !== true || !Object.prototype.hasOwnProperty.call(json, "data")) throw new Error("Invalid live response from the proxy")
    return json.data
  }
}

function parseJson(text: string): Rec {
  try {
    return rec(JSON.parse(text))
  } catch {
    return {}
  }
}

export interface LiveStore {
  read(req: LiveRequest, st: BlockState): LiveEntry
  reload(req: LiveRequest): void
}

export function createLiveStore(fetcher: Fetcher, bump: (st: BlockState) => void): LiveStore {
  const slots = new Map<string, Slot>()

  function load(key: string, slot: Slot, req: LiveRequest): void {
    if (slot.loading) return
    slot.loading = true
    if (slot.timer) {
      task.cancel(slot.timer)
      slot.timer = null
    }
    const done = (): void => {
      slot.loading = false
      slot.readers.forEach((st) => bump(st))
      schedule(key, slot, req)
    }
    task.spawn(async () => {
      try {
        slot.data = await fetcher({ connection: req.connection, operation: req.operation })
        slot.has = true
        slot.error = ""
        slot.at = Date.now()
      } catch (err) {
        slot.error = err instanceof Error ? err.message : String(err)
      }
      done()
    })
  }

  function schedule(key: string, slot: Slot, req: LiveRequest): void {
    if (slot.timer || !slot.refresh || slot.paused) return
    slot.timer = task.delay(slot.refresh, () => {
      slot.timer = null
      if (Date.now() - slot.seen > IDLE_MS || slot.paused) return
      load(key, slot, req)
    })
  }

  return {
    read(req, st) {
      const key = `${req.connection}\u0000${req.operation}`
      let slot = slots.get(key)
      if (!slot) {
        slot = { loading: false, data: undefined, has: false, error: "", at: 0, readers: new Set(), seen: 0, timer: null, refresh: 0, paused: false }
        slots.set(key, slot)
      }
      slot.readers.add(st)
      const idle = slot.seen > 0 && Date.now() - slot.seen > IDLE_MS
      slot.seen = Date.now()
      slot.refresh = req.refresh
      const wasPaused = slot.paused
      slot.paused = req.paused
      if (req.paused && slot.timer) {
        task.cancel(slot.timer)
        slot.timer = null
      }
      const s = slot
      // Fetching starts after the render, which must stay synchronous.
      if (!s.has && !s.error && !s.loading) task.defer(() => load(key, s, req))
      else if (idle || (wasPaused && !req.paused)) task.defer(() => (s.refresh ? load(key, s, req) : schedule(key, s, req)))
      else schedule(key, s, req)
      return { loading: s.loading || (!s.has && !s.error), data: s.data, has: s.has, error: s.error, at: s.at }
    },
    reload(req) {
      const key = `${req.connection}\u0000${req.operation}`
      const slot = slots.get(key)
      if (slot) load(key, slot, req)
    },
  }
}

// ── Rendering ──────────────────────────────────────────────────────

export function liveRequest(env: Env, d: Rec, path: string): LiveRequest | null {
  const src = rec(d.source)
  const connection = str(src.connection).trim()
  const operation = str(src.operation).trim()
  if (!connection || !operation) return null
  const r = Number(src.refresh)
  const refresh = Number.isFinite(r) && r > 0 ? Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, r)) : 0
  return { connection, operation, refresh, paused: getS(env, path, "live:paused", () => false) }
}

function clock(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => (n < 10 ? `0${n}` : String(n))
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/** A live widget: the widget drawn from bound data (or a loading/error state), over a source bar. */
export function renderLive(
  env: Env,
  block: UIBlock,
  path: string,
  req: LiveRequest,
  draw: (block: UIBlock) => UiNode | null,
): UiNode {
  const entry = env.host.live(req, env.st)
  let body: UiNode | null = null
  let bindError = ""
  if (entry.has) {
    try {
      body = draw({ type: block.type, data: bindWidgetData(block.data, block.data.bind, entry.data) })
    } catch (err) {
      bindError = err instanceof Error ? err.message : String(err)
    }
  }
  if (!body) {
    if (entry.error || bindError) {
      body = ui.col({ w: "full", gap: 8, pad: 12, radius: 10, fill: "status-danger-bg", border: "border-weak" }, [
        ui.row({ w: "full", gap: 8, align: "start" }, [
          ui.icon("circle-exclamation", { size: 14, color: "status-danger" }),
          ui.text(`Couldn't load live data: ${entry.error || bindError}`, { size: 12.5, color: "status-danger", wrap: true, grow: 1, shrink: true }),
        ]),
        ui.row({ gap: 8 }, [
          actionButton({ text: "Try again", small: true, icon: "refresh", onPress: handler(env, () => env.host.reloadLive(req)) }),
        ]),
      ])
    } else {
      body = ui.col({ w: "full", h: 120, gap: 8, radius: 10, fill: "surface-1", border: "border-weak", center: true }, [
        ui.loader({ size: 16 }),
        ui.shimmer(`Loading ${req.connection} · ${req.operation}…`, { size: 12, color: "text-weak" }),
      ])
    }
  }
  const stale = entry.has && entry.error
  const dot: Color = entry.loading ? "accent" : stale ? "status-warning" : entry.has ? "status-success" : "status-danger"
  const bar: Child[] = [
    ui.box({ w: 6, h: 6, radius: 3, fill: dot }),
    ui.text(`Live · ${req.connection}`, { size: 11, color: "text-weak", help: `${req.connection} · ${req.operation}`, truncate: true, shrink: true }),
    entry.at ? ui.text(`updated ${clock(entry.at)}`, WEAKER) : null,
    stale ? ui.text("Refresh failed", { size: 11, color: "status-warning", help: entry.error }) : null,
    ui.spacer(),
    req.refresh
      ? ui.row({
          px: 7, py: 1, radius: 5, gap: 4, align: "center", hover: "surface-hover", cursor: "pointer", role: "button",
          label: req.paused ? `Resume refreshing every ${req.refresh}s` : `Pause (refreshes every ${req.refresh}s)`,
          help: req.paused ? `Resume refreshing every ${req.refresh}s` : `Pause (refreshes every ${req.refresh}s)`,
          onPress: handler(env, () => setS(env, path, "live:paused", !req.paused)),
        }, [ui.text(req.paused ? "Paused · resume" : `Every ${req.refresh}s`, { size: 11, color: req.paused ? "status-warning" : "text-weak" })])
      : null,
    ui.iconButton({
      icon: "refresh",
      size: "small",
      label: "Refresh now",
      help: "Refresh now",
      disabled: entry.loading,
      onPress: handler(env, () => env.host.reloadLive(req)),
    }),
  ]
  return ui.col({ w: "full", gap: 4 }, [body, ui.row({ w: "full", gap: 7, px: 4, align: "center" }, bar)])
}
