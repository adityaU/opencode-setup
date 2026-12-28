// Folding, as Vim does it with za, zo and zc. The keys are `opencode-keys`; this plugin has what they fold.
// A step folds here, where its open state is. A whole reply folds in the proxy (`proxy/src/folds.rs`), as
// plugins can't change what a reply shows: it sends the reply's end, and one ```turn-fold block for the rest.

import ui from "@opencode/ui"
import { asObj } from "./classify"
import { foldText, toolsText, type FoldLine, type FoldOp } from "./fold-line"

export { parseFoldLine, type FoldOp } from "./fold-line"

/** What `opencode-keys` uses, as the contract "opencode-tool-ui.folds". */
export interface Folds {
  /** Folds a step, thought or group. `labels` are those around the cursor, inner first; `close` takes the
   *  innermost open one, as Vim does. Returns the label of the one it took, if there was one. */
  step(labels: readonly string[], op: FoldOp): string | undefined
  /** Folds the turn that `message` is in, or every turn without one. It shows a moment later; what goes
   *  wrong is told here, as promises don't reach other plugins. */
  turn(sessionId: string, message: string | undefined, op: FoldOp, oldest?: string): void
}

/** Steps by the label they have for screen readers, which is all others can see of them. */
export class FoldLabels {
  private readonly keys = new Map<string, string>()
  private readonly labels = new Map<string, string>()

  private readonly most: number

  constructor(most: number) {
    this.most = most
  }

  /** The label of the step with this key: `title`, and a number if another step has that already. */
  label(key: string, title: string): string {
    const known = this.labels.get(key)
    if (known !== undefined && (known === title || known.startsWith(`${title} (`))) return known
    if (known !== undefined) this.keys.delete(known)
    let label = title
    for (let n = 2; this.keys.has(label); n++) label = `${title} (${n})`
    this.keys.set(label, key)
    this.labels.set(key, label)
    if (this.labels.size > this.most) {
      const first = this.labels.entries().next()
      if (!first.done) {
        this.labels.delete(first.value[0])
        this.keys.delete(first.value[1])
      }
    }
    return label
  }

  key(label: string): string | undefined {
    return this.keys.get(label)
  }
}

const FOLDS_PATH = "/_inline-ui/folds"

export async function foldTurn(Server: ServerService, session: string, message: string | undefined, op: FoldOp, oldest?: string): Promise<string | undefined> {
  const res = await Server.RequestAsync("POST", FOLDS_PATH, { session, op, message, oldest }).catch(() => undefined)
  if (res?.ok && typeof asObj(res.json).closed === "boolean") return undefined
  return "Replies fold only on a server with the OpenCode web proxy"
}

const TEXT = Object.freeze({ size: 13, color: "text-weak" as const, noWrap: true })

/** The line a folded turn shows for its steps. A click opens it. */
export function renderFoldLine(line: FoldLine, open: UiHandler): UiNode {
  const text = foldText(line)
  return ui.row({ w: "full", py: 2 }, [
    ui.row(
      { minH: 30, pr: 8, gap: 8, radius: 7, align: "center", hover: "surface-hover", press: "surface-press", cursor: "pointer", role: "button", label: `${text}. Unfold this reply`, onPress: open },
      [
        ui.icon("chevron-right", { size: 12, color: "icon-weaker" }),
        ui.text(text, TEXT, line.state === "failed" ? { color: "status-danger" } : {}),
        line.tools > 0 && line.state !== "working" ? ui.text(`· ${toolsText(line.tools)}`, TEXT, { color: "text-weaker" }) : null,
      ],
    ),
  ])
}
