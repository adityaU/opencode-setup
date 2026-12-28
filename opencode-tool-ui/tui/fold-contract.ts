// How the keys of `opencode-keys` reach the folds of this plugin: in the terminal, plugins share only `globalThis`.

import type { Renderable } from "@opentui/core"
import type { FoldOp } from "../gui/fold-line.ts"

/** What `opencode-keys` uses, under `FOLDS` on `globalThis`. */
export interface TerminalFolds {
  /** Folds the step, thought or group that `at` is in; `close` takes the innermost open one, as Vim does.
   *  Returns the box of the one it took, if there was one. */
  step(at: Renderable, op: FoldOp): Renderable | undefined
  /** Folds the turn that `message` is in, or every turn. Returns the message that turn starts with, or
   *  undefined where replies can't fold. */
  turn(session: string, message: string, op: FoldOp, every?: boolean): string | undefined
}
export const FOLDS = Symbol.for("opencode-tool-ui.folds")
