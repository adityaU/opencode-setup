import { Command, Plugin, Slot, Style } from "@opencode/plugin/gui"
import { createMemo, createSignal, onCleanup } from "solid-js"
import { QuotaIpc } from "./contract.js"
import { main } from "./main.js"
import type { QuotaSnapshot } from "./providers/types.js"
import { QuotaBarWidget } from "./QuotaBarWidget.js"
import { QuotaRpc } from "./rpc.js"
import css from "./styles.css?inline"

const FALLBACK_SNAPSHOT: QuotaSnapshot = {
  updatedAtIso: new Date().toISOString(),
  refreshing: true,
  providers: [
    { id: "claude", name: "Claude", shortName: "CL", status: "loading", windows: [] },
    { id: "chatgpt", name: "ChatGPT", shortName: "GPT", status: "loading", windows: [] },
    { id: "antigravity", name: "Antigravity", shortName: "AGY", status: "loading", windows: [] },
  ],
}

function parseSnapshot(raw?: string): QuotaSnapshot | undefined {
  if (!raw) return undefined
  try {
    return JSON.parse(raw) as QuotaSnapshot
  } catch {
    return undefined
  }
}

export default Plugin.define({
  main,
  setup(ctx) {
    ctx.add(Style, css)

    const quotaMain = ctx.main(QuotaIpc)
    const [rpcSnapshot, setRpcSnapshot] = createSignal<QuotaSnapshot | undefined>(undefined)

    // On Web (where Electron main IPC is unavailable), or as a unified transport,
    // fetch from the OpenCode server plugin's RPC endpoint.
    const fetchFromRpc = async (force = false) => {
      try {
        const res = await ctx.client.rpc(QuotaRpc).get({ force }, { signal: ctx.signal })
        const parsed = parseSnapshot((res as { snapshot?: string } | undefined)?.snapshot)
        if (parsed) setRpcSnapshot(parsed)
      } catch {
        // Desktop main IPC will still populate state if server RPC is unavailable.
      }
    }

    void fetchFromRpc(false)
    const pollTimer = setInterval(() => {
      if (!ctx.signal.aborted) void fetchFromRpc(false)
    }, 2 * 60 * 1000)
    onCleanup(() => clearInterval(pollTimer))

    const snapshot = createMemo<QuotaSnapshot>(() => {
      const fromMain = parseSnapshot(quotaMain.state())
      if (fromMain) return fromMain
      return rpcSnapshot() ?? FALLBACK_SNAPSHOT
    })

    const refresh = () => {
      void quotaMain.refresh(true, { signal: ctx.signal }).catch(() => {})
      void fetchFromRpc(true)
    }

    // OpenCode's built-in context icon is registered at session.header with order: 10.
    // order: 11 places our quota pill immediately beside the context icon in the top bar.
    ctx.add(Slot, {
      at: "session.header",
      order: 11,
      render: (input) => (
        <QuotaBarWidget
          snapshot={snapshot}
          compact={() => input.compact}
          onRefresh={refresh}
        />
      ),
    })

    ctx.add(Command, {
      id: "refresh",
      title: "Refresh AI Quotas (Claude, ChatGPT, Antigravity)",
      description: "Fetch the latest usage and quota windows for Claude, ChatGPT, and Antigravity.",
      keywords: "quota usage claude chatgpt openai antigravity limits",
      group: "Quotas",
      run: () => {
        refresh()
      },
    })
  },
})
