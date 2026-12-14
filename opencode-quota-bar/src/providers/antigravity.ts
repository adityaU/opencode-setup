import { execFile } from "node:child_process"
import crypto from "node:crypto"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import {
  clampPercent,
  computePrimaryRemaining,
  fetchJsonWithTimeout,
  finiteNumber,
  isRecord,
  nonEmptyString,
  readJsonFile,
  readOpenCodeAuth,
  type ProviderQuota,
  type QuotaWindow,
} from "./types.js"

const execFileAsync = promisify(execFile)

const AGY_QUOTA_URL = "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary"

let cachedResult: { quota: ProviderQuota; expiresAtMs: number } | null = null

function normalizeFamily(value: unknown): string | undefined {
  const displayName = nonEmptyString(value)
  if (!displayName) return undefined
  const normalized = displayName.toLowerCase().replace(/\s+/g, " ")
  if (normalized === "gemini" || normalized === "gemini models") return "Gemini"
  if (normalized.includes("claude") && normalized.includes("gpt")) return "Claude & GPT"
  return displayName
}

function normalizeWindowLabel(value: unknown): string {
  const raw = nonEmptyString(value)?.toUpperCase().replace(/[\s-]+/g, "_")
  if (raw === "WEEKLY" || raw === "SEVEN_DAY" || raw === "7D") return "Weekly"
  if (raw === "FIVE_HOUR" || raw === "5H") return "5h"
  return nonEmptyString(value) ?? "Quota"
}

function parseBucketList(buckets: unknown, family?: string): QuotaWindow[] {
  if (!Array.isArray(buckets)) return []
  const result: QuotaWindow[] = []
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]
    if (!isRecord(b) || b.disabled === true) continue

    let remainingFraction = finiteNumber(b.remainingFraction ?? b.remaining_fraction)
    if (remainingFraction === undefined) {
      const pctRem = finiteNumber(b.percentRemaining ?? b.percent_remaining ?? b.remainingPercent)
      if (pctRem !== undefined) {
        remainingFraction = pctRem > 1 ? pctRem / 100 : pctRem
      } else {
        const pctUsed = finiteNumber(b.percentUsed ?? b.percent_used ?? b.usedPercent ?? b.utilization)
        if (pctUsed !== undefined) {
          remainingFraction = 1 - (pctUsed > 1 ? pctUsed / 100 : pctUsed)
        }
      }
    }
    if (remainingFraction === undefined) continue

    const percentRemaining = clampPercent(Math.min(1, Math.max(0, remainingFraction)) * 100)
    const percentUsed = clampPercent(100 - percentRemaining)
    const winLabel = normalizeWindowLabel(b.window ?? b.windowLabel ?? b.displayName)
    const label = family ? `${family} · ${winLabel}` : winLabel
    const resetRaw = nonEmptyString(b.resetTime ?? b.reset_time ?? b.resetTimeIso ?? b.resetsAt)
    const resetMs = resetRaw ? Date.parse(resetRaw) : Number.NaN
    const resetTimeIso = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : undefined
    const detail = nonEmptyString(b.remainingAmount ?? b.remaining)

    result.push({
      id: `${family ?? "pool"}-${winLabel}-${nonEmptyString(b.bucketId) ?? i}`,
      label,
      group: family,
      percentRemaining,
      percentUsed,
      resetTimeIso,
      detail,
    })
  }
  return result
}

function parseAgyResponse(data: unknown): QuotaWindow[] {
  if (!isRecord(data)) return []
  const windows: QuotaWindow[] = []

  // Shape 1: { groups: [{ displayName, buckets: [...] }] }
  if (Array.isArray(data.groups)) {
    for (const group of data.groups) {
      if (!isRecord(group)) continue
      const family = normalizeFamily(group.displayName ?? group.name ?? group.title)
      windows.push(...parseBucketList(group.buckets, family))
    }
  }

  // Shape 2: { command: { data: { groups / buckets } } } (`agy usage --json`) or { quotaSummary / summary / usage / quota }
  if (windows.length === 0) {
    const commandData = isRecord(data.command) && isRecord(data.command.data) ? data.command.data : undefined
    const nested = commandData ?? data.quotaSummary ?? data.summary ?? data.usage ?? data.quota
    if (isRecord(nested)) {
      return parseAgyResponse(nested)
    }
  }

  // Shape 3: top-level { buckets: [...] }
  if (windows.length === 0 && Array.isArray(data.buckets)) {
    windows.push(...parseBucketList(data.buckets, normalizeFamily(data.description)))
  }

  // Shape 4: { models: [...] }
  if (windows.length === 0 && Array.isArray(data.models)) {
    for (const model of data.models) {
      if (!isRecord(model)) continue
      const name = nonEmptyString(model.displayName ?? model.model ?? model.name)
      if (Array.isArray(model.buckets)) {
        windows.push(...parseBucketList(model.buckets, name))
      } else {
        windows.push(...parseBucketList([model], name))
      }
    }
  }

  // Deduplicate by label keeping most constrained
  const dedup = new Map<string, QuotaWindow>()
  for (const w of windows) {
    const existing = dedup.get(w.label)
    if (!existing || w.percentRemaining < existing.percentRemaining) {
      dedup.set(w.label, w)
    }
  }
  return [...dedup.values()]
}

function findAgyBinary(): string | null {
  const home = homedir()
  const candidates = [
    join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return "agy"
}

async function fetchViaAgyCli(): Promise<{ windows: QuotaWindow[]; account?: string; source: string } | { error: string }> {
  const binary = findAgyBinary()
  if (!binary) return { error: "`agy` CLI not found" }

  try {
    const { stdout } = await execFileAsync(binary, ["usage", "--json"], {
      timeout: 12_000,
      env: {
        ...process.env,
        NO_COLOR: "1",
      },
    })
    const trimmed = stdout.trim()
    if (!trimmed) return { error: "`agy usage --json` returned empty output" }
    const jsonStart = trimmed.indexOf("{")
    const jsonText = jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed
    const parsed = JSON.parse(jsonText)
    const windows = parseAgyResponse(parsed)
    const account = isRecord(parsed)
      ? nonEmptyString(parsed.email ?? parsed.accountEmail ?? parsed.account)
      : undefined
    if (windows.length === 0) {
      return { error: "`agy usage --json` returned no quota buckets" }
    }
    return { windows, account, source: "agy CLI" }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { error: msg.slice(0, 160) }
  }
}

async function resolveDirectAgyToken(): Promise<{ accessToken: string; source: string } | null> {
  // 1. OpenCode auth.json
  const opencodeAuth = await readOpenCodeAuth()
  for (const key of ["google-agy", "opencode-agy-auth", "google-agy-auth", "google"]) {
    const entry = opencodeAuth[key]
    if (!isRecord(entry)) continue
    const accessToken =
      nonEmptyString(entry.access) ??
      nonEmptyString(entry.accessToken) ??
      nonEmptyString(entry.access_token)
    const expires = finiteNumber(entry.expires ?? entry.expiresAt)
    if (accessToken && (expires === undefined || expires > Date.now() + 10_000)) {
      return { accessToken, source: `OpenCode (${key})` }
    }
  }

  // 2. ~/.gemini/oauth_creds.json
  const geminiCreds = await readJsonFile(join(homedir(), ".gemini", "oauth_creds.json"))
  if (isRecord(geminiCreds)) {
    const accessToken = nonEmptyString(geminiCreds.access_token)
    const expiryDate = finiteNumber(geminiCreds.expiry_date)
    if (accessToken && (expiryDate === undefined || expiryDate > Date.now() + 10_000)) {
      return { accessToken, source: "~/.gemini/oauth_creds.json" }
    }
  }

  return null
}

async function fetchViaCloudCodeApi(): Promise<{ windows: QuotaWindow[]; source: string } | { error: string } | null> {
  const token = await resolveDirectAgyToken()
  if (!token) return null

  const res = await fetchJsonWithTimeout(AGY_QUOTA_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token.accessToken}`,
      "Content-Type": "application/json",
      "User-Agent": "antigravity/cli/1.5.8 darwin/amd64",
      "x-activity-request-id": crypto.randomUUID(),
    },
    body: JSON.stringify({}),
    timeoutMs: 10_000,
  })

  if (!res.ok) {
    return { error: res.error ?? `HTTP ${res.status}` }
  }

  const windows = parseAgyResponse(res.data)
  if (windows.length === 0) {
    return { error: "CloudCode quota API returned no quota buckets" }
  }
  return { windows, source: token.source }
}

export async function fetchAntigravityQuota(force = false): Promise<ProviderQuota> {
  const now = Date.now()
  if (!force && cachedResult && now < cachedResult.expiresAtMs) {
    return cachedResult.quota
  }

  const base: Omit<ProviderQuota, "status" | "windows"> = {
    id: "antigravity",
    name: "Antigravity",
    shortName: "AGY",
    updatedAtIso: new Date(now).toISOString(),
  }

  // Try direct API first if a fresh OAuth token is already available (fast, <1s)
  const directResult = await fetchViaCloudCodeApi()
  if (directResult && "windows" in directResult) {
    const quota: ProviderQuota = {
      ...base,
      status: "ok",
      source: directResult.source,
      primaryPercentRemaining: computePrimaryRemaining(directResult.windows),
      windows: directResult.windows,
    }
    cachedResult = { quota, expiresAtMs: now + 60_000 }
    return quota
  }

  // Fall back to `agy usage --json`
  const cliResult = await fetchViaAgyCli()
  if ("windows" in cliResult) {
    const quota: ProviderQuota = {
      ...base,
      status: "ok",
      account: cliResult.account,
      source: cliResult.source,
      primaryPercentRemaining: computePrimaryRemaining(cliResult.windows),
      windows: cliResult.windows,
    }
    cachedResult = { quota, expiresAtMs: now + 60_000 }
    return quota
  }

  const errorDetail = cliResult.error || (directResult && "error" in directResult ? directResult.error : undefined)
  const isUnauth =
    errorDetail?.toLowerCase().includes("not authenticated") ||
    errorDetail?.toLowerCase().includes("login") ||
    errorDetail?.toLowerCase().includes("enoent")

  return {
    ...base,
    status: isUnauth ? "unconfigured" : "error",
    windows: [],
    error: errorDetail ?? "Unable to fetch Antigravity quota. Ensure `agy` is signed in.",
  }
}
