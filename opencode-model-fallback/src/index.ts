// When the selected model's provider fails, the turn carries on with the next of the user's
// primary, secondary and tertiary models. Only for sessions already on one of the three.
//
// OpenCode asks its `retry` hook what to do about each failed request, and picks the session's
// model again for the retry. So switching the session's model there, and asking for a retry,
// moves the same turn to the next model.

import { Plugin } from "@opencode/plugin"
import { nextStep, readRef, readSettings, type Lap, type ModelRef } from "./policy.ts"
import { ModelFallback } from "./rpc.ts"

const KEY = "settings"
/** Sessions whose walk is remembered; one is only needed while its request is being retried. */
const MAX_LAPS = 200

export default Plugin.define({
  id: "opencode-model-fallback",
  async setup(ctx) {
    const laps = new Map<string, Lap>()
    const remember = (sessionID: string, lap: Lap) => {
      laps.delete(sessionID)
      laps.set(sessionID, lap)
      const oldest = laps.size > MAX_LAPS ? laps.keys().next() : undefined
      if (oldest && !oldest.done) laps.delete(oldest.value)
    }

    // Read each time: another folder's instance of this plugin may have changed them
    const load = async () => readSettings(await ctx.storage.get(KEY))
    const catalog = async () => (await ctx.model.list()).data.filter((model) => model.enabled)
    const key = (model: ModelRef) => `${model.providerID}/${model.id}`

    const rpc = await ctx.rpc.register(ModelFallback, {
      get: async () => {
        const [settings, models, providers] = await Promise.all([load(), catalog(), ctx.provider.list()])
        const names = new Map(providers.data.map((provider) => [String(provider.id), provider.name]))
        return {
          settings,
          models: models.map((model) => ({
            providerID: model.providerID,
            id: model.id,
            name: model.name,
            provider: names.get(String(model.providerID)) ?? model.providerID,
            variants: model.variants.map((variant) => variant.id),
          })),
        }
      },
      set: async (input) => {
        const settings = readSettings(input)
        await ctx.storage.set(KEY, { ...settings, slots: [...settings.slots] } as never)
        await rpc.events.emit("changed", {})
        return { settings }
      },
    })

    await ctx.session.hook("retry", async (event) => {
      const settings = await load()
      const model = readRef(event.model)
      if (!settings.enabled || !model) return
      const models = new Map((await catalog()).map((entry) => [key(readRef(entry) ?? model), entry]))
      const step = nextStep({
        settings,
        model,
        error: event.error,
        attempt: event.attempt,
        proposed: event.decision,
        lap: laps.get(event.sessionID),
        available: (candidate) => models.has(key(candidate)),
      })
      switch (step.kind) {
        case "leave":
          laps.delete(event.sessionID)
          return
        case "stay":
          remember(event.sessionID, step.lap)
          return
        case "stop":
          laps.delete(event.sessionID)
          event.decision = { retry: false }
          return
        case "switch": {
          // Picked another model while this one was failing: that choice stands
          const selected = readRef((await ctx.session.get({ sessionID: event.sessionID })).model)
          if (selected && key(selected) !== key(model)) return
          await ctx.session.switchModel({ sessionID: event.sessionID, model: { ...step.to } as never })
          remember(event.sessionID, step.lap)
          event.decision = { retry: true, delay: step.delay }
          const name = (ref: ModelRef) => models.get(key(ref))?.name ?? ref.id
          await rpc.events
            .emit("switched", {
              sessionID: event.sessionID,
              from: name(model),
              to: name(step.to),
              reason: event.error.message.slice(0, 300),
              closing: step.lap.closing,
            })
            .catch(() => undefined)
        }
      }
    })
  },
})
