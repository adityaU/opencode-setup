// Turn-level features and where they show: the summary under a finished turn, the bar over the
// message box while one runs, and the jump list (a popover, or a bottom sheet on phones).

import ui from "@opencode/ui"
import { classifyTool, nestedScriptRecords, type ToolRecord } from "./classify"
import { createOutlines, type Outline, type Turn, type TurnFile } from "./outline"
import { renderFileChanges, type RenderHost } from "./render"
import { createSheetDrag, renderSheet } from "./sheet"
import type { ToolStore } from "./store"
import { describeStep } from "./summary"
import { renderJumpList, renderLiveBar, renderTurnSummary, type JumpFilter, type JumpRow } from "./turns"

export interface FeatureDeps {
  readonly store: ToolStore
  readonly web: boolean
  isNarrow(): boolean
  makeHost(view: View, scope: string, sessionId?: string, directory?: string): RenderHost
  sessionDirectory(sessionId?: string): string | undefined
  scopeVersion(scope: string): number
  /** Changes with the settings and the theme. */
  look(view: View): string
  readonly showSummary: StoreValue<boolean>
  readonly showLiveBar: StoreValue<boolean>
}

export interface Features {
  /** The step a session is on, or null as it ends. `source` is the card or call that says so: only
   * the one that named the current step can end it. Safe to call while drawing. */
  noteStep(sessionId: string, source: string, rec: ToolRecord | null): void
  /** The session's step isn't known any more. Safe to call while drawing. */
  forgetStep(sessionId: string): void
}

const JUMP_ANCHOR = "tool-ui-jump"
/** The app's own key for the end of the session's header, where its popovers open. */
const SESSION_HEADER_ANCHOR = "session-header-anchor"
const POPOVER_W = 400
const POPOVER_H = 440

export function installFeatures(ctx: WindowContext, deps: FeatureDeps): Features {
  const { store, web, isNarrow } = deps
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Timeline = ctx.GetService("Timeline")
  const Popover = ctx.GetService("Popover")
  const Toast = ctx.GetService("Toast")

  const changed = ctx.CreateSignal()
  const outlines = createOutlines(ctx.GetService("Http"), () => changed.Fire())

  // ── What runs now ──
  // Its own signals: a tick each second must not wake every card in the timeline
  const live = ctx.CreateSignal()
  const steps = new Map<string, { readonly source: string; readonly text: string }>()
  const busySince = new Map<string, number>()
  let ticking = false
  let lastDrawn = 0

  function noteStep(sessionId: string, source: string, rec: ToolRecord | null): void {
    const known = steps.get(sessionId)
    if (rec && (rec.status === "running" || rec.status === "streaming")) {
      // A card from a turn that was cut off keeps its last call running forever
      const since = busySince.get(sessionId)
      const at = rec.startedAt ?? rec.createdAt
      if (since === undefined || (at !== undefined && at < since)) return
      const text = describeStep(rec)
      if (known?.source === source && known.text === text) return
      steps.set(sessionId, { source, text })
    } else {
      if (known?.source !== source) return
      steps.delete(sessionId)
    }
    task.defer(() => live.Fire())
  }

  function forgetStep(sessionId: string): void {
    if (steps.delete(sessionId)) task.defer(() => live.Fire())
  }

  function noteSession(session: Session): void {
    const was = busySince.has(session.id)
    if (session.busy === was) return
    if (session.busy) {
      busySince.set(session.id, startedAt(session) || Date.now())
    } else {
      busySince.delete(session.id)
      steps.delete(session.id)
      // The last message is saved a moment after the turn ends
      task.delay(0.4, () => outlines.refresh(session.id))
    }
    live.Fire()
  }
  Sessions.Changed.Connect(noteSession)

  function startedAt(session: Session): number {
    try {
      const turns = Timeline.Turns(session.id)
      for (let i = turns.length - 1; i >= 0; i--) {
        if (turns[i].role === "user" && turns[i].timestamp > 0) return turns[i].timestamp
      }
    } catch {
      // Not this window's session: from when it was first seen busy
    }
    return 0
  }

  function tick(): void {
    if (ticking) return
    ticking = true
    task.delay(1, () => {
      ticking = false
      // Only while the bar is still being drawn
      if (Date.now() - lastDrawn < 2500) live.Fire()
    })
  }

  async function stop(sessionId: string): Promise<void> {
    const res = await Server.RequestAsync("POST", `/api/session/${Server.EncodeUri(sessionId)}/interrupt`)
    if (!res.ok) Toast.Show({ title: "Couldn't stop the turn", description: res.error ?? `The server answered ${res.status}`, variant: "error" })
  }

  ctx.AddSlot({
    id: "live-bar",
    at: "composer.before",
    order: 5,
    render(view, props) {
      live.Version()
      deps.showLiveBar.Version()
      if (!deps.showLiveBar.Get() || !props.sessionId || props.draft) return null
      const session = Sessions.Get(props.sessionId)
      if (!session?.busy) return null
      const id = session.id
      // Opened while a turn runs: nothing has changed yet for the signal to say so
      if (!busySince.has(id)) busySince.set(id, startedAt(session) || Date.now())
      const waits = session.status === "waiting-permission" ? "Waiting for your permission"
        : session.status === "waiting-question" ? "Waiting for your answer" : ""
      lastDrawn = Date.now()
      tick()
      return renderLiveBar(waits || steps.get(id)?.text || "Thinking", busySince.get(id) ?? 0, view.Handler(() => void stop(id)))
    },
  })

  // ── The summary under a finished turn ──
  const openTurns = new Map<string, { file: string | null }>()
  const byFoot = new Map<string, { readonly version: number; readonly turns: ReadonlyMap<string, Turn> }>()

  function turnFootedAt(sessionId: string, outline: Outline, messageId: string): Turn | undefined {
    let index = byFoot.get(sessionId)
    if (!index || index.version !== outline.version) {
      index = { version: outline.version, turns: new Map(outline.turns.flatMap((t) => (t.foot && t.done ? [[t.foot, t] as const] : []))) }
      byFoot.clear()
      byFoot.set(sessionId, index)
    }
    return index.turns.get(messageId)
  }

  /** The calls that changed `file`, from the turn's messages; null while they load. */
  function changesOf(sessionId: string, file: TurnFile): ToolRecord[] | null {
    const found: ToolRecord[] = []
    let loading = false
    for (const msg of file.msgs) {
      const res = Server.Resource<{ data?: unknown }>(`/api/session/${Server.EncodeUri(sessionId)}/message/${Server.EncodeUri(msg)}`, "done")
      if (res.json === undefined) {
        loading = loading || res.status === "loading"
        continue
      }
      const refs = store.ingestMessages([res.json.data ?? res.json]).byMessage.get(msg) ?? []
      for (const ref of refs) {
        const rec = ref.kind === "tool" ? store.tools.get(ref.id) : undefined
        if (!rec) continue
        for (const call of classifyTool(rec).category === "code" ? nestedScriptRecords(rec) : [rec]) {
          const s = classifyTool(call)
          if ((s.category === "edit" || s.category === "write") && s.file === file.path && call.status !== "error") found.push(call)
        }
      }
    }
    return loading ? null : found
  }

  ctx.AddSlot({
    id: "turn-summary",
    at: "session.message.footer",
    order: 6,
    render(view, props) {
      changed.Version()
      deps.showSummary.Version()
      if (!deps.showSummary.Get() || !props.completed) return null
      const { sessionId, messageId } = props
      const outline = outlines.get(sessionId)
      const turn = turnFootedAt(sessionId, outline, messageId)
      if (!turn) return null
      const open = openTurns.get(turn.id)
      const scope = `turn:${turn.id}`
      const file = open?.file ? turn.files.find((f) => f.path === open.file) : undefined
      const changes = file ? changesOf(sessionId, file) : null
      const version = `${outline.version}:${open ? 1 : 0}:${open?.file ?? ""}:${changes?.length ?? "-"}:${deps.scopeVersion(scope)}:${deps.look(view)}:${isNarrow() ? 1 : 0}`
      return view.Memo(scope, version, () => {
        const card = renderTurnSummary(view, {
          turn,
          open: Boolean(open),
          narrow: isNarrow(),
          shownFile: open?.file ?? null,
          onToggle() {
            if (openTurns.has(turn.id)) openTurns.delete(turn.id)
            else openTurns.set(turn.id, { file: null })
            changed.Fire()
          },
          onFile(picked) {
            openTurns.set(turn.id, { file: open?.file === picked.path ? null : picked.path })
            changed.Fire()
          },
          renderChanges() {
            const note = (text: string): UiNode => ui.box({ w: "full", px: 12, py: 8 }, [ui.text(text, { size: 12, color: "text-weak" })])
            if (!file) return null
            if (!changes) return note("Loading the changes…")
            if (!changes.length) return note("These changes can't be shown here.")
            const host = deps.makeHost(view, scope, sessionId, deps.sessionDirectory(sessionId))
            return renderFileChanges({ ...host, light: false }, changes, file.path, scope)
          },
          onFailure: (msg) => goTo(sessionId, msg, turn.id),
        })
        return card ? ui.box({ w: "full", pt: 6, pb: 2 }, [card]) : null
      })
    },
  })

  // ── The jump list ──
  let filter: JumpFilter = "prompts"
  let sheetSession: string | null = null

  function goTo(sessionId: string, msg: string, prompt: string): void {
    if (!Timeline.ScrollToMessage(sessionId, msg, { highlight: true }) && !Timeline.ScrollToMessage(sessionId, prompt, { highlight: true })) {
      Toast.Show({ title: "Couldn't find that message", variant: "error" })
    }
  }

  function closeSheet(): void {
    if (!sheetSession) return
    sheetSession = null
    drag.reset()
    changed.Fire()
  }
  const drag = createSheetDrag(() => changed.Fire(), closeSheet)

  function jumpList(view: View, sessionId: string, height: number): UiNode {
    return renderJumpList(view, {
      outline: outlines.get(sessionId),
      filter,
      height,
      touch: isNarrow(),
      onFilter(next) {
        filter = next
        changed.Fire()
      },
      onPick(row: JumpRow) {
        closeSheet()
        Popover.Close()
        goTo(sessionId, row.msg, row.prompt)
      },
    })
  }

  function openJump(sessionId: string): void {
    outlines.refresh(sessionId)
    if (isNarrow()) {
      sheetSession = sessionId
      changed.Fire()
    } else {
      Popover.Toggle({
        id: "jump", anchorKey: SESSION_HEADER_ANCHOR, triggerKey: `${JUMP_ANCHOR}-${sessionId}`,
        side: "bottom", align: "end", gap: 8, data: { sessionId },
      })
    }
  }

  ctx.AddPopover<{ sessionId: string }>({
    id: "jump",
    title: "Jump to",
    width: POPOVER_W,
    render(view, props) {
      changed.Version()
      // The host places it; the surface is ours
      return ui.box({
        w: POPOVER_W, pad: 6, radius: 10, fill: "surface-1", border: "border-weak", borderWidth: 1, shadow: "floating", role: "group", label: "Jump to",
      }, [jumpList(view, props.data.sessionId, POPOVER_H)])
    },
  })

  if (web) {
    ctx.AddSlot({
      id: "jump-sheet",
      at: "window.overlay",
      render(view, props) {
        changed.Version()
        syncTitleItem()
        if (!sheetSession) return null
        if (!isNarrow() || (props.sessionId && props.sessionId !== sheetSession)) {
          sheetSession = null
          drag.reset()
          return null
        }
        const sessionId = sheetSession
        return renderSheet(view, {
          label: "Jump to",
          height: props.height ?? 800,
          drag,
          onClose: closeSheet,
          headerHeight: 44,
          header: ui.row({ w: "full", h: 44, pl: 16, pr: 6, align: "center" }, [
            ui.text("Jump to", { size: 16, weight: "semibold", color: "text-strong" }),
            ui.spacer(),
            ui.iconButton({ icon: "close", label: "Close", variant: "ghost", onPress: view.Handler(closeSheet) }),
          ]),
          body: (maxH) => ui.box({ w: "full", px: 6, pb: 12 }, [jumpList(view, sessionId, maxH - 12)]),
        })
      },
    })
  }

  // Phones show no session header, so the button goes in the title bar, as the quota gauge does.
  // Only there while narrow: any slot in it makes the wide layout keep a title row of its own.
  let titleItem: Contribution | null = null
  function syncTitleItem(): void {
    const narrow = isNarrow()
    if (narrow && !titleItem) {
      titleItem = ctx.AddSlot({
        id: "jump-title",
        at: "titlebar.end",
        order: 5,
        render(view, props) {
          const id = props.sessionId ?? Sessions.Routed()?.id
          if (!id || !isNarrow()) return null
          return ui.row(
            {
              key: "tool-ui-jump-title", role: "button", label: "Jump to a message, change or failure", h: 28, w: 32, radius: 6,
              align: "center", justify: "center", press: "surface-press", onPress: view.Handler(() => openJump(id)),
            },
            [ui.icon("bullet-list", { size: 18, color: "icon-base" })],
          )
        },
      })
    } else if (!narrow && titleItem) {
      titleItem.Withdraw()
      titleItem = null
    }
  }
  if (web) syncTitleItem()

  ctx.AddSlot({
    id: "jump-header",
    at: "session.header",
    order: 12,
    render(view, props) {
      const id = props.sessionId
      if (!id) return null
      return ui.row(
        {
          key: `${JUMP_ANCHOR}-${id}`, role: "button", label: "Jump to", help: "Jump to a message, change or failure",
          w: 28, h: 28, radius: 6, align: "center", justify: "center", cursor: "pointer", menuTrigger: true,
          hover: "surface-hover", press: "surface-press", onPress: view.Handler(() => openJump(id)),
        },
        [ui.icon("bullet-list", { size: 16, color: "icon-base" })],
      )
    },
  })

  ctx.AddCommand({
    id: "jump",
    title: "Jump to a message, change or failure",
    keywords: "outline navigate turns edits errors",
    section: "session",
    requiresSession: true,
    run() {
      const id = Sessions.Routed()?.id
      if (id) openJump(id)
    },
  })

  return { noteStep, forgetStep }
}
