// A compaction as an accordion: one row to open the summary, in place of the TUI's line across the chat
// with the whole summary under it.

import { BoxRenderable, MarkdownRenderable, ScrollBoxRenderable, type Renderable, type TextChunk } from "@opentui/core"
import { chunk, dim } from "../../opencode-inline-ui/tui/theme.ts"
import type { CompactionRecord } from "./native.ts"
import { clearChildren, isActivateKey, isExpanded, makeAction, makeHairline, makePaneBar, makeText, renderRichMarkdown, toggleExpanded, type ToolTuiEnv } from "./render.ts"

const ICON_COMPACT = "\uDB81\uDE16" // nf-md-unfold_less_horizontal
const TITLES: Record<CompactionRecord["status"], string> = {
  running: "Compacting the conversation…",
  completed: "Conversation compacted",
  failed: "Compaction failed",
  cancelled: "Compaction cancelled",
}

function tokenCount(n: number): string {
  if (n < 1000) return String(n)
  return n < 999_500 ? `${(n / 1000).toFixed(n < 9950 ? 1 : 0)}K` : `${(n / 1_000_000).toFixed(1)}M`
}

export function renderCompaction(env: ToolTuiEnv, record: CompactionRecord): Renderable {
  const { palette } = env
  const { status, text, tokens } = record
  const accent = status === "failed" ? palette.error : status === "running" ? palette.accent : palette.muted
  const card = new BoxRenderable(env.ctx.renderer, {
    border: true,
    borderStyle: "rounded",
    borderColor: palette.border,
    flexDirection: "column",
    width: "100%",
  })
  const draw = (): void => {
    clearChildren(card)
    const open = text.length > 0 && isExpanded(env, env.scope, false)
    const toggle = (): void => {
      toggleExpanded(env, env.scope, false)
      keepInView(card, !open)
      draw()
      card.requestRender()
    }
    const shade = (on: boolean) => (): void => {
      header.backgroundColor = on ? palette.raised : undefined
      header.requestRender()
    }
    const header: BoxRenderable = new BoxRenderable(env.ctx.renderer, {
      flexDirection: "row",
      gap: 1,
      paddingX: 1,
      width: "100%",
      ...(text.length > 0 && {
        focusable: true,
        onMouseOver: shade(true),
        onMouseOut: shade(false),
        onMouseUp: (ev) => {
          ev.stopPropagation()
          toggle()
        },
        onKeyDown: (key) => {
          if (!isActivateKey(key)) return
          key.preventDefault()
          key.stopPropagation()
          toggle()
        },
      }),
    })
    const title = [chunk(status === "running" ? "◌ " : `${ICON_COMPACT} `, { fg: accent }), chunk(TITLES[status], { fg: status === "failed" ? palette.error : palette.text })]
    header.add(makeText(env, title, { wrapMode: "none", truncate: true, flexShrink: 1, minWidth: 0 }))
    header.add(new BoxRenderable(env.ctx.renderer, { flexGrow: 1, minWidth: 1 }))
    const trailing: TextChunk[] = []
    if (tokens && status === "completed") trailing.push(dim(`${tokenCount(tokens.before)} → ${tokenCount(tokens.after)} tokens`, palette.faint))
    if (text) trailing.push(dim(open ? " ▾" : " ▸", palette.faint))
    if (trailing.length) header.add(makeText(env, trailing, { wrapMode: "none", flexShrink: 0 }))
    card.add(header)
    if (!open) return

    card.add(makeHairline(env))
    const body = new BoxRenderable(env.ctx.renderer, { flexDirection: "column", paddingX: 1, width: "100%" })
    if (status === "failed") body.add(makeText(env, text, { fg: palette.error }))
    else {
      const label = makeText(env, [dim("What the model still remembers", palette.faint)])
      body.add(makePaneBar(env, [label], [makeAction(env, "Copy", () => env.copyText(text, "summary"))]))
      body.add(renderRichMarkdown(env, text))
    }
    card.add(body)
  }
  draw()
  replaceDivider(card)
  return card
}

/** Else a chat scrolled to its end stays there, and opening the card there shows only its last lines. */
function keepInView(card: BoxRenderable, opening: boolean): void {
  let chat: Renderable | null = card.parent
  while (chat && !(chat instanceof ScrollBoxRenderable)) chat = chat.parent
  if (!(chat instanceof ScrollBoxRenderable)) return
  const { y, height } = chat.viewport
  if (card.y < y || (opening && card.y > y + height / 2)) chat.scrollChildIntoView(card, { align: "start" })
  else if (opening) setTimeout(chat.anchor(card), 100)
}

/** Hides the TUI's own "── Compaction ──" line above the card, and brings it back if the card goes. */
function replaceDivider(card: BoxRenderable): void {
  // The card is put in its place right after this
  queueMicrotask(() => {
    let markdown: Renderable | null = card.parent
    while (markdown && !(markdown instanceof MarkdownRenderable)) markdown = markdown.parent
    const holder = markdown?.parent
    const [divider, content, ...others] = holder?.parent?.getChildren() ?? []
    if (!(holder instanceof BoxRenderable) || content !== holder || others.length > 0) return
    // Its shape in the TUI: a line, the label, a line
    if (!(divider instanceof BoxRenderable) || divider.getChildren().length !== 3) return
    divider.visible = false
    holder.paddingTop = 0
    card.once("destroyed", () =>
      queueMicrotask(() => {
        if (!markdown || markdown.isDestroyed || divider.isDestroyed) return
        if ((markdown as MarkdownRenderable).content.startsWith("```tool-cards")) return
        divider.visible = true
        holder.paddingTop = 1
      }),
    )
  })
}
