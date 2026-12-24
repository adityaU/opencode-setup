// The phone's bottom sheet: a dimmed window with a drawer over it that closes from its Close button,
// a tap above it, or by dragging its top down.

import ui from "@opencode/ui"
import type { Child } from "./render"

/** Dragged at least this far down on release, the sheet closes; less, and it springs back. */
const CLOSE_AFTER = 90
const HANDLE_H = 18

export interface SheetDrag {
  /** How far down the sheet is dragged now. */
  offset(): number
  handler(view: View): UiHandler
  reset(): void
}

export function createSheetDrag(onMove: () => void, onClose: () => void): SheetDrag {
  let y = 0
  return {
    offset: () => y,
    reset() {
      y = 0
    },
    handler: (view) =>
      view.Handler((ev) => {
        const next = Math.max(0, Math.round(ev.dy ?? 0))
        if (ev.phase === "up") {
          const close = !ev.cancelled && Math.max(next, y) >= CLOSE_AFTER
          y = 0
          if (close) onClose()
          else onMove()
          return
        }
        if (ev.phase !== "move" || next === y) return
        y = next
        onMove()
      }),
  }
}

export interface SheetProps {
  /** Its accessible name. The page script looks for these: see `popupOpen` in native-web.js. */
  readonly label: "Tool details" | "Jump to"
  readonly height: number
  readonly drag: SheetDrag
  readonly onClose: () => void
  /** Drawn beside the handle's strip; dragging it moves the sheet too. */
  readonly header: UiNode
  readonly headerHeight: number
  body(maxHeight: number): Child
}

export function renderSheet(view: View, props: SheetProps): UiNode {
  const maxH = Math.round(props.height * 0.86)
  const close = view.Handler(props.onClose)
  const y = props.drag.offset()
  // The press target only fills the space above the sheet: under the sheet it took the sheet's
  // own presses, so a tap on the sheet closed it. The dimming under it takes none.
  return ui.box({ w: "full", h: "full", clip: true }, [
    ui.box({ pin: { left: 0, top: 0, right: 0, bottom: 0 }, fill: "#0000008c", enter: "fade", exit: "fade" }),
    ui.col({ w: "full", h: "full" }, [
      ui.box({ w: "full", grow: 1, role: "button", label: `Close ${props.label.toLowerCase()}`, onPress: close }),
      ui.col(
        {
          w: "full",
          maxH,
          mb: -y,
          enter: "slide-up spring:0.35",
          exit: "slide-down",
          fill: "bg-base",
          border: "border-weak",
          corners: [18, 18, 0, 0],
          shadow: "overlay",
          role: "region",
          label: props.label,
        },
        [
          ui.col({ w: "full", h: HANDLE_H + props.headerHeight, onDrag: props.drag.handler(view) }, [
            ui.row({ w: "full", h: HANDLE_H, align: "center", justify: "center" }, [
              ui.box({ w: 36, h: 4, radius: 2, fill: "border-base" }),
            ]),
            props.header,
          ]),
          props.body(maxH - HANDLE_H - props.headerHeight),
        ],
      ),
    ]),
  ])
}
