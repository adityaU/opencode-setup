// What the quota icon and list say; `index.ts` draws it.

import type { ProviderId, ProviderQuota, QuotaSnapshot } from "../src/providers/types.ts"

export type Health = "good" | "warn" | "low" | "unknown"

/** The same limits as on Desktop. */
export function health(percent: number | undefined): Health {
  if (percent === undefined || !Number.isFinite(percent)) return "unknown"
  return percent >= 50 ? "good" : percent >= 20 ? "warn" : "low"
}

export function parseSnapshot(raw: unknown): QuotaSnapshot | undefined {
  if (typeof raw !== "string") return undefined
  try {
    const value = JSON.parse(raw) as QuotaSnapshot | null
    return Array.isArray(value?.providers) ? value : undefined
  } catch {
    return undefined
  }
}

/** The providers the user is signed in to. */
export const signedIn = (snapshot: QuotaSnapshot | undefined): readonly ProviderQuota[] =>
  snapshot?.providers.filter((provider) => provider.status !== "unconfigured") ?? []

const USED_BY: readonly (readonly [RegExp, ProviderId])[] = [
  [/antigravity|gemini|agy/i, "antigravity"],
  [/claude|anthropic/i, "claude"],
  [/openai|chatgpt|codex/i, "chatgpt"],
]

/** The one that matters now: that of the chosen model, or else the one with the least left. */
export function current(providers: readonly ProviderQuota[], providerID: string | undefined): ProviderQuota | undefined {
  const id = providerID && USED_BY.find(([name]) => name.test(providerID))?.[1]
  const used = providers.find((provider) => provider.id === id)
  if (used) return used
  const left = (provider: ProviderQuota): number => provider.primaryPercentRemaining ?? Number.POSITIVE_INFINITY
  return providers.reduce<ProviderQuota | undefined>((least, provider) => (!least || left(provider) < left(least) ? provider : least), undefined)
}

/** `4d 3h`, `2h 5m` or `12m`. */
export function until(iso: string | undefined, now = Date.now()): string {
  const ms = iso ? Date.parse(iso) - now : Number.NaN
  if (!Number.isFinite(ms)) return ""
  if (ms <= 0) return "soon"
  const minutes = Math.ceil(ms / 60_000)
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)]
  return days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`
}

export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(iso)) / 1000))
  return !Number.isFinite(seconds) ? "" : seconds < 10 ? "just now" : seconds < 60 ? `${seconds}s ago` : `${Math.floor(seconds / 60)}m ago`
}
