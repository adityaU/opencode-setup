export interface AnsiSpan {
  readonly text: string
  readonly fg?: string
  readonly bg?: string
  readonly bold?: boolean
  readonly dim?: boolean
  readonly italic?: boolean
  readonly underline?: boolean
  readonly strike?: boolean
}

const ANSI_16: readonly string[] = [
  "#4b5563", // 0 black (readable on dark bg)
  "#f87171", // 1 red
  "#4ade80", // 2 green
  "#fbbf24", // 3 yellow
  "#60a5fa", // 4 blue
  "#c084fc", // 5 magenta
  "#22d3ee", // 6 cyan
  "#e5e7eb", // 7 white
  "#6b7280", // 8 bright black
  "#fca5a5", // 9 bright red
  "#86efac", // 10 bright green
  "#fde047", // 11 bright yellow
  "#93c5fd", // 12 bright blue
  "#d8b4fe", // 13 bright magenta
  "#67e8f9", // 14 bright cyan
  "#ffffff", // 15 bright white
]

function color256(n: number): string | undefined {
  if (!Number.isInteger(n) || n < 0 || n > 255) return undefined
  if (n < 16) return ANSI_16[n]
  if (n >= 232) {
    const v = 8 + (n - 232) * 10
    return `rgb(${v},${v},${v})`
  }
  const idx = n - 16
  const r = Math.floor(idx / 36)
  const g = Math.floor((idx % 36) / 6)
  const b = idx % 6
  const toCh = (c: number) => (c === 0 ? 0 : 55 + c * 40)
  return `rgb(${toCh(r)},${toCh(g)},${toCh(b)})`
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

export function parseFullAnsi(raw: string): AnsiSpan[] {
  const input = stripNonSgr(normalizeTerminalText(raw))
  const spans: AnsiSpan[] = []
  const re = /\x1b\[([0-9;]*)m/g

  let fg: string | undefined
  let bg: string | undefined
  let bold = false
  let dim = false
  let italic = false
  let underline = false
  let strike = false
  let lastIdx = 0

  const pushText = (text: string) => {
    if (!text) return
    spans.push({
      text,
      fg,
      bg,
      bold: bold || undefined,
      dim: dim || undefined,
      italic: italic || undefined,
      underline: underline || undefined,
      strike: strike || undefined,
    })
  }

  let m: RegExpExecArray | null
  while ((m = re.exec(input)) !== null) {
    if (m.index > lastIdx) {
      pushText(input.slice(lastIdx, m.index))
    }
    const rawCodes = m[1]
    const codes = rawCodes ? rawCodes.split(";").map((s) => Number.parseInt(s || "0", 10)) : [0]

    for (let i = 0; i < codes.length; i++) {
      const c = codes[i]
      if (Number.isNaN(c) || c === 0) {
        fg = undefined
        bg = undefined
        bold = false
        dim = false
        italic = false
        underline = false
        strike = false
      } else if (c === 1) {
        bold = true
      } else if (c === 2) {
        dim = true
      } else if (c === 3) {
        italic = true
      } else if (c === 4) {
        underline = true
      } else if (c === 9) {
        strike = true
      } else if (c === 22) {
        bold = false
        dim = false
      } else if (c === 23) {
        italic = false
      } else if (c === 24) {
        underline = false
      } else if (c === 29) {
        strike = false
      } else if (c >= 30 && c <= 37) {
        fg = ANSI_16[c - 30]
      } else if (c === 39) {
        fg = undefined
      } else if (c >= 40 && c <= 47) {
        bg = ANSI_16[c - 40]
      } else if (c === 49) {
        bg = undefined
      } else if (c >= 90 && c <= 97) {
        fg = ANSI_16[c - 90 + 8]
      } else if (c >= 100 && c <= 107) {
        bg = ANSI_16[c - 100 + 8]
      } else if (c === 38 || c === 48) {
        const isFg = c === 38
        const mode = codes[i + 1]
        if (mode === 5 && i + 2 < codes.length) {
          const col = color256(codes[i + 2])
          if (isFg) fg = col
          else bg = col
          i += 2
        } else if (mode === 2 && i + 4 < codes.length) {
          const r = Math.max(0, Math.min(255, codes[i + 2] || 0))
          const g = Math.max(0, Math.min(255, codes[i + 3] || 0))
          const b = Math.max(0, Math.min(255, codes[i + 4] || 0))
          const col = `rgb(${r},${g},${b})`
          if (isFg) fg = col
          else bg = col
          i += 4
        }
      }
    }
    lastIdx = re.lastIndex
  }

  if (lastIdx < input.length) {
    pushText(input.slice(lastIdx))
  }
  return spans
}

export function hasAnsiCodes(text: string): boolean {
  return /\x1b\[[0-9;]*m/.test(text)
}
