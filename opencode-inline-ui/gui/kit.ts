// Shared render environment, styles and small building blocks for the widget renderers.

import ui from "@opencode/ui"
import { str } from "./parse"

/** Per code block state: widget state by `<path>:<name>`, bumped on every interaction. */
export interface BlockState {
  v: number
  readonly ui: Record<string, unknown>
  /** Image sources the last build drew, so the memo version can follow their load state. */
  images: string[]
  /** Videos the last build drew, for the same reason. */
  videos: string[]
}

export interface ImageRef {
  readonly id: ImageId | null
  readonly state: ImageState | null
}

export interface FileSource {
  /** Empty when the file can't be had; `error` says why. */
  readonly url: string
  readonly error: string
}

/** What widgets need from the window: replies, editors, links, images and diffs. */
export interface Host {
  send(label: string, payload: unknown): void
  bump(st: BlockState): void
  editor(key: string, initial: string): Editor | null
  copy(text: string): void
  open(href: string): void
  image(src: string): ImageRef
  /** Where a video plays from: a web address as it is, a file through the session's proxy. "" until
   *  that is known, null when it can't play here. */
  video(url: string, st: BlockState): string | null
  /** Where a web view or player gets a file on the session's machine, or why it can't. Null until known. */
  file(path: string, st: BlockState): FileSource | null
  /** The audio player for a file on the session's machine, or null when there is none for it. */
  audio(view: View, url: string, st: BlockState): UiNode | null
  diff(patch: string): DiffDocument | null
  /** A widget's live data through the local proxy: the cached answer, fetched or refreshed as needed. */
  live(req: LiveRequest, st: BlockState): LiveEntry
  /** Fetches a source again now. */
  reloadLive(req: LiveRequest): void
  /** A document shown in an embedded web view (a PDF), made on first use and kept while it is drawn. */
  embed(url: string, height: number, st: BlockState): EmbedView
  /** Opens a page in the app's browser, in a tab beside the session; the system's handler when it can't. */
  openSide(url: string): void
  /** Opens a menu beside the element keyed `anchor`; resolves to the picked item's id. */
  menu(anchor: string, label: string, items: MenuEntry[]): Promise<string | null>
  /** What was answered in a widget (a button's label, a form's text), the same on every device. */
  answer(key: string): string | undefined
  setAnswer(key: string, value: string | undefined): void
  /** Sends a reply that can be given once. `refused` runs when another device answered first. */
  reply(key: string, value: string, label: string, payload: unknown, refused: () => void): void
}

export interface EmbedView {
  /** The embed to draw, once it exists. */
  readonly id: string | null
  readonly status: "creating" | "loading" | "ready" | "error" | "unavailable"
  readonly error: string
}

export interface LiveRequest {
  readonly connection: string
  readonly operation: string
  /** Seconds between refreshes; 0 for none. */
  readonly refresh: number
  readonly paused: boolean
}

export interface LiveEntry {
  readonly loading: boolean
  readonly data: unknown
  readonly has: boolean
  readonly error: string
  /** When the shown data arrived (ms since the epoch); 0 before the first answer. */
  readonly at: number
}

export interface Env {
  readonly view: View
  readonly host: Host
  readonly st: BlockState
  /** Identity of the code block: prefixes editor keys and drag groups. */
  readonly key: string
  /** A phone-sized window on Web: wide widgets stack instead of squeezing. */
  readonly narrow: boolean
}

export type Child = UiNode | string | number | null | undefined | false

// ── State ──────────────────────────────────────────────────────────

export function getS<T>(env: Env, path: string, name: string, init: () => T): T {
  const k = `${path}:${name}`
  if (!(k in env.st.ui)) env.st.ui[k] = init()
  return env.st.ui[k] as T
}

export function setS(env: Env, path: string, name: string, value: unknown): void {
  env.st.ui[`${path}:${name}`] = value
  env.host.bump(env.st)
}

/** What this widget sent, if anything, also before a reload or from another device. */
export function answered(env: Env, path: string): string | undefined {
  return env.host.answer(`${env.key}|${path}`)
}

export function setAnswered(env: Env, path: string, value: string | undefined): void {
  env.host.setAnswer(`${env.key}|${path}`, value)
  env.host.bump(env.st)
}

/** Answers the widget once, for every device. */
export function replyOnce(env: Env, path: string, value: string, label: string, payload: unknown): void {
  env.host.reply(`${env.key}|${path}`, value, label, payload, () => {
    delete env.st.ui[`${path}:sent`]
    env.host.bump(env.st)
  })
  env.host.bump(env.st)
}

/** Runs `take` when the widget's shared answer is new to this window: sent before a reload, or from another device. */
export function adopt(env: Env, path: string, take: (value: string) => void): void {
  const value = answered(env, path)
  const k = `${path}:adopted`
  if (env.st.ui[k] === value) return
  env.st.ui[k] = value
  if (value !== undefined) take(value)
}

export function handler(env: Env, fn: (ev: UiEvent) => void): UiHandler {
  return env.view.Handler((ev) => {
    try {
      fn(ev)
    } catch (err) {
      console.error("[inline-ui] handler failed", String(err))
    }
  })
}

// ── Styles ─────────────────────────────────────────────────────────

export const CARD: UiBoxProps = Object.freeze({ w: "full", pad: 14, gap: 10, radius: 10, fill: "surface-1", border: "border-weak" })
export const STACK: UiBoxProps = Object.freeze({ w: "full", gap: 10 })
export const TITLE: UiTextProps = Object.freeze({ size: 13.5, weight: "semibold", color: "text-strong" })
export const LABEL: UiTextProps = Object.freeze({ size: 13, weight: "medium", color: "text-strong" })
export const BODY: UiTextProps = Object.freeze({ size: 13, color: "text-base" })
export const WEAK: UiTextProps = Object.freeze({ size: 12, color: "text-weak" })
export const WEAKER: UiTextProps = Object.freeze({ size: 11, color: "text-weaker" })
export const MONO: UiTextProps = Object.freeze({ size: 12, mono: true, color: "text-base" })
/** Text in this layout engine stays on one line unless told otherwise, so most text asks to wrap. */
export const WRAP: UiTextProps = Object.freeze({ wrap: true })

// ── Levels ─────────────────────────────────────────────────────────

export type BadgeVariant = NonNullable<UiBadgeProps["variant"]>
export type BarTone = NonNullable<UiProgressBarProps["tone"]>

export interface Level {
  readonly name: "info" | "success" | "warning" | "error" | "neutral"
  readonly fg: Color
  readonly bg: Color
  readonly icon: IconName
  readonly badge: BadgeVariant
  readonly bar: BarTone
}

const LEVELS: Record<Level["name"], Level> = {
  info: { name: "info", fg: "status-info", bg: "status-info-bg", icon: "info", badge: "accent", bar: "accent" },
  success: { name: "success", fg: "status-success", bg: "status-success-bg", icon: "circle-check", badge: "success", bar: "success" },
  warning: { name: "warning", fg: "status-warning", bg: "status-warning-bg", icon: "warning", badge: "warning", bar: "warning" },
  error: { name: "error", fg: "status-danger", bg: "status-danger-bg", icon: "circle-exclamation", badge: "danger", bar: "danger" },
  neutral: { name: "neutral", fg: "text-weak", bg: "surface-2", icon: "comment", badge: "neutral", bar: "neutral" },
}

const LEVEL_ALIASES: Record<string, Level["name"]> = {
  info: "info", information: "info", accent: "info", primary: "info", active: "info", running: "info", "in-progress": "info",
  success: "success", tip: "success", ok: "success", done: "success", pass: "success", passed: "success", complete: "success",
  completed: "success", online: "success", up: "success", healthy: "success", green: "success",
  warning: "warning", warn: "warning", caution: "warning", degraded: "warning", pending: "warning", yellow: "warning",
  error: "error", danger: "error", critical: "error", fail: "error", failed: "error", failure: "error", offline: "error",
  down: "error", red: "error",
  neutral: "neutral", note: "neutral", muted: "neutral", default: "neutral", secondary: "neutral",
}

export function level(raw: unknown, fallback: Level["name"] = "info"): Level {
  const name = LEVEL_ALIASES[str(raw).trim().toLowerCase()]
  return LEVELS[name || fallback]
}

// ── Colors ─────────────────────────────────────────────────────────

const PALETTE: readonly Color[] = [
  "accent", "status-info", "status-success", "status-warning", "status-danger", "text-interactive",
  "avatar-blue", "avatar-green", "avatar-orange", "avatar-purple", "avatar-cyan", "avatar-pink",
]

// The theme's resolved colors, set by init from the Theme service. Without it (tests) colors stay tokens.
let resolver: ((c: Color) => string) | null = null
let themePalette: Color[] | null = null
const tints = new Map<string, Color>()

export function setThemeResolver(fn: ((c: Color) => string) | null): void {
  resolver = fn
  themePalette = null
  tints.clear()
}

interface Rgb { readonly r: number; readonly g: number; readonly b: number; readonly a: number }

function rgbOf(c: Color): Rgb | null {
  if (!resolver) return null
  let s = ""
  try {
    s = resolver(c)
  } catch {
    return null
  }
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(s.trim())
  if (!m) return null
  return { r: parseInt(m[1], 16), g: parseInt(m[2], 16), b: parseInt(m[3], 16), a: m[4] ? parseInt(m[4], 16) : 255 }
}

function hexOf(c: Rgb, alpha = 1): Color {
  const h = (n: number): string => Math.round(clampN(n, 0, 255)).toString(16).padStart(2, "0")
  return ui.hex(`#${h(c.r)}${h(c.g)}${h(c.b)}${alpha < 1 ? h(alpha * 255) : ""}`)
}

function clampN(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

interface Hsl { readonly h: number; readonly s: number; readonly l: number }

function toHsl({ r, g, b }: Rgb): Hsl {
  const rn = r / 255, gn = g / 255, bn = b / 255
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn)
  const l = (max + min) / 2
  if (max === min) return { h: 0, s: 0, l }
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  const h = max === rn ? (gn - bn) / d + (gn < bn ? 6 : 0) : max === gn ? (bn - rn) / d + 2 : (rn - gn) / d + 4
  return { h: h * 60, s, l }
}

function fromHsl({ h, s, l }: Hsl): Rgb {
  const k = (n: number): number => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n: number): number => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1))
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a: 255 }
}

function hueGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360
  return Math.min(d, 360 - d)
}

/** Series colors from the theme: its accent and status inks first, then avatar hues brought to the same
 *  brightness, with near-duplicate hues dropped and the rest ordered so neighbours differ most. */
function buildPalette(): Color[] | null {
  const seen: { c: Color; hsl: Hsl }[] = []
  const vivid = PALETTE.slice(0, 6)
  const inks = vivid.map(rgbOf).filter((x): x is Rgb => x !== null).map(toHsl).filter((x) => x.s >= 0.3)
  if (!inks.length && !rgbOf("avatar-blue")) return null
  const targetL = inks.length ? inks.reduce((s, x) => s + x.l, 0) / inks.length : 0.6
  for (const token of PALETTE) {
    const rgb = rgbOf(token)
    if (!rgb) continue
    let hsl = toHsl(rgb)
    if (hsl.s < 0.3) continue
    const avatar = String(token).startsWith("avatar-")
    if (avatar) hsl = { h: hsl.h, s: Math.max(hsl.s, 0.6), l: clampN(targetL, 0.45, 0.68) }
    if (seen.some((x) => hueGap(x.hsl.h, hsl.h) < 24)) continue
    seen.push({ c: avatar ? hexOf(fromHsl(hsl)) : token, hsl })
  }
  if (!seen.length) return null
  const out = [seen[0]]
  const rest = seen.slice(1)
  while (rest.length) {
    let best = 0
    let bestGap = -1
    rest.forEach((x, i) => {
      const gap = hueGap(x.hsl.h, out[out.length - 1].hsl.h)
      if (gap > bestGap) {
        bestGap = gap
        best = i
      }
    })
    out.push(rest.splice(best, 1)[0])
  }
  return out.map((x) => x.c)
}

/** A color at `alpha` opacity, resolved for the current theme; the token itself when it can't be. */
export function tint(c: Color, alpha: number): Color {
  const k = `${String(c)}@${alpha}`
  const hit = tints.get(k)
  if (hit) return hit
  const rgb = rgbOf(c)
  const out = rgb ? hexOf(rgb, alpha) : c
  tints.set(k, out)
  return out
}

const NAMED: Record<string, Color> = {
  blue: "avatar-blue", indigo: "avatar-purple", violet: "avatar-purple", purple: "avatar-purple",
  green: "avatar-green", emerald: "avatar-green", teal: "avatar-cyan", cyan: "avatar-cyan",
  orange: "avatar-orange", amber: "avatar-yellow", yellow: "avatar-yellow", red: "avatar-red",
  rose: "avatar-pink", pink: "avatar-pink", gray: "text-weak", grey: "text-weak", slate: "text-weak",
  success: "status-success", warning: "status-warning", danger: "status-danger", error: "status-danger",
  info: "status-info", accent: "accent",
}

const TOKENS = new Set<string>([
  "bg-base", "bg-weak", "bg-strong", "surface-1", "surface-2", "surface-3", "surface-4", "surface-inverse",
  "text-strong", "text-base", "text-weak", "text-weaker", "text-interactive", "border-strong", "border-base",
  "border-weak", "accent", "accent-subtle", "status-success", "status-warning", "status-danger", "status-info",
  "avatar-orange", "avatar-yellow", "avatar-cyan", "avatar-green", "avatar-red", "avatar-pink", "avatar-blue",
  "avatar-purple",
])

export function paletteColor(i: number): Color {
  if (!themePalette && resolver) themePalette = buildPalette()
  const list = themePalette && themePalette.length ? themePalette : PALETTE
  return list[((i % list.length) + list.length) % list.length]
}

/** A widget's color string as a theme color: hex, a known token or name, else the palette. */
export function colorOf(raw: unknown, i: number): Color {
  const s = str(raw).trim().toLowerCase()
  if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(s)) return ui.hex(s)
  if (/^#[0-9a-f]{3}$/.test(s)) return ui.hex(`#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`)
  if (TOKENS.has(s)) return liftAvatar(s as SemanticToken)
  if (NAMED[s]) return liftAvatar(NAMED[s])
  return paletteColor(i)
}

/** Avatar fills are dark tile colors; as series or ink they are brought to the theme's ink brightness. */
function liftAvatar(c: Color): Color {
  if (!String(c).startsWith("avatar-")) return c
  const k = `lift:${String(c)}`
  const hit = tints.get(k)
  if (hit) return hit
  const rgb = rgbOf(c)
  if (!rgb) return c
  const hsl = toHsl(rgb)
  const dark = toHsl(rgbOf("bg-base") || { r: 0, g: 0, b: 0, a: 255 }).l < 0.5
  const out = hexOf(fromHsl({ h: hsl.h, s: Math.max(hsl.s, 0.6), l: dark ? 0.62 : 0.46 }))
  tints.set(k, out)
  return out
}

const AVATARS: readonly Color[] = [
  "avatar-orange", "avatar-yellow", "avatar-cyan", "avatar-green",
  "avatar-red", "avatar-pink", "avatar-blue", "avatar-purple",
]

export function avatarColor(name: string): Color {
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0
  return AVATARS[Math.abs(hash) % AVATARS.length]
}

// ── Icons ──────────────────────────────────────────────────────────

const ICONS = new Set<string>([
  "archive", "arrow-left", "arrow-right", "arrow-up", "arrow-up-right", "brain", "branch", "bullet-list", "check",
  "checklist", "chevron-down", "chevron-right", "circle-check", "circle-exclamation", "circle-x", "clock", "close",
  "cloud-upload", "code", "comment", "console", "copy", "cube", "download", "edit", "eye", "file-document",
  "file-tree", "flask", "folder", "fork", "github", "globe", "graduation-cap", "help", "info", "keyboard", "link",
  "lock", "magnifying-glass", "mcp", "menu", "monitor", "notifications", "open-file", "outline-audio",
  "outline-photo", "outline-video", "pencil-line", "photo", "plus", "prompt", "refresh", "server", "settings-gear",
  "share", "shield", "sliders", "speech-bubble", "status", "task", "terminal", "trash", "warning", "waveform",
  "window-analytics", "workspace",
])

const ICON_ALIASES: Record<string, IconName> = {
  success: "circle-check", error: "circle-exclamation", danger: "circle-exclamation", file: "file-document",
  settings: "settings-gear", gear: "settings-gear", search: "magnifying-glass", chart: "window-analytics",
  analytics: "window-analytics", stats: "window-analytics", dashboard: "window-analytics", image: "photo",
  video: "outline-video", audio: "outline-audio", list: "bullet-list", tasks: "checklist", todo: "checklist",
  time: "clock", calendar: "clock", security: "shield", network: "globe", web: "globe", bug: "flask",
  database: "server", db: "server", cpu: "monitor", home: "workspace", user: "speech-bubble", bell: "notifications",
  git: "branch", note: "comment", message: "speech-bubble", key: "lock", wrench: "sliders", tool: "sliders",
}

/** An app icon name from a widget's `icon` field, by name or alias. */
export function iconName(raw: unknown): IconName | undefined {
  const lower = str(raw).trim().toLowerCase()
  return ICONS.has(lower) ? (lower as IconName) : ICON_ALIASES[lower]
}

/** An icon from a widget's `icon` field: an app icon by name or alias, or the text itself (an emoji). */
export function iconNode(raw: unknown, size = 15, color: Color = "icon-base"): UiNode | null {
  const s = str(raw).trim()
  if (!s) return null
  const lower = s.toLowerCase()
  const name = ICONS.has(lower) ? lower : ICON_ALIASES[lower]
  if (name) return ui.icon(name, { size, color })
  // Short non-word text, such as an emoji.
  if (s.length <= 4 && !/^[a-z0-9_-]+$/i.test(s)) return ui.text(s, { size: size - 1, lineHeight: size + 2 })
  return null
}

// ── Text ───────────────────────────────────────────────────────────

const BLOCK_MD_RE = /(?:^|\n)\s*(?:#{1,6}\s|```|~~~|>\s|\|[^\n]+\|\s*\n\s*\|[-:| ]+\|)/m
const INLINE_MD_RE = /\*\*|__|`|\[[^\]]+\]\([^)]+\)|~~|(^|\s)\*[^*\s][^*]*\*|(?:^|\n)\s*[-*+]\s/m

/** Inline markdown reduced to its words, for labels that render as plain text. */
export function plain(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(\*\*|__|~~)(.+?)\1/g, "$2")
    .replace(/(^|[^`])`([^`\n]+)`(?!`)/g, "$1$2")
    .replace(/(^|\s)\*([^*\s][^*]*)\*/g, "$1$2")
}

/** Runs of three or more backticks inside a line are the fence names replies talk about (```ui), not code spans. */
function escapeInlineFences(text: string): string {
  return text.replace(/([^\n`])(`{3,})/g, (_m, before: string, ticks: string) => before + ticks.replace(/`/g, "\\`"))
}

const INLINE_TOKEN_RE =
  /(`{1,3})([^`\n]+?)\1|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|(?<![A-Za-z0-9\\])\*([^*\n]+?)\*(?![A-Za-z0-9])/g

/**
 * Parses inline markdown (`code`, **bold**, *italic*, ~~strike~~, [link](url), and `- ` bullets)
 * into native `UiRichSegment[]` so widgets render across 100% of their container width without
 * `ui.markdown`'s narrower `prose` (`rune.readWidth`) line-measure cap.
 */
export function parseInlineRich(text: string, color: Color = "text-base"): UiRichSegment[] {
  const normalized = text.replace(/\r\n/g, "\n").replace(/(^|\n)[ \t]*[-*+][ \t]+/g, "$1• ")
  const out: UiRichSegment[] = []
  let last = 0
  INLINE_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_TOKEN_RE.exec(normalized)) !== null) {
    if (m.index > last) {
      out.push({ text: normalized.slice(last, m.index), color })
    }
    if (m[1] !== undefined && m[2] !== undefined) {
      // Backtick span (`code` or ```lang)
      if (m[1].length >= 3) {
        out.push({ text: m[0], mono: true, color: "text-strong" })
      } else {
        out.push({ text: m[2], mono: true, color: "text-strong" })
      }
    } else if (m[3] !== undefined && m[4] !== undefined) {
      out.push({ text: m[3], href: m[4], color: "text-interactive", underline: true })
    } else if (m[5] !== undefined || m[6] !== undefined) {
      out.push({ text: m[5] ?? m[6], bold: true, color: color === "text-base" ? "text-strong" : color })
    } else if (m[7] !== undefined) {
      out.push({ text: m[7], strike: true, color })
    } else if (m[8] !== undefined) {
      out.push({ text: m[8], italic: true, color })
    }
    last = m.index + m[0].length
  }
  if (last < normalized.length) {
    out.push({ text: normalized.slice(last), color })
  }
  return out.length > 0 ? out : [{ text: normalized, color }]
}

/** Body text: full-width native rich spans for inline/multi-line text; `ui.markdown` only for block-level markdown. */
export function rich(text: string, size = 13, color: Color = "text-base"): UiNode | null {
  if (!text) return null
  const lineHeight = Math.round(size * 1.5)
  if (BLOCK_MD_RE.test(text)) {
    return ui.markdown({ source: escapeInlineFences(text), size, lineHeight, w: "full" })
  }
  if (INLINE_MD_RE.test(text)) {
    return ui.rich(parseInlineRich(text, color), { size, color, selectable: true, wrap: true, lineHeight, w: "full" })
  }
  return ui.text(text, { size, color, selectable: true, wrap: true, lineHeight, w: "full" })
}

export function title(text: string, size = 13.5): UiNode | null {
  return text ? ui.text(plain(text), TITLE, { wrap: true, size }) : null
}

export function weak(text: string, size = 12): UiNode | null {
  return text ? ui.text(plain(text), WEAK, { wrap: true, size }) : null
}

// Widgets inside a card, tab, accordion or callout drop their own frame, so content never sits in a box in a box.
let framed = 0

export function inFrame<T>(build: () => T): T {
  framed++
  try {
    return build()
  } finally {
    framed--
  }
}

export function card(children: Child[], extra?: UiBoxProps): UiNode {
  if (framed > 0) return ui.col({ w: "full", gap: extra && extra.gap !== undefined ? extra.gap : CARD.gap }, children)
  return extra ? ui.col(CARD, extra, children) : ui.col(CARD, children)
}

/** A card with an optional title row: `[title, ...trailing]` over the body. */
export function titled(heading: string, trailing: Child[], body: Child[], extra?: UiBoxProps): UiNode {
  const head = heading || trailing.some(Boolean)
    ? ui.row({ w: "full", gap: 8, align: "center" }, [
        // It gives way to the controls, which would otherwise run past the card
        heading ? ui.text(plain(heading), TITLE, { wrap: true, size: 13.5, grow: 1, shrink: true, minW: 0 }) : ui.spacer(),
        ...trailing,
      ])
    : null
  return card([head, ...body], extra)
}

export function sentBadge(text = "Sent"): UiNode {
  return ui.badge({ text, variant: "success", icon: "check" })
}

export function noCallback(): UiNode {
  return ui.text("No callback_id: nothing is sent", WEAKER, WRAP)
}

export function muted(text: string): UiNode {
  return ui.row({ w: "full", px: 10, py: 6, radius: 6, fill: "surface-2", gap: 6, align: "center" }, [
    ui.icon("info", { size: 13, color: "icon-weak" }),
    ui.text(text, WEAK, WRAP),
  ])
}

export function errorRow(type: string, err: unknown): UiNode {
  return ui.row({ w: "full", px: 10, py: 6, radius: 6, fill: "status-danger-bg", gap: 6, align: "center" }, [
    ui.icon("circle-exclamation", { size: 13, color: "status-danger" }),
    ui.text(`Couldn't render ${type || "widget"}: ${String(err instanceof Error ? err.message : err).slice(0, 200)}`, {
      size: 12,
      color: "status-danger",
    }, WRAP),
  ])
}

export type ButtonTone = "primary" | "neutral" | "danger" | "success" | "ghost"

export interface ActionButton {
  readonly text: string
  readonly tone?: ButtonTone
  readonly icon?: IconName
  readonly disabled?: boolean
  readonly help?: string
  readonly small?: boolean
  readonly grow?: boolean
  readonly onPress?: UiHandler
  /** Identity for a menu that opens beside it. */
  readonly key?: string
}

const TONE_INK: Record<ButtonTone, Color> = {
  primary: "accent", neutral: "text-base", danger: "status-danger", success: "status-success", ghost: "text-base",
}

/** A widget button drawn flat from the theme, as the old web widgets did: a primary action is an accent tint
 *  with an accent edge and accent text, so it reads in every theme (an accent fill can fail contrast). */
export function actionButton(b: ActionButton): UiNode {
  const tone = b.tone || "neutral"
  const ink = TONE_INK[tone]
  const tinted = tone !== "neutral" && tone !== "ghost"
  const fg: Color = b.disabled ? "text-weaker" : ink
  return ui.row({
    key: b.key,
    gap: 6,
    align: "center",
    justify: "center",
    px: b.small ? 9 : 12,
    py: b.small ? 3 : 5,
    minH: b.small ? 24 : 28,
    radius: 6,
    grow: b.grow ? 1 : undefined,
    fill: tone === "ghost" ? undefined : tinted ? tint(ink, b.disabled ? 0.05 : 0.12) : "surface-2",
    hover: b.disabled ? undefined : tinted ? tint(ink, 0.2) : "surface-hover",
    press: b.disabled ? undefined : tinted ? tint(ink, 0.26) : "surface-press",
    border: tone === "ghost" ? undefined : tinted ? tint(ink, b.disabled ? 0.2 : 0.5) : "border-base",
    cursor: b.disabled ? "not-allowed" : "pointer",
    role: "button",
    label: b.text,
    help: b.help,
    focusable: !b.disabled,
    disabled: b.disabled,
    onPress: b.disabled ? undefined : b.onPress,
  }, [
    b.icon ? ui.icon(b.icon, { size: 13, color: fg }) : null,
    ui.text(b.text, { size: 12.5, weight: "medium", color: fg, textAlign: "center", wrap: true }),
  ])
}

/** A trend as colored text: an arrow for `up`/`down`/`flat`, or the given delta (`+4%`). */
export function trendText(raw: string, size = 12): UiNode | null {
  const t = raw.trim()
  if (!t) return null
  const dir = t === "up" || /^[+↑]/.test(t) ? "up" : t === "down" || /^[-−↓]/.test(t) ? "down" : "flat"
  const word = t === "up" || t === "down" || t === "flat" ? "" : t.replace(/^[↑↓]\s*/, "")
  const color: Color = dir === "up" ? "status-success" : dir === "down" ? "status-danger" : "text-weak"
  const arrow = dir === "up" ? "↑" : dir === "down" ? "↓" : "→"
  return ui.text(word ? `${arrow} ${word}` : arrow, {
    size, weight: "semibold", color, tabular: true,
    label: dir === "up" ? "Trending up" : dir === "down" ? "Trending down" : "Flat",
  })
}

export function copyButton(env: Env, text: string, help = "Copy"): UiNode {
  return ui.iconButton({
    icon: "copy",
    size: "small",
    label: help,
    help,
    onPress: handler(env, () => env.host.copy(text)),
  })
}

/** A pixel size from a widget field: `240`, `"240px"`, `"240"`. */
export function px(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw
  const m = /^\s*(\d+(?:\.\d+)?)\s*(px)?\s*$/.exec(str(raw))
  return m ? Number(m[1]) : undefined
}

export function fmtNum(n: number): string {
  if (!Number.isFinite(n)) return "0"
  const a = Math.abs(n)
  if (a >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (a >= 10_000) return `${(n / 1_000).toFixed(0)}K`
  if (a >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  if (Number.isInteger(n)) return String(n)
  return n.toFixed(Math.abs(n) < 1 ? 2 : 1)
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "")
}
