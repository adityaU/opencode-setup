// Live widget data (`data.source` + `data.bind`) for OpenCode TUI.
// Reuses `bindWidgetData` from `../gui/livebind.ts` and fetches from the local web proxy
// (`http://127.0.0.1:4096/_inline-ui/source/fetch`), redrawing in-place when data arrives.

import { BoxRenderable, RenderableEvents, type Renderable } from "@opentui/core"
import { bindWidgetData } from "../gui/livebind.ts"
import { rec, str, type Rec, type UIBlock } from "../gui/parse.ts"
import { bold, chunk, dim } from "./theme.ts"
import { clearChildren, makeActionChip, makeButton, makeCardBox, makeText, type TuiRenderEnv } from "./widgets.ts"

const PROXY_URL = "http://127.0.0.1:4096/_inline-ui/source/fetch"
const MIN_REFRESH_S = 5
const MAX_REFRESH_S = 86_400

export interface LiveRequest {
  readonly connection: string
  readonly operation: string
  readonly refresh: number
}

interface LiveSlot {
  loading: boolean
  has: boolean
  data: unknown
  error: string
  at: number
}

const slotCache = new Map<string, LiveSlot>()

export function parseLiveRequest(d: Rec): LiveRequest | null {
  if (!d.source || typeof d.source !== "object" || Array.isArray(d.source)) return null
  const src = rec(d.source)
  const connection = str(src.connection).trim()
  const operation = str(src.operation).trim()
  if (!connection || !operation) return null
  const r = Number(src.refresh)
  const refresh = Number.isFinite(r) && r > 0 ? Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, Math.round(r))) : 0
  return { connection, operation, refresh }
}

async function fetchLiveSource(req: LiveRequest): Promise<unknown> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20_000)
  try {
    const res = await fetch(PROXY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-OpenCode-Widget": "1",
      },
      body: JSON.stringify({ connection: req.connection, operation: req.operation }),
      signal: controller.signal,
    })
    const text = await res.text()
    let json: Rec = {}
    try {
      json = rec(JSON.parse(text))
    } catch {
      // ignore non-json
    }
    if (!res.ok) throw new Error(str(json.error) || `Proxy error ${res.status}`)
    if (json.ok !== true || !Object.prototype.hasOwnProperty.call(json, "data")) {
      throw new Error("Invalid live response from proxy")
    }
    return json.data
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") throw new Error("Live data request timed out")
    throw err instanceof Error ? err : new Error(String(err))
  } finally {
    clearTimeout(timeout)
  }
}

function clockTime(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => (n < 10 ? `0${n}` : String(n))
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export function renderLiveBlock(
  env: TuiRenderEnv,
  block: UIBlock,
  path: string,
  req: LiveRequest,
  drawInner: (bound: UIBlock) => Renderable,
): Renderable {
  const { palette } = env
  const slotKey = `${req.connection}\0${req.operation}`
  let slot = slotCache.get(slotKey)
  if (!slot) {
    slot = { loading: false, has: false, data: undefined, error: "", at: 0 }
    slotCache.set(slotKey, slot)
  }

  const pauseKey = `${env.key}:${path}:livePaused`
  const container = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  let destroyed = false
  let timer: ReturnType<typeof setInterval> | null = null

  const stopTimer = (): void => {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  const draw = (): void => {
    if (destroyed) return
    clearChildren(container)
    const paused = env.state.get(pauseKey) === true

    let body: Renderable | null = null
    let bindError = ""
    if (slot.has) {
      try {
        const bound = bindWidgetData(block.data, block.data.bind, slot.data)
        body = drawInner({ type: block.type, data: bound })
      } catch (err) {
        bindError = err instanceof Error ? err.message : String(err)
      }
    }

    if (body) {
      container.add(body)
    } else if (slot.error || bindError) {
      const errBox = makeCardBox(env, {
        border: ["left"],
        borderColor: palette.error,
        backgroundColor: palette.errorBg,
        gap: 0,
      })
      errBox.add(makeText(env, [bold("✕ Live data error: ", palette.error), chunk(slot.error || bindError, { fg: palette.text })]))
      const row = new BoxRenderable(env.ctx.renderer, { flexDirection: "row", marginTop: 1 })
      row.add(makeButton(env, "↻ Try again", "neutral", () => void load(true)))
      errBox.add(row)
      container.add(errBox)
    } else {
      const loadBox = makeCardBox(env, { borderColor: palette.border, backgroundColor: palette.raised })
      loadBox.add(makeText(env, [dim(`◌ Loading ${req.connection}/${req.operation}…`, palette.muted)]))
      container.add(loadBox)
    }

    // Source footer bar
    const footer = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 1,
      alignItems: "center",
      width: "100%",
    })
    const statusDot = slot.loading ? "◌" : slot.error ? "✕" : paused ? "⏸" : "●"
    const statusColor = slot.error ? palette.error : paused ? palette.warning : palette.success
    const timeStr = slot.at ? ` · ${clockTime(slot.at)}` : ""
    const refreshStr = req.refresh > 0 ? ` (${paused ? "paused" : `${req.refresh}s`})` : ""
    footer.add(
      makeText(
        env,
        [chunk(`${statusDot} `, { fg: statusColor }), dim(`${req.connection}/${req.operation}${timeStr}${refreshStr}`, palette.faint)],
        { wrapMode: "none" },
      ),
    )
    footer.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))
    footer.add(makeActionChip(env, "↻ Refresh", () => void load(true)))
    if (req.refresh > 0) {
      footer.add(
        makeActionChip(
          env,
          paused ? "▶ Resume" : "⏸ Pause",
          () => {
            const next = !paused
            env.state.set(pauseKey, next)
            if (next) stopTimer()
            else startTimer()
            draw()
            container.requestRender()
          },
          { active: paused },
        ),
      )
    }
    container.add(footer)
  }

  const load = async (force: boolean): Promise<void> => {
    if (destroyed) return
    if (slot.loading) return
    if (!force && slot.has) return
    slot.loading = true
    draw()
    container.requestRender()
    try {
      slot.data = await fetchLiveSource(req)
      slot.has = true
      slot.error = ""
      slot.at = Date.now()
    } catch (err) {
      slot.error = err instanceof Error ? err.message : String(err)
    } finally {
      slot.loading = false
      if (!destroyed) {
        draw()
        container.requestRender()
      }
    }
  }

  const startTimer = (): void => {
    stopTimer()
    if (req.refresh <= 0 || env.state.get(pauseKey) === true) return
    timer = setInterval(() => {
      if (destroyed) {
        stopTimer()
        return
      }
      void load(true)
    }, req.refresh * 1000)
  }

  container.once(RenderableEvents.DESTROYED, () => {
    destroyed = true
    stopTimer()
  })

  draw()
  if (!slot.has && !slot.loading) {
    void load(true)
  }
  startTimer()
  return container
}
