// 1-to-1 OpenTUI port of `gui/render.ts` + `gui/summary.ts` for OpenCode TUI.
// Exact parity with OpenCode Desktop & Web tool cards:
// - Single unified rounded card with hairline dividers between consecutive rows/groups
// - Natural-language group summaries via `describeGroup` ("Edited render.ts · ran npm test")
//   and live step labels via `describeStep` ("Editing render.ts")
// - +additions / −deletions, failure counts, step counts, cue, duration, stable group keys
// - Full specialized body views (shell, edit diff, read/write with Preview/Source, search,
//   steps, web, code + nested child rows, skill, question, subagent, mcp/generic KV, raw JSON)
// - Clickable file:line links, MCP App inline Kitty snapshots (transparent cell bg) + Rex pop-out.

import {
  BoxRenderable,
  CodeRenderable,
  DiffRenderable,
  ImageRenderable,
  MarkdownRenderable,
  RenderableEvents,
  TextAttributes,
  TextRenderable,
  TextTableRenderable,
  type KeyEvent,
  type Renderable,
  type RGBA,
  type SyntaxStyle,
  type TextChunk,
  type TextTableCellContent,
  type TreeSitterClient,
} from "@opentui/core"
import type { Plugin } from "@opencode/plugin/tui"
import {
  classifyFilePath,
  classifyTool,
  codeRunInput,
  extractEditDiff,
  extractReadContent,
  extractShellOutput,
  filePathFromInput,
  formatReasoningDuration,
  homePrefix,
  isSafeUrl,
  isWebUrl,
  mcpCallOf,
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
} from "../gui/classify.ts"
import { foldText, toolsText, type FoldLine } from "../gui/fold-line.ts"
import type { GroupedEntry, GroupMember } from "../gui/store.ts"
import { describeGroup, describeStep } from "../gui/summary.ts"
import {
  ansiSpansToChunks,
  bold,
  buildValidUnifiedDiff,
  chunk,
  dim,
  italic,
  parseAnsiLines,
  resolveHighlightFiletype,
  resolveImageSource,
  resolvePalette,
  stripAnsi,
  styled,
  type TuiPalette,
} from "../../opencode-inline-ui/tui/theme.ts"
import {
  isMeshPreviewFile,
  isPreviewableFile,
  isProxyPreviewableFile,
  isRasterImageFile,
  isRexAvailable,
  TEXT_SOURCE_PREVIEW_EXTS,
} from "../../opencode-inline-ui/tui/files.ts"
import { clearChildren, highlight, makePanel, mix, round } from "../../opencode-inline-ui/tui/panel.ts"
import type { StepPane } from "./details.ts"
import { setFoldable } from "./folds.ts"
import {
  buildMcpAppPopoutUrl,
  extractMcpAppTarget,
  fetchMcpAppSnapshot,
  getCachedMcpAppSnapshot,
  mcpAppActionLabel,
  snapshotCellHeight,
  type McpAppSnapshot,
  type McpAppTarget,
} from "./mcp-apps.ts"

export interface ToolTuiEnv {
  readonly ctx: Plugin.Context
  readonly palette: TuiPalette
  readonly syntaxStyle: SyntaxStyle
  readonly treeSitterClient?: TreeSitterClient
  readonly expanded: Map<string, boolean>
  readonly uiState?: Map<string, unknown>
  readonly scope: string
  readonly sessionId?: string
  readonly autoExpandShell?: boolean
  readonly autoExpandEdit?: boolean
  readonly openTarget: (target: string) => void
  readonly openMcpApp?: (target: McpAppTarget) => void
  readonly copyText: (text: string, label?: string) => void
  /** Where a step shows what it did when that isn't below it. */
  readonly pane?: StepPane
}

const DIFF_PREVIEW_LINES = 30
const ANSI_PREVIEW_LINES = 45
const MAX_READ_LINES = 45
const MAX_SEARCH_ROWS = 40

// ── Shared Primitives ──────────────────────────────────────────────

export function isActivateKey(key: KeyEvent): boolean {
  return key.name === "return" || key.name === "enter" || key.name === "space"
}

export function makeText(
  env: ToolTuiEnv,
  content: string | readonly TextChunk[],
  opts?: {
    fg?: RGBA
    wrapMode?: "none" | "char" | "word"
    truncate?: boolean
    flexShrink?: number
    minWidth?: number
    onClick?: () => void
  },
): TextRenderable {
  return new TextRenderable(env.ctx.renderer, {
    content: typeof content === "string" ? content : styled(content),
    fg: opts?.fg ?? env.palette.text,
    wrapMode: opts?.wrapMode ?? "word",
    truncate: opts?.truncate,
    flexShrink: opts?.flexShrink,
    minWidth: opts?.minWidth,
    onMouseUp: opts?.onClick
      ? (ev) => {
          ev.stopPropagation()
          opts.onClick?.()
        }
      : undefined,
  })
}

/** An action on a line of its own, with its label under the text above. */
function makeMore(...args: Parameters<typeof makeAction>): BoxRenderable {
  const action = makeAction(...args)
  action.alignSelf = "flex-start"
  action.marginLeft = -1
  return action
}

/** The card's own column holds its round corners, and its rows' padding makes up the rest of `INSET`. */
export function makeCard(env: ToolTuiEnv): BoxRenderable {
  return makePanel(env.ctx.renderer, env.palette, { paddingX: 1 })
}

/** What a row opens, on a panel of its own with the content under the row's text. `color` tints it, as for an error. */
export function makeDetail(env: ToolTuiEnv, color?: RGBA): BoxRenderable {
  const { raised, text } = env.palette
  return makePanel(env.ctx.renderer, env.palette, {
    backgroundColor: color ? mix(raised, color, 0.1) : mix(raised, text, 0.05),
    width: "auto",
    marginLeft: 1,
    paddingLeft: 2,
    paddingRight: 1,
  })
}

/** Rows that belong to the row above, set in below it. */
const makeSteps = (env: ToolTuiEnv): BoxRenderable => new BoxRenderable(env.ctx.renderer, { flexDirection: "column", paddingLeft: 2 })

export function makeAction(env: ToolTuiEnv, label: string, onClick: () => void, active = false, fg?: RGBA): BoxRenderable {
  const { palette } = env
  const color = fg ?? (active ? palette.text : palette.muted)
  const fill = active ? mix(palette.raisedHigh, palette.accent, 0.15) : undefined
  const btn = new BoxRenderable(env.ctx.renderer, {
    paddingX: 1,
    backgroundColor: fill,
    focusable: true,
    onMouseOver: () => {
      btn.backgroundColor = mix(palette.raisedHigh, palette.text, 0.1)
      btn.requestRender()
    },
    onMouseOut: () => {
      btn.backgroundColor = fill
      btn.requestRender()
    },
    onMouseUp: (ev) => {
      ev.stopPropagation()
      onClick()
    },
    onKeyDown: (key) => {
      if (isActivateKey(key)) {
        key.preventDefault()
        key.stopPropagation()
        onClick()
      }
    },
  })
  round(btn, palette)
  btn.add(makeText(env, [active ? bold(label, color) : chunk(label, { fg: color })], { wrapMode: "none" }))
  return btn
}

export function makePaneBar(env: ToolTuiEnv, left: Renderable[], right: Renderable[]): BoxRenderable {
  const bar = new BoxRenderable(env.ctx.renderer, {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 1,
    alignItems: "center",
    // An action has its own padding, and its label belongs under the text above
    marginLeft: left[0] instanceof BoxRenderable ? -1 : 0,
  })
  for (const el of left) bar.add(el)
  if (right.length > 0) {
    bar.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1 }))
    for (const el of right) bar.add(el)
  }
  return bar
}

function makeClickablePath(env: ToolTuiEnv, fullPath: string, label: string, line?: number): TextRenderable {
  const target = line && line > 1 ? `${fullPath}:${line}` : fullPath
  return makeText(env, [chunk(label, { fg: env.palette.cyan, attributes: TextAttributes.UNDERLINE })], {
    onClick: () => env.openTarget(target),
  })
}

const ICON_BRAIN = "\u{F09D1}"
const ICON_GLOBE = "\uF484"
const ICON_CLIP = "\u{F03E2}"

export function categoryIcon(cat: ToolCategory | null): string {
  switch (cat) {
    case "shell": return "\uF489"
    case "read": return "\uF4A5"
    case "edit": return "\uF448"
    case "write": return "\uEA7F"
    case "search": return "\uF422"
    case "steps": return "\uF45E"
    case "web": return ICON_GLOBE
    case "code": return "\uF44F"
    case "mcp": return "\uF492"
    case "generic": return "\uF462"
    case null: return ICON_BRAIN
  }
}

function statusColor(palette: TuiPalette, status: "running" | "error" | "completed"): RGBA {
  if (status === "running") return palette.accent
  if (status === "error") return palette.error
  return palette.muted
}

function cueColor(palette: TuiPalette, tone?: "muted" | "info" | "error"): RGBA {
  if (tone === "error") return palette.error
  if (tone === "info") return palette.accent
  return palette.faint
}

function getFlag(env: ToolTuiEnv, key: string, fallback = false): boolean {
  if (!env.uiState) return fallback
  const v = env.uiState.get(key)
  return typeof v === "boolean" ? v : fallback
}

function setFlag(env: ToolTuiEnv, key: string, value: boolean): void {
  env.uiState?.set(key, value)
}

function getMode(env: ToolTuiEnv, key: string, fallback: string): string {
  if (!env.uiState) return fallback
  const v = env.uiState.get(key)
  return typeof v === "string" ? v : fallback
}

function setMode(env: ToolTuiEnv, key: string, value: string): void {
  env.uiState?.set(key, value)
}

export function isExpanded(env: ToolTuiEnv, key: string, defaultOpen: boolean): boolean {
  return env.expanded.has(key) ? env.expanded.get(key) === true : defaultOpen
}

export function toggleExpanded(env: ToolTuiEnv, key: string, defaultOpen: boolean): void {
  env.expanded.set(key, !isExpanded(env, key, defaultOpen))
}

function hasAnsi(raw: string): boolean {
  return /\x1b\[[0-9;?]*[ -/]*[@-~]/.test(raw)
}

export function renderRichMarkdown(env: ToolTuiEnv, text: string): Renderable {
  return new MarkdownRenderable(env.ctx.renderer, {
    content: text,
    syntaxStyle: env.syntaxStyle,
    treeSitterClient: env.treeSitterClient,
    conceal: true,
    fg: env.palette.text,
  })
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
      return entries
        .map(([k, val]) => `${k}: ${String(val)}`)
        .join(" · ")
        .slice(0, 240)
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

function renderKvPairs(env: ToolTuiEnv, pairs: readonly [string, unknown][]): BoxRenderable {
  const { palette } = env
  const box = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  for (const [k, v] of pairs) {
    box.add(makeText(env, [dim(`${k}: `, palette.faint), chunk(formatInputValue(v), { fg: palette.text })]))
  }
  return box
}

// ── MCP App Inline Kitty Preview ───────────────────────────────────

function renderMcpAppInlinePreview(env: ToolTuiEnv, mcpApp: McpAppTarget, popoutUrl: string): Renderable {
  const { palette } = env
  const theme = env.ctx.themeMode === "light" ? "light" : "dark"
  const destLabel = isRexAvailable() ? "Rex" : "browser"

  const openLive = (): void => {
    if (env.openMcpApp) env.openMcpApp(mcpApp)
    else env.openTarget(popoutUrl)
  }

  const card = makeDetail(env)
  const fill = card.backgroundColor

  let destroyed = false
  let controller: AbortController | null = null
  let snap: McpAppSnapshot | undefined = getCachedMcpAppSnapshot(mcpApp, theme)
  let loading = false
  let errorMsg = ""

  const draw = (): void => {
    if (destroyed) return
    clearChildren(card)

    if (snap) {
      const cols = 64
      const rows = snapshotCellHeight(snap.width, snap.height, cols)
      const imgWrap = new BoxRenderable(env.ctx.renderer, {
        focusable: true,
        border: false,
        onMouseOver: () => {
          card.backgroundColor = mix(palette.raised, palette.text, 0.1)
          card.requestRender()
        },
        onMouseOut: () => {
          card.backgroundColor = fill
          card.requestRender()
        },
        onMouseUp: (ev) => {
          ev.stopPropagation()
          openLive()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            openLive()
          }
        },
      })
      imgWrap.add(
        new ImageRenderable(env.ctx.renderer, {
          source: snap.bytes,
          width: cols,
          height: rows,
          fit: "fit",
          protocol: "auto",
          onMouseUp: (ev) => {
            ev.stopPropagation()
            openLive()
          },
        }),
      )
      card.add(imgWrap)
    } else if (loading) {
      card.add(makeText(env, [dim(`◌ Rendering ${mcpApp.title} snapshot…`, palette.muted)]))
    } else if (errorMsg) {
      const fallback = new BoxRenderable(env.ctx.renderer, {
        focusable: true,
        onMouseOver: () => {
          card.backgroundColor = mix(palette.raised, palette.text, 0.1)
          card.requestRender()
        },
        onMouseOut: () => {
          card.backgroundColor = fill
          card.requestRender()
        },
        onMouseUp: (ev) => {
          ev.stopPropagation()
          openLive()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            openLive()
          }
        },
      })
      fallback.add(
        makeText(env, [
          chunk(`${ICON_GLOBE} `, { fg: palette.info }),
          chunk(`${mcpApp.title} `, { fg: palette.text }),
          dim(`(preview unavailable: ${errorMsg.slice(0, 90)}) · Click to open in ${destLabel}`, palette.muted),
        ]),
      )
      card.add(fallback)
    }

    const footer = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      flexWrap: "wrap",
      gap: 1,
      alignItems: "center",
    })
    footer.add(
      makeText(
        env,
        [
          chunk(`${ICON_GLOBE} `, { fg: palette.info }),
          chunk(mcpApp.server, { fg: palette.accent }),
          dim(snap ? ` · Click preview to open in ${destLabel}` : "", palette.faint),
        ],
        { wrapMode: "none", onClick: openLive },
      ),
    )
    footer.add(makeAction(env, mcpAppActionLabel(), openLive, true, palette.info))
    footer.add(makeAction(env, "↻ Refresh", () => void load(true)))
    footer.add(makeAction(env, "Copy URL", () => env.copyText(popoutUrl, "MCP App URL")))
    card.add(footer)
  }

  const load = async (refresh: boolean): Promise<void> => {
    if (destroyed) return
    controller?.abort()
    controller = new AbortController()
    loading = true
    errorMsg = ""
    draw()
    card.requestRender()
    try {
      snap = await fetchMcpAppSnapshot(mcpApp, {
        theme,
        width: 900,
        refresh,
        signal: controller.signal,
      })
    } catch (err) {
      if (!destroyed && !(err instanceof Error && err.name === "AbortError")) {
        errorMsg = err instanceof Error ? err.message : String(err)
      }
    } finally {
      loading = false
      if (!destroyed) {
        draw()
        card.requestRender()
      }
    }
  }

  card.once(RenderableEvents.DESTROYED, () => {
    destroyed = true
    controller?.abort()
  })

  draw()
  if (!snap) void load(false)
  return card
}

// ── Inline File Preview (Raster + Local Rust Proxy for 3D Mesh / SVG / Office / QuickLook) ──

interface CachedFilePreview {
  readonly bytes: Uint8Array
  readonly width: number
  readonly height: number
}

const filePreviewCache = new Map<string, CachedFilePreview>()
const MAX_FILE_PREVIEW_CACHE = 24
const FILE_PROXY_BASE = (process.env.OPENCODE_PROXY_URL || "http://127.0.0.1:4096").replace(/\/+$/, "")

function rememberFilePreview(key: string, entry: CachedFilePreview): void {
  filePreviewCache.delete(key)
  filePreviewCache.set(key, entry)
  while (filePreviewCache.size > MAX_FILE_PREVIEW_CACHE) {
    const first = filePreviewCache.keys().next()
    if (first.done) break
    filePreviewCache.delete(first.value)
  }
}

export function renderProxyFilePreview(env: ToolTuiEnv, file: string, badge: string, cols = 52): Renderable {
  const { palette } = env
  const destLabel = isRexAvailable() ? "Rex" : "default app"
  const openFull = (): void => env.openTarget(file)

  const wrap = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", gap: 0, width: "100%" })
  let destroyed = false
  let controller: AbortController | null = null
  let cached = filePreviewCache.get(file)
  let loading = false
  let unavailable = false

  const draw = (): void => {
    if (destroyed) return
    clearChildren(wrap)
    if (cached) {
      const rows = snapshotCellHeight(cached.width, cached.height, cols)
      const imgWrap = new BoxRenderable(env.ctx.renderer, {
        focusable: true,
        onMouseUp: (ev) => {
          ev.stopPropagation()
          openFull()
        },
        onKeyDown: (key) => {
          if (isActivateKey(key)) {
            key.preventDefault()
            key.stopPropagation()
            openFull()
          }
        },
      })
      imgWrap.add(
        new ImageRenderable(env.ctx.renderer, {
          source: cached.bytes,
          width: cols,
          height: rows,
          fit: "fit",
          protocol: "auto",
          onMouseUp: (ev) => {
            ev.stopPropagation()
            openFull()
          },
        }),
      )
      wrap.add(imgWrap)
      wrap.add(
        makeText(env, [dim(`Click preview to open full ${badge} in ${destLabel}`, palette.faint)], {
          onClick: openFull,
        }),
      )
      return
    }
    if (loading) {
      wrap.add(makeText(env, [dim(`◌ Rendering ${badge} preview…`, palette.muted)]))
      return
    }
    wrap.add(
      makeAction(
        env,
        `${ICON_GLOBE} Open ${badge} preview in ${destLabel}`,
        openFull,
        false,
        palette.info,
      ),
    )
    if (unavailable) {
      wrap.add(makeText(env, [dim("Inline raster preview unavailable — click above to open actual preview", palette.faint)]))
    }
  }

  const load = async (): Promise<void> => {
    if (destroyed || cached) return
    controller?.abort()
    controller = new AbortController()
    loading = true
    draw()
    wrap.requestRender()
    const url = isMeshPreviewFile(file)
      ? `${FILE_PROXY_BASE}/_inline-ui/mesh/frame?path=${encodeURIComponent(file)}&w=640&h=400&ss=1`
      : `${FILE_PROXY_BASE}/_inline-ui/preview?path=${encodeURIComponent(file)}`
    try {
      const res = await fetch(url, { signal: controller.signal })
      const ct = (res.headers.get("content-type") ?? "").toLowerCase()
      if (!res.ok || !(ct.startsWith("image/png") || ct.startsWith("image/jpeg") || ct.startsWith("image/webp"))) {
        unavailable = true
      } else {
        const bytes = new Uint8Array(await res.arrayBuffer())
        const width = Number(res.headers.get("x-ocui-preview-width")) || 640
        const height = Number(res.headers.get("x-ocui-preview-height")) || 400
        cached = { bytes, width, height }
        rememberFilePreview(file, cached)
      }
    } catch {
      unavailable = true
    } finally {
      loading = false
      if (!destroyed) {
        draw()
        wrap.requestRender()
      }
    }
  }

  wrap.once(RenderableEvents.DESTROYED, () => {
    destroyed = true
    controller?.abort()
  })

  draw()
  if (!cached && isProxyPreviewableFile(file)) void load()
  return wrap
}

// ── Specialized Tool Detail Bodies (1-to-1 with gui/render.ts) ─────

function appendAnsiView(
  env: ToolTuiEnv,
  box: BoxRenderable,
  stateKey: string,
  raw: string,
  live: boolean,
  redraw: () => void,
): void {
  const { palette } = env
  const lines = raw ? parseAnsiLines(raw) : []
  const showAll = live || getFlag(env, `${stateKey}:ansiAll`, false)
  const wrap = getFlag(env, `${stateKey}:wrap`, true)
  const shown = showAll ? lines.slice(-300) : lines.slice(-ANSI_PREVIEW_LINES)

  if (shown.length === 0) {
    box.add(makeText(env, [dim(live ? "Running…" : "No output", palette.faint)]))
  } else {
    for (const segs of shown) {
      box.add(makeText(env, ansiSpansToChunks(palette, segs), { wrapMode: wrap ? "char" : "none" }))
    }
  }
  if (live) box.add(makeText(env, [bold("▌", palette.accent)], { wrapMode: "none" }))
  if (!live && lines.length > ANSI_PREVIEW_LINES) {
    box.add(
      makeMore(env, showAll ? "Show less" : `Show all ${Math.min(lines.length, 300)} lines`, () => {
        setFlag(env, `${stateKey}:ansiAll`, !showAll)
        redraw()
      }),
    )
  }
}

function renderToolDetail(
  env: ToolTuiEnv,
  rec: ToolRecord,
  cat: ToolCategory,
  effStatus: "running" | "error" | "completed",
  stateKey: string,
): Renderable {
  const { palette } = env
  const tint = effStatus === "running" ? palette.accent : effStatus === "error" ? palette.error : undefined
  const box = makeDetail(env, tint)

  const draw = (): void => {
    clearChildren(box)
    const redraw = (): void => {
      draw()
      box.requestRender()
    }

    if (rec.errorMessage) {
      box.add(
        makeText(env, [bold("✕ ", palette.error), chunk(stripAnsi(rec.errorMessage).slice(0, 1200), { fg: palette.error })]),
      )
    }

    const rawToggle = getFlag(env, `${stateKey}:raw`, false)
    if (rawToggle) {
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
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(`${rec.name} · raw`, palette.faint)], { wrapMode: "none" })],
          [
            makeAction(env, "Copy", () => env.copyText(jsonText, "raw JSON")),
            makeAction(
              env,
              "Pretty",
              () => {
                setFlag(env, `${stateKey}:raw`, false)
                redraw()
              },
              true,
            ),
          ],
        ),
      )
      box.add(
        new CodeRenderable(env.ctx.renderer, {
          content: jsonText.split("\n").slice(0, 60).join("\n"),
          filetype: "json",
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
        }),
      )
      return
    }

    const rawBtn = (): BoxRenderable =>
      makeAction(env, "Raw", () => {
        setFlag(env, `${stateKey}:raw`, true)
        redraw()
      })

    // 1. Shell
    if (cat === "shell") {
      const cmd = strVal(rec.input, "CommandLine", "command", "cmd")
      const out = extractShellOutput(rec)
      const wrap = getFlag(env, `${stateKey}:wrap`, true)
      box.add(
        makePaneBar(
          env,
          [makeText(env, [bold("$ ", palette.muted), chunk(cmd || rec.rawInput || "…", { fg: palette.text })])],
          [
            ...(cmd ? [makeAction(env, "Copy", () => env.copyText(cmd, "command"))] : []),
            ...(out.text ? [makeAction(env, "Copy Out", () => env.copyText(stripAnsi(out.text), "output"))] : []),
            makeAction(
              env,
              "Wrap",
              () => {
                setFlag(env, `${stateKey}:wrap`, !wrap)
                redraw()
              },
              wrap,
            ),
            rawBtn(),
          ],
        ),
      )
      appendAnsiView(env, box, stateKey, out.text, out.streaming, redraw)
      return
    }

    // 2. Edit (unified/split diff with additions/deletions, wrap, show all, clickable patch files)
    if (cat === "edit") {
      const diff = extractEditDiff(rec)
      const file = diff.filePath || filePathFromInput(rec.input) || ""
      const ft = classifyFilePath(file)
      const split = getMode(env, `${stateKey}:diff`, "unified") === "split"
      const showAll = getFlag(env, `${stateKey}:diffAll`, false)
      const right: Renderable[] = []
      if (diff.additions > 0) right.push(makeText(env, [bold(`+${diff.additions}`, palette.success)], { wrapMode: "none" }))
      if (diff.deletions > 0) right.push(makeText(env, [bold(`−${diff.deletions}`, palette.error)], { wrapMode: "none" }))
      if (diff.lines.length > 0) {
        right.push(
          makeAction(
            env,
            "Split",
            () => {
              setMode(env, `${stateKey}:diff`, split ? "unified" : "split")
              redraw()
            },
            split,
          ),
        )
        right.push(makeAction(env, "Copy", () => env.copyText(diff.lines.join("\n"), "diff")))
      }
      if (file) right.push(makeAction(env, "Open", () => env.openTarget(file)))
      right.push(rawBtn())

      box.add(
        makePaneBar(
          env,
          [file ? makeClickablePath(env, file, homePrefix(file)) : makeText(env, [dim("patch", palette.muted)])],
          right,
        ),
      )

      if (diff.lines.length === 0) {
        const t = unwrapJsonString(rec.textOutput || "").trim()
        const parsed = tryParseJson(t)
        const fallback = !t || (parsed !== undefined && parseAcpStatusEnvelope(parsed)) ? "Patch applied" : t
        box.add(makeText(env, [dim(fallback, palette.faint)]))
        return
      }

      const isLong = diff.lines.length > DIFF_PREVIEW_LINES + 10
      const shownLines = isLong && !showAll ? diff.lines.slice(0, DIFF_PREVIEW_LINES) : diff.lines.slice(0, 400)
      const unifiedPatch = buildValidUnifiedDiff(shownLines, file)
      box.add(
        new DiffRenderable(env.ctx.renderer, {
          diff: unifiedPatch || shownLines.join("\n"),
          view: split ? "split" : "unified",
          filetype: resolveHighlightFiletype(file, ft.language),
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
          addedBg: palette.diffAddedBg,
          removedBg: palette.diffRemovedBg,
          contextBg: palette.diffContextBg,
          addedSignColor: palette.diffAddedSign,
          removedSignColor: palette.diffRemovedSign,
          lineNumberFg: palette.diffLineNumber,
          showLineNumbers: true,
        }),
      )
      if (isLong) {
        box.add(
          makeMore(env, showAll ? "Show less" : `Show all ${diff.lines.length} lines`, () => {
            setFlag(env, `${stateKey}:diffAll`, !showAll)
            redraw()
          }),
        )
      }
      return
    }

    // 3. Read & Write (Preview/Source toggle for md/csv/json, image preview, syntax-highlighted code)
    if (cat === "read" || cat === "write") {
      const read = cat === "read" ? extractReadContent(rec) : null
      const file =
        read?.filePath ||
        strVal(rec.input, "Path", "filePath", "path", "file_path", "file") ||
        filePathFromInput(rec.input) ||
        ""
      const startLine = read?.startLine ?? 1
      let text = read ? read.text : strVal(rec.input, "Content", "content", "CodeContent")
      if (!text && cat === "write") {
        const out = unwrapJsonString(rec.textOutput || "").trim()
        const parsed = tryParseJson(out)
        text = parsed !== undefined && parseAcpStatusEnvelope(parsed) ? "" : out
      }
      const info = classifyFilePath(file)
      const isProxyVisual = Boolean(file && isProxyPreviewableFile(file))
      const isDirectRaster = Boolean(file && isRasterImageFile(file))
      const hasTextSource = Boolean(text && (TEXT_SOURCE_PREVIEW_EXTS.has(info.ext) || info.previewKind === "svg"))
      const hasRich =
        info.previewKind === "markdown" ||
        info.previewKind === "csv" ||
        info.previewKind === "json" ||
        (isProxyVisual && hasTextSource)
      const mode = getMode(env, `${stateKey}:fileMode`, "preview")
      const showAll = getFlag(env, `${stateKey}:all`, false)

      let prettyJson: { formatted: string; summary: string } | undefined
      if (info.previewKind === "json" && text) {
        const parsed = tryParseJson(text)
        if (parsed !== undefined) {
          const summary = Array.isArray(parsed)
            ? `${parsed.length} items`
            : parsed && typeof parsed === "object"
              ? `${Object.keys(parsed as Record<string, unknown>).length} keys`
              : typeof parsed
          prettyJson = { formatted: JSON.stringify(parsed, null, 2), summary }
        }
      }

      const right: Renderable[] = []
      if (prettyJson) right.push(makeText(env, [dim(prettyJson.summary, palette.faint)], { wrapMode: "none" }))
      if (hasRich) {
        right.push(
          makeAction(
            env,
            "Preview",
            () => {
              setMode(env, `${stateKey}:fileMode`, "preview")
              redraw()
            },
            mode === "preview",
          ),
        )
        right.push(
          makeAction(
            env,
            "Source",
            () => {
              setMode(env, `${stateKey}:fileMode`, "source")
              redraw()
            },
            mode === "source",
          ),
        )
      }
      if (file) {
        const openTarget = startLine > 1 && !isPreviewableFile(file) ? `${file}:${startLine}` : file
        right.push(makeAction(env, "Open", () => env.openTarget(openTarget)))
      }
      if (text) right.push(makeAction(env, "Copy", () => env.copyText(text, "file content")))
      right.push(rawBtn())

      box.add(
        makePaneBar(
          env,
          [
            file
              ? makeClickablePath(env, file, homePrefix(file), startLine > 1 ? startLine : undefined)
              : makeText(env, [dim("file", palette.muted)]),
          ],
          right,
        ),
      )

      if (isDirectRaster) {
        const src = resolveImageSource(file)
        if (src) {
          box.add(
            new ImageRenderable(env.ctx.renderer, {
              source: src,
              width: 48,
              height: 14,
              fit: "fit",
              protocol: "auto",
              onMouseUp: (ev) => {
                ev.stopPropagation()
                env.openTarget(file)
              },
            }),
          )
        } else {
          box.add(makeAction(env, `${ICON_GLOBE} Open ${info.badge} preview`, () => env.openTarget(file), false, palette.info))
        }
        return
      }
      if (isProxyVisual && mode === "preview") {
        box.add(renderProxyFilePreview(env, file, info.badge))
        return
      }
      if (!text) {
        if (file && isPreviewableFile(file)) {
          box.add(
            makeMore(
              env,
              `${ICON_GLOBE} Open ${info.badge} preview in ${isRexAvailable() ? "Rex" : "default app"}`,
              () => env.openTarget(file),
              false,
              palette.info,
            ),
          )
        } else {
          box.add(makeText(env, [dim("Binary or empty file", palette.faint)]))
        }
        return
      }
      if (mode === "preview" && info.previewKind === "markdown") {
        box.add(renderRichMarkdown(env, text.slice(0, 12000)))
        return
      }
      if (mode === "preview" && info.previewKind === "csv") {
        const parsed = parseDelimited(text, info.ext === "tsv" ? "\t" : ",")
        const content: TextTableCellContent[][] = []
        if (parsed.headers.length) content.push(parsed.headers.map((h) => [bold(h, palette.accent)]))
        const limit = showAll ? 120 : 25
        for (const r of parsed.rows.slice(0, limit)) content.push(r.map((c) => [chunk(c, { fg: palette.text })]))
        if (content.length) {
          box.add(
            new TextTableRenderable(env.ctx.renderer, {
              content,
              border: false,
              columnGap: 2,
              wrapMode: "word",
            }),
          )
        }
        if (parsed.rows.length > 25) {
          box.add(
            makeMore(env, showAll ? "Show less" : `Show all ${parsed.rows.length} rows`, () => {
              setFlag(env, `${stateKey}:all`, !showAll)
              redraw()
            }),
          )
        }
        return
      }
      if (info.previewKind === "log" && hasAnsi(text)) {
        appendAnsiView(env, box, stateKey, text, false, redraw)
        return
      }
      const display = mode === "preview" && prettyJson ? prettyJson.formatted : text
      const lines = display.replace(/\r\n/g, "\n").split("\n")
      const shown = (showAll ? lines.slice(0, 300) : lines.slice(0, MAX_READ_LINES)).join("\n")
      box.add(
        new CodeRenderable(env.ctx.renderer, {
          content: shown,
          filetype: resolveHighlightFiletype(file, info.language),
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
        }),
      )
      if (lines.length > MAX_READ_LINES) {
        box.add(
          makeMore(env, showAll ? "Show less" : `Show all ${Math.min(lines.length, 300)} lines`, () => {
            setFlag(env, `${stateKey}:all`, !showAll)
            redraw()
          }),
        )
      }
      return
    }

    // 4. Search
    if (cat === "search") {
      const listsFiles = !/(?:^|_)(?:ls|list_dir|list)$/.test(normalizedToolName(rec.name))
      const parsed = parseSearchToolOutput(rec)
      const n = parsed.totalCount ?? parsed.entries.length
      const showAll = getFlag(env, `${stateKey}:all`, false)
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(`${n} ${n === 1 ? "result" : "results"}`, palette.faint)], { wrapMode: "none" })],
          [
            ...(rec.textOutput ? [makeAction(env, "Copy", () => env.copyText(unwrapJsonString(rec.textOutput), "results"))] : []),
            rawBtn(),
          ],
        ),
      )
      if (parsed.entries.length === 0) {
        box.add(makeText(env, [dim(parsed.statusMessage || "No matches", palette.faint)]))
        return
      }
      const visible = showAll ? parsed.entries.slice(0, 160) : parsed.entries.slice(0, MAX_SEARCH_ROWS)
      for (const entry of visible) {
        if (entry.filePath) {
          const short = shortenPath(entry.filePath)
          const label = `${short.dir ? `${short.dir}/` : ""}${short.base}${entry.line !== undefined ? `:${entry.line}` : ""}`
          const target = entry.line !== undefined ? `${entry.filePath}:${entry.line}` : entry.filePath
          box.add(
            makeText(
              env,
              [
                ...(listsFiles || entry.line !== undefined || entry.snippet
                  ? [chunk(label, { fg: palette.cyan, attributes: TextAttributes.UNDERLINE })]
                  : [chunk(homePrefix(entry.text ?? entry.filePath), { fg: palette.muted })]),
                ...(entry.snippet ? [dim(`  ${entry.snippet.trim().slice(0, 120)}`, palette.faint)] : []),
              ],
              listsFiles || entry.line !== undefined || entry.snippet
                ? { onClick: () => env.openTarget(target) }
                : undefined,
            ),
          )
        } else if (entry.text) {
          box.add(makeText(env, [dim(homePrefix(entry.text).slice(0, 140), palette.muted)]))
        }
      }
      if (parsed.note) box.add(makeText(env, [dim(parsed.note, palette.faint)]))
      if (parsed.entries.length > MAX_SEARCH_ROWS) {
        box.add(
          makeMore(env, showAll ? "Show less" : `Show all ${parsed.entries.length} results`, () => {
            setFlag(env, `${stateKey}:all`, !showAll)
            redraw()
          }),
        )
      }
      return
    }

    // 5. Steps / Checklist
    if (cat === "steps") {
      const raw = Array.isArray(rec.input.steps)
        ? rec.input.steps
        : Array.isArray(rec.input.todos)
          ? rec.input.todos
          : Array.isArray(rec.input.plan)
            ? rec.input.plan
            : []
      box.add(makePaneBar(env, [makeText(env, [dim("Checklist", palette.faint)])], [rawBtn()]))
      if (raw.length === 0) {
        box.add(makeText(env, [dim("No steps listed", palette.faint)]))
        return
      }
      for (const it of raw) {
        const o = (it && typeof it === "object" ? it : {}) as Record<string, unknown>
        const st = String(o.status ?? "pending").toLowerCase()
        const norm = st === "completed" ? "done" : st === "in_progress" ? "active" : st
        const mark = norm === "done" ? "✓" : norm === "active" ? "●" : norm === "error" || norm === "failed" ? "✕" : "○"
        const col =
          norm === "done"
            ? palette.success
            : norm === "active"
              ? palette.accent
              : norm === "error" || norm === "failed"
                ? palette.error
                : palette.faint
        const title = String(o.title ?? o.step ?? o.content ?? o.label ?? "")
        if (title) box.add(makeText(env, [bold(`${mark} `, col), chunk(title, { fg: norm === "pending" ? palette.muted : palette.text })]))
      }
      return
    }

    // 6. Web
    if (cat === "web") {
      const parsed = parseWebToolOutput(rec)
      const url = strVal(rec.input, "url", "Url")
      const query = strVal(rec.input, "query", "Query", "q")
      const domain = strVal(rec.input, "domain", "Domain", "site")
      const meta =
        parsed.kind === "results"
          ? `${parsed.items.length} ${parsed.items.length === 1 ? "source" : "sources"}`
          : parsed.kind === "json"
            ? parsed.summary
            : parsed.kind === "status"
              ? parsed.status === "completed"
                ? "Completed"
                : parsed.status
              : undefined
      const copyPayload =
        parsed.kind === "results"
          ? (parsed.summary ? `${parsed.summary}\n\n` : "") + parsed.items.map((it) => `- ${it.title} (${it.url})`).join("\n")
          : parsed.kind === "markdown"
            ? parsed.text
            : parsed.kind === "json"
              ? parsed.formatted
              : rec.textOutput

      box.add(
        makePaneBar(
          env,
          [
            url && isSafeUrl(url)
              ? makeText(env, [chunk(url, { fg: palette.info, attributes: TextAttributes.UNDERLINE, link: url })], {
                  onClick: () => env.openTarget(url),
                })
              : makeText(env, [dim(query || (parsed.kind === "status" ? parsed.query : "") || "Web", palette.muted)]),
          ],
          [
            ...(meta ? [makeText(env, [dim(meta, palette.faint)], { wrapMode: "none" })] : []),
            ...(copyPayload ? [makeAction(env, "Copy", () => env.copyText(copyPayload, "web output"))] : []),
            rawBtn(),
          ],
        ),
      )

      if (parsed.kind === "empty") {
        box.add(
          makeText(env, [
            dim(
              rec.metadata.fromExecute
                ? "Ran inside a Code Mode script; only the script result is stored."
                : rec.status === "completed" || rec.status === "error"
                  ? "No output"
                  : "Searching…",
              palette.faint,
            ),
          ]),
        )
      } else if (parsed.kind === "status") {
        if (parsed.query) box.add(makeText(env, [bold(parsed.query, palette.text)]))
        box.add(
          makeText(env, [
            ...(parsed.domain || domain ? [dim(`${parsed.domain || domain} · `, palette.faint)] : []),
            dim(parsed.status === "error" ? "Search did not complete." : "Search completed — results returned to the model.", palette.muted),
          ]),
        )
      } else if (parsed.kind === "results") {
        if (parsed.summary) box.add(renderRichMarkdown(env, parsed.summary.slice(0, 6000)))
        for (const item of parsed.items.slice(0, 25)) {
          const sub = [item.host, item.meta].filter(Boolean).join(" · ")
          box.add(
            makeText(
              env,
              [
                chunk("↗ ", { fg: palette.info }),
                chunk(item.title || item.url, { fg: palette.info, attributes: TextAttributes.UNDERLINE, link: item.url }),
                ...(sub ? [dim(` · ${sub}`, palette.faint)] : []),
              ],
              isSafeUrl(item.url) ? { onClick: () => env.openTarget(item.url) } : undefined,
            ),
          )
          if (item.snippet) box.add(makeText(env, [dim(`  ${item.snippet.slice(0, 180)}`, palette.muted)]))
        }
      } else if (parsed.kind === "json") {
        box.add(
          new CodeRenderable(env.ctx.renderer, {
            content: parsed.formatted.split("\n").slice(0, MAX_READ_LINES).join("\n"),
            filetype: "json",
            syntaxStyle: env.syntaxStyle,
            treeSitterClient: env.treeSitterClient,
            conceal: false,
            fg: palette.text,
          }),
        )
      } else {
        box.add(renderRichMarkdown(env, parsed.text.slice(0, 10000)))
      }
      return
    }

    // 7. Code execution
    if (cat === "code") {
      const code = strVal(codeRunInput(rec) ?? rec.input, "code", "script", "Script")
      const calls = scriptCalls(rec)
      const callTotal = calls.reduce((sum, c) => sum + c.count, 0)
      const n = normalizedToolName(rec.name)
      const lang = ["code_interpreter", "code_interpreter_call", "code_execution", "run_workflow", "acp_run_workflow"].includes(n)
        ? "python"
        : "javascript"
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
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(callTotal ? `Execute · ${callTotal} ${callTotal === 1 ? "call" : "calls"}` : "Execute", palette.faint)])],
          [
            ...(outText || code ? [makeAction(env, "Copy", () => env.copyText(outText || code, "script"))] : []),
            rawBtn(),
          ],
        ),
      )
      if (code) {
        box.add(
          new CodeRenderable(env.ctx.renderer, {
            content: code.split("\n").slice(0, 24).join("\n"),
            filetype: resolveHighlightFiletype(undefined, lang),
            syntaxStyle: env.syntaxStyle,
            treeSitterClient: env.treeSitterClient,
            conceal: false,
            fg: palette.text,
          }),
        )
      }
      if (outKind === "json") {
        box.add(
          new CodeRenderable(env.ctx.renderer, {
            content: outText.split("\n").slice(0, 24).join("\n"),
            filetype: "json",
            syntaxStyle: env.syntaxStyle,
            treeSitterClient: env.treeSitterClient,
            conceal: false,
            fg: palette.text,
          }),
        )
      } else if (outKind === "ansi") {
        appendAnsiView(env, box, stateKey, outText, rec.status === "running", redraw)
      } else if (!code) {
        box.add(makeText(env, [dim("No output", palette.faint)]))
      }
      return
    }

    // 8. Specialized generic tools: Skill, Question, Subagent
    const normName = normalizedToolName(rec.name)
    if (cat === "generic" && normName === "skill") {
      const skillName = strVal(rec.input, "id", "name", "skill") || strVal(rec.metadata, "name") || "skill"
      let body = unwrapJsonString(rec.textOutput || "").trim()
      const tag = /^<skill_content\b[^>]*>\n?([\s\S]*?)(?:\n?<\/skill_content>)?\s*$/i.exec(body)
      if (tag) body = tag[1].trim()
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(skillName, palette.faint)])],
          [...(body ? [makeAction(env, "Copy", () => env.copyText(body, "skill"))] : []), rawBtn()],
        ),
      )
      box.add(body ? renderRichMarkdown(env, body.slice(0, 8000)) : makeText(env, [dim("Skill loaded", palette.faint)]))
      return
    }

    if (
      cat === "generic" &&
      (normName === "question" || normName === "ask_question" || normName === "acp_ask_question" || normName === "askuserquestion")
    ) {
      const raw = Array.isArray(rec.input.questions) ? rec.input.questions : []
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(raw.length === 1 ? "1 question" : `${raw.length || 1} questions`, palette.faint)])],
          [rawBtn()],
        ),
      )
      for (const q of raw) {
        if (!q || typeof q !== "object") continue
        const qo = q as Record<string, unknown>
        const prompt = strVal(qo, "question", "prompt", "text", "header")
        if (prompt) box.add(makeText(env, [bold(prompt, palette.text)]))
        const opts = Array.isArray(qo.options)
          ? qo.options
              .map((o) => (typeof o === "string" ? o : o && typeof o === "object" ? strVal(o as Record<string, unknown>, "label", "title", "value") : ""))
              .filter(Boolean)
          : []
        if (opts.length) box.add(makeText(env, [dim(opts.map((o) => `[${o}]`).join(" "), palette.muted)]))
      }
      const rawAns = unwrapJsonString(rec.textOutput || "").trim()
      const parsedAns = tryParseJson(rawAns)
      const answer =
        parsedAns !== undefined && parseAcpStatusEnvelope(parsedAns)
          ? ""
          : rawAns
              .replace(/^User has answered your questions:\s*/i, "")
              .replace(/\.\s*You can now continue[\s\S]*$/i, "")
              .trim()
      if (answer) box.add(makeText(env, [bold("Answer: ", palette.accent), chunk(answer, { fg: palette.text })]))
      return
    }

    if (
      cat === "generic" &&
      (normName === "subagent" || normName === "task" || normName === "agent" || normName === "invoke_subagent" || normName === "acp_invoke_subagent")
    ) {
      const role = strVal(rec.input, "agent", "TypeName", "Role", "subagent_type") || "subagent"
      const prompt = strVal(rec.input, "prompt", "Prompt")
      const raw = unwrapJsonString(rec.textOutput || "").trim()
      const parsed = tryParseJson(raw)
      const envelope = parsed !== undefined ? parseAcpStatusEnvelope(parsed) : undefined
      const output = envelope ? envelope.title || "" : raw
      box.add(
        makePaneBar(
          env,
          [makeText(env, [dim(role, palette.faint)])],
          [...(output || prompt ? [makeAction(env, "Copy", () => env.copyText(output || prompt, "subagent"))] : []), rawBtn()],
        ),
      )
      if (prompt) box.add(makeText(env, [dim(prompt.length > 320 ? `${prompt.slice(0, 319)}…` : prompt, palette.muted)]))
      box.add(output ? renderRichMarkdown(env, output.slice(0, 8000)) : makeText(env, [dim("Running in background", palette.faint)]))
      return
    }

    // 9. MCP & Generic (with `mcpCallOf`, KV inputs, auto-detected output, and MCP App pop-out)
    const call = cat === "mcp" ? mcpCallOf(rec) : undefined
    const label = call ? [call.server, call.tool].filter(Boolean).join(" · ") : rec.name
    const inputEntries = Object.entries(call?.args ?? rec.input)
    const raw = unwrapJsonString(rec.textOutput || "")
    const t = raw.trim()

    let outKind: "empty" | "status" | "kv" | "json" | "ansi" | "markdown" | "text" = "empty"
    let outText = ""
    let kvPairs: [string, unknown][] = []
    if (t) {
      const parsed = tryParseJson(t)
      if (parsed !== undefined) {
        const envelope = parseAcpStatusEnvelope(parsed)
        if (envelope) {
          if (!envelope.empty) {
            outKind = "status"
            outText = envelope.status === "completed" ? "Completed" : envelope.status || envelope.title || "Completed"
          }
        } else if (isFlatPrimitiveObject(parsed)) {
          outKind = "kv"
          outText = JSON.stringify(parsed, null, 2)
          kvPairs = Object.entries(parsed)
        } else {
          outKind = "json"
          outText = JSON.stringify(parsed, null, 2)
        }
      } else if (hasAnsi(t)) {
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

    box.add(
      makePaneBar(
        env,
        [makeText(env, [dim(label, palette.faint)])],
        [...(outText ? [makeAction(env, "Copy", () => env.copyText(outText, "output"))] : []), rawBtn()],
      ),
    )
    if (inputEntries.length > 0) box.add(renderKvPairs(env, inputEntries))
    if (outKind === "status") {
      box.add(makeText(env, [dim(outText, palette.faint)]))
    } else if (outKind === "empty" && rec.metadata.fromExecute) {
      box.add(makeText(env, [dim("Ran inside a Code Mode script; only the script result is stored.", palette.faint)]))
    } else if (outKind === "kv") {
      box.add(renderKvPairs(env, kvPairs))
    } else if (outKind === "json") {
      box.add(
        new CodeRenderable(env.ctx.renderer, {
          content: outText.split("\n").slice(0, MAX_READ_LINES).join("\n"),
          filetype: "json",
          syntaxStyle: env.syntaxStyle,
          treeSitterClient: env.treeSitterClient,
          conceal: false,
          fg: palette.text,
        }),
      )
    } else if (outKind === "ansi") {
      appendAnsiView(env, box, stateKey, outText, false, redraw)
    } else if (outKind === "markdown") {
      box.add(renderRichMarkdown(env, outText.slice(0, 8000)))
    } else if (outKind === "text") {
      box.add(makeText(env, [chunk(outText.slice(0, 4000), { fg: palette.text })]))
    }

    for (const f of rec.files) {
      const localPath = f.uri.startsWith("file://") ? decodeURIComponent(f.uri.slice(7)) : f.uri
      const isLocal = localPath.startsWith("/") || localPath.startsWith("~/")
      const openable = isLocal || (isSafeUrl(f.uri) && isWebUrl(f.uri))
      const src = resolveImageSource(f.uri)
      if (src && (f.mime?.startsWith("image/") || isRasterImageFile(localPath))) {
        box.add(
          new ImageRenderable(env.ctx.renderer, {
            source: src,
            width: 44,
            height: 12,
            fit: "fit",
            protocol: "auto",
            onMouseUp: openable
              ? (ev) => {
                  ev.stopPropagation()
                  env.openTarget(isLocal ? localPath : f.uri)
                }
              : undefined,
          }),
        )
      } else if (isLocal && isProxyPreviewableFile(localPath)) {
        const ft = classifyFilePath(localPath)
        box.add(renderProxyFilePreview(env, localPath, ft.badge))
      } else {
        const lbl = f.name || f.mime || f.uri
        box.add(
          makeText(
            env,
            [chunk(`${ICON_CLIP} ${lbl}`, { fg: palette.cyan, attributes: openable ? TextAttributes.UNDERLINE : 0 })],
            openable ? { onClick: () => env.openTarget(isLocal ? localPath : f.uri) } : undefined,
          ),
        )
      }
    }
  }

  draw()
  return box
}

// ── Flush Row Renderers (1-to-1 with gui/render.ts) ────────────────

function renderToolRow(
  env: ToolTuiEnv,
  rec: ToolRecord,
  scopeKey: string,
  insideGroup: boolean,
  nestedCall = false,
): Renderable {
  const { palette } = env
  const s = classifyTool(rec)
  const isLive = rec.status === "running" || rec.status === "streaming"
  const failed = rec.status === "error" || (s.exitCode !== undefined && s.exitCode !== 0)
  const effStatus: "running" | "error" | "completed" = isLive ? "running" : failed ? "error" : "completed"

  const stateKey = `${scopeKey}:${rec.id}`
  const defaultOpen =
    !insideGroup &&
    !nestedCall &&
    ((isLive && (s.category === "shell" || s.category === "code")) ||
      effStatus === "error" ||
      (env.autoExpandShell === true && s.category === "shell") ||
      (env.autoExpandEdit === true && s.category === "edit"))

  const file = s.file || filePathFromInput(rec.input)
  const fileLine = s.category === "read" ? (() => { const r = extractReadContent(rec); return r.startLine > 1 ? r.startLine : undefined })() : undefined
  const mcpApp = rec.status === "completed" ? extractMcpAppTarget(rec, env.sessionId) : null
  const mcpAppUrl = mcpApp ? buildMcpAppPopoutUrl(mcpApp) : null
  const nestedCalls = s.category === "code" && !nestedCall ? nestedScriptRecords(rec) : []

  const container = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  const draw = (): void => {
    clearChildren(container)
    const { pane } = env
    const open = pane ? pane.isShown(rec.id) : isExpanded(env, stateKey, defaultOpen)
    const toggle = (): void => {
      if (pane) return pane.toggle(rec)
      toggleExpanded(env, stateKey, defaultOpen)
      draw()
      container.requestRender()
    }
    setFoldable(container, { isOpen: () => open, toggle })

    const headerRow = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      gap: 1,
      alignItems: "center",
      paddingX: 1,
      width: "100%",
      focusable: true,
      onMouseUp: (ev) => {
        ev.stopPropagation()
        toggle()
      },
      onKeyDown: (key) => {
        if (isActivateKey(key)) {
          key.preventDefault()
          key.stopPropagation()
          toggle()
        }
      },
    })

    if (pane && open) round(headerRow, palette).backgroundColor = mix(palette.raisedHigh, palette.accent, 0.15)
    highlight(headerRow, palette.raisedHigh)

    // Left: icon + verb
    headerRow.add(
      makeText(
        env,
        [
          chunk(isLive ? "◌ " : `${categoryIcon(s.category)} `, { fg: statusColor(palette, effStatus) }),
          chunk(s.verb, { fg: palette.muted }),
        ],
        { wrapMode: "none", flexShrink: 0 },
      ),
    )

    // Title + detail (clickable file link when `file` is set, single-line truncated like Desktop/Web)
    if (s.title || s.detail) {
      const target = file && fileLine ? `${file}:${fileLine}` : file
      headerRow.add(
        makeText(
          env,
          [
            ...(s.title
              ? [chunk(s.title, { fg: file ? palette.cyan : palette.text, attributes: file ? TextAttributes.UNDERLINE : 0 })]
              : []),
            ...(s.detail ? [dim(` ${s.detail}`, palette.faint)] : []),
          ],
          {
            wrapMode: "none",
            truncate: true,
            flexShrink: 1,
            minWidth: 0,
            onClick: target ? () => env.openTarget(target) : undefined,
          },
        ),
      )
    }

    // Spacer pushing trailing metrics & chevron to the right edge
    headerRow.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1, minWidth: 1 }))

    // Trailing: +additions −deletions cue duration chevron
    const trailing: TextChunk[] = []
    if (s.additions !== undefined && s.additions > 0) {
      trailing.push(bold(`+${s.additions}`, palette.success))
    }
    if (s.deletions !== undefined && s.deletions > 0) {
      if (trailing.length) trailing.push(chunk(" ", {}))
      trailing.push(bold(`−${s.deletions}`, palette.error))
    }
    if (s.cue) {
      if (trailing.length) trailing.push(chunk("  ", {}))
      trailing.push(
        s.cueTone && s.cueTone !== "muted"
          ? bold(s.cue, cueColor(palette, s.cueTone))
          : dim(s.cue, palette.faint),
      )
    }
    if (s.duration) {
      if (trailing.length) trailing.push(chunk("  ", {}))
      trailing.push(dim(s.duration, palette.faint))
    }
    if (trailing.length) trailing.push(chunk(" ", {}))
    trailing.push(pane && open ? bold("▸", palette.accent) : dim(open ? "▾" : "▸", palette.faint))
    headerRow.add(makeText(env, trailing, { wrapMode: "none", flexShrink: 0 }))

    container.add(headerRow)
    if (mcpApp && mcpAppUrl) {
      container.add(renderMcpAppInlinePreview(env, mcpApp, mcpAppUrl))
    }
    if (open && !pane) {
      container.add(renderToolDetail(env, rec, s.category, effStatus, stateKey))
    }
    if (nestedCalls.length > 0) {
      const nestedBox = makeSteps(env)
      for (const child of nestedCalls) nestedBox.add(renderToolRow(env, child, `${scopeKey}:sub`, true, true))
      container.add(nestedBox)
    }
  }
  env.pane?.watch(rec.id, container, () => {
    draw()
    container.requestRender()
  })
  draw()
  return container
}

function renderThoughtRow(env: ToolTuiEnv, items: readonly ReasoningRecord[], scopeKey: string): Renderable {
  const { palette } = env
  const text = items.map((r) => r.text).filter((t) => t.trim()).join("\n\n")
  const isLive = items.some((r) => r.status === "streaming")
  const preview = thoughtSummary(text)
  const duration = formatReasoningDuration(items)
  const stateKey = `${scopeKey}:thought:${items[0]?.id ?? "0"}`

  const container = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
  const draw = (): void => {
    clearChildren(container)
    const open = text.length > 0 && isExpanded(env, stateKey, false)
    const toggle = (): void => {
      if (!text.length) return
      toggleExpanded(env, stateKey, false)
      draw()
      container.requestRender()
    }
    setFoldable(container, { isOpen: () => open, toggle })
    const header = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      gap: 1,
      alignItems: "center",
      paddingX: 1,
      width: "100%",
      focusable: text.length > 0,
      onMouseUp: text.length
        ? (ev) => {
            ev.stopPropagation()
            toggle()
          }
        : undefined,
      onKeyDown: text.length
        ? (key) => {
            if (isActivateKey(key)) {
              key.preventDefault()
              key.stopPropagation()
              toggle()
            }
          }
        : undefined,
    })
    if (text.length > 0) highlight(header, palette.raisedHigh)

    header.add(
      makeText(
        env,
        [
          chunk(isLive ? "◌ " : `${ICON_BRAIN} `, { fg: isLive ? palette.accent : palette.muted }),
          chunk(isLive ? "Thinking" : "Thought", { fg: palette.muted }),
        ],
        { wrapMode: "none", flexShrink: 0 },
      ),
    )
    if (preview && !open) {
      header.add(
        makeText(env, [italic(preview, palette.faint)], {
          wrapMode: "none",
          truncate: true,
          flexShrink: 1,
          minWidth: 0,
        }),
      )
    }
    header.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1, minWidth: 1 }))

    const trailing: TextChunk[] = []
    if (isLive) trailing.push(bold("Streaming", palette.accent))
    if (duration) {
      if (trailing.length) trailing.push(chunk("  ", {}))
      trailing.push(dim(duration, palette.faint))
    }
    if (text.length > 0) {
      if (trailing.length) trailing.push(chunk(" ", {}))
      trailing.push(dim(open ? "▾" : "▸", palette.faint))
    }
    if (trailing.length) header.add(makeText(env, trailing, { wrapMode: "none", flexShrink: 0 }))

    container.add(header)
    if (open) {
      const body = makeDetail(env, isLive ? palette.accent : undefined)
      body.add(
        makePaneBar(
          env,
          [makeText(env, [dim("Reasoning", palette.faint)])],
          [makeAction(env, "Copy", () => env.copyText(text, "reasoning"))],
        ),
      )
      body.add(renderRichMarkdown(env, text.slice(0, 12000)))
      container.add(body)
    }
  }
  draw()
  return container
}

function runningLabelOf(members: readonly GroupMember[]): string | null {
  for (let i = members.length - 1; i >= 0; i--) {
    const m = members[i]
    if (m.kind === "tool" && (m.item.status === "running" || m.item.status === "streaming")) {
      return describeStep(m.item)
    }
  }
  if (members.some((m) => m.kind === "reasoning" && m.items.some((r) => r.status === "streaming"))) {
    return "Thinking…"
  }
  return null
}

// ── Unified Single-Surface Card (Exact Parity with renderUnifiedCard) ──

export function renderGroupedToolCards(env: ToolTuiEnv, entries: readonly GroupedEntry[]): Renderable {
  const { palette } = env
  const outer = makeCard(env)
  entries.forEach((entry, idx) => {
    if (entry.kind === "reasoning") {
      outer.add(renderThoughtRow(env, entry.items, env.scope))
      return
    }

    if (entry.kind === "tool") {
      outer.add(renderToolRow(env, entry.item, env.scope, false))
      return
    }

    // Stable group key by first member ID (never by length) so streaming preserves open state.
    const firstMember = entry.members[0]
    const firstId =
      firstMember?.kind === "tool"
        ? firstMember.item.id
        : firstMember?.kind === "reasoning"
          ? firstMember.items[0]?.id ?? String(idx)
          : String(idx)
    const gk = `${env.scope}:grp:${JSON.stringify([firstMember?.kind, firstId])}`
    const firstMemberKey =
      firstMember?.kind === "tool"
        ? `${env.scope}:${firstMember.item.id}`
        : firstMember?.kind === "reasoning"
          ? `${env.scope}:thought:${firstMember.items[0]?.id ?? "0"}`
          : ""

    const isLive = entry.members.some((m) =>
      m.kind === "tool"
        ? m.item.status === "running" || m.item.status === "streaming"
        : m.items.some((r) => r.status === "streaming"),
    )
    const defaultGroupOpen = firstMemberKey !== "" && isExpanded(env, firstMemberKey, false)
    const summary = describeGroup(entry.members)
    const liveStep = isLive ? runningLabelOf(entry.members) : null

    const grpBox = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", width: "100%" })
    const drawGroup = (): void => {
      clearChildren(grpBox)
      const open = isExpanded(env, gk, defaultGroupOpen)
      const toggle = (): void => {
        toggleExpanded(env, gk, defaultGroupOpen)
        drawGroup()
        grpBox.requestRender()
      }
      setFoldable(grpBox, { isOpen: () => open, toggle })

      const header = new BoxRenderable(env.ctx.renderer, {
        flexDirection: "row",
        gap: 1,
        alignItems: "center",
        paddingX: 1,
        width: "100%",
        focusable: true,
        onMouseUp: (ev) => {
          ev.stopPropagation()
          toggle()
        },
        onKeyDown: (keyEv) => {
          if (isActivateKey(keyEv)) {
            keyEv.preventDefault()
            keyEv.stopPropagation()
            toggle()
          }
        },
      })

      highlight(header, palette.raisedHigh)

      // Left: spinner or primary category icon + natural-language summary ("Edited foo.ts · ran npm test")
      const headerTitle = liveStep && summary.title === "Thinking" ? liveStep : summary.title
      header.add(
        makeText(
          env,
          [
            chunk(isLive ? "◌ " : `${categoryIcon(summary.category)} `, {
              fg: isLive ? palette.accent : summary.failed > 0 ? palette.error : palette.muted,
            }),
            chunk(headerTitle, { fg: palette.text }),
            ...(liveStep && liveStep !== headerTitle ? [dim(` · ${liveStep}`, palette.accent)] : []),
          ],
          { wrapMode: "none", truncate: true, flexShrink: 1, minWidth: 0 },
        ),
      )

      header.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1, minWidth: 1 }))

      // Trailing: +additions −deletions · N failed · N steps ▸
      const trailing: TextChunk[] = []
      if (summary.additions > 0) trailing.push(bold(`+${summary.additions}`, palette.success))
      if (summary.deletions > 0) {
        if (trailing.length) trailing.push(chunk(" ", {}))
        trailing.push(bold(`−${summary.deletions}`, palette.error))
      }
      if (summary.failed > 0) {
        if (trailing.length) trailing.push(chunk("  ", {}))
        trailing.push(bold(`${summary.failed} failed`, palette.error))
      }
      if (trailing.length) trailing.push(chunk("  ", {}))
      trailing.push(dim(`${entry.members.length} steps`, palette.faint))
      trailing.push(dim(open ? " ▾" : " ▸", palette.faint))
      header.add(makeText(env, trailing, { wrapMode: "none", flexShrink: 0 }))

      grpBox.add(header)

      if (open) {
        const steps = makeSteps(env)
        for (const m of entry.members) {
          steps.add(m.kind === "reasoning" ? renderThoughtRow(env, m.items, env.scope) : renderToolRow(env, m.item, env.scope, true))
        }
        grpBox.add(steps)
      }
    }
    drawGroup()
    outer.add(grpBox)
  })

  return outer
}

/** The line a folded turn shows for its steps. A click opens it. */
export function renderFoldLine(ctx: Plugin.Context, line: FoldLine, open: () => void): Renderable {
  const palette = resolvePalette(ctx.theme, ctx.themeMode)
  const working = line.state === "working"
  const tools = line.tools ? ` · ${toolsText(line.tools)}` : ""
  const row = new BoxRenderable(ctx.renderer, {
    width: "100%",
    onMouseUp: (ev) => {
      ev.stopPropagation()
      open()
    },
  })
  row.add(
    new TextRenderable(ctx.renderer, {
      content: styled([
        chunk(working ? "◌ " : "▸ ", { fg: working ? palette.accent : palette.muted }),
        chunk(working ? "Working" : foldText(line), { fg: line.state === "failed" ? palette.error : palette.muted }),
        dim(tools, palette.faint),
      ]),
      wrapMode: "none",
      truncate: true,
    }),
  )
  return row
}

export { resolvePalette }
