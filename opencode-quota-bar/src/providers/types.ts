import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export type ProviderId = "claude" | "chatgpt" | "antigravity"

export type ProviderStatus = "ok" | "unconfigured" | "error" | "loading"

export interface QuotaWindow {
  readonly id: string
  readonly label: string
  readonly group?: string
  readonly percentRemaining: number
  readonly percentUsed: number
  readonly resetTimeIso?: string
  readonly detail?: string
}

export interface ProviderQuota {
  readonly id: ProviderId
  readonly name: string
  readonly shortName: string
  readonly status: ProviderStatus
  readonly plan?: string
  readonly account?: string
  readonly primaryPercentRemaining?: number
  readonly windows: readonly QuotaWindow[]
  readonly error?: string
  readonly source?: string
  readonly updatedAtIso?: string
}

export interface QuotaSnapshot {
  readonly providers: readonly ProviderQuota[]
  readonly updatedAtIso: string
  readonly refreshing: boolean
}

export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

export function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function finiteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value)
    if (Number.isFinite(n)) return n
  }
  return undefined
}

export function parseJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split(".")
  if (parts.length !== 3) return null
  try {
    const decoded = Buffer.from(parts[1], "base64url").toString("utf8")
    const parsed = JSON.parse(decoded)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

export async function readJsonFile(filePath: string): Promise<unknown | null> {
  try {
    const raw = await readFile(filePath, "utf8")
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function getOpenCodeAuthPath(): string {
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share")
  return join(xdgData, "opencode", "auth.json")
}

export async function readOpenCodeAuth(): Promise<Record<string, unknown>> {
  const data = await readJsonFile(getOpenCodeAuthPath())
  return isRecord(data) ? data : {}
}

export interface HttpJsonResult {
  readonly ok: boolean
  readonly status: number
  readonly data?: unknown
  readonly text?: string
  readonly retryAfterMs?: number
  readonly error?: string
}

export async function fetchJsonWithTimeout(
  url: string,
  options: {
    method?: string
    headers?: Record<string, string>
    body?: string
    timeoutMs?: number
  } = {},
): Promise<HttpJsonResult> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 10_000)
  try {
    const response = await fetch(url, {
      method: options.method ?? "GET",
      headers: options.headers,
      body: options.body,
      signal: controller.signal,
    })
    const retryAfterHeader = response.headers.get("retry-after")
    let retryAfterMs: number | undefined
    if (retryAfterHeader) {
      const seconds = Number(retryAfterHeader)
      if (Number.isFinite(seconds) && seconds > 0) {
        retryAfterMs = seconds * 1000
      } else {
        const dateMs = Date.parse(retryAfterHeader)
        if (Number.isFinite(dateMs) && dateMs > Date.now()) {
          retryAfterMs = dateMs - Date.now()
        }
      }
    }
    const text = await response.text()
    let data: unknown
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {
      data = undefined
    }
    return {
      ok: response.ok,
      status: response.status,
      data,
      text: text.slice(0, 400),
      retryAfterMs,
    }
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : String(err),
    }
  } finally {
    clearTimeout(timeout)
  }
}

export function computePrimaryRemaining(windows: readonly QuotaWindow[]): number | undefined {
  if (windows.length === 0) return undefined
  // Show the most constrained window so the user immediately sees if any limit is close to exhaustion.
  return Math.min(...windows.map((w) => w.percentRemaining))
}
