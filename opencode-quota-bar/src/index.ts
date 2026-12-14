import { Plugin } from "@opencode/plugin"
import { fetchAntigravityQuota } from "./providers/antigravity.js"
import { fetchChatGptQuota } from "./providers/chatgpt.js"
import { fetchClaudeQuota } from "./providers/claude.js"
import type { QuotaSnapshot } from "./providers/types.js"
import { QuotaRpc } from "./rpc.js"

const POLL_INTERVAL_MS = 2 * 60 * 1000

function initialSnapshot(): QuotaSnapshot {
  return {
    updatedAtIso: new Date().toISOString(),
    refreshing: true,
    providers: [
      { id: "claude", name: "Claude", shortName: "CL", status: "loading", windows: [] },
      { id: "chatgpt", name: "ChatGPT", shortName: "GPT", status: "loading", windows: [] },
      { id: "antigravity", name: "Antigravity", shortName: "AGY", status: "loading", windows: [] },
    ],
  }
}

interface SharedPoller {
  snapshot: QuotaSnapshot
  serialized: string
  inFlight: Promise<string> | null
  timer: ReturnType<typeof setInterval> | null
  refCount: number
  refresh: (force?: boolean) => Promise<string>
}

// Share one background poller across all locations loaded in the same OpenCode server process
// so we never duplicate API calls to Anthropic, ChatGPT, or `agy`.
const SHARED_POLLER_KEY = Symbol.for("opencode-quota-bar/server-poller/v1")

function getSharedPoller(): SharedPoller {
  const g = globalThis as Record<symbol, SharedPoller | undefined>
  if (g[SHARED_POLLER_KEY]) return g[SHARED_POLLER_KEY]!

  const initial = initialSnapshot()
  const state: SharedPoller = {
    snapshot: initial,
    serialized: JSON.stringify(initial),
    inFlight: null,
    timer: null,
    refCount: 0,
    async refresh(force = false): Promise<string> {
      if (state.inFlight) return state.inFlight
      state.snapshot = { ...state.snapshot, refreshing: true }
      state.serialized = JSON.stringify(state.snapshot)

      state.inFlight = (async () => {
        try {
          const [claude, chatgpt, antigravity] = await Promise.all([
            fetchClaudeQuota(force).catch((err) => ({
              id: "claude" as const,
              name: "Claude",
              shortName: "CL",
              status: "error" as const,
              windows: [],
              error: err instanceof Error ? err.message : String(err),
            })),
            fetchChatGptQuota(force).catch((err) => ({
              id: "chatgpt" as const,
              name: "ChatGPT",
              shortName: "GPT",
              status: "error" as const,
              windows: [],
              error: err instanceof Error ? err.message : String(err),
            })),
            fetchAntigravityQuota(force).catch((err) => ({
              id: "antigravity" as const,
              name: "Antigravity",
              shortName: "AGY",
              status: "error" as const,
              windows: [],
              error: err instanceof Error ? err.message : String(err),
            })),
          ])

          state.snapshot = {
            providers: [claude, chatgpt, antigravity],
            updatedAtIso: new Date().toISOString(),
            refreshing: false,
          }
          state.serialized = JSON.stringify(state.snapshot)
          return state.serialized
        } finally {
          state.inFlight = null
        }
      })()

      return state.inFlight
    },
  }

  g[SHARED_POLLER_KEY] = state
  return state
}

export default Plugin.define({
  id: "opencode-quota-bar",
  async setup(ctx) {
    const poller = getSharedPoller()
    poller.refCount += 1

    if (!poller.timer) {
      void poller.refresh(false)
      poller.timer = setInterval(() => {
        void poller.refresh(false)
      }, POLL_INTERVAL_MS)
      poller.timer.unref?.()
    }

    const registration = await ctx.rpc.register(QuotaRpc, {
      async get(input) {
        const force = Boolean((input as { force?: boolean } | undefined)?.force)
        if (force) {
          const snapshot = await poller.refresh(true)
          return { snapshot }
        }
        // If initial fetch is still in flight and we have only loading placeholders, wait briefly
        if (poller.inFlight && poller.snapshot.providers.every((p) => p.status === "loading")) {
          const snapshot = await poller.inFlight
          return { snapshot }
        }
        return { snapshot: poller.serialized }
      },
    })

    return async () => {
      await registration.dispose()
      poller.refCount = Math.max(0, poller.refCount - 1)
      if (poller.refCount === 0 && poller.timer) {
        clearInterval(poller.timer)
        poller.timer = null
      }
    }
  },
})
