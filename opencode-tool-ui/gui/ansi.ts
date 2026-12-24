// Full SGR ANSI parser for Rune `ui.rich` nodes (16-color theme-mapped, 256-color, 24-bit RGB,
// text styles, and carriage-return progress-line normalization).

import ui from "@opencode/ui"

interface SgrState {
  color?: Color
  bold?: boolean
  dim?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

export function stripAnsi(text: string): string {
  return typeof text === "string" ? text.replace(ANSI_RE, "") : ""
}

export function hasAnsiCodes(text: string): boolean {
  return /\x1b\[[0-9;]*m/.test(text)
}

/** Normalize carriage returns (\r without \n) so streaming progress bars overwrite cleanly. */
export function normalizeTerminalText(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n")
  if (!normalized.includes("\r")) return normalized
  return normalized
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line
      const segs = line.split("\r")
      let active = ""
      for (const seg of segs) {
        if (seg.length > 0) active = seg
      }
      return active
    })
    .join("\n")
}

/** Strip non-SGR terminal control sequences (OSC, cursor moves, etc.) while keeping SGR colors. */
function stripNonSgr(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[A-Za-ln-z]/g, "")
}

function ansi16Color(code: number): Color | undefined {
  const base = code >= 90 ? code - 60 : code
  switch (base) {
    case 30: return "text-weaker"
    case 31: return "status-danger"
    case 32: return "status-success"
    case 33: return "status-warning"
    case 34: return "status-info"
    case 35: return "avatar-purple"
    case 36: return "avatar-cyan"
    case 37: return "text-strong"
    default: return undefined
  }
}

function hex2(v: number): string {
  return Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")
}

function color256(n: number): Color | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 8) return ansi16Color(30 + n)
  if (n < 16) return ansi16Color(82 + n)
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return ui.hex(`#${hex2(v)}${hex2(v)}${hex2(v)}`)
  }
  const idx = n - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const ch = (c: number) => (c === 0 ? 0 : 55 + c * 40)
  return ui.hex(`#${hex2(ch(r))}${hex2(ch(g))}${hex2(ch(b))}`)
}

function applySgr(cur: SgrState, params: string): SgrState {
  const codes = params ? params.split(";").map((s) => Number.parseInt(s || "0", 10)) : [0]
  let st: SgrState = { ...cur }
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (Number.isNaN(c) || c === 0) {
      st = {}
    } else if (c === 1) {
      st.bold = true
    } else if (c === 2) {
      st.dim = true
    } else if (c === 3) {
      st.italic = true
    } else if (c === 4) {
      st.underline = true
    } else if (c === 9) {
      st.strike = true
    } else if (c === 22) {
      st.bold = false
      st.dim = false
    } else if (c === 23) {
      st.italic = false
    } else if (c === 24) {
      st.underline = false
    } else if (c === 29) {
      st.strike = false
    } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
      st.color = ansi16Color(c)
    } else if (c === 39) {
      st.color = undefined
    } else if (c === 38 || c === 48) {
      const mode = codes[i + 1]
      if (mode === 5 && i + 2 < codes.length) {
        if (c === 38) st.color = color256(codes[i + 2])
        i += 2
      } else if (mode === 2 && i + 4 < codes.length) {
        if (c === 38) {
          st.color = ui.hex(`#${hex2(codes[i + 2] || 0)}${hex2(codes[i + 3] || 0)}${hex2(codes[i + 4] || 0)}`)
        }
        i += 4
      }
    }
  }
  return st
}

/** Terminal output as lines of `UiRichSegment` spans preserving SGR styling across line breaks. */
export function parseAnsiLines(raw: string): UiRichSegment[][] {
  const input = stripNonSgr(normalizeTerminalText(raw))
  const out: UiRichSegment[][] = [[]]
  let st: SgrState = {}

  const pushChunk = (chunk: string): void => {
    const clean = stripAnsi(chunk)
    const parts = clean.split("\n")
    for (let i = 0; i < parts.length; i++) {
      if (i > 0) out.push([])
      const text = parts[i]
      if (!text) continue
      out[out.length - 1].push({
        text,
        mono: true,
        color: st.color || (st.dim ? "text-weak" : undefined),
        bold: st.bold || undefined,
        italic: st.italic || undefined,
        underline: st.underline || undefined,
        strike: st.strike || undefined,
      })
    }
  }

  const re = /\x1b\[([0-9;]*)m/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    if (m.index > last) pushChunk(input.slice(last, m.index))
    st = applySgr(st, m[1] || "")
    last = re.lastIndex
  }
  if (last < input.length) pushChunk(input.slice(last))

  while (out.length > 1 && !out[out.length - 1].some((s) => /\S/.test(String(s.text)))) {
    out.pop()
  }
  return out
}
