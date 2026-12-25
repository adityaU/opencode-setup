// Electron-parity Tool & Thought card renderers using native Rune `ui.*` primitives.
// Exact visual match to opencode-inline-ui/src/toolCards.css:
// - One unified outer card (radius 9, surface-1, 1px border-weak), zero gap between accordions
// - Flush rows (minH 34, px 12, py 6, gap 8) separated only by 1px hairline dividers
// - Restrained typography: muted verb, normal title, faint mono detail/cue/duration (no pill clutter)
// - Recessed expanded body (bg-base) with 2px left status/border rail and transparent pane header bar

import ui from "@opencode/ui"
import { hasAnsiCodes, parseAnsiLines, stripAnsi } from "./ansi"
import {
  classifyFilePath,
  classifyTool,
  extractEditDiff,
  extractReadContent,
  extractShellOutput,
  formatReasoningDuration,
  homePrefix,
  isSafeUrl,
  isWebUrl,
  mcpCallOf,
  codeRunInput,
  nestedScriptRecords,
  normalizedToolName,
  parseAcpStatusEnvelope,
  parseDelimited,
  parseSearchToolOutput,
  parseWebToolOutput,
  scriptCalls,
  shortenPath,
  strVal,
  thoughtSummary,
  tryParseJson,
  unwrapJsonString,
  type ReasoningRecord,
  type ToolCategory,
  type ToolRecord,
} from "./classify"
import type { GroupedEntry, ToolStore } from "./store"
import { describeGroup } from "./summary"

export type Child = UiNode | string | number | null | undefined | false

export interface RenderHost {
  readonly view: View
  readonly store: ToolStore
  readonly Server: ServerService
  readonly sessionId?: string
  readonly directory?: string
  readonly autoExpandShell: boolean
  readonly autoExpandEdit: boolean
  isExpanded(key: string, defaultOpen: boolean): boolean
  toggleExpanded(key: string, defaultOpen: boolean): void
  isRaw(key: string): boolean
  toggleRaw(key: string): void
  getMode(key: string, fallback: string): string
  setMode(key: string, value: string): void
  copy(text: string): void
  openFile(path: string, line?: number): void
  openExternal(url: string): void
  loadImage(src: string): { id: ImageId | null; state: ImageState | null }
  /** The file panel's preview of a non-text file (3D, PDF, audio, office…), or null when none applies. */
  filePreview?(path: string): UiNode | null
  bump(): void
  /** A phone-sized window: tool rows open their details in a bottom sheet instead of in place. */
  readonly narrow?: boolean
  /** Phones: rows draw less in the timeline (one tap target, no inner calls); the details drawer has the rest. */
  readonly light?: boolean
  /** Opens the bottom sheet with one tool call's details (narrow windows only). */
  openSheet?(rec: ToolRecord, scopeKey: string): void
  /** Outputs at full height, with no scroll areas of their own: the bottom sheet scrolls them as
   * one, since a touch drag on Web doesn't scroll a nested scroll area. */
  readonly fullHeight?: boolean
  /** The file the drawer's header already names: its path isn't repeated under it. */
  readonly headerFile?: string
}

/** A capped output's scroll area, or none at full height. */
function scrollCap(host: RenderHost, maxH: number): UiBoxProps {
  return host.fullHeight ? {} : { maxH, scrollY: true }
}

/** A code view's line cap, or none at full height. */
function lineCap(host: RenderHost, maxLines: number): number | undefined {
  return host.fullHeight ? undefined : maxLines
}

/** Whether a code view wraps: in the drawer it does until switched off, elsewhere it scrolls sideways. */
function wraps(host: RenderHost, stateKey: string): boolean {
  return host.fullHeight === true && host.getMode(`${stateKey}:wrap`, "1") === "1"
}

/** The drawer's Wrap switch for a code view. */
function wrapAction(host: RenderHost, stateKey: string): UiNode | null {
  if (!host.fullHeight) return null
  const on = wraps(host, stateKey)
  return paneAction(host, "Wrap", () => host.setMode(`${stateKey}:wrap`, on ? "0" : "1"), on)
}

// ── Frozen Shared Styles (decoded once by Rune) ───────────────────

const MONO_LINE: UiTextProps = Object.freeze({ size: 12, mono: true, lineHeight: 19 })
export const HAIRLINE: UiBoxProps = Object.freeze({ w: "full", h: 1, fill: "border-weak" })
export const FULL_COL: UiBoxProps = Object.freeze({ w: "full", gap: 0 })
const PANE_BAR_STYLE: UiBoxProps = Object.freeze({
  w: "full",
  minH: 28,
  px: 12,
  py: 5,
  gap: 8,
  align: "center",
})
// Rows are named by their text: a `label` of their own would hide it from screen readers and from the
// cursor of `opencode-keys`.
const CARD_ROW_STYLE: UiBoxProps = Object.freeze({
  w: "full",
  minH: 34,
  px: 12,
  py: 6,
  gap: 8,
  align: "center",
  hover: "surface-hover",
  press: "surface-press",
  cursor: "pointer",
  role: "button",
})
const CARD_ROW_SPLIT_STYLE: UiBoxProps = Object.freeze({
  w: "full",
  minH: 34,
  px: 12,
  py: 0,
  gap: 6,
  align: "center",
  hover: "surface-hover",
})
const UNIFIED_CARD_FRAME: UiFrameProps = Object.freeze({
  w: "full",
  radius: 9,
  clip: true,
  fill: "surface-1",
  border: "border-weak",
  borderWidth: 1,
})
/** Selectable, or the app doesn't tell `opencode-keys` where the words are. A click still goes to the row. */
const HEADER_TEXT: UiTextProps = Object.freeze({ selectable: true, cursor: "pointer" })
const VERB_TEXT: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 12.5, weight: "medium", color: "text-weak", noWrap: true })
const TITLE_TEXT: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 12.5, weight: "medium", color: "text-base", truncate: true, shrink: true })
/** On a phone a group's title may take a second line. */
const GROUP_TITLE_NARROW: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 13, weight: "medium", color: "text-base", wrap: true, maxLines: 2, shrink: true })
const COUNT_MONO: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 11.5, mono: true, weight: "medium", tabular: true, noWrap: true })
const DETAIL_MONO: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 11.5, mono: true, color: "text-weaker", truncate: true, shrink: true })
const CUE_MONO: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 11, mono: true, color: "text-weaker", tabular: true, noWrap: true })
const DUR_MONO: UiTextProps = Object.freeze({ ...HEADER_TEXT, size: 11, mono: true, color: "text-weaker", tabular: true, noWrap: true })
const PANE_PATH_TEXT: UiTextProps = Object.freeze({ size: 11.5, mono: true, color: "text-weak", truncate: true, shrink: true })
const PANE_META_TEXT: UiTextProps = Object.freeze({ size: 11, mono: true, color: "text-weaker", tabular: true, noWrap: true })
const EMPTY_WRAP: UiBoxProps = Object.freeze({ w: "full", px: 14, py: 9 })
const EMPTY_TEXT: UiTextProps = Object.freeze({ size: 12, color: "text-weaker", wrap: true })

const DIFF_PREVIEW_LINES = 30
const ANSI_PREVIEW_LINES = 45

// ── Theme Tinting (follows active OpenCode light/dark theme) ──────

let themeResolver: ((c: Color) => string) | null = null
const tintCache = new Map<string, Color>()

export function setThemeResolver(fn: ((c: Color) => string) | null): void {
  themeResolver = fn
  tintCache.clear()
}

function hex2(n: number): string {
  return Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0")
}

export function tint(c: Color, alpha: number): Color {
  const k = `${String(c)}@${alpha}`
  const hit = tintCache.get(k)
  if (hit) return hit
  if (!themeResolver) return c
  let resolved = ""
  try {
    resolved = themeResolver(c)
  } catch {
    return c
  }
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(resolved.trim())
  if (!m) return c
  const out = ui.hex(`#${m[1]}${m[2]}${m[3]}${hex2(alpha * 255)}`)
  tintCache.set(k, out)
  return out
}

// ── Shared UI Primitives ──────────────────────────────────────────

function categoryIcon(cat: ToolCategory): IconName {
  switch (cat) {
    case "shell": return "terminal"
    case "read": return "file-document"
    case "edit": return "edit"
    case "write": return "file-document"
    case "search": return "magnifying-glass"
    case "steps": return "checklist"
    case "web": return "globe"
    case "mcp": return "mcp"
    case "code": return "code"
    default: return "sliders"
  }
}

function statusInk(status: "running" | "error" | "completed"): Color {
  if (status === "running") return "accent"
  if (status === "error") return "status-danger"
  return "icon-weaker"
}

function railColor(status: "running" | "error" | "completed"): Color {
  if (status === "running") return "accent"
  if (status === "error") return "status-danger"
  return "border-strong"
}

function cueTextColor(tone?: "muted" | "info" | "error"): Color {
  if (tone === "error") return "status-danger"
  if (tone === "info") return "accent"
  return "text-weaker"
}

function paneAction(host: RenderHost, label: string, onClick: () => void, active = false): UiNode {
  return ui.row(
    {
      px: host.fullHeight ? 9 : 5,
      py: 1,
      minH: host.fullHeight ? 32 : undefined,
      radius: host.fullHeight ? 7 : 4,
      align: "center",
      cursor: "pointer",
      role: "button",
      label,
      fill: active ? "surface-hover" : undefined,
      hover: "surface-hover",
      press: "surface-press",
      onPress: host.view.Handler(onClick),
    },
    [
      ui.text(label, {
        size: host.fullHeight ? 13 : 11.5,
        weight: "medium",
        color: active ? "text-base" : host.fullHeight ? "text-weak" : "text-weaker",
      }),
    ],
  )
}

function paneBar(left: Child[], right: Child[]): UiNode {
  return ui.col(FULL_COL, [
    ui.row(PANE_BAR_STYLE, [...left, ui.spacer(), ...right]),
    ui.box(HAIRLINE),
  ])
}

function clickablePanePath(host: RenderHost, fullPath: string, label: string, line?: number): UiNode | null {
  if (host.headerFile === fullPath) return null
  return ui.row(
    {
      px: 3,
      py: 1,
      radius: 3,
      align: "center",
      cursor: "pointer",
      role: "link",
      label: line ? `Open ${fullPath}:${line} in side panel` : `Open ${fullPath} in side panel`,
      help: line ? `Open ${fullPath}:${line} in side panel` : `Open ${fullPath} in side panel`,
      hover: "surface-hover",
      shrink: true,
      onPress: host.view.Handler(() => host.openFile(fullPath, line)),
    },
    [ui.text(label, PANE_PATH_TEXT)],
  )
}

function emptyRow(text: string): UiNode {
  return ui.box(EMPTY_WRAP, [ui.text(text, EMPTY_TEXT)])
}

function showMoreBar(host: RenderHost, stateKey: string, expanded: boolean, total: number, unit: string): UiNode {
  const label = expanded ? "Show less" : `Show all ${total} ${unit}`
  return ui.col(FULL_COL, [
    ui.box(HAIRLINE),
    ui.row(
      {
        w: "full",
        py: 5,
        center: true,
        cursor: "pointer",
        hover: "surface-hover",
        role: "button",
        label,
        onPress: host.view.Handler(() => host.setMode(stateKey, expanded ? "0" : "1")),
      },
      [ui.text(label, { size: 11.5, color: "text-weak", weight: "medium" })],
    ),
  ])
}

const BLOCK_MD_RE = /(?:^|\n)\s*(?:#{1,6}\s|```|~~~|>\s|\|[^\n]+\|\s*\n\s*\|[-:| ]+\|)/m
const INLINE_MD_RE = /\*\*|__|`|\[[^\]]+\]\([^)]+\)|~~|(^|\s)\*[^*\s][^*]*\*|(?:^|\n)\s*[-*+]\s/m
const INLINE_TOKEN_RE =
  /(`{1,3})([^`\n]+?)\1|\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|mailto:[^)\s]+)\)|\*\*([^*\n]+?)\*\*|__([^_\n]+?)__|~~([^~\n]+?)~~|(?<![A-Za-z0-9\\])\*([^*\n]+?)\*(?![A-Za-z0-9])/g

function renderRichBody(text: string, size = 12, lineHeight = 18): UiNode {
  if (BLOCK_MD_RE.test(text)) {
    return ui.markdown({ source: text, size, lineHeight, w: "full" })
  }
  if (!INLINE_MD_RE.test(text)) {
    return ui.text(text, { size, lineHeight, color: "text-base", selectable: true, wrap: true, w: "full" })
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/(^|\n)[ \t]*[-*+][ \t]+/g, "$1• ")
  const segs: UiRichSegment[] = []
  let last = 0
  INLINE_TOKEN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = INLINE_TOKEN_RE.exec(normalized)) !== null) {
    if (m.index > last) segs.push({ text: normalized.slice(last, m.index), color: "text-base" })
    if (m[1] !== undefined && m[2] !== undefined) {
      segs.push({ text: m[1].length >= 3 ? m[0] : m[2], mono: true, color: "text-strong" })
    } else if (m[3] !== undefined && m[4] !== undefined) {
      segs.push({ text: m[3], href: m[4], color: "text-interactive", underline: true })
    } else if (m[5] !== undefined || m[6] !== undefined) {
      segs.push({ text: m[5] ?? m[6], bold: true, color: "text-strong" })
    } else if (m[7] !== undefined) {
      segs.push({ text: m[7], strike: true, color: "text-base" })
    } else if (m[8] !== undefined) {
      segs.push({ text: m[8], italic: true, color: "text-base" })
    }
    last = m.index + m[0].length
  }
  if (last < normalized.length) segs.push({ text: normalized.slice(last), color: "text-base" })
  return ui.rich(segs.length > 0 ? segs : [{ text: normalized, color: "text-base" }], {
    size,
    lineHeight,
    color: "text-base",
    selectable: true,
    wrap: true,
    w: "full",
  })
}

/** Recessed `.octc-body` container: bg-base fill + 2px left rail (no nested card border). */
function recessedBody(status: "running" | "error" | "completed", inner: UiNode): UiNode {
  return ui.col(FULL_COL, [
    ui.box(HAIRLINE),
    ui.row({ w: "full", gap: 0, align: "stretch", fill: "bg-base" }, [
      ui.box({ w: 2, h: "full", fill: railColor(status) }),
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 0 }, [inner]),
    ]),
  ])
}

function ansiView(host: RenderHost, stateKey: string, raw: string, live: boolean): UiNode {
  const lines = parseAnsiLines(raw)
  const showAll = live || host.getMode(`${stateKey}:ansiAll`, "0") === "1"
  const capped = !showAll && lines.length > ANSI_PREVIEW_LINES
  const shown = capped ? lines.slice(-ANSI_PREVIEW_LINES) : lines.slice(-300)

  const kids: Child[] = []
  let plainBuf: string[] = []
  const flushPlain = () => {
    if (!plainBuf.length) return
    kids.push(ui.text(plainBuf.join("\n"), MONO_LINE, { color: "text-base", selectable: true, wrap: true }))
    plainBuf = []
  }

  for (const segs of shown) {
    const styled = segs.some((s) => s.color || s.bold || s.italic || s.underline || s.strike)
    if (styled) {
      flushPlain()
      kids.push(ui.rich(segs, { size: 12, lineHeight: 19, selectable: true, wrap: true }))
    } else {
      plainBuf.push(segs.map((s) => String(s.text)).join(""))
    }
  }
  flushPlain()

  if (live) {
    kids.push(ui.text("▌", { size: 12, mono: true, color: "accent" }))
  }

  return ui.col(FULL_COL, [
    ui.col(
      {
        w: "full",
        px: 14,
        py: 10,
        gap: 1,
        ...scrollCap(host, 360),
        stickBottom: live,
      },
      kids.length ? kids : [ui.text(live ? "Running…" : "No output", EMPTY_TEXT)],
    ),
    !live && lines.length > ANSI_PREVIEW_LINES
      ? showMoreBar(host, `${stateKey}:ansiAll`, showAll, Math.min(lines.length, 300), "lines")
      : null,
  ])
}

// ── Specialized Tool Body Views ───────────────────────────────────

function renderRawView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const jsonText = JSON.stringify(
    {
      id: rec.id,
      name: rec.name,
      status: rec.status,
      input: rec.input,
      metadata: rec.metadata,
      error: rec.errorMessage,
      output: rec.textOutput.slice(0, 12000),
    },
    null,
    2,
  )
  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(`${rec.name} · raw`, PANE_META_TEXT)],
      [
        paneAction(host, "Copy", () => host.copy(jsonText)),
        wrapAction(host, stateKey),
        paneAction(host, "Pretty", () => host.toggleRaw(stateKey), true),
      ],
    ),
    ui.code({ content: jsonText, language: "json", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 17) }),
  ])
}

function renderShellView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const cmd = strVal(rec.input, "CommandLine", "command", "cmd")
  const shell = extractShellOutput(rec)
  const shellId = strVal(rec.metadata, "shellID")
  const live = rec.status === "running" || rec.status === "streaming"
  const streamed = shellId
    ? host.store.ensureShellPolling(host.Server, shellId, host.directory, live, rec.messageId)
    : ""
  const output = live && streamed ? streamed : shell.text

  return ui.col(FULL_COL, [
    paneBar(
      [
        ui.text("$", { size: 12, mono: true, weight: "semibold", color: "text-weaker" }),
        ui.text(cmd || rec.rawInput || "…", {
          size: 12,
          mono: true,
          color: "text-base",
          truncate: true,
          shrink: true,
        }),
      ],
      [
        cmd ? paneAction(host, "Copy", () => host.copy(cmd)) : null,
        output ? paneAction(host, "Copy Out", () => host.copy(stripAnsi(output))) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    output.length > 0 || shell.streaming ? ansiView(host, stateKey, output, shell.streaming) : emptyRow("No output"),
  ])
}

function renderEditDiffView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const diff = extractEditDiff(rec)
  const split = host.getMode(`${stateKey}:diff`, "unified") === "split"
  // Full height (the phone drawer) always wraps: a side-scrolling box there has no height of its
  // own, so it showed one line, and a touch drag wouldn't scroll it anyway
  // On a phone a line cut at the edge would need a sideways drag, which switches views there
  const wrap = host.getMode(`${stateKey}:wrap`, host.fullHeight || host.narrow ? "1" : "0") === "1"
  const showAll = host.getMode(`${stateKey}:diffAll`, "0") === "1"

  interface DiffLine {
    readonly kind: "add" | "del" | "ctx" | "hunk" | "file"
    readonly text: string
    readonly fileTarget?: string
    readonly oldNo: number
    readonly newNo: number
  }

  const parsedLines: DiffLine[] = []
  let o = 1
  let n = 1
  for (const raw of diff.lines.slice(0, 400)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    const fileHdr = /^(\*\*\* (?:Update|Add|Delete) File:\s*|\*\*\* Move to:\s*)(.+)$/.exec(raw)
    if (fileHdr) {
      parsedLines.push({ kind: "file", text: raw, fileTarget: fileHdr[2].trim(), oldNo: 0, newNo: 0 })
    } else if (hunk) {
      o = Number(hunk[1])
      n = Number(hunk[2])
      parsedLines.push({ kind: "hunk", text: raw, oldNo: 0, newNo: 0 })
    } else if (raw.startsWith("@@")) {
      parsedLines.push({ kind: "hunk", text: raw, oldNo: 0, newNo: 0 })
    } else if (raw.startsWith("+") && !raw.startsWith("+++")) {
      parsedLines.push({ kind: "add", text: raw.slice(1), oldNo: 0, newNo: n++ })
    } else if (raw.startsWith("-") && !raw.startsWith("---")) {
      parsedLines.push({ kind: "del", text: raw.slice(1), oldNo: o++, newNo: 0 })
    } else {
      parsedLines.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw, oldNo: o++, newNo: n++ })
    }
  }

  const isLong = parsedLines.length > DIFF_PREVIEW_LINES + 10
  const visibleLines = isLong && !showAll ? parsedLines.slice(0, DIFF_PREVIEW_LINES) : parsedLines

  const fillOf = (k: DiffLine["kind"]): Color | undefined => {
    if (k === "add") return tint("status-success", 0.12)
    if (k === "del") return tint("status-danger", 0.12)
    if (k === "hunk" || k === "file") return tint("status-info", 0.08)
    return undefined
  }
  const inkOf = (k: DiffLine["kind"]): Color => {
    if (k === "add") return "status-success"
    if (k === "del") return "status-danger"
    if (k === "hunk" || k === "file") return "status-info"
    return "text-base"
  }

  const maxNo = Math.max(1, ...visibleLines.map((l) => Math.max(l.oldNo, l.newNo)))
  const numW = Math.max(26, String(maxNo).length * 7.2 + 6)

  const lineNo = (num: number): UiNode =>
    ui.text(num ? String(num) : "", MONO_LINE, {
      color: "text-weaker",
      w: numW,
      textAlign: "end",
      tabular: true,
      noWrap: true,
    })

  const renderLineText = (l: DiffLine): UiNode => {
    if (l.kind === "file" && l.fileTarget) {
      return clickablePanePath(host, l.fileTarget, l.text) ?? ui.text(l.text, PANE_PATH_TEXT)
    }
    return ui.text(l.text || " ", MONO_LINE, {
      color: l.kind === "ctx" ? "text-base" : inkOf(l.kind),
      grow: 1,
      shrink: true,
      selectable: true,
      wrap,
      noWrap: !wrap,
      weight: l.kind === "hunk" ? "medium" : undefined,
    })
  }

  let bodyNode: UiNode
  if (visibleLines.length === 0) {
    const t = unwrapJsonString(rec.textOutput || "").trim()
    const parsed = tryParseJson(t)
    const fallback = !t || (parsed !== undefined && parseAcpStatusEnvelope(parsed)) ? "Patch applied" : t
    bodyNode = emptyRow(fallback)
  } else if (split) {
    const pairs: { left: DiffLine | null; right: DiffLine | null; full: DiffLine | null }[] = []
    let i = 0
    while (i < visibleLines.length) {
      const l = visibleLines[i]
      if (l.kind === "hunk" || l.kind === "file") {
        pairs.push({ left: null, right: null, full: l })
        i++
      } else if (l.kind === "ctx") {
        pairs.push({ left: l, right: l, full: null })
        i++
      } else {
        const dels: DiffLine[] = []
        const adds: DiffLine[] = []
        while (i < visibleLines.length && visibleLines[i].kind === "del") dels.push(visibleLines[i++])
        while (i < visibleLines.length && visibleLines[i].kind === "add") adds.push(visibleLines[i++])
        for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
          pairs.push({ left: dels[k] || null, right: adds[k] || null, full: null })
        }
      }
    }
    const side = (l: DiffLine | null, which: "old" | "new"): UiNode =>
      !l
        ? ui.box({ w: "full", h: "full", fill: "surface-1" })
        : ui.row({ w: "full", gap: 6, pr: 6, align: "start", fill: l.kind !== "ctx" ? fillOf(l.kind) : undefined }, [
            lineNo(which === "old" ? l.oldNo : l.newNo),
            renderLineText(l),
          ])
    bodyNode = ui.col(
      { w: "full", py: 4, ...scrollCap(host, 360), scrollX: !wrap },
      pairs.map((p, idx) =>
        p.full
          ? ui.row({ key: `ds-${idx}`, w: "full", px: 12, py: 2, fill: fillOf(p.full.kind) }, [renderLineText(p.full)])
          : ui.row({ key: `ds-${idx}`, w: "full", cols: 2, gap: 1, align: "stretch", fill: "border-weak" }, [
              ui.box({ w: "full", fill: "bg-base" }, [side(p.left, "old")]),
              ui.box({ w: "full", fill: "bg-base" }, [side(p.right, "new")]),
            ]),
      ),
    )
  } else {
    bodyNode = ui.col(
      { w: "full", py: 4, ...scrollCap(host, 360), scrollX: !wrap },
      visibleLines.map((l, idx) =>
        l.kind === "hunk" || l.kind === "file"
          ? ui.row({ key: `du-${idx}`, w: "full", px: 12, py: 2, fill: fillOf(l.kind) }, [renderLineText(l)])
          : ui.row({ key: `du-${idx}`, w: "full", gap: 6, pr: 12, align: "start", fill: fillOf(l.kind) }, [
              ui.box({
                w: 3,
                h: "full",
                fill: l.kind === "add" ? "status-success" : l.kind === "del" ? "status-danger" : undefined,
              }),
              lineNo(l.oldNo),
              lineNo(l.newNo),
              ui.text(l.kind === "add" ? "+" : l.kind === "del" ? "−" : " ", MONO_LINE, { color: inkOf(l.kind), w: 10 }),
              renderLineText(l),
            ]),
      ),
    )
  }

  return ui.col(FULL_COL, [
    paneBar(
      [
        diff.filePath
          ? clickablePanePath(host, diff.filePath, homePrefix(diff.filePath))
          : ui.text("patch", PANE_PATH_TEXT),
      ],
      [
        diff.additions > 0 && !host.fullHeight
          ? ui.text(`+${diff.additions}`, { size: 11.5, mono: true, weight: "medium", color: "status-success", tabular: true })
          : null,
        diff.deletions > 0 && !host.fullHeight
          ? ui.text(`−${diff.deletions}`, { size: 11.5, mono: true, weight: "medium", color: "status-danger", tabular: true })
          : null,
        diff.lines.length > 0
          ? paneAction(host, "Split", () => host.setMode(`${stateKey}:diff`, split ? "unified" : "split"), split)
          : null,
        diff.lines.length > 0
          ? paneAction(host, "Wrap", () => host.setMode(`${stateKey}:wrap`, wrap ? "0" : "1"), wrap)
          : null,
        diff.lines.length > 0 ? paneAction(host, "Copy", () => host.copy(diff.lines.join("\n"))) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    bodyNode,
    isLong ? showMoreBar(host, `${stateKey}:diffAll`, showAll, parsedLines.length, "lines") : null,
  ])
}

function renderFilePreviewView(
  host: RenderHost,
  rec: ToolRecord,
  stateKey: string,
  filePath: string,
  text: string,
  startLine: number,
  isBinaryPlaceholder: boolean,
  isPartial: boolean,
): UiNode {
  const info = classifyFilePath(filePath)
  const hasRich =
    info.previewKind === "markdown" ||
    info.previewKind === "csv" ||
    info.previewKind === "json" ||
    info.previewKind === "svg"
  const mode = host.getMode(`${stateKey}:fileMode`, "preview")

  // Formats the file panel previews (3D, PDF, audio, office…) get that same preview here.
  // Images go through it too: the proxy decodes every format, and SVG shows as a picture (Source shows the XML).
  const svgSource = info.previewKind === "svg" && mode === "source"
  const rich = filePath && !svgSource ? (host.filePreview?.(filePath) ?? null) : null

  const inlineImage = rec.files.find((f) => f.mime?.startsWith("image/") || f.uri.startsWith("data:image/"))
  let imageSrc = inlineImage?.uri
  if (!imageSrc && info.previewKind === "image" && filePath.startsWith("/")) {
    const idx = filePath.lastIndexOf("/")
    if (idx > 0) {
      const dir = filePath.slice(0, idx)
      const base = filePath.slice(idx + 1)
      imageSrc = `/api/fs/read/${host.Server.EncodeUri(base)}?location%5Bdirectory%5D=${host.Server.EncodeUri(dir)}`
    }
  }

  let effectiveText = text
  let loading = false
  if (
    !rich &&
    !imageSrc &&
    filePath.startsWith("/") &&
    (isBinaryPlaceholder || !text || (hasRich && isPartial)) &&
    info.previewKind !== "video" &&
    info.previewKind !== "audio" &&
    info.previewKind !== "pdf"
  ) {
    const fetched = host.store.readFileText(host.Server, filePath, rec.messageId)
    if (fetched) {
      if (fetched.status === "loading") loading = true
      else if (fetched.status === "ready" && fetched.text) effectiveText = fetched.text
    }
  }

  let prettyJson: { formatted: string; summary: string } | undefined
  if (info.previewKind === "json" && effectiveText) {
    const parsed = tryParseJson(effectiveText)
    if (parsed !== undefined) {
      const summary = Array.isArray(parsed)
        ? `${parsed.length} items`
        : parsed && typeof parsed === "object"
          ? `${Object.keys(parsed as Record<string, unknown>).length} keys`
          : typeof parsed
      prettyJson = { formatted: JSON.stringify(parsed, null, 2), summary }
    }
  }

  let body: UiNode
  if (rich) {
    body = ui.box({ w: "full", h: 340, clip: true }, [rich])
  } else if (imageSrc) {
    const ref = host.loadImage(imageSrc)
    if (ref.id && ref.state?.status === "loaded") {
      body = ui.box({ w: "full", pad: 12, center: true }, [
        ui.image({
          image: ref.id,
          w: "full",
          maxH: 320,
          fit: "contain",
          radius: 6,
          preview: true,
          label: filePath || "Image preview",
        }),
      ])
    } else if (ref.state?.status === "failed") {
      body = emptyRow("Could not load image preview")
    } else {
      body = ui.row({ w: "full", px: 14, py: 10, gap: 8, align: "center" }, [
        ui.loader({ size: 12 }),
        ui.text("Loading image preview…", EMPTY_TEXT),
      ])
    }
  } else if (loading) {
    body = ui.row({ w: "full", px: 14, py: 10, gap: 8, align: "center" }, [
      ui.loader({ size: 12 }),
      ui.text("Loading file preview…", EMPTY_TEXT),
    ])
  } else if (!effectiveText) {
    body = emptyRow(
      info.previewKind === "pdf" || info.previewKind === "video" || info.previewKind === "audio"
        ? `${info.badge} file — click the path above to open in side panel`
        : "Binary or empty file",
    )
  } else if (mode === "preview" && info.previewKind === "markdown") {
    body = ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 360) }, [
      ui.markdown({ source: effectiveText.slice(0, 32000), size: 12.5, lineHeight: 19, w: "full" }),
    ])
  } else if (mode === "preview" && info.previewKind === "csv") {
    const parsed = parseDelimited(effectiveText, info.ext === "tsv" ? "\t" : ",")
    if (parsed.headers.length > 0) {
      const nCols = parsed.headers.length
      const previewRows = parsed.rows.slice(0, 60)
      const weights = parsed.headers.map((h, ci) => {
        let w = (h || `Col ${ci + 1}`).length + 2
        for (const r of previewRows) w = Math.max(w, (r[ci] ?? "").length)
        return Math.min(48, Math.max(8, w))
      })
      const totalW = weights.reduce((s, w) => s + w, 0) || 1
      // Not in the phone drawer, where a side-scrolling table has no height and no touch scroll
      const wide = nCols > 6 && !host.fullHeight
      const colWidths: UiSize[] = weights.map((w): UiSize =>
        wide ? Math.min(280, Math.max(96, w * 7)) : nCols === 1 ? "full" : `${Math.max(8, Math.round((w / totalW) * 1000) / 10)}%`,
      )
      const headRow = ui.row(
        { w: wide ? undefined : "full", fill: "surface-2", align: "stretch", gap: 0 },
        parsed.headers.map((h, ci) =>
          ui.box({ key: `ch-${ci}`, w: colWidths[ci], minW: wide ? undefined : 0, px: 10, py: 6 }, [
            ui.text(h || `Col ${ci + 1}`, { size: 11, weight: "semibold", color: "text-weak", wrap: true, w: "full" }),
          ]),
        ),
      )
      const dataRows: Child[] = previewRows.map((r, ri) =>
        ui.col({ key: `cr-${ri}`, w: wide ? undefined : "full", gap: 0 }, [
          ui.box(HAIRLINE),
          ui.row(
            { w: wide ? undefined : "full", align: "start", gap: 0, fill: ri % 2 === 1 ? "surface-2" : undefined },
            parsed.headers.map((_, ci) =>
              ui.box({ key: `cc-${ci}`, w: colWidths[ci], minW: wide ? undefined : 0, px: 10, py: 6 }, [
                ui.text(r[ci] ?? "", { size: 12, color: "text-base", wrap: true, selectable: true, w: "full" }),
              ]),
            ),
          ),
        ]),
      )
      body = ui.box({ w: "full", pad: 8 }, [
        ui.col(
          { w: "full", radius: 7, border: "border-weak", clip: true, gap: 0, ...scrollCap(host, 360), scrollX: wide },
          [headRow, ...dataRows],
        ),
      ])
    } else {
      body = ui.code({ content: effectiveText.slice(0, 24000), language: "text", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 16) })
    }
  } else if (mode === "preview" && info.previewKind === "json" && prettyJson) {
    body = ui.code({ content: prettyJson.formatted.slice(0, 24000), language: "json", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 16) })
  } else if (info.previewKind === "log" && hasAnsiCodes(effectiveText)) {
    body = ansiView(host, stateKey, effectiveText, false)
  } else {
    const clipped = effectiveText.replace(/\r\n/g, "\n").split("\n").slice(0, 3000).join("\n")
    body = ui.code({ content: clipped, language: info.language || "text", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 16) })
  }

  return ui.col(FULL_COL, [
    paneBar(
      [
        filePath
          ? clickablePanePath(host, filePath, homePrefix(filePath), startLine > 1 ? startLine : undefined)
          : ui.text("file", PANE_PATH_TEXT),
      ],
      [
        prettyJson ? ui.text(prettyJson.summary, PANE_META_TEXT) : null,
        hasRich
          ? paneAction(host, "Preview", () => host.setMode(`${stateKey}:fileMode`, "preview"), mode === "preview")
          : null,
        hasRich
          ? paneAction(host, "Source", () => host.setMode(`${stateKey}:fileMode`, "source"), mode === "source")
          : null,
        effectiveText && !(hasRich && mode === "preview" && info.previewKind !== "json") ? wrapAction(host, stateKey) : null,
        effectiveText ? paneAction(host, "Copy", () => host.copy(effectiveText)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    body,
  ])
}

function renderSearchView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const listsFiles = !/(?:^|_)(?:ls|list_dir|list)$/.test(normalizedToolName(rec.name))
  const parsed = parseSearchToolOutput(rec)
  const n = parsed.totalCount ?? parsed.entries.length
  const countLabel = `${n} ${n === 1 ? "result" : "results"}`

  const rows: Child[] = parsed.entries.slice(0, 120).map((entry, idx) => {
    if (entry.filePath && entry.line !== undefined) {
      const { base, dir } = shortenPath(entry.filePath)
      return ui.row({ key: `sr-${idx}`, w: "full", px: 12, py: 4, gap: 8, align: "center" }, [
        clickablePanePath(host, entry.filePath, `${dir ? `${dir}/` : ""}${base}:${entry.line}`, entry.line),
        entry.snippet
          ? ui.text(entry.snippet, { size: 11.5, mono: true, color: "text-weaker", truncate: true, shrink: true })
          : null,
      ])
    }
    if (entry.filePath && entry.snippet) {
      const { base, dir } = shortenPath(entry.filePath)
      return ui.row({ key: `sr-${idx}`, w: "full", px: 12, py: 4, gap: 8, align: "center" }, [
        clickablePanePath(host, entry.filePath, `${dir ? `${dir}/` : ""}${base}`),
        ui.text(entry.snippet, { size: 11.5, mono: true, color: "text-weaker", truncate: true, shrink: true }),
      ])
    }
    const display = entry.text ?? entry.filePath ?? ""
    return ui.row({ key: `sr-${idx}`, w: "full", px: 12, py: 4, align: "center" }, [
      listsFiles && entry.filePath
        ? clickablePanePath(host, entry.filePath, homePrefix(display))
        : ui.text(homePrefix(display), PANE_PATH_TEXT),
    ])
  })

  if (parsed.note) {
    rows.push(ui.box(HAIRLINE))
    rows.push(
      ui.box({ w: "full", px: 14, py: 5 }, [
        ui.text(parsed.note, { size: 11, color: "text-weaker", wrap: true }),
      ]),
    )
  }

  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(countLabel, PANE_META_TEXT)],
      [
        rec.textOutput ? paneAction(host, "Copy", () => host.copy(unwrapJsonString(rec.textOutput))) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    rows.length > 0
      ? ui.col({ w: "full", py: 3, ...scrollCap(host, 300) }, rows)
      : emptyRow(parsed.statusMessage || "No matches"),
  ])
}

function renderStepsView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const raw = Array.isArray(rec.input.steps)
    ? rec.input.steps
    : Array.isArray(rec.input.todos)
      ? rec.input.todos
      : Array.isArray(rec.input.plan)
        ? rec.input.plan
        : []

  const items = raw.map((it) => {
    const o = (it ?? {}) as Record<string, unknown>
    const st = String(o.status ?? "pending").toLowerCase()
    return {
      title: String(o.title ?? o.step ?? o.content ?? o.label ?? ""),
      status: st === "completed" ? "done" : st === "in_progress" ? "active" : st,
    }
  })

  return ui.col(FULL_COL, [
    paneBar([ui.text("Checklist", PANE_META_TEXT)], [paneAction(host, "Raw", () => host.toggleRaw(stateKey))]),
    items.length > 0
      ? ui.col(
          { w: "full", px: 14, py: 8, gap: 6 },
          items.map((item, idx) => {
            const mark =
              item.status === "done"
                ? "✓"
                : item.status === "active"
                  ? "●"
                  : item.status === "error" || item.status === "failed"
                    ? "✕"
                    : "○"
            const col: Color =
              item.status === "done"
                ? "status-success"
                : item.status === "active"
                  ? "accent"
                  : item.status === "error" || item.status === "failed"
                    ? "status-danger"
                    : "text-weaker"
            return ui.row({ key: `st-${idx}`, w: "full", gap: 8, align: "start" }, [
              ui.text(mark, { size: 12, weight: "semibold", color: col, w: 14 }),
              ui.text(item.title, {
                size: 12,
                color: item.status === "pending" ? "text-weak" : "text-base",
                weight: item.status === "active" ? "medium" : undefined,
                grow: 1,
                shrink: true,
                wrap: true,
              }),
            ])
          }),
        )
      : emptyRow("No steps listed"),
  ])
}

function renderWebView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const parsed = parseWebToolOutput(rec)
  const url = strVal(rec.input, "url", "Url")
  const query = strVal(rec.input, "query", "Query", "q")
  const domain = strVal(rec.input, "domain", "Domain", "site")

  const copyPayload =
    parsed.kind === "results"
      ? (parsed.summary ? `${parsed.summary}\n\n` : "") + parsed.items.map((it) => `- ${it.title} (${it.url})`).join("\n")
      : parsed.kind === "markdown"
        ? parsed.text
        : parsed.kind === "json"
          ? parsed.formatted
          : parsed.kind === "status"
            ? parsed.query
            : rec.textOutput

  const meta =
    parsed.kind === "results"
      ? `${parsed.items.length} ${parsed.items.length === 1 ? "source" : "sources"}`
      : parsed.kind === "json"
        ? parsed.summary
        : parsed.kind === "status"
          ? parsed.status === "completed" ? "Completed" : parsed.status
          : undefined

  let body: UiNode
  if (parsed.kind === "empty") {
    body = emptyRow(
      rec.metadata.fromExecute
        ? "This request ran inside a Code Mode script. OpenCode keeps only the script's result, not each response."
        : rec.status === "completed" || rec.status === "error"
          ? "No output"
          : "Searching…",
    )
  } else if (parsed.kind === "status") {
    body = ui.col({ w: "full", px: 14, py: 9, gap: 4 }, [
      ui.text(parsed.query || "Web search", { size: 12, weight: "medium", color: "text-base", wrap: true }),
      ui.row({ w: "full", gap: 6, align: "center", wrap: true }, [
        parsed.domain || domain ? ui.text(parsed.domain || domain, PANE_META_TEXT) : null,
        ui.text(
          parsed.status === "error"
            ? "Search did not complete."
            : "Search completed — results were returned directly to the model.",
          { size: 11.5, color: "text-weak", wrap: true },
        ),
      ]),
    ])
  } else if (parsed.kind === "results") {
    const kids: Child[] = []
    if (parsed.summary) {
      kids.push(
        ui.box({ w: "full", px: 14, py: 9 }, [
          renderRichBody(parsed.summary.slice(0, 8000), 12, 18),
        ]),
      )
      kids.push(ui.box(HAIRLINE))
    }
    for (let i = 0; i < Math.min(parsed.items.length, 40); i++) {
      const item = parsed.items[i]
      if (i > 0) kids.push(ui.box(HAIRLINE))
      const subMeta = [item.host, item.meta].filter(Boolean).join(" · ")
      kids.push(
        ui.col({ key: `wr-${i}`, w: "full", px: 14, py: 7, gap: 3 }, [
          ui.row({ w: "full", gap: 8, align: "center" }, [
            isSafeUrl(item.url)
              ? ui.row(
                  {
                    grow: 1,
                    shrink: true,
                    cursor: "pointer",
                    role: "link",
                    label: item.title,
                    help: item.url,
                    hover: "surface-hover",
                    radius: 3,
                    onPress: host.view.Handler(() => host.openExternal(item.url)),
                  },
                  [ui.text(item.title, { size: 12, weight: "medium", color: "text-interactive", truncate: true, shrink: true })],
                )
              : ui.text(item.title, { size: 12, weight: "medium", color: "text-base", grow: 1, shrink: true, truncate: true }),
            subMeta ? ui.text(subMeta, PANE_META_TEXT) : null,
          ]),
          item.snippet ? ui.text(item.snippet, { size: 11.5, color: "text-weak", wrap: true }) : null,
        ]),
      )
    }
    body = ui.col({ w: "full", ...scrollCap(host, 340) }, kids)
  } else if (parsed.kind === "json") {
    body = ui.code({ content: parsed.formatted.slice(0, 20000), language: "json", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 16) })
  } else {
    body = ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 340) }, [
      renderRichBody(parsed.text.slice(0, 12000), 12, 18),
    ])
  }

  return ui.col(FULL_COL, [
    paneBar(
      [
        url && isSafeUrl(url)
          ? ui.row(
              {
                cursor: "pointer",
                role: "link",
                label: url,
                help: url,
                shrink: true,
                onPress: host.view.Handler(() => host.openExternal(url)),
              },
              [ui.text(url, { size: 11.5, mono: true, color: "text-interactive", truncate: true, shrink: true })],
            )
          : ui.text(
              query || (parsed.kind === "status" ? parsed.query : "") || "Web",
              PANE_PATH_TEXT,
            ),
      ],
      [
        meta ? ui.text(meta, PANE_META_TEXT) : null,
        copyPayload ? paneAction(host, "Copy", () => host.copy(copyPayload)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    body,
  ])
}

function renderCodeView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const code = strVal(codeRunInput(rec) ?? rec.input, "code", "script", "Script")
  const calls = scriptCalls(rec)
  const callTotal = calls.reduce((sum, c) => sum + c.count, 0)
  const n = normalizedToolName(rec.name)
  const lang = ["code_interpreter", "code_interpreter_call", "code_execution", "run_workflow", "acp_run_workflow"].includes(n)
    ? "python"
    : "js"

  const raw = unwrapJsonString(rec.textOutput || "")
  const trimmed = raw.trim()
  let outKind: "empty" | "json" | "ansi" = "empty"
  let outText = ""
  if (trimmed) {
    if (rec.status !== "running") {
      const parsed = tryParseJson(trimmed)
      if (parsed !== undefined) {
        if (!parseAcpStatusEnvelope(parsed)) {
          outKind = "json"
          outText = JSON.stringify(parsed, null, 2)
        }
      } else {
        outKind = "ansi"
        outText = raw
      }
    } else {
      outKind = "ansi"
      outText = raw
    }
  }

  return ui.col(FULL_COL, [
    paneBar(
      [
        ui.text(
          callTotal ? `Execute · ${callTotal} ${callTotal === 1 ? "call" : "calls"}` : "Execute",
          PANE_META_TEXT,
        ),
      ],
      [
        outText || code ? paneAction(host, "Copy", () => host.copy(outText || code)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    code
      ? ui.code({ content: code, language: lang, lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 10) })
      : null,
    outKind === "json"
      ? ui.col(FULL_COL, [
          ui.box(HAIRLINE),
          ui.code({ content: outText.slice(0, 16000), language: "json", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 11) }),
        ])
      : outKind === "ansi"
        ? ui.col(FULL_COL, [
            ui.box(HAIRLINE),
            ansiView(host, stateKey, outText, rec.status === "running"),
          ])
        : !code
          ? emptyRow("No output")
          : null,
  ])
}

function renderSkillView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const skillName = strVal(rec.input, "id", "name", "skill") || strVal(rec.metadata, "name") || "skill"
  let body = unwrapJsonString(rec.textOutput || "").trim()
  const tag = /^<skill_content\b[^>]*>\n?([\s\S]*?)(?:\n?<\/skill_content>)?\s*$/i.exec(body)
  if (tag) body = tag[1].trim()

  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(skillName, PANE_META_TEXT)],
      [
        body ? paneAction(host, "Copy", () => host.copy(body)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    body
      ? ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 320) }, [
          renderRichBody(body.slice(0, 12000), 12, 18),
        ])
      : emptyRow("Skill loaded"),
  ])
}

function renderQuestionView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const raw = Array.isArray(rec.input.questions) ? rec.input.questions : []
  const questions = raw
    .filter((q): q is Record<string, unknown> => Boolean(q && typeof q === "object"))
    .map((q) => {
      const opts = Array.isArray(q.options)
        ? q.options
            .map((o) =>
              typeof o === "string"
                ? o
                : o && typeof o === "object"
                  ? strVal(o as Record<string, unknown>, "label", "title", "value")
                  : "",
            )
            .filter(Boolean)
        : []
      return {
        header: strVal(q, "header"),
        prompt: strVal(q, "question", "prompt", "text"),
        options: opts,
      }
    })

  const rawAns = unwrapJsonString(rec.textOutput || "").trim()
  const parsedAns = tryParseJson(rawAns)
  const answer =
    parsedAns !== undefined && parseAcpStatusEnvelope(parsedAns)
      ? ""
      : rawAns
          .replace(/^User has answered your questions:\s*/i, "")
          .replace(/\.\s*You can now continue[\s\S]*$/i, "")
          .trim()

  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(questions.length === 1 ? "1 question" : `${questions.length || 1} questions`, PANE_META_TEXT)],
      [paneAction(host, "Raw", () => host.toggleRaw(stateKey))],
    ),
    ui.col({ w: "full", px: 14, py: 9, gap: 8 }, [
      ...questions.map((q, idx) =>
        ui.col({ key: `qa-${idx}`, w: "full", gap: 5 }, [
          ui.text(q.prompt || q.header, { size: 12, weight: "medium", color: "text-base", wrap: true }),
          q.options.length > 0
            ? ui.row(
                { w: "full", gap: 5, wrap: true },
                q.options.map((opt, oi) => ui.badge({ key: `opt-${oi}`, text: opt, variant: "neutral" })),
              )
            : null,
        ]),
      ),
      answer
        ? ui.row({ w: "full", px: 9, py: 6, gap: 8, radius: 5, fill: "surface-1", align: "start" }, [
            ui.text("Answer", { size: 11, weight: "semibold", color: "accent" }),
            ui.text(answer, { size: 12, color: "text-base", grow: 1, shrink: true, wrap: true }),
          ])
        : null,
    ]),
  ])
}

function renderSubagentView(host: RenderHost, rec: ToolRecord, stateKey: string): UiNode {
  const role = strVal(rec.input, "agent", "TypeName", "Role", "subagent_type") || "subagent"
  const prompt = strVal(rec.input, "prompt", "Prompt")
  const raw = unwrapJsonString(rec.textOutput || "").trim()
  const parsed = tryParseJson(raw)
  const env = parsed !== undefined ? parseAcpStatusEnvelope(parsed) : undefined
  const output = env ? env.title || "" : raw

  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(role, PANE_META_TEXT)],
      [
        output || prompt ? paneAction(host, "Copy", () => host.copy(output || prompt)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    prompt
      ? ui.col(FULL_COL, [
          ui.box({ w: "full", px: 14, py: 7 }, [
            ui.text(prompt.length > 320 ? `${prompt.slice(0, 319)}…` : prompt, {
              size: 11.5,
              color: "text-weak",
              wrap: true,
            }),
          ]),
          ui.box(HAIRLINE),
        ])
      : null,
    output
      ? ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 320) }, [
          renderRichBody(output.slice(0, 12000), 12, 18),
        ])
      : emptyRow("Running in background"),
  ])
}

function formatInputValue(v: unknown): string {
  if (typeof v === "string") return v.length > 260 ? `${v.slice(0, 259)}…` : v
  if (typeof v === "number" || typeof v === "boolean") return String(v)
  if (v === null || v === undefined) return "—"
  if (Array.isArray(v)) {
    if (v.length === 0) return "[]"
    if (v.every((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")) {
      const joined = v.map(String).join(", ")
      return joined.length > 240 ? `${joined.slice(0, 239)}…` : joined
    }
    return `${v.length} ${v.length === 1 ? "item" : "items"}`
  }
  if (typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>)
    if (entries.length === 0) return "{}"
    if (
      entries.length <= 4 &&
      entries.every(([, val]) => typeof val === "string" || typeof val === "number" || typeof val === "boolean")
    ) {
      return entries.map(([k, val]) => `${k}: ${String(val)}`).join(" · ").slice(0, 240)
    }
    return `${entries.length} fields`
  }
  return String(v)
}

function isFlatPrimitiveObject(v: unknown): v is Record<string, string | number | boolean | null> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false
  const entries = Object.entries(v as Record<string, unknown>)
  if (entries.length === 0 || entries.length > 12) return false
  return entries.every(
    ([, val]) => val === null || typeof val === "string" || typeof val === "number" || typeof val === "boolean",
  )
}

function renderKvList(pairs: readonly [string, unknown][]): UiNode {
  return ui.col(
    { w: "full", px: 14, py: 7, gap: 4 },
    pairs.map(([k, v], idx) =>
      ui.row({ key: `kv-${idx}`, w: "full", gap: 10, align: "start" }, [
        ui.text(k, { size: 11, mono: true, color: "text-weaker", w: "28%", truncate: true, shrink: true }),
        ui.text(formatInputValue(v), { size: 11.5, mono: true, color: "text-base", grow: 1, shrink: true, wrap: true, selectable: true }),
      ]),
    ),
  )
}

function renderGenericView(
  host: RenderHost,
  rec: ToolRecord,
  stateKey: string,
  labelOverride?: string,
  argsOverride?: Record<string, unknown>,
): UiNode {
  const entries = Object.entries(argsOverride ?? rec.input)
  const raw = unwrapJsonString(rec.textOutput || "")
  const t = raw.trim()

  let outKind: "empty" | "status" | "kv" | "json" | "ansi" | "markdown" | "text" = "empty"
  let outText = ""
  let kvPairs: [string, unknown][] = []

  if (t) {
    const parsed = tryParseJson(t)
    if (parsed !== undefined) {
      const env = parseAcpStatusEnvelope(parsed)
      if (env) {
        if (!env.empty) {
          outKind = "status"
          outText = env.status === "completed" ? "Completed" : env.status || env.title || "Completed"
        }
      } else if (isFlatPrimitiveObject(parsed)) {
        outKind = "kv"
        outText = JSON.stringify(parsed, null, 2)
        kvPairs = Object.entries(parsed)
      } else {
        outKind = "json"
        outText = JSON.stringify(parsed, null, 2)
      }
    } else if (hasAnsiCodes(t)) {
      outKind = "ansi"
      outText = raw
    } else if (/^(?:#{1,4}\s+|[-*]\s+|\*\*)/m.test(t) && t.includes("\n")) {
      outKind = "markdown"
      outText = raw
    } else {
      outKind = "text"
      outText = raw
    }
  }

  let outNode: UiNode | null = null
  if (outKind === "status") {
    outNode = emptyRow(outText)
  } else if (outKind === "empty" && rec.metadata.fromExecute) {
    outNode = emptyRow("This call ran inside a Code Mode script. OpenCode keeps only the script's result, not each call's.")
  } else if (outKind === "kv") {
    outNode = renderKvList(kvPairs)
  } else if (outKind === "json") {
    outNode = ui.code({ content: outText.slice(0, 16000), language: "json", lineNumbers: true, w: "full", wrap: wraps(host, stateKey), maxLines: lineCap(host, 14) })
  } else if (outKind === "ansi") {
    outNode = ansiView(host, stateKey, outText, false)
  } else if (outKind === "markdown") {
    outNode = ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 300) }, [
      renderRichBody(outText.slice(0, 12000), 12, 18),
    ])
  } else if (outKind === "text") {
    outNode = ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 300) }, [
      ui.text(outText.slice(0, 8000), MONO_LINE, { color: "text-base", selectable: true, wrap: true }),
    ])
  }

  return ui.col(FULL_COL, [
    paneBar(
      [ui.text(labelOverride ?? rec.name, PANE_META_TEXT)],
      [
        outText ? paneAction(host, "Copy", () => host.copy(outText)) : null,
        paneAction(host, "Raw", () => host.toggleRaw(stateKey)),
      ],
    ),
    entries.length > 0 ? renderKvList(entries) : null,
    entries.length > 0 && outNode ? ui.box(HAIRLINE) : null,
    outNode,
  ])
}

function renderToolBody(
  host: RenderHost,
  rec: ToolRecord,
  cat: ToolCategory,
  effStatus: "running" | "error" | "completed",
  stateKey: string,
): UiNode {
  const showRaw = host.isRaw(stateKey)
  let main: UiNode
  if (showRaw) {
    main = renderRawView(host, rec, stateKey)
  } else if (cat === "shell") {
    main = renderShellView(host, rec, stateKey)
  } else if (cat === "read") {
    const r = extractReadContent(rec)
    main = renderFilePreviewView(host, rec, stateKey, r.filePath, r.text, r.startLine, r.isBinaryPlaceholder, r.isPartial)
  } else if (cat === "write") {
    const fp = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const content = strVal(rec.input, "Content", "content")
    let txt = content
    if (!txt) {
      const out = unwrapJsonString(rec.textOutput || "").trim()
      const parsed = tryParseJson(out)
      txt = parsed !== undefined && parseAcpStatusEnvelope(parsed) ? "" : out
    }
    main = renderFilePreviewView(host, rec, stateKey, fp, txt, 1, false, false)
  } else if (cat === "edit") {
    main = renderEditDiffView(host, rec, stateKey)
  } else if (cat === "search") {
    main = renderSearchView(host, rec, stateKey)
  } else if (cat === "steps") {
    main = renderStepsView(host, rec, stateKey)
  } else if (cat === "web") {
    main = renderWebView(host, rec, stateKey)
  } else if (cat === "code") {
    main = renderCodeView(host, rec, stateKey)
  } else if (cat === "mcp") {
    const call = mcpCallOf(rec)
    main = renderGenericView(
      host,
      rec,
      stateKey,
      call ? [call.server, call.tool].filter(Boolean).join(" · ") : undefined,
      call?.args,
    )
  } else {
    const n = normalizedToolName(rec.name)
    if (n === "skill") main = renderSkillView(host, rec, stateKey)
    else if (n === "question" || n === "ask_question" || n === "acp_ask_question" || n === "askuserquestion") {
      main = renderQuestionView(host, rec, stateKey)
    } else if (n === "subagent" || n === "task" || n === "agent" || n === "invoke_subagent" || n === "acp_invoke_subagent") {
      main = renderSubagentView(host, rec, stateKey)
    } else {
      main = renderGenericView(host, rec, stateKey)
    }
  }

  const attachments =
    cat !== "read" && cat !== "write" && rec.files.length > 0
      ? ui.col(
          { w: "full", px: 14, py: 6, gap: 4 },
          rec.files.map((f, idx) => {
            const lbl = f.name || f.mime || "Attachment"
            return ui.row({ key: `att-${idx}`, w: "full", gap: 6, align: "center" }, [
              ui.icon("file-document", { size: 12, color: "icon-weaker" }),
              isSafeUrl(f.uri) && isWebUrl(f.uri)
                ? ui.row(
                    {
                      cursor: "pointer",
                      role: "link",
                      label: lbl,
                      onPress: host.view.Handler(() => host.openExternal(f.uri)),
                    },
                    [ui.text(lbl, { size: 11.5, color: "text-interactive" })],
                  )
                : ui.text(lbl, { size: 11.5, color: "text-base" }),
            ])
          }),
        )
      : null

  const inner = ui.col(FULL_COL, [
    rec.errorMessage
      ? ui.col(FULL_COL, [
          ui.row({ w: "full", px: 14, py: 7, gap: 6, fill: tint("status-danger", 0.12), align: "start" }, [
            ui.icon("circle-exclamation", { size: 13, color: "status-danger", mt: 1 }),
            ui.text(rec.errorMessage, { size: 12, color: "status-danger", grow: 1, shrink: true, wrap: true, selectable: true }),
          ]),
          ui.box(HAIRLINE),
        ])
      : null,
    main,
    attachments,
  ])

  return recessedBody(effStatus, inner)
}

// ── Flush Accordion Row Renderers (Zero Outer Border — Parent Owns Single Surface) ──

export function renderToolRow(
  host: RenderHost,
  rec: ToolRecord,
  scopeKey: string,
  insideGroup: boolean,
  nestedCall = false,
): UiNode {
  const s = classifyTool(rec)
  const isLive = rec.status === "running" || rec.status === "streaming"
  const isFailed = rec.status === "error" || (s.exitCode !== undefined && s.exitCode !== 0)
  const effStatus: "running" | "error" | "completed" = isLive ? "running" : isFailed ? "error" : "completed"

  const stateKey = `${scopeKey}:${rec.id}`
  const defaultOpen =
    !insideGroup &&
    !nestedCall &&
    ((isLive && (s.category === "shell" || s.category === "code")) ||
      effStatus === "error" ||
      (host.autoExpandShell && s.category === "shell") ||
      (host.autoExpandEdit && s.category === "edit"))
  // On phones the details open in a bottom sheet, as the old Web phone layout did.
  const openSheet = host.narrow && !nestedCall ? host.openSheet : undefined
  const expanded = openSheet ? false : host.isExpanded(stateKey, defaultOpen)

  const onToggle = host.view.Handler(() =>
    openSheet ? openSheet(rec, scopeKey) : host.toggleExpanded(stateKey, defaultOpen),
  )

  const trailingKids: Child[] = [
    ui.spacer(),
    s.additions !== undefined && s.additions > 0
      ? ui.text(`+${s.additions}`, COUNT_MONO, { color: "status-success" })
      : null,
    s.deletions !== undefined && s.deletions > 0
      ? ui.text(`−${s.deletions}`, COUNT_MONO, { color: "status-danger" })
      : null,
    s.cue
      ? ui.text(
          s.cue,
          CUE_MONO,
          s.cueTone && s.cueTone !== "muted"
            ? { color: cueTextColor(s.cueTone), weight: "medium" }
            : {},
        )
      : null,
    s.duration ? ui.text(s.duration, DUR_MONO) : null,
    ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weaker" }),
  ]

  const trailingText = Boolean(s.additions || s.deletions || s.cue || s.duration)

  const fileLine =
    s.category === "read"
      ? (() => {
          const r = extractReadContent(rec)
          return r.startLine > 1 ? r.startLine : undefined
        })()
      : undefined

  // When a row has a clickable file link, avoid nested `onPress` handlers (which conflict in Rune):
  // use sibling press targets: [icon + verb -> toggle], [file link -> openFile], [trailing -> toggle].
  const light = host.light === true && openSheet !== undefined
  const headerRow = s.file && !light
    ? ui.row(CARD_ROW_SPLIT_STYLE, [
        ui.row(
          {
            minH: 34,
            py: 6,
            gap: 8,
            align: "center",
            cursor: "pointer",
            role: "button",
            onPress: onToggle,
          },
          [
            isLive
              ? ui.loader({ size: 12 })
              : ui.icon(categoryIcon(s.category), { size: 14, color: statusInk(effStatus) }),
            ui.text(s.verb, VERB_TEXT),
          ],
        ),
        ui.row(
          {
            gap: 7,
            align: "center",
            shrink: true,
            px: 4,
            py: 3,
            radius: 4,
            hover: "surface-selected",
            press: "surface-press",
            cursor: "pointer",
            role: "link",
            help: `Open ${s.file} in side panel`,
            onPress: host.view.Handler(() => host.openFile(s.file!, fileLine)),
          },
          [
            ui.text(s.title, TITLE_TEXT),
            s.detail ? ui.text(s.detail, DETAIL_MONO) : null,
          ],
        ),
        ui.row(
          {
            grow: 1,
            minH: 34,
            py: 6,
            gap: 8,
            align: "center",
            cursor: "pointer",
            role: "button",
            label: trailingText ? undefined : `Toggle ${s.verb} ${s.title}`,
            onPress: onToggle,
          },
          trailingKids,
        ),
      ])
    : ui.row(
        CARD_ROW_STYLE,
        { onPress: onToggle },
        [
          isLive
            ? ui.loader({ size: 12 })
            : ui.icon(categoryIcon(s.category), { size: 14, color: statusInk(effStatus) }),
          ui.text(s.verb, VERB_TEXT),
          ui.row({ gap: 7, align: "center", shrink: true }, [
            s.title ? ui.text(s.title, TITLE_TEXT) : null,
            s.detail ? ui.text(s.detail, DETAIL_MONO) : null,
          ]),
          ...trailingKids,
        ],
      )

  const nestedCalls = s.category === "code" && !nestedCall && !light ? nestedScriptRecords(rec) : []

  const contentKids: Child[] = [headerRow]
  if (expanded) {
    contentKids.push(renderToolBody(host, rec, s.category, effStatus, stateKey))
  }
  if (nestedCalls.length > 0) {
    contentKids.push(ui.box(HAIRLINE))
    contentKids.push(
      ui.col(
        { w: "full", pl: 12, gap: 0 },
        nestedCalls.flatMap((child, ci): Child[] => [
          ci > 0 ? ui.box(HAIRLINE) : null,
          renderToolRow(host, child, `${scopeKey}:sub`, true, true),
        ]),
      ),
    )
  }

  return ui.col(FULL_COL, { key: stateKey }, contentKids)
}

/** The drawer's header: the call's kind and name, its result, and Close. The name opens a file. */
export function renderSheetHeader(host: RenderHost, rec: ToolRecord, close: UiHandler): UiNode {
  const s = classifyTool(rec)
  const live = rec.status === "running" || rec.status === "streaming"
  const failed = rec.status === "error" || (s.exitCode !== undefined && s.exitCode !== 0)
  const file = s.file
  const result = [s.cueTone === "error" ? "" : s.cue, s.duration].filter(Boolean).join(" · ")
  const name = ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
    ui.text(s.title || s.verb, { size: 15, weight: "semibold", color: file ? "text-interactive" : "text-strong", truncate: true }),
    ui.row({ w: "full", gap: 7, align: "center" }, [
      ui.text(s.verb, { size: 12, color: "text-weak", noWrap: true }),
      s.detail ? ui.text(s.detail, { size: 12, color: "text-weaker", truncate: true, shrink: true }) : null,
      s.additions ? ui.text(`+${s.additions}`, COUNT_MONO, { color: "status-success" }) : null,
      s.deletions ? ui.text(`−${s.deletions}`, COUNT_MONO, { color: "status-danger" }) : null,
      failed ? ui.text(s.cueTone === "error" && s.cue ? s.cue : "failed", { size: 12, weight: "medium", color: "status-danger", noWrap: true }) : null,
      result ? ui.text(result, { size: 12, color: "text-weaker", tabular: true, noWrap: true }) : null,
    ]),
  ])
  return ui.row({ w: "full", h: 56, pl: 16, pr: 6, pb: 8, gap: 12, align: "center" }, [
    live ? ui.loader({ size: 15 }) : ui.icon(categoryIcon(s.category), { size: 18, color: failed ? "status-danger" : "icon-base" }),
    file
      ? ui.row({
          grow: 1, shrink: true, minW: 0, minH: 44, align: "center", role: "link", cursor: "pointer", label: `Open ${file}`,
          press: "surface-press", radius: 8, onPress: host.view.Handler(() => host.openFile(file)),
        }, [name])
      : name,
    ui.iconButton({ icon: "close", label: "Close", variant: "ghost", onPress: close }),
  ])
}

/** One call's details without its row, for the drawer, whose header is the row. */
export function renderToolDetails(host: RenderHost, rec: ToolRecord, scopeKey: string): UiNode {
  const s = classifyTool(rec)
  const live = rec.status === "running" || rec.status === "streaming"
  const status = live ? "running" : rec.status === "error" || (s.exitCode !== undefined && s.exitCode !== 0) ? "error" : "completed"
  const inner = s.category === "code" ? nestedScriptRecords(rec) : []
  return ui.col(FULL_COL, [
    renderToolBody({ ...host, headerFile: s.file }, rec, s.category, status, `${scopeKey}:${rec.id}`),
    ...inner.flatMap((child): Child[] => [ui.box(HAIRLINE), renderToolRow(host, child, `${scopeKey}:sub`, true, true)]),
  ])
}

/** The changes `records` made to one file, one after the other. */
export function renderFileChanges(host: RenderHost, records: readonly ToolRecord[], file: string, scopeKey: string): UiNode {
  return ui.col({ w: "full", gap: 0, fill: "bg-base" }, records.flatMap((rec): Child[] => [
    ui.box(HAIRLINE),
    renderToolBody({ ...host, headerFile: file }, rec, classifyTool(rec).category, "completed", `${scopeKey}:${rec.id}`),
  ]))
}

export function renderThoughtRow(
  host: RenderHost,
  items: readonly ReasoningRecord[],
  scopeKey: string,
): UiNode {
  const text = items.map((r) => r.text).filter((t) => t.trim()).join("\n\n")
  const isLive = items.some((r) => r.status === "streaming")
  const preview = thoughtSummary(text)
  const duration = formatReasoningDuration(items)
  const stateKey = `${scopeKey}:thought:${items[0]?.id ?? "0"}`
  const expanded = text.length > 0 && host.isExpanded(stateKey, false)

  const kids: Child[] = [
    ui.row(
      {
        w: "full",
        minH: 34,
        px: 12,
        py: 6,
        gap: 8,
        align: "center",
        hover: text.length > 0 ? "surface-hover" : undefined,
        cursor: text.length > 0 ? "pointer" : "default",
        role: text.length > 0 ? "button" : undefined,
        onPress: text.length > 0 ? host.view.Handler(() => host.toggleExpanded(stateKey, false)) : undefined,
      },
      [
        isLive ? ui.loader({ size: 12 }) : ui.icon("brain", { size: 14, color: "icon-weaker" }),
        ui.text(isLive ? "Thinking" : "Thought", VERB_TEXT),
        preview ? ui.text(preview, { ...HEADER_TEXT, size: 12, color: "text-weaker", truncate: true, shrink: true }) : null,
        ui.spacer(),
        isLive ? ui.text("Streaming", CUE_MONO, { color: "accent", weight: "medium" }) : null,
        duration ? ui.text(duration, DUR_MONO) : null,
        text.length > 0 ? ui.icon(expanded ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weaker" }) : null,
      ],
    ),
  ]

  if (expanded) {
    kids.push(
      recessedBody(
        isLive ? "running" : "completed",
        ui.col(FULL_COL, [
          paneBar([ui.text("Reasoning", PANE_META_TEXT)], [paneAction(host, "Copy", () => host.copy(text))]),
          ui.box({ w: "full", px: 14, py: 10, ...scrollCap(host, 300) }, [
            renderRichBody(text.slice(0, 16000), 12, 18),
          ]),
        ]),
      ),
    )
  }

  return ui.col(FULL_COL, { key: stateKey }, kids)
}

/**
 * Renders all entries inside ONE single-surface unified card (radius 9, 1px hairline border,
 * zero gap/padding between accordions, 1px hairline dividers between consecutive rows) —
 * exact visual parity with Electron's `.octc-group-card` / `.octc-item-nested` system.
 */
export function renderUnifiedCard(
  host: RenderHost,
  entries: readonly GroupedEntry[],
  scopeKey: string,
): UiNode | null {
  if (entries.length === 0) return null

  const rows: Child[] = []
  for (let i = 0; i < entries.length; i++) {
    if (i > 0) rows.push(ui.box(HAIRLINE))
    const entry = entries[i]

    if (entry.kind === "reasoning") {
      rows.push(renderThoughtRow(host, entry.items, scopeKey))
      continue
    }

    if (entry.kind === "tool") {
      rows.push(renderToolRow(host, entry.item, scopeKey, false))
      continue
    }

    // Grouped Read / Search / Thought / All-steps collapsible section — flush inside the same single card.
    // Key strictly by the group's first member ID (never by members.length) so streaming new tools
    // appends smoothly into an already-opened accordion instead of collapsing it.
    const firstMember = entry.members[0]
    const firstId =
      firstMember?.kind === "tool"
        ? firstMember.item.id
        : firstMember?.kind === "reasoning"
          ? firstMember.items[0]?.id ?? String(i)
          : String(i)
    const gk = `${scopeKey}:grp:${JSON.stringify([firstMember?.kind, firstId])}`
    const firstMemberKey =
      firstMember?.kind === "tool"
        ? `${scopeKey}:${firstMember.item.id}`
        : firstMember?.kind === "reasoning"
          ? `${scopeKey}:thought:${firstMember.items[0]?.id ?? "0"}`
          : ""
    const isLive = entry.members.some((m) =>
      m.kind === "tool"
        ? m.item.status === "running" || m.item.status === "streaming"
        : m.items.some((r) => r.status === "streaming"),
    )
    // If the user opened the first item while it was standalone (1 -> 2+ transition), keep the new group open too.
    const defaultGroupOpen = firstMemberKey !== "" && host.isExpanded(firstMemberKey, false)
    const isOpen = host.isExpanded(gk, defaultGroupOpen)

    const summary = describeGroup(entry.members)

    const grpKids: Child[] = [
      ui.row(
        CARD_ROW_STYLE,
        {
          onPress: host.view.Handler(() => host.toggleExpanded(gk, defaultGroupOpen)),
        },
        [
          isLive
            ? ui.loader({ size: 12 })
            : ui.icon(summary.category ? categoryIcon(summary.category) : "brain", { size: 14, color: "icon-weaker" }),
          ui.text(summary.title, host.narrow ? GROUP_TITLE_NARROW : TITLE_TEXT),
          ui.spacer(),
          summary.additions > 0 ? ui.text(`+${summary.additions}`, COUNT_MONO, { color: "status-success" }) : null,
          summary.deletions > 0 ? ui.text(`−${summary.deletions}`, COUNT_MONO, { color: "status-danger" }) : null,
          summary.failed > 0
            ? ui.text(`${summary.failed} failed`, { ...HEADER_TEXT, size: 11.5, weight: "medium", color: "status-danger", noWrap: true })
            : null,
          host.narrow ? null : ui.text(`${entry.members.length} steps`, CUE_MONO),
          ui.icon(isOpen ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weaker" }),
        ],
      ),
    ]

    if (isOpen) {
      for (const m of entry.members) {
        grpKids.push(ui.box(HAIRLINE))
        if (m.kind === "reasoning") {
          grpKids.push(renderThoughtRow(host, m.items, scopeKey))
        } else {
          grpKids.push(renderToolRow(host, m.item, scopeKey, true))
        }
      }
    }

    rows.push(ui.col(FULL_COL, { key: gk }, grpKids))
  }

  return ui.frame(UNIFIED_CARD_FRAME, { key: `card:${scopeKey}` }, [ui.col(FULL_COL, rows)])
}
