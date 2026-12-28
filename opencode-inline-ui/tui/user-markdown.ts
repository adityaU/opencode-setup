import type { Plugin } from "@opencode/plugin/tui"
import { generateSyntax } from "@opencode/theme/tui"
import { BoxRenderable, MarkdownRenderable, TextRenderable, type Renderable, type SyntaxStyle } from "@opentui/core"
import { makeLinkedMarkdown } from "./links.ts"

// Keep plain prompts as typed, including pasted whitespace and bare URLs.
const MARKDOWN = /[*_`~\\|]|\[[^\]\n]+\]|<https?:|^[ \t]*(?:#{1,6}\s|>|[-+]\s|\d+[.)]\s|[-=]{2,}\s*$)/m

export function renderUserMarkdown(ctx: Plugin.Context, openTarget: (target: string) => void): () => void {
  const { renderer } = ctx
  const mounted = new Map<TextRenderable, MarkdownRenderable>()
  let theme: Plugin.Context["theme"] | undefined
  let syntax: SyntaxStyle | undefined

  const unmount = (source: TextRenderable, markdown: MarkdownRenderable) => {
    if (!source.isDestroyed) source.visible = true
    if (!markdown.isDestroyed) markdown.destroyRecursively()
    mounted.delete(source)
  }

  function visit(node: Renderable, sessionID: string, seen: Set<TextRenderable>): void {
    if (!node.visible || node.isDestroyed || node instanceof MarkdownRenderable || node instanceof TextRenderable) return
    if (!node.id.startsWith("msg_")) {
      for (const child of node.getChildren()) visit(child, sessionID, seen)
      return
    }

    // This is the host's transcript row ID. Confirm its role and locate only the text
    // matching the message, leaving preview images, attachment labels and row actions in place.
    const message = ctx.data.session.message.get(sessionID, node.id)
    if (message?.type !== "user" || !MARKDOWN.test(message.text)) return
    const bubble = node.getChildren()[0]
    if (!(bubble instanceof BoxRenderable)) return
    for (const body of bubble.getChildren()) {
      if (!(body instanceof BoxRenderable)) continue
      const source = body.getChildren()[0]
      if (!(source instanceof TextRenderable) || source.plainText !== message.text) continue
      seen.add(source)
      if (mounted.has(source)) return

      syntax ??= generateSyntax(ctx.theme, renderer.nativeScene)
      const markdown = makeLinkedMarkdown(renderer, openTarget, {
        content: message.text,
        syntaxStyle: syntax,
        conceal: true,
        fg: source.fg,
        tableOptions: { style: "grid", cellPaddingX: 1, borderColor: ctx.theme.border.base },
        flexShrink: 0,
      }, {
        color: ctx.theme.markdown.link,
        cwd: ctx.location?.directory,
      })
      body.add(markdown, 1)
      source.visible = false
      mounted.set(source, markdown)
      return
    }
  }

  const render = async () => {
    const route = ctx.ui.router.current()
    const find = ctx.keymap.mode.current() === "find"
    // Find tracks offsets in the host's original text node. Restore it while Find is open
    // so its counts, highlights, and jump targets stay on the same text.
    const currentTheme = ctx.theme
    if (theme !== currentTheme) {
      for (const [source, markdown] of mounted) unmount(source, markdown)
      const previous = syntax
      syntax = undefined
      theme = currentTheme
      if (previous) void renderer.idle().then(() => previous.destroy())
    }

    const seen = new Set<TextRenderable>()
    if (route.type === "session" && !find) visit(renderer.root, route.sessionID, seen)
    for (const [source, markdown] of mounted) {
      if (!seen.has(source)) unmount(source, markdown)
    }
  }

  renderer.setFrameCallback(render)
  renderer.requestRender()
  return () => {
    renderer.removeFrameCallback(render)
    for (const [source, markdown] of mounted) unmount(source, markdown)
    renderer.requestRender()
    void renderer.idle().then(() => syntax?.destroy())
  }
}
