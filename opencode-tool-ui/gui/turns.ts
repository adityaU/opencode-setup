// Whole turns: the summary under a finished one, the bar over the message box while one runs, and
// the list for jumping around a long session.

import ui from "@opencode/ui"
import { ago, commandName, elapsed, fileName } from "./summary"
import type { Outline, Turn, TurnFile } from "./outline"
import { FULL_COL, HAIRLINE, type Child } from "./render"

const COUNT: UiTextProps = Object.freeze({ size: 11.5, mono: true, weight: "medium", tabular: true, noWrap: true })
const QUIET: UiTextProps = Object.freeze({ size: 11.5, color: "text-weak", tabular: true, noWrap: true })

function lineCounts(add: number, del: number): Child[] {
  return [
    add > 0 ? ui.text(`+${add}`, COUNT, { color: "status-success" }) : null,
    del > 0 ? ui.text(`−${del}`, COUNT, { color: "status-danger" }) : null,
  ]
}

const totals = (files: readonly TurnFile[]) =>
  files.reduce((sum, f) => ({ add: sum.add + f.add, del: sum.del + f.del }), { add: 0, del: 0 })

const files = (n: number): string => (n === 1 ? "1 file changed" : `${n} files changed`)

/** What failed, short enough for a row: a file by its name, a command past its `cd`. */
function failureName(what: string): string {
  if (/^\S*\/\S+$/.test(what)) return fileName(what).base
  return /^(?:cd|sleep|export|[A-Za-z_]\w*=)/.test(what) ? commandName(what) || what : what
}

// ── The summary under a finished turn ──

export interface TurnSummaryProps {
  readonly turn: Turn
  readonly open: boolean
  readonly narrow: boolean
  onToggle(): void
  /** The file whose changes show under its row, drawn by `renderChanges`. */
  readonly shownFile: string | null
  onFile(file: TurnFile): void
  renderChanges(file: TurnFile): UiNode | null
  onFailure(messageId: string): void
}

const MAX_FILES = 40

export function renderTurnSummary(view: View, props: TurnSummaryProps): UiNode | null {
  const { turn, open, narrow } = props
  if (turn.files.length === 0 && turn.failures.length === 0) return null
  const sum = totals(turn.files)
  const took = turn.end ? elapsed(turn.end - turn.at) : ""
  const title = turn.files.length ? files(turn.files.length) : "No files changed"

  const kids: Child[] = [
    ui.row(
      {
        w: "full", minH: narrow ? 44 : 36, px: 12, py: 6, gap: 8, align: "center", role: "button", cursor: "pointer",
        hover: "surface-hover", press: "surface-press", label: `${title} in this turn`, onPress: view.Handler(props.onToggle),
      },
      [
        ui.icon("branch", { size: 14, color: "icon-base" }),
        ui.text(title, { size: 12.5, weight: "medium", color: "text-strong", truncate: true, shrink: true }),
        ...lineCounts(sum.add, sum.del),
        ui.spacer(),
        turn.failures.length
          ? ui.text(`${turn.failures.length} failed`, { size: 11.5, weight: "medium", color: "status-danger", noWrap: true })
          : null,
        took ? ui.text(took, QUIET) : null,
        ui.icon(open ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weaker" }),
      ],
    ),
  ]

  if (open) {
    for (const file of turn.files.slice(0, MAX_FILES)) {
      const { base, dir } = fileName(file.path)
      const shown = props.shownFile === file.path
      kids.push(
        ui.box(HAIRLINE),
        ui.row(
          {
            key: `file:${file.path}`, w: "full", minH: narrow ? 44 : 32, px: 12, py: 5, gap: 8, align: "center", role: "button",
            cursor: "pointer", hover: "surface-hover", press: "surface-press", label: `Changes in ${base}`,
            onPress: view.Handler(() => props.onFile(file)),
          },
          [
            ui.text(base, { size: 12.5, color: "text-base", truncate: true, shrink: true }),
            dir ? ui.text(dir, { size: 11.5, mono: true, color: "text-weaker", truncate: true, shrink: true }) : null,
            ui.spacer(),
            ...lineCounts(file.add, file.del),
            ui.icon(shown ? "chevron-down" : "chevron-right", { size: 12, color: "icon-weaker" }),
          ],
        ),
        shown ? props.renderChanges(file) : null,
      )
    }
    if (turn.files.length > MAX_FILES) {
      kids.push(ui.box(HAIRLINE), ui.box({ w: "full", px: 12, py: 7 }, [ui.text(`and ${turn.files.length - MAX_FILES} more`, QUIET)]))
    }
    turn.failures.forEach((failure, i) => {
      kids.push(
        ui.box(HAIRLINE),
        ui.row(
          {
            key: `fail:${i}`, w: "full", minH: narrow ? 44 : 32, px: 12, py: 5, gap: 8, align: "center", role: "button",
            cursor: "pointer", hover: "surface-hover", press: "surface-press", label: `Go to the failed step: ${failure.what}`,
            onPress: view.Handler(() => props.onFailure(failure.msg)),
          },
          [
            ui.icon("circle-exclamation", { size: 13, color: "status-danger" }),
            ui.text(failureName(failure.what), { size: 12.5, color: "text-base", truncate: true, shrink: true }),
            ui.spacer(),
            ui.text("Go to step", QUIET),
          ],
        ),
      )
    })
  }
  return ui.frame({ w: "full", radius: 9, clip: true, fill: "surface-1", border: "border-weak", borderWidth: 1 }, [ui.col(FULL_COL, kids)])
}

// ── The bar while a turn runs ──

export function renderLiveBar(step: string, startedAt: number, onStop: UiHandler | undefined): UiNode {
  return ui.row({ w: "full", h: 32, px: 12, gap: 8, align: "center", role: "status", label: step }, [
    ui.loader({ size: 12 }),
    ui.text(step, { size: 12.5, color: "text-base", truncate: true, shrink: true }),
    ui.spacer(),
    startedAt > 0 ? ui.text(elapsed(Date.now() - startedAt), QUIET) : null,
    onStop
      ? ui.row(
          {
            px: 8, minH: 24, radius: 6, align: "center", role: "button", cursor: "pointer", label: "Stop this turn",
            hover: "surface-hover", press: "surface-press", onPress: onStop,
          },
          [ui.text("Stop", { size: 12, weight: "medium", color: "text-weak" })],
        )
      : null,
  ])
}

// ── The jump list ──

export type JumpFilter = "prompts" | "changes" | "failures"

export interface JumpRow {
  readonly key: string
  readonly title: string
  readonly msg: string
  /** Where to go when the message itself can't be scrolled to. */
  readonly prompt: string
  readonly note: string
  readonly add: number
  readonly del: number
  readonly failed: number
}

/** The list's rows, newest first. */
export function jumpRows(outline: Outline, filter: JumpFilter): JumpRow[] {
  const rows = outline.turns.flatMap((turn): JumpRow[] => {
    const at = turn.at ? ago(turn.at) : ""
    const base = { prompt: turn.id, add: 0, del: 0, failed: 0 }
    if (filter === "prompts") {
      const sum = totals(turn.files)
      const note = [at, turn.files.length ? files(turn.files.length) : ""].filter(Boolean).join(" · ")
      return [{ ...base, key: turn.id, title: turn.text || "Attachment", msg: turn.id, note, ...sum, failed: turn.failures.length }]
    }
    if (filter === "changes") {
      return turn.files.map((f) => ({
        ...base, key: `${turn.id}:${f.path}`, title: fileName(f.path).base, msg: f.msgs[f.msgs.length - 1] ?? turn.id,
        note: [at, turn.text].filter(Boolean).join(" · "), add: f.add, del: f.del,
      }))
    }
    return turn.failures.map((f, i) => ({
      ...base, key: `${turn.id}:${i}`, title: failureName(f.what), msg: f.msg, note: [at, turn.text].filter(Boolean).join(" · "),
    }))
  })
  return rows.reverse()
}

const FILTERS: readonly { readonly id: JumpFilter; readonly label: string }[] = [
  { id: "prompts", label: "Messages" },
  { id: "changes", label: "Changes" },
  { id: "failures", label: "Failures" },
]

const NOTHING: Record<JumpFilter, string> = {
  prompts: "Your messages in this session show up here.",
  changes: "No files have been changed in this session.",
  failures: "Nothing has failed in this session.",
}

export interface JumpListProps {
  readonly outline: Outline
  readonly filter: JumpFilter
  readonly height: number
  readonly touch: boolean
  onFilter(filter: JumpFilter): void
  onPick(row: JumpRow): void
}

export function renderJumpList(view: View, props: JumpListProps): UiNode {
  const { outline, filter, touch } = props
  const rows = jumpRows(outline, filter)
  const head = 44
  const body = rows.length
    ? ui.virtualList({
        key: `jump:${filter}`,
        w: "full",
        maxH: props.height - head,
        count: rows.length,
        estimatedRowHeight: touch ? 60 : 50,
        version: `${outline.version}:${filter}`,
        rowKey: (i) => rows[i]?.key ?? String(i),
        renderRow: (i) => {
          const row = rows[i]
          if (!row) return ui.box({})
          return ui.col(
            {
              w: "full", px: 10, py: touch ? 10 : 7, gap: 2, radius: 7, role: "button", cursor: "pointer",
              hover: "surface-hover", press: "surface-press", label: row.title, onPress: view.Handler(() => props.onPick(row)),
            },
            [
              ui.row({ w: "full", gap: 8, align: "center" }, [
                ui.text(row.title, { size: touch ? 14 : 13, color: "text-strong", truncate: true, shrink: true }),
                ui.spacer(),
                ...lineCounts(row.add, row.del),
                row.failed ? ui.text(`${row.failed} failed`, { size: 11.5, weight: "medium", color: "status-danger", noWrap: true }) : null,
              ]),
              ui.text(row.note, { size: touch ? 12 : 11.5, color: "text-weak", truncate: true, w: "full" }),
            ],
          )
        },
      })
    : ui.box({ w: "full", px: 10, py: 14 }, [
        ui.text(
          outline.status === "loading" ? "Reading the session…" : outline.status === "failed" ? "The session couldn't be read. Is the web proxy running?" : NOTHING[filter],
          { size: 12.5, color: "text-weak", wrap: true, w: "full" },
        ),
      ])
  return ui.col({ w: "full", gap: 0 }, [
    ui.box({ w: "full", h: head, px: 10, pt: 2 }, [
      ui.segmented({
        value: filter,
        items: FILTERS.map((f) => ({ id: f.id, label: f.label })),
        onChange: view.Handler((ev) => {
          const next = FILTERS.find((f) => f.id === ev.value)
          if (next) props.onFilter(next.id)
        }),
      }),
    ]),
    body,
  ])
}
