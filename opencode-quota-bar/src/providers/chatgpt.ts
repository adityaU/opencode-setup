import { homedir } from "node:os"
import { join } from "node:path"
import {
  clampPercent,
  computePrimaryRemaining,
  fetchJsonWithTimeout,
  finiteNumber,
  isRecord,
  nonEmptyString,
  parseJwtPayload,
  readJsonFile,
  readOpenCodeAuth,
  type ProviderQuota,
  type QuotaWindow,
} from "./types.js"

const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"

let cachedResult: { quota: ProviderQuota; expiresAtMs: number } | null = null

interface ChatGptTokenInfo {
  readonly accessToken: string
  readonly accountId?: string
  readonly email?: string
  readonly source: string
}

function extractAccountFromJwt(token: string): { accountId?: string; email?: string } {
  const payload = parseJwtPayload(token)
  if (!payload) return {}
  const authClaim = isRecord(payload["https://api.openai.com/auth"])
    ? payload["https://api.openai.com/auth"]
    : undefined
  const profileClaim = isRecord(payload["https://api.openai.com/profile"])
    ? payload["https://api.openai.com/profile"]
    : undefined
  return {
    accountId: nonEmptyString(authClaim?.chatgpt_account_id),
    email: nonEmptyString(profileClaim?.email) ?? nonEmptyString(payload.email),
  }
}

async function resolveChatGptTokens(): Promise<ChatGptTokenInfo[]> {
  const candidates: ChatGptTokenInfo[] = []
  const seen = new Set<string>()

  const pushUnique = (info: ChatGptTokenInfo) => {
    if (seen.has(info.accessToken)) return
    seen.add(info.accessToken)
    candidates.push(info)
  }

  // 1. Codex CLI auth.json (~/.codex/auth.json) — typically kept freshest by Codex/ChatGPT CLI
  const codexAuth = await readJsonFile(join(homedir(), ".codex", "auth.json"))
  if (isRecord(codexAuth)) {
    const tokens = isRecord(codexAuth.tokens) ? codexAuth.tokens : codexAuth
    const accessToken =
      nonEmptyString(tokens.access_token) ??
      nonEmptyString(tokens.accessToken) ??
      nonEmptyString(codexAuth.access_token)
    if (accessToken) {
      const jwt = extractAccountFromJwt(accessToken)
      pushUnique({
        accessToken,
        accountId: jwt.accountId ?? nonEmptyString(tokens.account_id) ?? nonEmptyString(codexAuth.account_id),
        email: jwt.email,
        source: "~/.codex/auth.json",
      })
    }
  }

  // 2. OpenCode auth.json (openai / codex / chatgpt)
  const opencodeAuth = await readOpenCodeAuth()
  for (const key of ["openai", "codex", "chatgpt"]) {
    const entry = opencodeAuth[key]
    if (!isRecord(entry)) continue
    const accessToken =
      nonEmptyString(entry.access) ??
      nonEmptyString(entry.accessToken) ??
      nonEmptyString(entry.access_token)
    if (!accessToken) continue
    const jwt = extractAccountFromJwt(accessToken)
    pushUnique({
      accessToken,
      accountId: jwt.accountId ?? nonEmptyString(entry.accountId) ?? nonEmptyString(entry.account_id),
      email: jwt.email,
      source: `OpenCode (${key})`,
    })
  }

  return candidates
}

function formatPlanLabel(planType?: string): string | undefined {
  if (!planType) return undefined
  const lower = planType.trim().toLowerCase()
  if (lower === "team" || lower === "business") return "Business"
  if (lower.includes("pro")) return "Pro"
  if (lower.includes("plus")) return "Plus"
  if (lower.includes("enterprise")) return "Enterprise"
  if (lower.includes("free")) return "Free"
  return planType
}

function formatDurationLabel(seconds: number, prefix?: string): string {
  let base: string
  if (seconds <= 18_000 + 600 && seconds >= 18_000 - 600) {
    base = "5h Session"
  } else if (seconds >= 600_000 && seconds <= 615_000) {
    base = "Weekly"
  } else if (seconds >= 2_500_000) {
    base = "Monthly"
  } else if (seconds >= 86_400) {
    base = `${Math.round(seconds / 86_400)}d Window`
  } else {
    base = `${Math.max(1, Math.round(seconds / 3600))}h Window`
  }
  return prefix ? `${prefix} · ${base}` : base
}

function parseWhamWindow(
  id: string,
  raw: unknown,
  observedAtMs: number,
  prefix?: string,
): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const used = finiteNumber(raw.used_percent)
  if (used === undefined) return null

  const durationSeconds = finiteNumber(raw.limit_window_seconds) ?? 18_000
  const resetAt = finiteNumber(raw.reset_at)
  const resetAfter = finiteNumber(raw.reset_after_seconds)
  let resetTimeIso: string | undefined
  if (resetAt !== undefined && resetAt > 0) {
    const d = new Date(Math.round(resetAt * 1000))
    if (!Number.isNaN(d.getTime())) resetTimeIso = d.toISOString()
  } else if (resetAfter !== undefined && resetAfter > 0) {
    const d = new Date(observedAtMs + Math.round(resetAfter * 1000))
    if (!Number.isNaN(d.getTime())) resetTimeIso = d.toISOString()
  }

  return {
    id,
    label: formatDurationLabel(durationSeconds, prefix),
    percentUsed: clampPercent(used),
    percentRemaining: clampPercent(100 - used),
    resetTimeIso,
  }
}

export async function fetchChatGptQuota(force = false): Promise<ProviderQuota> {
  const now = Date.now()
  if (!force && cachedResult && now < cachedResult.expiresAtMs) {
    return cachedResult.quota
  }

  const base: Omit<ProviderQuota, "status" | "windows"> = {
    id: "chatgpt",
    name: "ChatGPT",
    shortName: "GPT",
    updatedAtIso: new Date(now).toISOString(),
  }

  const tokenCandidates = await resolveChatGptTokens()
  if (tokenCandidates.length === 0) {
    return {
      ...base,
      status: "unconfigured",
      windows: [],
      error: "Not signed in. Connect OpenAI in OpenCode or sign in with Codex CLI.",
    }
  }

  let tokenInfo = tokenCandidates[0]
  let res = await fetchJsonWithTimeout(OPENAI_USAGE_URL, {
    headers: {
      Authorization: `Bearer ${tokenInfo.accessToken}`,
      Accept: "application/json",
      "User-Agent": "opencode-quota-bar/1.0.0",
      ...(tokenInfo.accountId ? { "ChatGPT-Account-Id": tokenInfo.accountId } : {}),
    },
    timeoutMs: 10_000,
  })

  for (let i = 1; i < tokenCandidates.length && !res.ok && (res.status === 401 || res.status === 403); i++) {
    tokenInfo = tokenCandidates[i]
    res = await fetchJsonWithTimeout(OPENAI_USAGE_URL, {
      headers: {
        Authorization: `Bearer ${tokenInfo.accessToken}`,
        Accept: "application/json",
        "User-Agent": "opencode-quota-bar/1.0.0",
        ...(tokenInfo.accountId ? { "ChatGPT-Account-Id": tokenInfo.accountId } : {}),
      },
      timeoutMs: 10_000,
    })
  }

  if (!res.ok) {
    const detail =
      res.status === 401 || res.status === 403
        ? "ChatGPT OAuth token expired or rejected. Re-authenticate OpenAI in OpenCode."
        : res.status === 429
          ? "Rate limited by ChatGPT usage API."
          : res.error ?? `HTTP ${res.status}`
    return {
      ...base,
      status: "error",
      account: tokenInfo.email,
      source: tokenInfo.source,
      windows: [],
      error: detail,
    }
  }

  if (!isRecord(res.data)) {
    return {
      ...base,
      status: "error",
      account: tokenInfo.email,
      source: tokenInfo.source,
      windows: [],
      error: "Unexpected response from ChatGPT usage API.",
    }
  }

  const data = res.data
  const plan = formatPlanLabel(nonEmptyString(data.plan_type))
  const windows: QuotaWindow[] = []

  if (isRecord(data.rate_limit)) {
    const primary = parseWhamWindow("primary", data.rate_limit.primary_window, now)
    const secondary = parseWhamWindow("secondary", data.rate_limit.secondary_window, now)
    if (primary) windows.push(primary)
    if (secondary) windows.push(secondary)
  }

  if (isRecord(data.code_review_rate_limit)) {
    const crPrimary = parseWhamWindow(
      "code_review_primary",
      data.code_review_rate_limit.primary_window,
      now,
      "Code Review",
    )
    if (crPrimary) windows.push(crPrimary)
  }

  if (isRecord(data.credits) && (data.credits.has_credits === true || data.credits.unlimited === true)) {
    const balance = nonEmptyString(data.credits.balance)
    const detail = data.credits.unlimited === true ? "Unlimited" : balance ? `$${balance} remaining` : undefined
    if (detail) {
      windows.push({
        id: "credits",
        label: "Credits",
        percentRemaining: 100,
        percentUsed: 0,
        detail,
      })
    }
  }

  if (windows.length === 0) {
    return {
      ...base,
      status: "error",
      plan,
      account: tokenInfo.email,
      source: tokenInfo.source,
      windows: [],
      error: "No rate-limit windows returned by ChatGPT.",
    }
  }

  const quota: ProviderQuota = {
    ...base,
    status: "ok",
    plan,
    account: tokenInfo.email,
    source: tokenInfo.source,
    primaryPercentRemaining: computePrimaryRemaining(
      windows.filter((w) => w.id !== "credits"),
    ),
    windows,
  }
  cachedResult = { quota, expiresAtMs: now + 60_000 }
  return quota
}
