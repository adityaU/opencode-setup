// When the selected model's provider fails, the turn carries on with the next of the user's
// primary, secondary and tertiary models. Only for sessions already on one of the three.
//
// OpenCode asks its `retry` hook what to do about each failed request, and picks the session's
// model again for the retry. So switching the session's model there, and asking for a retry,
// moves the same turn to the next model.
//
// Antigravity ends a turn it can't serve (quota used up) as a finished reply, so nothing is retried.
// Those are caught just before the session goes idle: switch, then ask the next model to carry on.

import { Plugin } from "@opencode/plugin"
import { afterHalt, nextStep, readHalt, readRef, readSettings, type Lap, type ModelRef } from "./policy.ts"
import { ModelFallback } from "./rpc.ts"

type SessionID = Parameters<Plugin.Context["session"]["get"]>[0]["sessionID"]

const KEY = "settings"
/** Sessions whose walk is remembered; one is only needed while its request is being retried. */
const MAX_LAPS = 200
/** What the next model is told after a turn that ended early. */
const CARRY_ON = `<model-fallback>
The previous model stopped because its provider failed, so this session has moved to you. Carry on with the user's latest request from where the work stopped. Don't redo finished steps, and don't comment on the switch or on the provider's notice above.
</model-fallback>`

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

    const available = async (fallback: ModelRef) => new Map((await catalog()).map((entry) => [key(readRef(entry) ?? fallback), entry]))
    /** Picked another model while this one was failing: that choice stands. */
    const stillOn = async (sessionID: SessionID, model: ModelRef) => {
      const selected = readRef((await ctx.session.get({ sessionID })).model)
      return !selected || key(selected) === key(model)
    }

    await ctx.session.hook("retry", async (event) => {
      const settings = await load()
      const model = readRef(event.model)
      if (!settings.enabled || !model) return
      const models = await available(model)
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
          if (!(await stillOn(event.sessionID, model))) return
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

    await ctx.session.hook("experimental.idle", async ({ sessionID }) => {
      const settings = await load()
      if (!settings.enabled) return
      const halt = readHalt(await ctx.session.context({ sessionID }))
      if (!halt) return
      const models = await available(halt.model)
      const to = afterHalt({ settings, halt, available: (candidate) => models.has(key(candidate)) })
      if (!to || !(await stillOn(sessionID, halt.model))) return
      const name = (ref: ModelRef) => models.get(key(ref))?.name ?? ref.id
      await ctx.session.switchModel({ sessionID, model: { ...to } as never })
      await ctx.session.synthetic({
        sessionID,
        text: CARRY_ON,
        description: `${name(halt.model)} stopped. Continuing with ${name(to)}`,
        metadata: { source: "model-fallback" },
      })
      await rpc.events
        .emit("switched", { sessionID, from: name(halt.model), to: name(to), reason: halt.reason.slice(0, 300), closing: false })
        .catch(() => undefined)
    })
  },
})
