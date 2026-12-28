// Inline UI for OpenCode TUI: 1-to-1 rendering of ```ui / ```opman-ui / ```a2ui JSON widget blocks
// with live API data, cross-device synced answers, clickable file links + previewer, Rex split
// integration, and /ui-preview + /ui-demo commands.

import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, TextRenderable, type MarkdownCodeBlock, type RenderNodeContext, type Renderable } from "@opentui/core"
import { DEMO_PAYLOAD } from "../gui/demo.ts"
import { hashText, looksLikeJson, parseSource, scanPartial, type UIBlock } from "../gui/parse.ts"
import { callbackMessage } from "../gui/reply.ts"
import { createTuiAnswers } from "./answers.ts"
import { roundScreen } from "./corners.ts"
import { copyToClipboard, openLinkOrFile } from "./files.ts"
import { makePanel, mix, outdent } from "./panel.ts"
import { renderPayload, renderSingleBlock, renderStreaming } from "./blocks.ts"
import { resolvePalette } from "./theme.ts"
import type { TuiRenderEnv } from "./controls.ts"
import { renderUserMarkdown } from "./user-markdown.ts"

const LANGUAGES = ["ui", "opman-ui", "a2ui"] as const
const MAX_STATE_ENTRIES = 600

function trimState(map: Map<string, unknown>, max: number): void {
  while (map.size > max) {
    const first = map.keys().next()
    if (first.done) return
    map.delete(first.value)
  }
}

function activeSessionID(ctx: Plugin.Context): string | undefined {
  const route = ctx.ui.router.current()
  return route.type === "session" ? route.sessionID : undefined
}

function currentDirectory(ctx: Plugin.Context): string | undefined {
  return ctx.location?.directory ?? ctx.data.location.default()?.directory
}

function createReplySender(ctx: Plugin.Context): (label: string, payload?: unknown) => void {
  return (label, payload) => {
    const text = payload === undefined ? label : callbackMessage(label, payload)
    const sessionID = activeSessionID(ctx)
    if (!sessionID) {
      ctx.ui.toast.show({ title: "Inline UI", message: `No active session for "${text}"`, variant: "warning" })
      return
    }
    void ctx.client.session
      .prompt({ sessionID, text })
      .then(() => {
        ctx.ui.toast.show({ message: `Sent: ${text.split("\n")[0]}`, variant: "info", duration: 2000 })
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err)
        ctx.ui.toast.show({ title: "Inline UI reply failed", message: msg, variant: "error" })
      })
  }
}

function errorBox(ctx: Plugin.Context, message: string): Renderable {
  const palette = resolvePalette(ctx.theme, ctx.themeMode)
  const box = makePanel(ctx.renderer, palette, { backgroundColor: mix(palette.raised, palette.error, 0.1) })
  box.add(new TextRenderable(ctx.renderer, { content: `✕ Inline UI: ${message}`, fg: palette.error, wrapMode: "word" }))
  return box
}

export default Plugin.define({
  id: "opencode-inline-ui.tui",
  setup(ctx) {
    const state = new Map<string, unknown>()
    const answers = createTuiAnswers(ctx)
    const sendReply = createReplySender(ctx)

    const openTarget = (target: string): void => {
      void openLinkOrFile(ctx, target, currentDirectory(ctx))
    }

    const copyText = (text: string, label?: string): void => {
      if (copyToClipboard(text)) {
        ctx.ui.toast.show({ message: label ? `Copied ${label}` : "Copied to clipboard", variant: "info", duration: 1500 })
      }
    }

    const renderCodeBlock = (block: MarkdownCodeBlock, nodeCtx: RenderNodeContext): Renderable | undefined | null => {
      const code = block.text ?? ""
      if (!looksLikeJson(code)) return nodeCtx.defaultRender()

      const palette = resolvePalette(ctx.theme, ctx.themeMode)
      const key = `${activeSessionID(ctx) ?? "-"}:${hashText(code)}`
      trimState(state, MAX_STATE_ENTRIES)

      const env: TuiRenderEnv = {
        ctx,
        palette,
        syntaxStyle: nodeCtx.syntaxStyle,
        treeSitterClient: nodeCtx.treeSitterClient,
        state,
        answers,
        key,
        cwd: currentDirectory(ctx),
        sendReply,
        openTarget,
        copyText,
        renderBlock(b: UIBlock, path: string, depth: number): Renderable {
          try {
            return renderSingleBlock(env, b, path, depth)
          } catch (err) {
            return errorBox(ctx, err instanceof Error ? err.message : String(err))
          }
        },
      }

      const parsed = parseSource(code)
      if (parsed.kind !== "ok" && !block.closed) {
        const shape = scanPartial(code)
        if (!shape) return nodeCtx.defaultRender()
        try {
          return outdent(renderStreaming(env, shape))
        } catch (err) {
          return errorBox(ctx, err instanceof Error ? err.message : String(err))
        }
      }
      if (parsed.kind === "outline") return nodeCtx.defaultRender()
      if (parsed.kind !== "ok") return errorBox(ctx, "Incomplete or invalid widget JSON")

      try {
        return outdent(renderPayload(env, parsed.payload))
      } catch (err) {
        return errorBox(ctx, err instanceof Error ? err.message : String(err))
      }
    }

    // Slash commands & palette entries for TUI file preview and demo gallery
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "inline-ui.preview",
          title: "Inline UI: Preview file",
          description: "Preview a local file in TUI, Rex split, or default app",
          group: "Inline UI",
          palette: true,
          slash: { name: "ui-preview", arguments: true },
          async run(input) {
            const target =
              input?.trim() ||
              (await ctx.ui.dialog.prompt({
                title: "Preview file",
                placeholder: "/path/to/file or relative/path.ts:42",
              }))
            if (target) await openLinkOrFile(ctx, target, currentDirectory(ctx))
          },
        },
        {
          id: "inline-ui.demo",
          title: "Inline UI: Widget gallery",
          description: "Emit the full 37-widget Inline UI gallery into the active session",
          group: "Inline UI",
          palette: true,
          slash: { name: "ui-demo" },
          async run() {
            const summary = DEMO_PAYLOAD.blocks
              .map((b) => `• ${b.type}`)
              .join("\n")
            const picked = await ctx.ui.dialog.select({
              title: "Inline UI Widget Gallery",
              options: [
                { title: "Copy full demo ```ui payload to clipboard", value: "copy", description: "Paste anywhere to preview all widgets" },
                { title: "Show supported widget catalog", value: "list", description: "All 37 widget types + live data + file links" },
              ],
            })
            if (picked === "copy") {
              copyText("```ui\n" + JSON.stringify(DEMO_PAYLOAD) + "\n```", "demo ```ui block")
            } else if (picked === "list") {
              await ctx.ui.dialog.alert({
                title: "Inline UI TUI — Supported Widgets",
                message:
                  "Core: alert, callout, status, card, markdown, blockquote, divider, separator\n" +
                  "Data: kv, table (sortable), metric, stat-group, progress, badge, steps, list, timeline\n" +
                  "Charts: chart (bar/stacked/line/area/pie/donut/scatter/histogram), sparkline, gauge, heatmap, sankey, gantt\n" +
                  "Code: code, diff, terminal (ANSI SGR), file-tree (clickable), mermaid, json (tree), log (filtered)\n" +
                  "Structured: comparison (better highlighting), kanban (moveable), countdown (live), command\n" +
                  "Interactive: button, toggle, tag-group, checklist, rating, slider, form, wizard, datetime (synced across devices)\n" +
                  "Media & Live: link, image (Kitty graphics), pdf, video, audio, avatar, live data.source + data.bind\n\n" +
                  `Demo envelope top-level blocks:\n${summary}`,
              })
            }
          },
        },
      ],
    }))

    const unregisters = LANGUAGES.map((lang) => ctx.markdown.registerCodeBlockRenderer(lang, renderCodeBlock))
    const square = roundScreen(ctx.renderer, () => resolvePalette(ctx.theme, ctx.themeMode))
    const stopUserMarkdown = renderUserMarkdown(ctx, openTarget)
    return () => {
      stopUserMarkdown()
      square()
      for (const unregister of unregisters) unregister()
      answers.dispose()
      state.clear()
    }
  },
})
