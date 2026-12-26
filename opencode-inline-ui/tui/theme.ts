// Theme palette extraction, inline rich text chunks, and ANSI SGR chunk conversion for OpenTUI.

import { infoStringToFiletype, pathToFiletype, RGBA, StyledText, TextAttributes, type TextChunk } from "@opentui/core"
import type { ResolvedTheme } from "@opencode/theme/tui"
import {
  parseInlineRich,
  type AnsiColorRef,
  type AnsiSpan,
  type Level,
  type RichToken,
} from "./format.ts"
import { linkChunk } from "./links.ts"

export {
  barString,
  buildValidUnifiedDiff,
  compareCells,
  fmtNum,
  formatCountdown,
  initialFieldValue,
  isWebUrl,
  LOG_LEVELS,
  looksLikeFilePath,
  normalizeLevel,
  normalizeTerminalText,
  parseAnsiLines,
  parseDelimited,
  parseFields,
  parseInlineRich,
  parseRawLogLine,
  readLogLines,
  replyFieldValue,
  resolveImageSource,
  sampleSeries,
  sortValue,
  sparkString,
  stripAnsi,
  stripFilePosition,
  trendSymbol,
  validateField,
  type AnsiColorRef,
  type AnsiSpan,
  type FieldOption,
  type FieldValue,
  type InputField,
  type Level,
  type LogLine,
  type RichToken,
} from "./format.ts"

const EXTRA_FILETYPE_ALIASES: Readonly<Record<string, string>> = {
  shell: "bash",
  sh: "bash",
  zsh: "bash",
  jsonc: "json",
  yml: "yaml",
  ts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  jsx: "javascriptreact",
  mjs: "javascript",
  cjs: "javascript",
  mts: "typescript",
  cts: "typescript",
  py: "python",
  rs: "rust",
  rb: "ruby",
  kt: "kotlin",
  cs: "csharp",
  md: "markdown",
  mdx: "markdown",
  dockerfile: "dockerfile",
  makefile: "make",
}

/**
 * Resolves a file path and/or language hint into the canonical OpenTUI tree-sitter filetype
 * (e.g. `.ts` / `"ts"` -> `"typescript"`, `.tsx` -> `"typescriptreact"`, `"shell"` -> `"bash"`).
 */
export function resolveHighlightFiletype(filePath?: string, lang?: string): string | undefined {
  if (filePath) {
    const clean = filePath.trim()
    const byPath = pathToFiletype(clean)
    if (byPath) return byPath
    const dot = clean.lastIndexOf(".")
    if (dot > 0) {
      const ext = clean.slice(dot + 1).toLowerCase()
      if (EXTRA_FILETYPE_ALIASES[ext]) return EXTRA_FILETYPE_ALIASES[ext]
    }
  }
  if (lang) {
    const token = lang.trim().toLowerCase()
    if (!token || token === "text" || token === "plain" || token === "txt" || token === "log" || token === "csv") {
      return undefined
    }
    if (EXTRA_FILETYPE_ALIASES[token]) return EXTRA_FILETYPE_ALIASES[token]
    return infoStringToFiletype(token)
  }
  return undefined
}

export interface TuiPalette {
  readonly text: RGBA
  readonly muted: RGBA
  readonly faint: RGBA
  readonly bg: RGBA
  readonly raised: RGBA
  readonly raisedHigh: RGBA
  readonly border: RGBA
  readonly accent: RGBA
  readonly purple: RGBA
  readonly cyan: RGBA
  readonly info: RGBA
  readonly infoBg: RGBA
  readonly success: RGBA
  readonly successBg: RGBA
  readonly warning: RGBA
  readonly warningBg: RGBA
  readonly error: RGBA
  readonly errorBg: RGBA
  readonly diffAddedBg: RGBA
  readonly diffRemovedBg: RGBA
  readonly diffContextBg: RGBA
  readonly diffAddedSign: RGBA
  readonly diffRemovedSign: RGBA
  readonly diffLineNumber: RGBA
  readonly series: readonly RGBA[]
}

const FALLBACK_SERIES = [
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

function safeColor(candidate: RGBA | undefined, fallbackHex: string): RGBA {
  return candidate ?? RGBA.fromHex(fallbackHex)
}

export function resolvePalette(theme: ResolvedTheme | undefined, mode: "dark" | "light"): TuiPalette {
  const dark = mode !== "light"
  const step = dark ? 400 : 600
  const series: RGBA[] = []
  if (theme?.categorical && theme.categorical.length > 0) {
    for (const scale of theme.categorical) {
      const c = scale?.[step] ?? scale?.[500]
      if (c) series.push(c)
    }
  }
  if (series.length === 0) {
    for (const hex of FALLBACK_SERIES) series.push(RGBA.fromHex(hex))
  }

  return {
    text: safeColor(theme?.text?.base, dark ? "#e5e7eb" : "#111827"),
    muted: safeColor(theme?.text?.muted, dark ? "#9ca3af" : "#4b5563"),
    faint: safeColor(theme?.text?.faint, dark ? "#6b7280" : "#9ca3af"),
    bg: safeColor(theme?.background?.base, dark ? "#111318" : "#ffffff"),
    raised: safeColor(theme?.background?.raised?.base, dark ? "#181b22" : "#f3f4f6"),
    raisedHigh: safeColor(theme?.background?.raised?.high, dark ? "#222631" : "#e5e7eb"),
    border: safeColor(theme?.border?.base, dark ? "#374151" : "#d1d5db"),
    accent: safeColor(theme?.categorical?.[0]?.[step], "#6366f1"),
    purple: safeColor(theme?.categorical?.[4]?.[step], "#a78bfa"),
    cyan: safeColor(theme?.categorical?.[1]?.[step], "#22d3ee"),
    info: safeColor(theme?.text?.feedback?.info?.base, "#38bdf8"),
    infoBg: safeColor(theme?.background?.feedback?.info?.base, dark ? "#102336" : "#e0f2fe"),
    success: safeColor(theme?.text?.feedback?.success?.base, "#34d399"),
    successBg: safeColor(theme?.background?.feedback?.success?.base, dark ? "#0f2922" : "#dcfce7"),
    warning: safeColor(theme?.text?.feedback?.warning?.base, "#fbbf24"),
    warningBg: safeColor(theme?.background?.feedback?.warning?.base, dark ? "#2e2410" : "#fef3c7"),
    error: safeColor(theme?.text?.feedback?.error?.base, "#f87171"),
    errorBg: safeColor(theme?.background?.feedback?.error?.base, dark ? "#311518" : "#fee2e2"),
    diffAddedBg: safeColor(theme?.diff?.background?.added, dark ? "#11291e" : "#dcfce7"),
    diffRemovedBg: safeColor(theme?.diff?.background?.removed, dark ? "#2d1418" : "#fee2e2"),
    diffContextBg: safeColor(theme?.diff?.background?.context, dark ? "#151820" : "#f9fafb"),
    diffAddedSign: safeColor(theme?.diff?.text?.added, "#34d399"),
    diffRemovedSign: safeColor(theme?.diff?.text?.removed, "#f87171"),
    diffLineNumber: safeColor(theme?.diff?.lineNumber?.text, dark ? "#6b7280" : "#9ca3af"),
    series,
  }
}

export function levelColors(palette: TuiPalette, level: Level): { fg: RGBA; bg: RGBA; icon: string } {
  switch (level) {
    case "success":
      return { fg: palette.success, bg: palette.successBg, icon: "✓" }
    case "warning":
      return { fg: palette.warning, bg: palette.warningBg, icon: "⚠" }
    case "error":
      return { fg: palette.error, bg: palette.errorBg, icon: "✕" }
    case "info":
      return { fg: palette.info, bg: palette.infoBg, icon: "ℹ" }
    case "neutral":
      return { fg: palette.muted, bg: palette.raised, icon: "•" }
  }
}

export function seriesColor(palette: TuiPalette, index: number, explicit?: string): RGBA {
  if (explicit && /^#[0-9a-fA-F]{3,8}$/.test(explicit.trim())) {
    try {
      return RGBA.fromHex(explicit.trim())
    } catch {
      // fall through
    }
  }
  return palette.series[index % palette.series.length] ?? palette.accent
}

export function chunk(
  text: string,
  opts?: { fg?: RGBA; bg?: RGBA; attributes?: number; link?: string },
): TextChunk {
  const c: TextChunk = { __isChunk: true, text }
  if (opts?.fg) c.fg = opts.fg
  if (opts?.bg) c.bg = opts.bg
  if (opts?.attributes !== undefined && opts.attributes !== 0) c.attributes = opts.attributes
  if (opts?.link) c.link = { url: opts.link }
  return c
}

export function styled(chunks: readonly TextChunk[]): StyledText {
  return new StyledText([...chunks])
}

export function bold(text: string, fg?: RGBA): TextChunk {
  return chunk(text, { fg, attributes: TextAttributes.BOLD })
}

export function dim(text: string, fg?: RGBA): TextChunk {
  return chunk(text, { fg, attributes: TextAttributes.DIM })
}

export function italic(text: string, fg?: RGBA): TextChunk {
  return chunk(text, { fg, attributes: TextAttributes.ITALIC })
}

export function resolveAnsiColor(palette: TuiPalette, ref?: AnsiColorRef): RGBA | undefined {
  if (!ref) return undefined
  if (ref.kind === "hex") {
    try {
      return RGBA.fromHex(ref.hex)
    } catch {
      return undefined
    }
  }
  switch (ref.name) {
    case "faint": return palette.faint
    case "error": return palette.error
    case "success": return palette.success
    case "warning": return palette.warning
    case "info": return palette.info
    case "purple": return palette.purple
    case "cyan": return palette.cyan
    case "strong": return palette.text
  }
}

export function ansiSpansToChunks(palette: TuiPalette, spans: readonly AnsiSpan[]): TextChunk[] {
  return spans.map((s) => {
    let attrs = 0
    if (s.bold) attrs |= TextAttributes.BOLD
    if (s.dim) attrs |= TextAttributes.DIM
    if (s.italic) attrs |= TextAttributes.ITALIC
    if (s.underline) attrs |= TextAttributes.UNDERLINE
    if (s.strike) attrs |= TextAttributes.STRIKETHROUGH
    const fg = resolveAnsiColor(palette, s.fg) ?? (s.dim ? palette.muted : palette.text)
    return chunk(s.text, { fg, attributes: attrs })
  })
}

/** Chunks for inline Markdown. Links carry their target, which `makeText` and `makeLinkedTable` open on a click. */
export function richTokensToChunks(palette: TuiPalette, tokens: readonly RichToken[], baseFg?: RGBA): TextChunk[] {
  const fg = baseFg ?? palette.text
  return tokens.map((tok) => {
    const target = tok.url ?? tok.filePath
    let attrs = target ? TextAttributes.UNDERLINE : 0
    if (tok.bold) attrs |= TextAttributes.BOLD
    if (tok.italic) attrs |= TextAttributes.ITALIC
    if (tok.strike) attrs |= TextAttributes.STRIKETHROUGH
    const bg = tok.code ? palette.raisedHigh : undefined
    if (!target) return chunk(tok.text, { fg: tok.code ? palette.accent : fg, bg, attributes: attrs })
    return linkChunk(chunk(tok.text, { fg: tok.url ? palette.info : palette.cyan, bg, attributes: attrs, link: tok.url }), target)
  })
}

export function inlineRichChunks(palette: TuiPalette, source: string, baseFg?: RGBA): TextChunk[] {
  return richTokensToChunks(palette, parseInlineRich(source), baseFg)
}
