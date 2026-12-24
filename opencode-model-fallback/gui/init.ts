// Desktop and Web half of the model fallback: its settings page, and a toast when a session moves
// to another model. The settings live on the server, so every device sees the same ones.

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}
interface Settings {
  readonly enabled: boolean
  readonly slots: readonly (ModelRef | null)[]
  readonly retries: number
}
interface Model {
  readonly providerID: string
  readonly id: string
  readonly name: string
  readonly provider: string
  readonly variants: readonly string[]
}

const PAGE = "model-fallback"
const NONE = "none"
const DEFAULT_EFFORT = "default"
const SLOTS = [
  { title: "Primary", description: "The first choice." },
  { title: "Secondary", description: "Used when the primary fails." },
  { title: "Tertiary", description: "Used when the secondary fails too." },
] as const

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asString = (value: unknown): string => (typeof value === "string" ? value : "")
const keyOf = (ref: { providerID: string; id: string }) => `${ref.providerID}/${ref.id}`

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Toast = ctx.GetService("Toast")
  const Layout = ctx.GetService("Layout")
  const changed = ctx.CreateSignal()

  let settings: Settings | null = null
  let models: Model[] = []
  let byKey = new Map<string, Model>()
  let problem = ""
  let loading = false
  let retried = false
  /** Counts saves, so an answer to an older one doesn't undo a newer choice. */
  let saves = 0

  // `Server.RpcAsync` fails on some hosts; the same route as a plain request works.
  async function rpc(method: "get" | "set", input: unknown): Promise<Record<string, unknown>> {
    let res: ServerResponse<any> | null = null
    try {
      res = await Server.RpcAsync("modelfallback", method, input)
    } catch {
      // Fall through to the plain request
    }
    if (!res?.ok) res = await Server.RequestAsync("POST", `/api/rpc/modelfallback/${method}`, { input })
    if (!res.ok) throw new Error(res.error ?? `HTTP ${res.status}`)
    // RPC answers arrive as `{ output }`; some hosts unwrap it
    const body = asRecord(res.json)
    return asRecord(body.output ?? body)
  }

  async function load(): Promise<void> {
    if (loading) return
    loading = true
    const before = saves
    try {
      const answer = await rpc("get", {})
      if (before === saves) settings = answer.settings as Settings
      models = Array.isArray(answer.models) ? (answer.models as Model[]) : []
      byKey = new Map(models.map((model) => [keyOf(model), model]))
      problem = ""
    } catch (err) {
      problem = String(err)
      // The server may still be starting this folder's plugins
      if (!retried) {
        retried = true
        task.delay(1.5, () => void load())
      }
    }
    loading = false
    changed.Fire()
  }

  async function save(next: Settings): Promise<void> {
    const before = settings
    const mine = ++saves
    settings = next
    changed.Fire()
    try {
      await rpc("set", next)
    } catch (err) {
      if (mine === saves) settings = before
      Toast.Show({ title: "Couldn't save the fallback models", description: String(err), variant: "error" })
      changed.Fire()
    }
  }

  const nameOf = (ref: ModelRef) => byKey.get(keyOf(ref))?.name ?? ref.id

  /** What will happen, in one line. */
  function outcome(current: Settings): { text: string; warn: boolean } {
    const chosen = current.slots.filter((slot): slot is ModelRef => slot !== null)
    const distinct = [...new Map(chosen.map((slot) => [keyOf(slot), slot])).values()]
    const missing = distinct.filter((slot) => !byKey.has(keyOf(slot)))
    if (!current.enabled) return { text: "Off. A failed turn stops with its error.", warn: false }
    if (distinct.length < 2) return { text: chosen.length === 0 ? "Choose at least two models to start." : "Choose at least one more model, different from the first.", warn: true }
    if (missing.length) return { text: `${missing.map(nameOf).join(" and ")} ${missing.length > 1 ? "aren't" : "isn't"} available right now, so it's skipped.`, warn: true }
    if (distinct.length < chosen.length) return { text: "The same model is chosen twice. It's only tried once.", warn: true }
    return { text: `${[...distinct, distinct[0]].map((slot) => (slot ? nameOf(slot) : "")).join("  →  ")}`, warn: false }
  }

  function slotRow(view: View, current: Settings, index: number, narrow: boolean): UiNode {
    const slot = current.slots[index] ?? null
    const model = slot ? byKey.get(keyOf(slot)) : undefined
    const put = (ref: ModelRef | null) => void save({ ...current, slots: SLOTS.map((_, i) => (i === index ? ref : current.slots[i] ?? null)) })
    const label = SLOTS[index]?.title ?? ""
    const options = [
      { value: NONE, label: "None" },
      ...(slot && !model ? [{ value: keyOf(slot), label: `${slot.id} (not available)` }] : []),
      ...models.map((entry) => ({ value: keyOf(entry), label: `${entry.name} · ${entry.provider}` })),
    ]
    const width = narrow ? 170 : 260
    return ui.settingsRow(
      { id: `slot-${index}`, title: label, description: SLOTS[index]?.description },
      ui.col({ gap: 6, align: "end" }, [
        ui.select({
          key: `model-${index}`, label: `${label} model`, maxW: width, value: slot ? keyOf(slot) : NONE, options,
          onChange: view.Handler((ev) => {
            const picked = byKey.get(String(ev.value))
            if (picked) put({ providerID: picked.providerID, id: picked.id })
            else if (ev.value === NONE) put(null)
          }),
        }),
        slot && model && model.variants.length > 0
          ? ui.select({
              key: `effort-${index}`, label: `${label} effort`, maxW: width, value: slot.variant ?? DEFAULT_EFFORT,
              options: [{ value: DEFAULT_EFFORT, label: "Default effort" }, ...model.variants.map((id) => ({ value: id, label: `${id.charAt(0).toUpperCase()}${id.slice(1)} effort` }))],
              onChange: view.Handler((ev) => {
                const variant = String(ev.value)
                put({ providerID: slot.providerID, id: slot.id, ...(variant === DEFAULT_EFFORT ? {} : { variant }) })
              }),
            })
          : null,
      ]),
    )
  }

  ctx.AddSettingsPage({
    id: PAGE,
    title: "Model fallback",
    description: "When the model in use fails, the turn carries on with the next one.",
    icon: "models",
    entries: [
      { id: "enabled", title: "Model fallback", description: "Move to the next model when a provider fails", keywords: "primary secondary tertiary retry provider outage limit" },
      ...SLOTS.map((slot, i) => ({ id: `slot-${i}`, title: `${slot.title} model`, description: slot.description, keywords: "fallback" })),
    ],
    render(view) {
      changed.Version()
      const current = settings
      if (!current) {
        if (!problem && !loading) void load()
        return ui.col({ w: "full", gap: 10, align: "start" }, [
          ui.text(problem ? `Couldn't load these settings: ${problem}` : "Loading…", { size: 13, color: "text-weak", wrap: true }),
          problem ? ui.button({ label: "Try again", onPress: view.Handler(() => { problem = ""; void load() }) }) : null,
        ])
      }
      const narrow = Layout.Narrow()
      const summary = outcome(current)
      return ui.col({ w: "full", gap: 28, pb: 24 }, [
        ui.col({ w: "full", gap: 10 }, [
          ui.settingsList({ key: "main" }, [
            ui.settingsRow(
              { id: "enabled", title: "Use fallback models", description: "Only for sessions on one of the three models below. Other models are left alone." },
              ui.switch({ checked: current.enabled, label: "Use fallback models", onChange: view.Handler((ev) => void save({ ...current, enabled: ev.checked === true })) }),
            ),
          ]),
          ui.text(summary.text, { size: 12.5, color: summary.warn ? "text-base" : "text-weak", wrap: true, px: 2 }),
        ]),
        ui.settingsList({ key: "models", title: "Models" }, SLOTS.map((_, index) => slotRow(view, current, index, narrow))),
        ui.settingsList({ key: "when", title: "Before moving on" }, [
          ui.settingsRow(
            { id: "retries", title: "Try the same model again", description: "For brief failures, such as an overloaded provider. Sign-in problems, used-up limits and long waits move on at once." },
            ui.segmented({
              value: String(current.retries), items: [{ id: "0", label: "No" }, { id: "1", label: "Once" }, { id: "2", label: "Twice" }],
              onChange: view.Handler((ev) => void save({ ...current, retries: Number(ev.value) })),
            }),
          ),
        ]),
      ])
    },
  })

  ctx.AddCommand({
    id: "settings",
    title: "Model fallback: Choose models",
    section: "model",
    run: () => Layout.OpenSettings(PAGE),
  })

  Server.OnEvent("rpc.modelfallback.").Connect((event) => {
    const data = asRecord(event.data)
    if (event.type.endsWith(".changed")) {
      // Changed on another device
      if (settings) void load()
      return
    }
    if (!event.type.endsWith(".switched")) return
    const sessionID = asString(data.sessionID)
    // The session's own transcript keeps the change; the toast says why, where it's being watched
    if (sessionID !== Sessions.Routed()?.id) return
    Toast.Show({
      title: data.closing === true ? `All fallback models failed. Trying ${asString(data.to)} once more` : `${asString(data.from)} failed. Now using ${asString(data.to)}`,
      description: asString(data.reason).slice(0, 160),
      duration: 7,
      actions: [{ label: "Settings", run: () => Layout.OpenSettings(PAGE) }],
    })
  })
})
