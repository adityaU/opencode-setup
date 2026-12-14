import type { Context, MountedSession } from "@opencode/plugin/gui"

export interface UIBlock {
  readonly type: string
  readonly data: Record<string, unknown>
}

export interface UIPayload {
  readonly title?: string
  readonly blocks: readonly UIBlock[]
}

export interface ChartDataset {
  readonly label?: string
  readonly data: readonly number[]
  readonly color?: string
}

export interface ChartValue {
  readonly label: string
  readonly value: number
  readonly color?: string
}

export type CallbackHandler = (callbackId: string, payload: unknown, label?: string) => void

export interface RenderContext {
  readonly ctx: Context
  readonly session?: MountedSession
  readonly onCallback: CallbackHandler
}

/** Normalize a raw object into a UIBlock if valid. Supports both {type, data} and flat {type, ...rest}. */
export function normalizeBlock(raw: unknown): UIBlock | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.type !== "string" || !obj.type.trim()) return undefined
  const type = obj.type.trim().toLowerCase()
  if (obj.data && typeof obj.data === "object" && !Array.isArray(obj.data)) {
    return { type, data: obj.data as Record<string, unknown> }
  }
  const rest: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (k !== "type") rest[k] = v
  }
  return { type, data: rest }
}

/** Parse fenced code block text into a UIPayload. Returns undefined if not valid UI JSON. */
export function parseUIPayload(source: string): UIPayload | undefined {
  const trimmed = source.trim()
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }

  if (Array.isArray(parsed)) {
    const blocks = parsed.map(normalizeBlock).filter((b): b is UIBlock => b !== undefined)
    return blocks.length > 0 ? { blocks } : undefined
  }

  if (!parsed || typeof parsed !== "object") return undefined
  const obj = parsed as Record<string, unknown>

  if (Array.isArray(obj.blocks)) {
    const blocks = obj.blocks.map(normalizeBlock).filter((b): b is UIBlock => b !== undefined)
    const title = typeof obj.title === "string" && obj.title.trim() ? obj.title : undefined
    return blocks.length > 0 ? { title, blocks } : undefined
  }

  const single = normalizeBlock(obj)
  if (single) {
    return { blocks: [single] }
  }

  return undefined
}

export function sf(data: Record<string, unknown>, key: string): string {
  const v = data[key]
  if (typeof v === "string") return v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  return ""
}

export function sfOr(data: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = data[k]
    if (typeof v === "string" && v.length > 0) return v
    if (typeof v === "number") return String(v)
  }
  return ""
}

export function childBlocks(data: Record<string, unknown>, key = "blocks"): readonly UIBlock[] {
  const arr = data[key]
  if (!Array.isArray(arr)) return []
  return arr.map(normalizeBlock).filter((b): b is UIBlock => b !== undefined)
}

export function isSafeUrl(url: string): boolean {
  const u = url.trim().toLowerCase()
  if (!u) return false
  if (
    u.startsWith("http://") ||
    u.startsWith("https://") ||
    u.startsWith("data:image/") ||
    u.startsWith("data:audio/") ||
    u.startsWith("data:video/") ||
    u.startsWith("data:application/pdf") ||
    u.startsWith("blob:")
  ) {
    return true
  }
  if (u.startsWith("/") || u.startsWith("./") || u.startsWith("../") || u.startsWith("file://")) {
    return true
  }
  return false
}

export function isWebUrl(url: string): boolean {
  const u = url.trim().toLowerCase()
  return u.startsWith("http://") || u.startsWith("https://") || u.startsWith("mailto:")
}

const CHART_COLORS = [
  "#6366f1",
  "#22d3ee",
  "#f59e0b",
  "#ef4444",
  "#10b981",
  "#8b5cf6",
  "#f97316",
  "#ec4899",
  "#14b8a6",
  "#64748b",
] as const

export function chartColor(i: number): string {
  return CHART_COLORS[i % CHART_COLORS.length]
}

export function avatarHue(name: string): number {
  let hash = 0
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0
  }
  return Math.abs(hash) % 360
}

export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0"
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(0)}K`
  if (Math.abs(n) >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  if (Number.isInteger(n)) return String(n)
  return n.toFixed(1)
}
