import { For, Show, createMemo, type JSX } from "solid-js"
import { tokenizeCodeLine } from "./syntax.js"
import { isSafeUrl, isWebUrl, type RenderContext } from "./types.js"

const MAX_MD_DEPTH = 6

const ESCAPABLE = new Set([
  "\\",
  "`",
  "*",
  "_",
  "{",
  "}",
  "[",
  "]",
  "(",
  ")",
  "#",
  "+",
  "-",
  ".",
  "!",
  "|",
  "~",
  ">",
  "<",
])

function isWordChar(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9]/.test(ch))
}

/** Find matching closing delimiter (e.g. `**`, `~~`, `*`, `_`) while skipping escapes and inline code spans. */
function findClosingDelim(src: string, from: number, delim: string, checkWordEnd: boolean): number {
  const len = delim.length
  let i = from
  while (i <= src.length - len) {
    const ch = src[i]
    if (ch === "\\" && i + 1 < src.length) {
      i += 2
      continue
    }
    if (ch === "`") {
      let ticks = 1
      while (i + ticks < src.length && src[i + ticks] === "`") ticks++
      const close = findClosingTicks(src, i + ticks, ticks)
      if (close >= 0) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (src.startsWith(delim, i)) {
      const prev = src[i - 1]
      const next = src[i + len]
      // Avoid empty match or whitespace immediately before closing delimiter
      if (i > from && prev && !/\s/.test(prev)) {
        // For single `*` or `_`, don't match the first half of `**` / `__`
        if (len === 1 && next === delim) {
          i += 2
          continue
        }
        if (!checkWordEnd || !isWordChar(next)) {
          return i
        }
      }
    }
    i++
  }
  return -1
}

function findClosingTicks(src: string, from: number, tickCount: number): number {
  let i = from
  while (i < src.length) {
    if (src[i] === "`") {
      let run = 1
      while (i + run < src.length && src[i + run] === "`") run++
      if (run === tickCount) return i
      i += run
      continue
    }
    i++
  }
  return -1
}

/** Parse `[label](url "optional title")` starting at `[` (or `![` when offset = start + 1). */
function parseLinkOrImage(
  src: string,
  bracketStart: number,
): { readonly label: string; readonly url: string; readonly title?: string; readonly end: number } | undefined {
  let i = bracketStart + 1
  let bracketDepth = 1
  while (i < src.length && bracketDepth > 0) {
    const ch = src[i]
    if (ch === "\\" && i + 1 < src.length) {
      i += 2
      continue
    }
    if (ch === "`") {
      let ticks = 1
      while (i + ticks < src.length && src[i + ticks] === "`") ticks++
      const close = findClosingTicks(src, i + ticks, ticks)
      if (close >= 0) {
        i = close + ticks
        continue
      }
      i += ticks
      continue
    }
    if (ch === "[") bracketDepth++
    else if (ch === "]") bracketDepth--
    if (bracketDepth > 0) i++
  }
  if (bracketDepth !== 0 || src[i] !== "]") return undefined
  const label = src.slice(bracketStart + 1, i)
  if (src[i + 1] !== "(") return undefined

  let j = i + 2
  while (j < src.length && /\s/.test(src[j])) j++

  // Optional angle-bracketed URL: (<https://...>)
  let url = ""
  if (src[j] === "<") {
    const endAngle = src.indexOf(">", j + 1)
    if (endAngle < 0) return undefined
    url = src.slice(j + 1, endAngle).trim()
    j = endAngle + 1
  } else {
    const urlStart = j
    let parenDepth = 0
    while (j < src.length) {
      const ch = src[j]
      if (ch === "\\" && j + 1 < src.length) {
        j += 2
        continue
      }
      if (ch === "(") {
        parenDepth++
      } else if (ch === ")") {
        if (parenDepth === 0) break
        parenDepth--
      } else if (/\s/.test(ch)) {
        break
      }
      j++
    }
    url = src.slice(urlStart, j).trim()
  }

  let title: string | undefined
  while (j < src.length && /\s/.test(src[j])) j++
  if (src[j] === '"' || src[j] === "'") {
    const quote = src[j]
    j++
    const tStart = j
    while (j < src.length && src[j] !== quote) {
      if (src[j] === "\\" && j + 1 < src.length) j += 2
      else j++
    }
    if (src[j] !== quote) return undefined
    title = src.slice(tStart, j)
    j++
    while (j < src.length && /\s/.test(src[j])) j++
  }

  if (src[j] !== ")") return undefined
  return { label, url, title, end: j + 1 }
}

function renderInlineNodes(src: string, rc: RenderContext | undefined, depth: number): JSX.Element[] {
  if (!src) return []
  if (depth > MAX_MD_DEPTH) return [src]

  const out: JSX.Element[] = []
  let textBuf = ""
  const flush = () => {
    if (textBuf) {
      out.push(textBuf)
      textBuf = ""
    }
  }

  let i = 0
  while (i < src.length) {
    const ch = src[i]

    // Backslash escape
    if (ch === "\\" && i + 1 < src.length && ESCAPABLE.has(src[i + 1])) {
      textBuf += src[i + 1]
      i += 2
      continue
    }

    // Inline <br> / <br/> / <br /> and autolinks <https://...>
    if (ch === "<") {
      const brMatch = /^<br\s*\/?>/i.exec(src.slice(i))
      if (brMatch) {
        flush()
        out.push(<br />)
        i += brMatch[0].length
        continue
      }
      const autoMatch = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/.exec(src.slice(i))
      if (autoMatch && isSafeUrl(autoMatch[1])) {
        const href = autoMatch[1]
        flush()
        out.push(
          <a
            class="ocui-md-link"
            href={href}
            target={isWebUrl(href) ? "_blank" : undefined}
            rel="noopener noreferrer"
          >
            {href.replace(/^mailto:/, "")}
          </a>,
        )
        i += autoMatch[0].length
        continue
      }
    }

    // Inline code span (`...` or ``...``)
    if (ch === "`") {
      let ticks = 1
      while (i + ticks < src.length && src[i + ticks] === "`") ticks++
      const close = findClosingTicks(src, i + ticks, ticks)
      if (close >= 0) {
        let code = src.slice(i + ticks, close)
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1)
        }
        flush()
        out.push(<code class="ocui-inline-code">{code}</code>)
        i = close + ticks
        continue
      }
      textBuf += src.slice(i, i + ticks)
      i += ticks
      continue
    }

    // Inline image: ![alt](url)
    if (ch === "!" && src[i + 1] === "[") {
      const parsed = parseLinkOrImage(src, i + 1)
      if (parsed && parsed.url && isSafeUrl(parsed.url)) {
        flush()
        out.push(
          <img
            class="ocui-md-inline-img"
            src={parsed.url}
            alt={parsed.label}
            title={parsed.title}
            loading="lazy"
          />,
        )
        i = parsed.end
        continue
      }
    }

    // Link: [label](url)
    if (ch === "[") {
      const parsed = parseLinkOrImage(src, i)
      if (parsed && parsed.url && isSafeUrl(parsed.url)) {
        const href = parsed.url
        const web = isWebUrl(href)
        flush()
        out.push(
          <a
            class="ocui-md-link"
            href={href}
            title={parsed.title}
            target={web ? "_blank" : undefined}
            rel="noopener noreferrer"
            onClick={(ev) => {
              if (!web && rc) {
                ev.preventDefault()
                rc.ctx.links.open({ href, session: rc.session })
              }
            }}
          >
            {renderInlineNodes(parsed.label, rc, depth + 1)}
          </a>,
        )
        i = parsed.end
        continue
      }
    }

    // Strikethrough: ~~...~~
    if (ch === "~" && src[i + 1] === "~" && src[i + 2] && !/\s/.test(src[i + 2])) {
      const close = findClosingDelim(src, i + 2, "~~", false)
      if (close > i + 2) {
        flush()
        out.push(<del class="ocui-md-del">{renderInlineNodes(src.slice(i + 2, close), rc, depth + 1)}</del>)
        i = close + 2
        continue
      }
    }

    // Bold + Italic (*** or ___), Bold (** or __), Italic (* or _)
    if (ch === "*" || ch === "_") {
      const isUnderscore = ch === "_"
      const prev = src[i - 1]
      if (!isUnderscore || !isWordChar(prev)) {
        // *** or ___
        if (src[i + 1] === ch && src[i + 2] === ch && src[i + 3] && !/\s/.test(src[i + 3])) {
          const delim = ch + ch + ch
          const close = findClosingDelim(src, i + 3, delim, isUnderscore)
          if (close > i + 3) {
            flush()
            out.push(
              <strong>
                <em>{renderInlineNodes(src.slice(i + 3, close), rc, depth + 1)}</em>
              </strong>,
            )
            i = close + 3
            continue
          }
        }
        // ** or __
        if (src[i + 1] === ch && src[i + 2] && !/\s/.test(src[i + 2])) {
          const delim = ch + ch
          const close = findClosingDelim(src, i + 2, delim, isUnderscore)
          if (close > i + 2) {
            flush()
            out.push(<strong>{renderInlineNodes(src.slice(i + 2, close), rc, depth + 1)}</strong>)
            i = close + 2
            continue
          }
        }
        // * or _
        if (src[i + 1] && src[i + 1] !== ch && !/\s/.test(src[i + 1])) {
          const close = findClosingDelim(src, i + 1, ch, isUnderscore)
          if (close > i + 1) {
            flush()
            out.push(<em>{renderInlineNodes(src.slice(i + 1, close), rc, depth + 1)}</em>)
            i = close + 1
            continue
          }
        }
      }
    }

    textBuf += ch
    i++
  }

  flush()
  return out
}

/** Safe, zero-innerHTML inline Markdown renderer (bold, italic, strikethrough, code, links, images, `<br>`). */
export function InlineMd(props: {
  readonly text: string
  readonly rc?: RenderContext
  readonly depth?: number
}): JSX.Element {
  const nodes = createMemo(() => renderInlineNodes(props.text, props.rc, props.depth ?? 0))
  return <>{nodes()}</>
}

// ── Block-level GFM Markdown ──────────────────────────────────────

type ColAlign = "left" | "center" | "right"

function splitTableRow(line: string): string[] {
  let s = line.trim()
  if (s.startsWith("|")) s = s.slice(1)
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1)

  const cells: string[] = []
  let cur = ""
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === "\\" && i + 1 < s.length) {
      if (s[i + 1] === "|") {
        cur += "|"
        i += 2
        continue
      }
      cur += ch + s[i + 1]
      i += 2
      continue
    }
    if (ch === "`") {
      let ticks = 1
      while (i + ticks < s.length && s[i + ticks] === "`") ticks++
      const close = findClosingTicks(s, i + ticks, ticks)
      if (close >= 0) {
        cur += s.slice(i, close + ticks)
        i = close + ticks
        continue
      }
      cur += s.slice(i, i + ticks)
      i += ticks
      continue
    }
    if (ch === "|") {
      cells.push(cur.trim())
      cur = ""
      i++
      continue
    }
    cur += ch
    i++
  }
  cells.push(cur.trim())
  return cells
}

function parseTableSeparator(line: string): ColAlign[] | undefined {
  const trimmed = line.trim()
  if (!trimmed.includes("|") && !/^:?-{3,}:?$/.test(trimmed)) return undefined
  if (!/^\|?[\s:|-]+\|?$/.test(trimmed)) return undefined
  const rawCells = splitTableRow(trimmed)
  if (!rawCells.length) return undefined
  const aligns: ColAlign[] = []
  for (const cell of rawCells) {
    if (!/^:?-{2,}:?$/.test(cell)) return undefined
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center")
    else if (cell.endsWith(":")) aligns.push("right")
    else aligns.push("left")
  }
  return aligns
}

function isFenceStart(line: string): { readonly char: "`" | "~"; readonly count: number; readonly lang: string } | undefined {
  const m = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (!m) return undefined
  const fence = m[1]
  const info = m[2].trim()
  // Backtick info strings cannot contain backticks (CommonMark)
  if (fence[0] === "`" && info.includes("`")) return undefined
  const lang = info.split(/\s+/)[0] ?? ""
  return { char: fence[0] as "`" | "~", count: fence.length, lang }
}

function isHorizontalRule(line: string): boolean {
  const t = line.trim()
  if (t.length < 3) return false
  return /^(?:-\s*){3,}$/.test(t) || /^(?:\*\s*){3,}$/.test(t) || /^(?:_\s*){3,}$/.test(t)
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*$/
const UL_RE = /^(\s*)([-*+])\s+(.*)$/
const OL_RE = /^(\s*)(\d+)[.)]\s+(.*)$/
const BQ_RE = /^\s{0,3}>\s?(.*)$/

function isBlockStart(lines: readonly string[], idx: number): boolean {
  const line = lines[idx]
  if (!line || !line.trim()) return true
  if (isFenceStart(line)) return true
  if (HEADING_RE.test(line)) return true
  if (isHorizontalRule(line)) return true
  if (BQ_RE.test(line)) return true
  if (UL_RE.test(line) || OL_RE.test(line)) return true
  if (line.includes("|") && idx + 1 < lines.length && parseTableSeparator(lines[idx + 1])) return true
  return false
}

export function HighlightedCodePre(props: { readonly code: string; readonly language?: string }): JSX.Element {
  const lang = () => (props.language || "text").trim()
  const lines = createMemo(() => props.code.replace(/\r\n/g, "\n").split("\n"))
  return (
    <pre class="ocui-web-pre ocui-md-pre">
      <code class={props.language ? `language-${props.language}` : undefined}>
        <For each={lines()}>
          {(line, i) => {
            const toks = tokenizeCodeLine(line, lang())
            return (
              <>
                <Show when={i() > 0}>{"\n"}</Show>
                <For each={toks}>
                  {(tok) =>
                    tok.kind === "plain" ? (
                      tok.text
                    ) : (
                      <span class={`ocui-tok-${tok.kind}`}>{tok.text}</span>
                    )
                  }
                </For>
              </>
            )
          }}
        </For>
      </code>
    </pre>
  )
}

interface ParsedListItem {
  readonly lead: string
  readonly checked?: boolean
  readonly extraLines: readonly string[]
}

function renderRichBlocks(
  src: string,
  rc: RenderContext | undefined,
  compact: boolean,
  depth: number,
): JSX.Element[] {
  if (!src) return []
  if (depth > MAX_MD_DEPTH) {
    return [
      <p class="ocui-md-p">
        <InlineMd text={src} rc={rc} depth={depth} />
      </p>,
    ]
  }

  const lines = src.replace(/\r\n/g, "\n").split("\n")
  const out: JSX.Element[] = []
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) {
      i++
      continue
    }

    // 1. Fenced code block (``` or ~~~)
    const fence = isFenceStart(line)
    if (fence) {
      const codeLines: string[] = []
      i++
      const closeRe = new RegExp(`^\\s{0,3}${fence.char}{${fence.count},}\\s*$`)
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      const code = codeLines.join("\n")
      const lang = fence.lang || undefined
      out.push(
        <div class="ocui-md-code">
          {rc ? (
            <rc.ctx.ui.Code content={code} language={lang} />
          ) : (
            <HighlightedCodePre code={code} language={lang} />
          )}
        </div>,
      )
      continue
    }

    // 2. Headings (# .. ######)
    const hMatch = HEADING_RE.exec(line)
    if (hMatch) {
      const level = hMatch[1].length
      const body = <InlineMd text={hMatch[2]} rc={rc} depth={depth + 1} />
      const cls = `ocui-md-h ocui-md-h${level}`
      out.push(
        level === 1 ? (
          <h1 class={cls}>{body}</h1>
        ) : level === 2 ? (
          <h2 class={cls}>{body}</h2>
        ) : level === 3 ? (
          <h3 class={cls}>{body}</h3>
        ) : level === 4 ? (
          <h4 class={cls}>{body}</h4>
        ) : level === 5 ? (
          <h5 class={cls}>{body}</h5>
        ) : (
          <h6 class={cls}>{body}</h6>
        ),
      )
      i++
      continue
    }

    // 3. Horizontal rule (---, ***, ___)
    if (isHorizontalRule(line)) {
      out.push(<hr class="ocui-md-hr" />)
      i++
      continue
    }

    // 4. GFM Pipe Table
    if (line.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1])
      if (aligns) {
        const headers = splitTableRow(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          // Stop if a new block explicitly starts (e.g. heading or fence)
          if (HEADING_RE.test(lines[i]) || isFenceStart(lines[i]) || BQ_RE.test(lines[i])) break
          rows.push(splitTableRow(lines[i]))
          i++
        }
        const colCount = Math.max(headers.length, aligns.length)
        const paddedHeaders = Array.from({ length: colCount }, (_, idx) => headers[idx] ?? "")
        out.push(
          <div class="ocui-md-table-wrap">
            <table class="ocui-md-table">
              <thead>
                <tr>
                  <For each={paddedHeaders}>
                    {(h, idx) => (
                      <th style={{ "text-align": aligns[idx()] ?? "left" }}>
                        <InlineMd text={h} rc={rc} depth={depth + 1} />
                      </th>
                    )}
                  </For>
                </tr>
              </thead>
              <Show when={rows.length > 0}>
                <tbody>
                  <For each={rows}>
                    {(row) => (
                      <tr>
                        <For each={Array.from({ length: colCount }, (_, idx) => row[idx] ?? "")}>
                          {(cell, idx) => (
                            <td style={{ "text-align": aligns[idx()] ?? "left" }}>
                              <InlineMd text={cell} rc={rc} depth={depth + 1} />
                            </td>
                          )}
                        </For>
                      </tr>
                    )}
                  </For>
                </tbody>
              </Show>
            </table>
          </div>,
        )
        continue
      }
    }

    // 5. Blockquote (> ...)
    if (BQ_RE.test(line)) {
      const quoteLines: string[] = []
      while (i < lines.length) {
        const qm = BQ_RE.exec(lines[i])
        if (qm) {
          quoteLines.push(qm[1])
          i++
        } else if (lines[i].trim() && quoteLines.length > 0 && !isBlockStart(lines, i)) {
          quoteLines.push(lines[i])
          i++
        } else {
          break
        }
      }
      out.push(
        <blockquote class="ocui-md-blockquote">
          <RichMd text={quoteLines.join("\n")} rc={rc} compact={compact} depth={depth + 1} class="ocui-md ocui-md-quote-inner" />
        </blockquote>,
      )
      continue
    }

    // 6. Lists (Unordered, Ordered, Task Lists, Nested Indented Sub-lists)
    const ulMatch = UL_RE.exec(line)
    const olMatch = !ulMatch ? OL_RE.exec(line) : null
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch)
      const baseIndent = (ulMatch ? ulMatch[1] : olMatch![1]).replace(/\t/g, "  ").length
      const startNum = ordered ? Math.max(1, Number.parseInt(olMatch![2], 10) || 1) : 1
      const items: ParsedListItem[] = []
      let hasTaskItems = false

      while (i < lines.length) {
        const cur = lines[i]
        const curUl = UL_RE.exec(cur)
        const curOl = !curUl ? OL_RE.exec(cur) : null
        const curMatch = ordered ? curOl : curUl
        if (!curMatch) break
        const curIndent = curMatch[1].replace(/\t/g, "  ").length
        if (curIndent !== baseIndent) break

        let lead = curMatch[3]
        let checked: boolean | undefined
        if (!ordered) {
          const taskM = /^\[([ xX])\]\s+(.*)$/.exec(lead)
          if (taskM) {
            hasTaskItems = true
            checked = taskM[1].toLowerCase() === "x"
            lead = taskM[2]
          }
        }

        i++
        const extraLines: string[] = []
        while (i < lines.length) {
          const next = lines[i]
          if (!next.trim()) {
            // Blank line continues list only if followed by indented content or another sibling item
            const look = lines[i + 1]
            if (look && look.trim()) {
              const lookIndent = (/^(\s*)/.exec(look)?.[1] ?? "").replace(/\t/g, "  ").length
              if (lookIndent > baseIndent) {
                extraLines.push("")
                i++
                continue
              }
              const nextSib = ordered ? OL_RE.exec(look) : UL_RE.exec(look)
              if (nextSib && nextSib[1].replace(/\t/g, "  ").length === baseIndent) {
                i++
                break
              }
            }
            break
          }

          const nextIndent = (/^(\s*)/.exec(next)?.[1] ?? "").replace(/\t/g, "  ").length
          if (nextIndent > baseIndent) {
            const stripLen = Math.min(nextIndent, baseIndent + 2)
            extraLines.push(next.replace(/\t/g, "  ").slice(stripLen))
            i++
            continue
          }

          // Sibling list item or another block -> end this item
          if (isBlockStart(lines, i)) break
          extraLines.push(next.trim())
          i++
        }

        items.push({ lead, checked, extraLines })
      }

      const renderItems = () => (
        <For each={items}>
          {(item) => (
            <li class={item.checked !== undefined ? "ocui-md-li ocui-md-task-li" : "ocui-md-li"}>
              {item.checked !== undefined ? (
                <div class="ocui-md-task-row">
                  <span
                    class="ocui-md-task-box"
                    data-checked={item.checked ? "true" : "false"}
                    aria-hidden="true"
                  >
                    {item.checked ? "✓" : ""}
                  </span>
                  <span class={item.checked ? "ocui-md-task-done" : undefined}>
                    <InlineMd text={item.lead} rc={rc} depth={depth + 1} />
                  </span>
                </div>
              ) : (
                <InlineMd text={item.lead} rc={rc} depth={depth + 1} />
              )}
              <Show when={item.extraLines.length > 0}>
                <RichMd
                  text={item.extraLines.join("\n")}
                  rc={rc}
                  compact={compact}
                  depth={depth + 1}
                  class="ocui-md ocui-md-nested"
                />
              </Show>
            </li>
          )}
        </For>
      )

      out.push(
        ordered ? (
          <ol class="ocui-md-ol" start={startNum !== 1 ? startNum : undefined}>
            {renderItems()}
          </ol>
        ) : (
          <ul class={hasTaskItems ? "ocui-md-ul ocui-md-task-list" : "ocui-md-ul"}>{renderItems()}</ul>
        ),
      )
      continue
    }

    // 7. Paragraph
    const paraLines: string[] = []
    while (i < lines.length && lines[i].trim()) {
      if (paraLines.length > 0 && isBlockStart(lines, i)) break
      paraLines.push(lines[i])
      i++
    }
    out.push(
      <p class="ocui-md-p">
        <For each={paraLines}>
          {(pLine, idx) => {
            const prev = idx() > 0 ? paraLines[idx() - 1] : ""
            const hardBreak = compact || / {2}$/.test(prev) || /\\$/.test(prev)
            const cleaned = pLine.replace(/ {2}$/, "").replace(/\\$/, "")
            return (
              <>
                <Show when={idx() > 0}>{hardBreak ? <br /> : " "}</Show>
                <InlineMd text={cleaned} rc={rc} depth={depth + 1} />
              </>
            )
          }}
        </For>
      </p>,
    )
  }

  return out
}

/** Full block-level GFM Markdown renderer (headings, fenced code/mermaid, tables, blockquotes, lists/tasks, HR, inline). */
export function RichMd(props: {
  readonly text: string
  readonly rc?: RenderContext
  readonly class?: string
  readonly compact?: boolean
  readonly depth?: number
}): JSX.Element {
  const blocks = createMemo(() =>
    renderRichBlocks(props.text, props.rc, Boolean(props.compact), props.depth ?? 0),
  )
  return <div class={props.class ?? "ocui-md"}>{blocks()}</div>
}

const BLOCK_SYNTAX_RE = /(?:^|\n)\s{0,3}(?:#{1,6}\s+|```|~~~|>\s?|[-*+]\s+|\d+[.)]\s+|(?:[-*_]\s*){3,}$)/

/**
 * Automatically uses inline Markdown for single-line values (zero wrapper elements)
 * and compact block Markdown when text contains newlines or block-level Markdown syntax.
 */
export function AutoMd(props: {
  readonly text: string
  readonly rc?: RenderContext
}): JSX.Element {
  const isBlock = createMemo(() => {
    const t = props.text
    if (!t) return false
    return t.includes("\n") || BLOCK_SYNTAX_RE.test(t)
  })
  return (
    <Show when={isBlock()} fallback={<InlineMd text={props.text} rc={props.rc} />}>
      <RichMd text={props.text} rc={props.rc} compact class="ocui-md ocui-md-compact" />
    </Show>
  )
}
