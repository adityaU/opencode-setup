import type { Plugin } from "@opencode/plugin/gui"
import { QuotaIpc } from "./contract.js"
import { fetchAntigravityQuota } from "./providers/antigravity.js"
import { fetchChatGptQuota } from "./providers/chatgpt.js"
import { fetchClaudeQuota } from "./providers/claude.js"
import type { QuotaSnapshot } from "./providers/types.js"

const POLL_INTERVAL_MS = 2 * 60 * 1000

function initialSnapshot(): QuotaSnapshot {
  const now = new Date().toISOString()
  return {
    updatedAtIso: now,
    refreshing: true,
    providers: [
      { id: "claude", name: "Claude", shortName: "CL", status: "loading", windows: [] },
      { id: "chatgpt", name: "ChatGPT", shortName: "GPT", status: "loading", windows: [] },
      { id: "antigravity", name: "Antigravity", shortName: "AGY", status: "loading", windows: [] },
    ],
  }
}

export const main: Plugin.MainSetup = (ctx) => {
  let snapshot: QuotaSnapshot = initialSnapshot()
  let serialized = JSON.stringify(snapshot)
  let inFlight: Promise<string> | null = null
  let disposed = false

  const provider = ctx.provide(QuotaIpc, {
    state: () => serialized,
    refresh: async (force) => {
      return await runRefresh(force)
    },
  })

  function push(next: QuotaSnapshot): string {
    snapshot = next
    serialized = JSON.stringify(next)
    if (!disposed) {
      provider.changed()
    }
    return serialized
  }

  async function runRefresh(force = false): Promise<string> {
    if (inFlight) return inFlight

    push({ ...snapshot, refreshing: true })

    inFlight = (async () => {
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

        return push({
          providers: [claude, chatgpt, antigravity],
          updatedAtIso: new Date().toISOString(),
          refreshing: false,
        })
      } catch (err) {
        ctx.log.write("warn", "opencode-quota-bar refresh failed", {
          error: err instanceof Error ? err.message : String(err),
        })
        return push({ ...snapshot, refreshing: false })
      } finally {
        inFlight = null
      }
    })()

    return inFlight
  }

  // Kick off initial fetch immediately
  void runRefresh(false)

  // Periodic background refresh
  const timer = setInterval(() => {
    if (!disposed) void runRefresh(false)
  }, POLL_INTERVAL_MS)
  timer.unref?.()

  return () => {
    disposed = true
    clearInterval(timer)
  }
}
