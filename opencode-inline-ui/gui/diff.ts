// The diff widget, drawn line by line: the host's diff view is a workspace viewer that stays empty for an
// in-memory patch inside a chat reply. Unified or split, with line numbers, a preview and Show all.

import ui from "@opencode/ui"
import { sf, sfOr, type Rec } from "./parse"
import { type Child, type Env, copyButton, getS, handler, setS, tint, titled } from "./kit"

/** Diffs longer than this show a preview with Show all. */
const COLLAPSE_AT = 40
const PREVIEW_LINES = 30
const MAX_LINES = 2000

type Kind = "add" | "del" | "ctx" | "hunk" | "meta"

interface Line {
  readonly kind: Kind
  readonly text: string
  readonly old: number
  readonly new: number
}

function readLines(text: string): Line[] {
  const out: Line[] = []
  let o = 0
  let n = 0
  for (const raw of text.replace(/\r\n/g, "\n").split("\n").slice(0, MAX_LINES)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (hunk) {
      o = Number(hunk[1])
      n = Number(hunk[2])
      out.push({ kind: "hunk", text: raw, old: 0, new: 0 })
    } else if (/^(diff --git|index |--- |\+\+\+ |new file|deleted file|similarity|rename )/.test(raw)) {
      out.push({ kind: "meta", text: raw, old: 0, new: 0 })
    } else if (raw.startsWith("+")) {
      out.push({ kind: "add", text: raw.slice(1), old: 0, new: n ? n++ : 0 })
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", text: raw.slice(1), old: o ? o++ : 0, new: 0 })
    } else {
      out.push({ kind: "ctx", text: raw.startsWith(" ") ? raw.slice(1) : raw, old: o ? o++ : 0, new: n ? n++ : 0 })
    }
  }
  while (out.length && out[out.length - 1].kind === "ctx" && !out[out.length - 1].text) out.pop()
  return out
}

const MONO_LINE: UiTextProps = Object.freeze({ size: 12, mono: true, lineHeight: 19 })

function fillOf(kind: Kind): Color | undefined {
  if (kind === "add") return tint("status-success", 0.14)
  if (kind === "del") return tint("status-danger", 0.14)
  if (kind === "hunk") return tint("status-info", 0.08)
  return undefined
}

function inkOf(kind: Kind): Color {
  if (kind === "add") return "status-success"
  if (kind === "del") return "status-danger"
  if (kind === "hunk") return "status-info"
  if (kind === "meta") return "text-weak"
  return "text-base"
}

function lineNo(n: number, w: number): UiNode {
  return ui.text(n ? String(n) : "", MONO_LINE, { color: "text-weaker", w, textAlign: "end", tabular: true, noWrap: true })
}

function codeText(l: Line, wrap: boolean): UiNode {
  return ui.text(l.text || " ", MONO_LINE, {
    color: l.kind === "ctx" ? "text-base" : inkOf(l.kind),
    grow: 1,
    shrink: true,
    selectable: true,
    wrap,
    noWrap: !wrap,
    weight: l.kind === "hunk" || l.kind === "meta" ? "medium" : undefined,
  })
}

function unifiedRow(l: Line, i: number, numW: number, wrap: boolean): UiNode {
  if (l.kind === "hunk" || l.kind === "meta") {
    return ui.row({ key: `u${i}`, w: "full", px: 10, py: 1, fill: fillOf(l.kind) }, [codeText(l, wrap)])
  }
  const sign = l.kind === "add" ? "+" : l.kind === "del" ? "−" : " "
  return ui.row({ key: `u${i}`, w: "full", gap: 8, pr: 10, fill: fillOf(l.kind), align: "start" }, [
    ui.box({ w: 3, h: "full", fill: l.kind === "add" ? "status-success" : l.kind === "del" ? "status-danger" : undefined }),
    lineNo(l.old, numW),
    lineNo(l.new, numW),
    ui.text(sign, MONO_LINE, { color: inkOf(l.kind), w: 10 }),
    codeText(l, wrap),
  ])
}

interface SplitRow {
  readonly left: Line | null
  readonly right: Line | null
  readonly full: Line | null
}

/** Pairs each run of deletions with the additions after it, side by side. */
function splitRows(lines: readonly Line[]): SplitRow[] {
  const out: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    if (l.kind === "hunk" || l.kind === "meta") {
      out.push({ left: null, right: null, full: l })
      i++
    } else if (l.kind === "ctx") {
      out.push({ left: l, right: l, full: null })
      i++
    } else {
      const dels: Line[] = []
      const adds: Line[] = []
      while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++])
      while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++])
      for (let k = 0; k < Math.max(dels.length, adds.length); k++) {
        out.push({ left: dels[k] || null, right: adds[k] || null, full: null })
      }
    }
  }
  return out
}

function splitSide(l: Line | null, side: "old" | "new", numW: number, wrap: boolean): UiNode {
  if (!l) return ui.row({ grow: 1, shrink: true, w: "full", h: "full", fill: "surface-2" }, [])
  const changed = l.kind !== "ctx"
  return ui.row({ grow: 1, shrink: true, w: "full", gap: 8, pr: 8, align: "start", fill: changed ? fillOf(l.kind) : undefined }, [
    lineNo(side === "old" ? l.old : l.new, numW),
    codeText(l, wrap),
  ])
}

export function diffBlock(env: Env, d: Rec, path: string): UiNode {
  const text = sfOr(d, "content", "text", "diff", "patch")
  const lines = readLines(text)
  const adds = lines.filter((l) => l.kind === "add").length
  const dels = lines.filter((l) => l.kind === "del").length
  const split = getS(env, path, "split", () => sf(d, "view").toLowerCase() === "split")
  const expanded = getS(env, path, "expanded", () => false)
  const wrap = getS(env, path, "wrap", () => false)
  const long = lines.length > COLLAPSE_AT
  const shown = long && !expanded ? lines.slice(0, PREVIEW_LINES) : lines
  const maxNo = Math.max(1, ...lines.map((l) => Math.max(l.old, l.new)))
  const numW = String(maxNo).length * 7.4 + 4

  let rows: Child[]
  if (split) {
    rows = splitRows(shown).map((r, i) => r.full
      ? ui.row({ key: `s${i}`, w: "full", px: 10, py: 1, fill: fillOf(r.full.kind) }, [codeText(r.full, wrap)])
      : ui.row({ key: `s${i}`, w: "full", cols: 2, gap: 1, align: "stretch", fill: "border-weak" }, [
          ui.box({ w: "full", fill: "bg-base" }, [splitSide(r.left, "old", numW, wrap)]),
          ui.box({ w: "full", fill: "bg-base" }, [splitSide(r.right, "new", numW, wrap)]),
        ]))
  } else {
    rows = shown.map((l, i) => unifiedRow(l, i, numW, wrap))
  }

  const toggle = (name: string, on: boolean, label: string): UiNode => ui.row({
    px: 7, py: 2, radius: 5, align: "center", cursor: "pointer", role: "button", label,
    fill: on ? "surface-selected" : undefined, hover: "surface-hover",
    onPress: handler(env, () => setS(env, path, name, !on)),
  }, [ui.text(label, { size: 11.5, color: on ? "text-strong" : "text-weak", weight: "medium" })])

  return titled(sf(d, "title") || "Diff", [
    ui.text(`+${adds}`, { size: 12, color: "status-success", tabular: true, weight: "semibold" }),
    ui.text(`−${dels}`, { size: 12, color: "status-danger", tabular: true, weight: "semibold" }),
    toggle("split", split, "Split"),
    toggle("wrap", wrap, "Wrap"),
    copyButton(env, text, "Copy diff"),
  ], [
    ui.box({ w: "full", radius: 8, clip: true, border: "border-weak", fill: "bg-base" }, [
      ui.col({ w: "full", gap: 0, py: 4 }, rows),
    ]),
    long
      ? ui.row({
          w: "full", py: 4, radius: 6, center: true, cursor: "pointer", hover: "surface-hover", role: "button",
          label: expanded ? "Show less" : `Show all ${lines.length} lines`,
          onPress: handler(env, () => setS(env, path, "expanded", !expanded)),
        }, [ui.text(expanded ? "Show less" : `Show all ${lines.length} lines`, { size: 12, color: "text-interactive", weight: "medium" })])
      : null,
  ], { pad: 12, gap: 8 })
}
