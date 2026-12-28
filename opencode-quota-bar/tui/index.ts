// Quota in the terminal: an icon under the message box with what is left for the chosen model, and /quota for
// all providers. The server half fetches it, as for Desktop.

import { Plugin } from "@opencode/plugin/tui"
import { BoxRenderable, RGBA, type TextChunk, TextRenderable } from "@opentui/core"
import { clearChildren, makePanel, mix, round } from "../../opencode-inline-ui/tui/panel.ts"
import { bold, chunk, resolvePalette, styled, type TuiPalette } from "../../opencode-inline-ui/tui/theme.ts"
import type { ProviderId, ProviderQuota, QuotaSnapshot } from "../src/providers/types.ts"
import { ago, current, type Health, health, parseSnapshot, signedIn, until } from "./format.ts"

const POLL_MS = 120_000
const RETRY_MS = 5_000
/** nf-md-speedometer, the gauge of the Desktop icon. */
const GAUGE = "\u{F04C5}"
/** Columns of a window's name and of its bar. */
const NAME = 22
const BAR = 14
const BRAND: Readonly<Record<ProviderId, string>> = { claude: "#d97757", chatgpt: "#10a37f", antigravity: "#60a5fa" }

const LOADED = Symbol.for("opencode-quota-bar.tui")

export default Plugin.define({
  id: "opencode-quota-bar.tui",
  setup(ctx) {
    // Both the server and cli.json can name this plugin; one of them is enough
    const loaded = globalThis as { [LOADED]?: boolean }
    if (loaded[LOADED]) return
    loaded[LOADED] = true
    const { renderer } = ctx

    let snapshot: QuotaSnapshot | undefined
    let busy = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let ended = false

    const palette = (): TuiPalette => resolvePalette(ctx.theme, ctx.themeMode)
    const color = (of: Health, { success, warning, error, muted }: TuiPalette): RGBA => ({ good: success, warn: warning, low: error, unknown: muted })[of]

    // ── The icon ────────────────────────────────────────────────────
    const icons = new Set<TextRenderable>()
    const label = (narrow: boolean): TextChunk[] => {
      const provider = current(signedIn(snapshot), ctx.ui.model.current()?.providerID)
      if (!provider) return []
      const left = provider.status === "ok" ? provider.primaryPercentRemaining : undefined
      const colors = palette()
      const fg = color(health(left), colors)
      return [chunk(GAUGE, { fg }), ...(narrow ? [] : [chunk(left === undefined ? " –" : ` ${Math.round(left)}%`, { fg })])]
    }
    /** The model and the window can change between two frames, so the icon looks for itself. */
    const update = (icon: TextRenderable): void => {
      const chunks = label(renderer.width < 70)
      const text = chunks.map((part) => part.text).join("")
      const fg = chunks[0]?.fg
      if (icon.visible !== chunks.length > 0) icon.visible = chunks.length > 0
      const before = shown.get(icon)
      if (before?.text === text && (before.fg === fg || (fg && before.fg?.equals(fg)))) return
      shown.set(icon, { text, fg })
      icon.content = styled(chunks)
    }
    const shown = new WeakMap<TextRenderable, { text: string; fg?: RGBA }>()
    const onFrame = async (): Promise<void> => {
      for (const icon of icons) update(icon)
    }
    renderer.setFrameCallback(onFrame)

    ctx.ui.slot({
      append: "prompt.footer.status",
      render: () => {
        const icon = new TextRenderable(renderer, { content: "", wrapMode: "none", flexShrink: 0, selectable: false, onMouseUp: () => open() })
        icons.add(icon)
        icon.once("destroyed", () => icons.delete(icon))
        update(icon)
        return icon
      },
    })

    // ── The list ────────────────────────────────────────────────────
    let list: BoxRenderable | undefined
    const line = (left: TextChunk[], right: TextChunk[]): BoxRenderable => {
      const row = new BoxRenderable(renderer, { flexDirection: "row", justifyContent: "space-between", width: "100%", gap: 1 })
      row.add(new TextRenderable(renderer, { content: styled(left), wrapMode: "none", truncate: true, flexShrink: 1 }))
      row.add(new TextRenderable(renderer, { content: styled(right), wrapMode: "none", flexShrink: 0 }))
      return row
    }
    const card = (provider: ProviderQuota, colors: TuiPalette): BoxRenderable => {
      const { text, muted, faint } = colors
      const panel = makePanel(renderer, colors, { backgroundColor: mix(colors.raised, colors.text, 0.06) })
      panel.add(line([chunk("● ", { fg: RGBA.fromHex(BRAND[provider.id]) }), bold(provider.name, text)], [chunk(provider.plan ?? "", { fg: muted })]))
      if (provider.status !== "ok" || provider.windows.length === 0) {
        const what = provider.status === "loading" ? "Checking…" : (provider.error ?? "No quota data")
        panel.add(new TextRenderable(renderer, { content: styled([chunk(what, { fg: muted })]), wrapMode: "word" }))
        return panel
      }
      for (const window of provider.windows) {
        const left = Math.max(0, Math.min(100, Math.round(window.percentRemaining)))
        const fg = color(health(left), colors)
        const full = left === 0 ? 0 : Math.max(1, Math.round((left / 100) * BAR))
        const name = window.label.length > NAME ? `${window.label.slice(0, NAME - 1)}…` : window.label.padEnd(NAME)
        const reset = until(window.resetTimeIso)
        panel.add(
          line(
            [chunk(`${name} `, { fg: text }), chunk("━".repeat(full), { fg }), chunk("━".repeat(BAR - full), { fg: mix(colors.raised, faint, 0.4) }), chunk(` ${String(left).padStart(3)}%`, { fg })],
            [chunk(reset && `resets ${reset === "soon" ? reset : `in ${reset}`}`, { fg: muted })],
          ),
        )
      }
      return panel
    }
    const draw = (): void => {
      if (!list || list.isDestroyed) return
      clearChildren(list)
      const colors = palette()
      const { text, muted, raised } = colors
      const head = new BoxRenderable(renderer, { flexDirection: "row", width: "100%", gap: 1, paddingX: 1 })
      head.add(new TextRenderable(renderer, { content: styled([bold("AI quotas", text)]), wrapMode: "none" }))
      head.add(new BoxRenderable(renderer, { flexGrow: 1 }))
      head.add(new TextRenderable(renderer, { content: styled([chunk(snapshot ? ago(snapshot.updatedAtIso) : "", { fg: muted })]), wrapMode: "none" }))
      const fill = mix(raised, text, 0.12)
      const button: BoxRenderable = round(
        new BoxRenderable(renderer, {
          paddingX: 1,
          backgroundColor: fill,
          onMouseOver: () => (button.backgroundColor = mix(raised, text, 0.22)),
          onMouseOut: () => (button.backgroundColor = fill),
          onMouseUp: (event) => {
            event.stopPropagation()
            void load(true)
          },
        }),
        colors,
      )
      button.add(new TextRenderable(renderer, { content: busy ? "Refreshing…" : "Refresh", fg: text, wrapMode: "none", selectable: false }))
      head.add(button)
      list.add(head)
      const providers = signedIn(snapshot)
      for (const provider of providers) list.add(card(provider, colors))
      if (providers.length === 0) {
        const what = snapshot ? "Not signed in to Claude, ChatGPT or Antigravity" : busy ? "Checking…" : "The quota plugin on the server doesn't answer"
        list.add(new TextRenderable(renderer, { content: styled([chunk(what, { fg: muted })]), marginLeft: 1 }))
      }
      renderer.requestRender()
    }
    const open = (): void => {
      ctx.ui.dialog.show(
        () => {
          list = new BoxRenderable(renderer, { flexDirection: "column", width: "100%", gap: 1, paddingX: 1, paddingBottom: 1 })
          draw()
          return list
        },
        () => {
          list = undefined
        },
      )
      ctx.ui.dialog.set({ size: "large" })
      void load(false)
    }

    // ── Loading ─────────────────────────────────────────────────────
    const load = async (force: boolean): Promise<boolean> => {
      if (busy || ended) return false
      busy = true
      draw()
      if (timer) clearTimeout(timer)
      let found: QuotaSnapshot | undefined
      try {
        const answer = (await ctx.client.rpc.call({ rpcID: "opencode-quota-bar", method: "get", input: { force }, location: ctx.location })) as
          | { readonly snapshot?: unknown; readonly output?: { readonly snapshot?: unknown } }
          | undefined
        found = parseSnapshot(answer?.output?.snapshot ?? answer?.snapshot)
      } catch {
        // Tried again below
      }
      busy = false
      if (ended) return false
      if (found) snapshot = found
      const waiting = !found || found.providers.some(({ status }) => status === "loading")
      timer = setTimeout(() => void load(false), waiting ? RETRY_MS : POLL_MS)
      draw()
      renderer.requestRender()
      return found !== undefined
    }
    void load(false)

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "opencode-quota-bar.show",
          title: "AI quotas: Show",
          description: "What is left of Claude, ChatGPT and Antigravity",
          group: "Quota",
          palette: true,
          slash: { name: "quota", aliases: ["quotas", "usage"] },
          run: () => open(),
        },
        {
          id: "opencode-quota-bar.refresh",
          title: "AI quotas: Refresh",
          group: "Quota",
          palette: true,
          run: async () => {
            const ok = await load(true)
            ctx.ui.toast.show({ message: ok ? "AI quotas refreshed" : "Couldn't refresh the AI quotas", variant: ok ? "success" : "error" })
          },
        },
      ],
    }))

    return () => {
      loaded[LOADED] = false
      ended = true
      if (timer) clearTimeout(timer)
      renderer.removeFrameCallback(onFrame)
    }
  },
})
