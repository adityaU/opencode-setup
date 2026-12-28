// Where the vim keys move to on the text on screen. A row is its characters by column; the second column
// of a wide character is an empty string.

export type Row = readonly string[]
export interface Spot {
  readonly x: number
  readonly y: number
}
interface Word {
  readonly start: number
  readonly end: number
}

/** Lines, bars, blocks, round corners and icons: drawn with characters, but not text. */
const DECORATION = /^[\u2500-\u259F\uE000-\uF8FF\u{1FB00}-\u{1FBFF}\u{F0000}-\u{FFFFD}]$/u
const WORD = /^[\p{L}\p{N}\p{M}_]$/u

export const isText = (char: string | undefined): boolean => char !== undefined && char.trim() !== "" && !DECORATION.test(char)

export function lineStart(row: Row | undefined): number | undefined {
  const at = row?.findIndex(isText) ?? -1
  return at < 0 ? undefined : at
}

export function lineEnd(row: Row | undefined): number | undefined {
  const at = row?.findLastIndex(isText) ?? -1
  return at < 0 ? undefined : at
}

/** The first and last column of each word; punctuation in a row is a word too, as in vim. */
export function wordsOf(row: Row | undefined): Word[] {
  const words: { start: number; end: number }[] = []
  let before = ""
  row?.forEach((char, x) => {
    const last = words.at(-1)
    if (char === "") {
      if (last?.end === x - 1) last.end = x
      return
    }
    const kind = !isText(char) ? "" : WORD.test(char) ? "word" : "sign"
    if (kind && kind === before && last) last.end = x
    else if (kind) words.push({ start: x, end: x })
    before = kind
  })
  return words
}

/** The nearest row with text from `y`, not counting `y`. */
export function textRow(rows: readonly Row[], y: number, step: 1 | -1): number | undefined {
  for (let at = y + step; at >= 0 && at < rows.length; at += step) if (lineStart(rows[at]) !== undefined) return at
  return undefined
}

/** On the row's text, as near to `x` as it goes. */
export function onText(rows: readonly Row[], { x, y }: Spot): Spot {
  const [start, end] = [lineStart(rows[y]), lineEnd(rows[y])]
  return start === undefined || end === undefined ? { x, y } : { x: Math.min(Math.max(x, start), end), y }
}

/** The nearest text to a place, looking further down first. */
export function nearestText(rows: readonly Row[], at: Spot): Spot | undefined {
  if (lineStart(rows[at.y]) !== undefined) return onText(rows, at)
  const y = textRow(rows, at.y, 1) ?? textRow(rows, at.y, -1)
  return y === undefined ? undefined : onText(rows, { x: at.x, y })
}

export type Motion = "h" | "j" | "k" | "l" | "w" | "b" | "e" | "0" | "$" | "{" | "}"
export const isMotion = (key: string): key is Motion => key.length === 1 && "hjklwbe0${}".includes(key)

/** Where a key leads, or nothing if that is past the rows given. `column` is the one j and k keep to. */
export function move(rows: readonly Row[], { x, y }: Spot, key: Motion, column: number): Spot | undefined {
  const row = rows[y]
  switch (key) {
    case "h":
      return onText(rows, { x: x - (row?.[x - 1] === "" ? 2 : 1), y })
    case "l":
      return onText(rows, { x: x + (row?.[x + 1] === "" ? 2 : 1), y })
    case "0":
      return onText(rows, { x: 0, y })
    case "$":
      return onText(rows, { x: Number.MAX_SAFE_INTEGER, y })
    case "j":
    case "k": {
      const next = textRow(rows, y, key === "j" ? 1 : -1)
      return next === undefined ? undefined : onText(rows, { x: column, y: next })
    }
    case "w":
    case "e": {
      const at = (word: Word): number => (key === "w" ? word.start : word.end)
      const here = wordsOf(row).find((word) => at(word) > x)
      if (here) return { x: at(here), y }
      const next = textRow(rows, y, 1)
      const word = next === undefined ? undefined : wordsOf(rows[next])[0]
      return next === undefined || !word ? undefined : { x: at(word), y: next }
    }
    case "b": {
      const here = wordsOf(row).findLast((word) => word.start < x)
      if (here) return { x: here.start, y }
      const next = textRow(rows, y, -1)
      const word = next === undefined ? undefined : wordsOf(rows[next]).at(-1)
      return next === undefined || !word ? undefined : { x: word.start, y: next }
    }
    case "{":
    case "}": {
      const step = key === "}" ? 1 : -1
      const text = (at: number): boolean => lineStart(rows[at]) !== undefined
      for (let at = y + step; at >= 0 && at < rows.length; at += step) {
        // The top of a paragraph. Above the first row given there may be more of it.
        if (at > 0 && text(at) && !text(at - 1)) return onText(rows, { x: 0, y: at })
      }
      return undefined
    }
  }
}

const LETTERS = "asdfghjklqwertyuiopzxcvbnm"

/** One label each, none the start of another. */
export function labels(count: number): string[] {
  if (count <= LETTERS.length) return [...LETTERS.slice(0, count)]
  return Array.from({ length: Math.min(count, LETTERS.length ** 2) }, (_, i) => `${LETTERS[Math.floor(i / LETTERS.length)]}${LETTERS[i % LETTERS.length]}`)
}

/** What Shift types on a US keyboard, for key events that only name the key. */
const SHIFTED: Readonly<Record<string, string>> = { "4": "$", "[": "{", "]": "}", "/": "?", ";": ":" }

/** The character a key types, as vim names it. */
export function typed(key: { readonly name: string; readonly shift: boolean }): string {
  if (key.name.length !== 1 || !key.shift) return key.name
  return SHIFTED[key.name] ?? key.name.toUpperCase()
}
