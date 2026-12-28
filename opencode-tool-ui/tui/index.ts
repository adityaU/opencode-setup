// Tool Output UI for OpenCode TUI: renders ```tool-cards NDJSON streams live in-place
// with expandable tool & thought cards, ANSI shell output, diffs, clickable file links,
// Kitty graphics for image attachments, Rex-first MCP Apps pop-out, and /tools + /apps commands.

import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, TextRenderable, type MarkdownCodeBlock, type RenderNodeContext, type Renderable } from "@opentui/core"
import { copyToClipboard, isRexAvailable, openLinkOrFile } from "../../opencode-inline-ui/tui/files.ts"
import { parseToolCardsNdjson } from "../gui/ndjson.ts"
import { parseFoldLine } from "../gui/fold-line.ts"
import { groupToolAndReasoningParts, type GroupMode } from "../gui/store.ts"
import { classifyTool, filePathFromInput, type ToolRecord } from "../gui/classify.ts"
import {
  buildMcpAppPopoutUrl,
  extractMcpAppTarget,
  mcpAppActionLabel,
  popOutMcpApp,
  type McpAppTarget,
} from "./mcp-apps.ts"
import { makePanel, outdent } from "../../opencode-inline-ui/tui/panel.ts"
import { renderCompaction } from "./compaction.ts"
import { canOpenPane, createDetails } from "./details.ts"
import { FOLDS, type TerminalFolds } from "./fold-contract.ts"
import { foldStep } from "./folds.ts"
import { installNativeCards, parseNativeRef, readRecords, settleAll } from "./native.ts"
import { changed, GROUP_NAMES, INITIAL, openSettings, type Preferences } from "./settings.ts"
import { renderFoldLine, renderGroupedToolCards, resolvePalette, type ToolTuiEnv } from "./render.ts"

const MAX_EXPANDED = 600
const MAX_SEEN_APPS = 200

function trimExpanded(map: Map<string, boolean>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done) return
    map.delete(first.value)
  }
}

function rememberSeen(set: Set<string>, key: string, max: number): boolean {
  if (set.has(key)) return false
  set.add(key)
  while (set.size > max) {
    const first = set.values().next()
    if (first.done) break
    set.delete(first.value)
  }
  return true
}

function activeSessionID(ctx: Plugin.Context): string | undefined {
  const route = ctx.ui.router.current()
  return route.type === "session" ? route.sessionID : undefined
}

function currentDirectory(ctx: Plugin.Context): string | undefined {
  return ctx.location?.directory ?? ctx.data.location.default()?.directory
}

function toolRecords(messages: readonly unknown[]): ToolRecord[] {
  const { refs, tools } = readRecords(messages)
  return refs.flatMap((ref) => (ref.kind === "tool" ? tools.get(ref.id) ?? [] : []))
}

function mcpAppsIn(records: readonly ToolRecord[], sessionID: string): McpAppTarget[] {
  const out: McpAppTarget[] = []
  for (const rec of records) {
    if (rec.status !== "completed") continue
    const target = extractMcpAppTarget(rec, sessionID)
    if (target && buildMcpAppPopoutUrl(target)) out.push(target)
  }
  return out
}

export default Plugin.define({
  id: "opencode-tool-ui.tui",
  setup(ctx) {
    const expanded = new Map<string, boolean>()
    const uiState = new Map<string, unknown>()
    const seenMcpApps = new Set<string>()
    const [prefs, updatePrefs] = ctx.storage.store("mcp-apps", {
      initial: INITIAL,
    })
    const native = installNativeCards(ctx, {
      enabled: () => prefs.nativeCards !== false,
      showThoughts: () => prefs.showThoughts !== false,
    })
    const sessionTools = (sessionID: string): ToolRecord[] => toolRecords(settleAll(native.messages(sessionID)))
    const sessionApps = (sessionID: string): McpAppTarget[] => mcpAppsIn(sessionTools(sessionID), sessionID)

    const openTarget = (target: string): void => {
      void openLinkOrFile(ctx, target, currentDirectory(ctx))
    }

    const openMcpApp = (target: McpAppTarget): void => {
      void popOutMcpApp(ctx, target)
    }

    const copyText = (text: string, label?: string): void => {
      if (copyToClipboard(text)) {
        ctx.ui.toast.show({ message: label ? `Copied ${label}` : "Copied to clipboard", variant: "info", duration: 1500 })
      }
    }

    /** The settings as they are; a store written by an older version lacks the newer ones. */
    const settings = (): Preferences => {
      const set: Preferences = { ...INITIAL, ...prefs }
      return { ...set, groupMode: set.groupMode === "context" || set.groupMode === "none" ? set.groupMode : "all" }
    }
    const change = async (key: keyof Preferences): Promise<void> => {
      const next = changed(settings(), key)
      if (key === "detailsPane" && !next.detailsPane) details.close()
      await updatePrefs((draft) => void Object.assign(draft, { [key]: next[key] }))
    }
    const usesPane = (): boolean => prefs.detailsPane === true && canOpenPane()
    const details = createDetails(ctx, { steps: sessionTools, openTarget, copyText })

    // Seed already-completed MCP Apps so we only notify/auto-popout newly completed ones.
    const seedCurrentSession = (): void => {
      const sid = activeSessionID(ctx)
      if (!sid) return
      for (const app of sessionApps(sid)) {
        rememberSeen(seenMcpApps, `${app.sessionId}:${app.messageId}:${app.callId}`, MAX_SEEN_APPS)
      }
    }
    seedCurrentSession()

    // Watch live session events for newly completed MCP App tool calls (including `html_show`/`html_update`).
    const unlisten = ctx.data.listen(({ details }) => {
      const ev = details as unknown as Record<string, unknown>
      const props = (ev.properties && typeof ev.properties === "object" ? ev.properties : ev) as Record<string, unknown>
      const part = (props.part && typeof props.part === "object" ? props.part : undefined) as Record<string, unknown> | undefined
      if (!part) return
      const sessionID =
        (typeof part.sessionID === "string" && part.sessionID) ||
        (typeof props.sessionID === "string" && props.sessionID) ||
        activeSessionID(ctx)
      const messageID =
        (typeof part.messageID === "string" && part.messageID) ||
        (typeof props.messageID === "string" && props.messageID) ||
        undefined
      if (!sessionID || !messageID) return

      const [rec] = toolRecords([{ id: messageID, content: [part] }])
      if (!rec || rec.status !== "completed") return
      const target = extractMcpAppTarget(rec, sessionID)
      if (!target || !buildMcpAppPopoutUrl(target)) return

      const dedupeKey = `${target.sessionId}:${target.messageId}:${target.callId}`
      if (!rememberSeen(seenMcpApps, dedupeKey, MAX_SEEN_APPS)) return

      if (prefs.autoPopout) {
        void popOutMcpApp(ctx, target)
      } else if (sessionID === activeSessionID(ctx)) {
        const dest = isRexAvailable() ? "Rex" : "browser"
        ctx.ui.toast.show({
          title: `MCP App ready: ${target.title}`,
          message: `Run /popout to open in ${dest} (or /apps to browse)`,
          variant: "info",
          duration: 4500,
        })
      }
    })

    const renderToolCardsBlock = (block: MarkdownCodeBlock, nodeCtx: RenderNodeContext): Renderable | undefined | null => {
      const palette = resolvePalette(ctx.theme, ctx.themeMode)
      const ref = parseNativeRef(block.text ?? "")
      const sessionId = activeSessionID(ctx)
      const envFor = (blockKey: string): ToolTuiEnv => ({
        ctx,
        palette,
        syntaxStyle: nodeCtx.syntaxStyle,
        treeSitterClient: nodeCtx.treeSitterClient,
        expanded,
        uiState,
        scope: `${sessionId ?? "-"}:${blockKey}`,
        sessionId,
        autoExpandShell: Boolean(prefs.autoExpandShell),
        autoExpandEdit: Boolean(prefs.autoExpandEdit),
        openTarget,
        openMcpApp,
        copyText,
        ...(usesPane() && { pane: details }),
      })

      const compaction = ref && native.compaction(ref)
      if (ref && compaction) {
        trimExpanded(expanded, MAX_EXPANDED)
        return outdent(renderCompaction(envFor(ref.run), compaction))
      }
      const found = ref && native.records(ref)
      const parsed = ref ? { refs: [], tools: new Map(), reasonings: new Map(), ...found, blockKey: ref.run } : parseToolCardsNdjson(block.text ?? "")
      if (parsed.refs.length === 0) {
        const box = outdent(makePanel(ctx.renderer, palette))
        box.add(
          new TextRenderable(ctx.renderer, {
            content: block.closed ? "Tool activity unavailable." : "◌ Loading tool activity…",
            fg: palette.muted,
          }),
        )
        return box
      }

      if (usesPane()) details.offer(parsed.tools.values(), nodeCtx.syntaxStyle)
      trimExpanded(expanded, MAX_EXPANDED)
      const { groupMode }: { groupMode: GroupMode } = settings()
      const grouped = groupToolAndReasoningParts(parsed.refs, parsed.tools, parsed.reasonings, prefs.showThoughts !== false, groupMode)
      if (grouped.length === 0) return new BoxRenderable(ctx.renderer, {})

      return outdent(renderGroupedToolCards(envFor(parsed.blockKey), grouped))
    }

    // /tools, /apps, /popout, and /apps-auto commands
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "tool-ui.mcp-apps.popout-latest",
          title: "MCP Apps: Pop out latest view in Rex",
          description: "Open the most recent MCP App or HTML view in a Rex block beside the chat, or in the browser",
          group: "MCP Apps",
          palette: true,
          slash: { name: "popout", aliases: ["mcp-app-open"] },
          async run() {
            const sessionID = activeSessionID(ctx)
            if (!sessionID) {
              ctx.ui.toast.show({ message: "Open a session first to pop out an MCP App.", variant: "warning" })
              return
            }
            const apps = sessionApps(sessionID)
            const latest = apps[apps.length - 1]
            if (!latest) {
              ctx.ui.toast.show({ message: "No MCP App views found in this session.", variant: "info" })
              return
            }
            await popOutMcpApp(ctx, latest)
          },
        },
        {
          id: "tool-ui.mcp-apps.browse",
          title: "MCP Apps: Browse & pop out views in Rex",
          description: "List MCP App and HTML views in this session and open one beside the chat",
          group: "MCP Apps",
          palette: true,
          slash: { name: "apps", aliases: ["mcp-apps"] },
          async run() {
            const sessionID = activeSessionID(ctx)
            if (!sessionID) {
              ctx.ui.toast.show({ message: "Open a session first to browse MCP Apps.", variant: "warning" })
              return
            }
            const apps = sessionApps(sessionID)
            if (apps.length === 0) {
              ctx.ui.toast.show({ message: "No MCP App views found in this session.", variant: "info" })
              return
            }
            const picked = await ctx.ui.dialog.select({
              title: `MCP Apps (${apps.length}) · ${isRexAvailable() ? "Rex" : "Browser"}`,
              placeholder: "Filter by server, tool, or template…",
              options: apps
                .slice()
                .reverse()
                .map((app, idx) => ({
                  title: `\uF484 ${app.title}`,
                  value: apps.length - 1 - idx,
                  description: app.resourceUri || app.toolName,
                  footer: app.server,
                })),
              actions: [
                {
                  bind: "c",
                  title: "Copy URL",
                  selection: "required",
                  onTrigger(index) {
                    const chosen = apps[index]
                    const url = chosen ? buildMcpAppPopoutUrl(chosen) : null
                    if (url) copyText(url, "MCP App URL")
                  },
                },
              ],
            })
            if (picked === undefined) return
            const chosen = apps[picked]
            if (chosen) await popOutMcpApp(ctx, chosen)
          },
        },
        {
          id: "tool-ui.mcp-apps.toggle-auto",
          title: "MCP Apps: Toggle auto pop-out in Rex",
          description: "Open new MCP App views beside the chat when tool calls finish",
          group: "MCP Apps",
          palette: true,
          slash: { name: "apps-auto", aliases: ["mcp-apps-auto"] },
          async run() {
            await change("autoPopout")
            ctx.ui.toast.show({
              message: settings().autoPopout
                ? `MCP Apps auto pop-out enabled (${isRexAvailable() ? "Rex" : "browser"})`
                : "MCP Apps auto pop-out disabled",
              variant: "info",
              duration: 2500,
            })
          },
        },
        {
          id: "tool-ui.cycle-grouping",
          title: "Tool UI: Cycle tool grouping (All / Context / Ungrouped)",
          description: "Matches Desktop & Web grouping modes for tool-cards",
          group: "Tool UI",
          palette: true,
          slash: { name: "tools-group" },
          async run() {
            await change("groupMode")
            ctx.ui.toast.show({ message: `Tool grouping: ${GROUP_NAMES[settings().groupMode]}`, variant: "info", duration: 2000 })
          },
        },
        {
          id: "tool-ui.toggle-native",
          title: "Tool UI: Toggle cards for every model",
          description: "Use tool cards for Claude, GPT and others too, or OpenCode's own tool rows",
          group: "Tool UI",
          palette: true,
          slash: { name: "tools-cards" },
          async run() {
            await change("nativeCards")
            ctx.ui.toast.show({ message: settings().nativeCards ? "Tool cards on for every model" : "Tool cards on for Antigravity only", variant: "info", duration: 2000 })
          },
        },
        {
          id: "tool-ui.settings",
          title: "Settings: tools and replies",
          description: "The details pane, grouping, thoughts and what opens by itself",
          group: "Tool UI",
          palette: true,
          slash: { name: "tools-settings" },
          run: () => openSettings(ctx, settings, change),
        },
        {
          id: "tool-ui.toggle-details",
          title: "Tool UI: Turn the details pane on or off",
          description: "Input and output of a step in a Rex pane on the right, instead of under it",
          group: "Tool UI",
          palette: true,
          slash: { name: "tools-pane" },
          async run() {
            await change("detailsPane")
            ctx.ui.toast.show({ message: settings().detailsPane ? (canOpenPane() ? "Details pane on: choose a step to see it on the right" : "Details pane on, but it only opens in Rex") : "Details pane off: steps open in the chat", variant: "info", duration: 2500 })
          },
        },
        {
          id: "tool-ui.inspect",
          title: "Tool UI: Inspect session tool calls & files",
          description: "Browse tool outputs, open touched files, or pop out MCP Apps in Rex",
          group: "Tool UI",
          palette: true,
          slash: { name: "tools" },
          async run() {
            const sessionID = activeSessionID(ctx)
            if (!sessionID) {
              ctx.ui.toast.show({ message: "Open a session first to inspect tools.", variant: "warning" })
              return
            }
            const records = sessionTools(sessionID)
            if (records.length === 0) {
              ctx.ui.toast.show({ message: "No native tool calls recorded in this session.", variant: "info" })
              return
            }
            const picked = await ctx.ui.dialog.select({
              title: `Session Tool Calls (${records.length})`,
              placeholder: "Filter by tool, command, or file path…",
              options: records
                .slice()
                .reverse()
                .map((r, idx) => {
                  const s = classifyTool(r)
                  const app = r.status === "completed" ? extractMcpAppTarget(r, sessionID) : null
                  return {
                    title: app ? `\uF484 ${app.title}` : `${s.verb} ${s.title}`.trim(),
                    value: records.length - 1 - idx,
                    description: app ? app.resourceUri || app.server : s.detail || s.file || r.name,
                    footer: app ? (isRexAvailable() ? "Rex" : "App") : s.duration || r.status,
                  }
                }),
            })
            if (picked === undefined) return
            const chosen = records[picked]
            const app = chosen.status === "completed" ? extractMcpAppTarget(chosen, sessionID) : null
            const appUrl = app ? buildMcpAppPopoutUrl(app) : null
            if (app && appUrl) {
              const action = await ctx.ui.dialog.select({
                title: app.title,
                placeholder: app.resourceUri || app.server,
                options: [
                  { title: mcpAppActionLabel(), value: "popout", description: isRexAvailable() ? "Opens in a Rex block" : "Opens in default browser" },
                  { title: "Copy pop-out URL", value: "copy", description: appUrl },
                  { title: "Inspect raw output", value: "raw", description: chosen.name },
                ],
              })
              if (action === "popout") {
                await popOutMcpApp(ctx, app)
                return
              }
              if (action === "copy") {
                copyText(appUrl, "MCP App URL")
                return
              }
              if (action !== "raw") return
            }

            if (usesPane()) return details.open(chosen)
            const file = classifyTool(chosen).file || filePathFromInput(chosen.input)
            if (file) {
              await openLinkOrFile(ctx, file, currentDirectory(ctx))
            } else {
              await ctx.ui.dialog.alert({
                title: `${chosen.name} (${chosen.status})`,
                message: (chosen.errorMessage || chosen.textOutput || JSON.stringify(chosen.input, null, 2)).slice(0, 8000),
              })
            }
          },
        },
      ],
    }))

    const unregister = ctx.markdown.registerCodeBlockRenderer("tool-cards", renderToolCardsBlock)
    const unregisterFold = ctx.markdown.registerCodeBlockRenderer("turn-fold", (block: MarkdownCodeBlock) => {
      const line = parseFoldLine(block.text ?? "")
      const session = activeSessionID(ctx)
      return line && session ? renderFoldLine(ctx, line, () => void native.fold(session, line.id, "open")) : undefined
    })
    const shared = globalThis as { [FOLDS]?: TerminalFolds }
    const folds: TerminalFolds = { step: foldStep, turn: native.fold }
    shared[FOLDS] = folds
    return () => {
      if (shared[FOLDS] === folds) delete shared[FOLDS]
      details.dispose()
      native.dispose()
      unregister()
      unregisterFold()
      unlisten()
      expanded.clear()
      uiState.clear()
      seenMcpApps.clear()
    }
  },
})
