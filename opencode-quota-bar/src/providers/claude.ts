import { execFile } from "node:child_process"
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

const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
const ANTHROPIC_BETA_HEADER = "oauth-2025-04-20"
const CLAUDE_KEYCHAIN_SERVICE = "Claude Code-credentials"

let cachedResult: { quota: ProviderQuota; expiresAtMs: number } | null = null
let rateLimitUntilMs = 0

interface ClaudeTokenInfo {
  readonly accessToken: string
  readonly source: string
  readonly plan?: string
}

function extractTokenFromObject(obj: unknown, source: string): ClaudeTokenInfo | null {
  if (!isRecord(obj)) return null

  // Claude Code credentials structure: { claudeAiOauth: { accessToken, subscriptionType, ... } }
  const oauth = isRecord(obj.claudeAiOauth) ? obj.claudeAiOauth : obj
  const accessToken =
    nonEmptyString(oauth.accessToken) ??
    nonEmptyString(oauth.access_token) ??
    nonEmptyString(oauth.access)
  if (!accessToken) return null

  const rawPlan =
    nonEmptyString(oauth.subscriptionType) ??
    nonEmptyString(oauth.rateLimitTier) ??
    nonEmptyString(obj.subscriptionType)
  const plan = formatClaudePlan(rawPlan)

  return { accessToken, source, plan }
}

function formatClaudePlan(raw?: string): string | undefined {
  if (!raw) return undefined
  const lower = raw.toLowerCase()
  if (lower.includes("max_20") || lower.includes("20x")) return "Max 20x"
  if (lower.includes("max_5") || lower.includes("5x")) return "Max 5x"
  if (lower.includes("max")) return "Max"
  if (lower.includes("pro")) return "Pro"
  if (lower.includes("team")) return "Team"
  if (lower.includes("enterprise")) return "Enterprise"
  return raw
}

async function readKeychainClaudeToken(): Promise<ClaudeTokenInfo | null> {
  if (process.platform !== "darwin") return null
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/security",
      ["find-generic-password", "-s", CLAUDE_KEYCHAIN_SERVICE, "-w"],
      { timeout: 3_000 },
    )
    const raw = stdout.trim()
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      return extractTokenFromObject(parsed, "macOS Keychain")
    } catch {
      return { accessToken: raw, source: "macOS Keychain" }
    }
  } catch {
    return null
  }
}

async function resolveClaudeToken(): Promise<ClaudeTokenInfo | null> {
  // 1. OpenCode auth.json
  const opencodeAuth = await readOpenCodeAuth()
  for (const key of ["anthropic", "claude"]) {
    const entry = opencodeAuth[key]
    if (isRecord(entry) && entry.type === "oauth") {
      const token = extractTokenFromObject(entry, `OpenCode (${key})`)
      if (token && entry.commonAuthPlaceholder !== true) return token
    }
  }

  // 2. macOS Keychain (Claude Code CLI)
  const keychain = await readKeychainClaudeToken()
  if (keychain) return keychain

  // 3. Local Claude credentials files
  const home = homedir()
  const candidates = [
    join(home, ".claude", ".credentials.json"),
    join(home, ".claude", "credentials.json"),
  ]
  for (const path of candidates) {
    const parsed = await readJsonFile(path)
    const token = extractTokenFromObject(parsed, "~/.claude/credentials")
    if (token) return token
  }

  return null
}

function parseWindow(
  id: string,
  label: string,
  raw: unknown,
): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const utilization =
    finiteNumber(raw.utilization) ??
    finiteNumber(raw.used_percentage) ??
    finiteNumber(raw.usedPercentage) ??
    finiteNumber(raw.percent_used)
  if (utilization === undefined) return null

  const percentUsed = clampPercent(utilization)
  const percentRemaining = clampPercent(100 - utilization)
  const resetRaw = nonEmptyString(raw.resets_at) ?? nonEmptyString(raw.reset_at)
  const resetMs = resetRaw ? Date.parse(resetRaw) : Number.NaN
  const resetTimeIso = Number.isFinite(resetMs) ? new Date(resetMs).toISOString() : undefined

  return {
    id,
    label,
    percentRemaining,
    percentUsed,
    resetTimeIso,
  }
}

function parseClaudeUsageResponse(data: unknown): QuotaWindow[] {
  if (!isRecord(data)) return []
  const windows: QuotaWindow[] = []

  const known: Array<[string, string]> = [
    ["five_hour", "5h Session"],
    ["seven_day", "Weekly (All)"],
    ["seven_day_opus", "Weekly (Opus)"],
    ["seven_day_sonnet", "Weekly (Sonnet)"],
    ["seven_day_oauth_apps", "Weekly (OAuth)"],
  ]

  for (const [key, label] of known) {
    const w = parseWindow(key, label, data[key])
    if (w) windows.push(w)
  }

  // Extra usage / overage credits if enabled
  if (isRecord(data.extra_usage) && data.extra_usage.is_enabled === true) {
    const used = finiteNumber(data.extra_usage.used_credits)
    const limit = finiteNumber(data.extra_usage.monthly_limit)
    const util = finiteNumber(data.extra_usage.utilization)
    if (util !== undefined) {
      const detail =
        used !== undefined && limit !== undefined
          ? `$${(used / 100).toFixed(2)} / $${(limit / 100).toFixed(2)}`
          : undefined
      windows.push({
        id: "extra_usage",
        label: "Extra Usage",
        percentUsed: clampPercent(util),
        percentRemaining: clampPercent(100 - util),
        detail,
      })
    }
  }

  return windows
}

export async function fetchClaudeQuota(force = false): Promise<ProviderQuota> {
  const now = Date.now()
  if (!force && cachedResult && now < cachedResult.expiresAtMs) {
    return cachedResult.quota
  }
  if (now < rateLimitUntilMs && cachedResult) {
    return cachedResult.quota
  }

  const base: Omit<ProviderQuota, "status" | "windows"> = {
    id: "claude",
    name: "Claude",
    shortName: "CL",
    updatedAtIso: new Date(now).toISOString(),
  }

  const tokenInfo = await resolveClaudeToken()
  if (!tokenInfo) {
    return {
      ...base,
      status: "unconfigured",
      windows: [],
      error: "Not signed in. Run `claude auth login` or connect Anthropic in OpenCode.",
    }
  }

  const res = await fetchJsonWithTimeout(ANTHROPIC_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${tokenInfo.accessToken}`,
      "anthropic-beta": ANTHROPIC_BETA_HEADER,
      Accept: "application/json",
      "User-Agent": "claude-code/2.0.0",
    },
    timeoutMs: 10_000,
  })

  if (!res.ok) {
    if (res.status === 429) {
      const waitMs = Math.min(15 * 60_000, Math.max(30_000, res.retryAfterMs ?? 60_000))
      rateLimitUntilMs = now + waitMs
      if (cachedResult) return cachedResult.quota
    }
    const detail =
      res.status === 401 || res.status === 403
        ? "OAuth token expired or rejected. Re-run `claude auth login`."
        : res.status === 429
          ? "Rate limited by Anthropic usage API. Will retry shortly."
          : res.error ?? `HTTP ${res.status}`
    return {
      ...base,
      status: "error",
      plan: tokenInfo.plan,
      source: tokenInfo.source,
      windows: [],
      error: detail,
    }
  }

  const windows = parseClaudeUsageResponse(res.data)
  if (windows.length === 0) {
    return {
      ...base,
      status: "error",
      plan: tokenInfo.plan,
      source: tokenInfo.source,
      windows: [],
      error: "Anthropic usage endpoint returned no quota windows.",
    }
  }

  const quota: ProviderQuota = {
    ...base,
    status: "ok",
    plan: tokenInfo.plan,
    source: tokenInfo.source,
    primaryPercentRemaining: computePrimaryRemaining(windows),
    windows,
  }
  cachedResult = { quota, expiresAtMs: now + 60_000 }
  return quota
}
