import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js"
import { hasAnsiCodes, parseFullAnsi } from "./ansi.js"
import { UniversalFilePreview } from "./filePreview.js"
import { getUniversalPreviewSpec } from "./filePreviewFormats.js"
import { classifyFilePath, parseDelimited, tokenizeCodeLine, type FileTypeInfo } from "./syntax.js"
import {
  fetchLocalFileBlobUrl,
  fetchLocalFileText,
  fetchShellOutput,
  type ToolRecord,
} from "./toolStore.js"
import { FileLink, filePathFromInput, looksLikeFilePath } from "./fileLinks.js"
import { isSafeUrl, isWebUrl } from "./types.js"

export type ToolCategory =
  | "shell"
  | "read"
  | "edit"
  | "write"
  | "search"
  | "steps"
  | "web"
  | "code"
  | "generic"

export interface ToolSummaryInfo {
  readonly category: ToolCategory
  readonly verb: string
  readonly title: string
  readonly detail?: string
  readonly cue?: string
  readonly cueTone?: "muted" | "info" | "error"
  readonly additions?: number
  readonly deletions?: number
  readonly duration?: string
  readonly exitCode?: number
  /** The file the title and detail name; the header links to it. */
  readonly file?: string
}

function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

function numVal(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

export function formatDuration(rec: ToolRecord): string | undefined {
  const start = rec.startedAt ?? rec.createdAt
  if (!start) return undefined
  const end = rec.completedAt
  if (!end || end < start) return undefined
  const ms = end - start
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)}s`
  const mins = Math.floor(ms / 60_000)
  const secs = Math.round((ms % 60_000) / 1000)
  return `${mins}m ${secs}s`
}

export function shortenPath(fullPath: string): { base: string; dir: string } {
  const clean = fullPath.trim()
  if (!clean) return { base: "", dir: "" }
  const parts = clean.split("/")
  const base = parts.pop() || clean
  const dir = parts.join("/").replace(/^\/Users\/[^/]+/, "~")
  // Keep only the last 2 directory segments for calm scanning
  const segs = dir.split("/").filter(Boolean)
  const compactDir = segs.length > 2 ? `…/${segs.slice(-2).join("/")}` : dir
  return { base, dir: compactDir }
}

/** Unwrap ACP JSON shell envelopes and boilerplate headers while extracting real exit code. */
export function extractShellOutput(rec: ToolRecord): {
  readonly text: string
  readonly exitCode?: number
  readonly streaming: boolean
} {
  const meta = rec.metadata
  const metaExit = numVal(meta, "exit", "exitCode", "exit_code")
  // The plugin keeps the coloured output here and gives the model a plain copy.
  let raw = strVal(meta, "ansiOutput") || rec.textOutput

  if (rec.status === "running" || !raw) {
    const liveOut = strVal(meta, "output", "stdout", "text")
    const liveErr = strVal(meta, "stderr")
    if (liveOut || liveErr) {
      raw = [liveOut, liveErr].filter(Boolean).join("\n")
    }
  }

  let text = raw
  let exitCode = metaExit

  const trimmed = raw.trim()
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      if (typeof parsed.output === "string") {
        text = parsed.output
      } else if (typeof parsed.stdout === "string" || typeof parsed.stderr === "string") {
        text = [parsed.stdout, parsed.stderr].filter((s) => typeof s === "string" && s).join("\n")
      }
      if (exitCode === undefined) {
        exitCode = numVal(parsed, "exit_code", "exitCode", "exit")
      }
    } catch {
      // Keep raw
    }
  }

  // Strip optional "Duration: Xs\n" + "Command exited with code N.\n...Command output:\n"
  const boiler = /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\.\s*\n(?:\n?There were sandbox errors[^\n]*\n)?(?:\n?Command output:\n)?/i.exec(
    text,
  )
  if (boiler) {
    if (exitCode === undefined) exitCode = Number.parseInt(boiler[1], 10)
    text = text.slice(boiler[0].length)
  }

  return {
    text,
    exitCode,
    streaming: rec.status === "running" || rec.status === "streaming",
  }
}

export function extractReadContent(rec: ToolRecord): {
  readonly filePath: string
  readonly text: string
  readonly startLine: number
  readonly totalLines?: number
  readonly isBinaryPlaceholder: boolean
  readonly isPartial: boolean
} {
  let filePath = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
  let startLine = numVal(rec.input, "StartLine", "offset", "start_line") ?? 1
  let text = rec.textOutput || ""
  let totalLines: number | undefined
  let isPartial = Boolean(
    numVal(rec.input, "StartLine", "EndLine", "offset", "limit") !== undefined,
  )

  const pathTag = /<path>([\s\S]*?)<\/path>/.exec(text)
  const reportedPath = pathTag?.[1].trim()
  if (reportedPath && (!filePath || (!filePath.startsWith("/") && reportedPath.startsWith("/")))) {
    filePath = reportedPath
  }
  const contentTag = /<content>([\s\S]*?)<\/content>/.exec(text)
  if (contentTag) {
    text = contentTag[1].replace(/^\n/, "")
  } else {
    const contentOpen = /<content>\n?([\s\S]*)$/.exec(text)
    if (contentOpen) text = contentOpen[1]
  }

  if (/^Showing binary file of type\s+/i.test(text.trim())) {
    return {
      filePath,
      text: "",
      startLine: 1,
      isBinaryPlaceholder: true,
      isPartial: false,
    }
  }

  const partialMatch = /^Partial read \(lines (\d+)-(\d+) of (\d+)\)[^\n]*\n/.exec(text)
  if (partialMatch) {
    startLine = Number.parseInt(partialMatch[1], 10)
    totalLines = Number.parseInt(partialMatch[3], 10)
    isPartial = true
    text = text.slice(partialMatch[0].length)
  } else {
    const showingMatch = /^Showing lines (\d+)-(\d+) of (\d+)\n/.exec(text)
    if (showingMatch) {
      startLine = Number.parseInt(showingMatch[1], 10)
      const endLine = Number.parseInt(showingMatch[2], 10)
      totalLines = Number.parseInt(showingMatch[3], 10)
      if (startLine > 1 || endLine < totalLines) isPartial = true
      text = text.slice(showingMatch[0].length)
    }
  }

  const lines = text.replace(/\r\n/g, "\n").split("\n")
  const nonEmpty = lines.filter((l) => l.length > 0)
  if (nonEmpty.length > 0) {
    const colonCount = nonEmpty.filter((l) => /^\s*\d+:\s?/.test(l)).length
    const pipeCount = nonEmpty.filter((l) => /^\s*\d+\|\s?/.test(l)).length
    const colonPrefixed = colonCount / nonEmpty.length >= 0.6
    const pipePrefixed = !colonPrefixed && pipeCount / nonEmpty.length >= 0.6
    if (colonPrefixed || pipePrefixed) {
      const firstPrefixed = nonEmpty.find((l) =>
        colonPrefixed ? /^\s*\d+:\s?/.test(l) : /^\s*\d+\|\s?/.test(l),
      )
      const firstMatch = firstPrefixed ? /^\s*(\d+)[:|]/.exec(firstPrefixed) : null
      if (firstMatch) startLine = Number.parseInt(firstMatch[1], 10)
      const re = colonPrefixed ? /^\s*\d+:\s?/ : /^\s*\d+\|\s?/
      text = lines.map((l) => l.replace(re, "")).join("\n")
    }
  }

  text = text.replace(/\n?\(End of file[^)]*\)\s*$/, "")
  return { filePath, text, startLine, totalLines, isBinaryPlaceholder: false, isPartial }
}

export function extractEditDiff(rec: ToolRecord): {
  readonly filePath: string
  readonly lines: readonly string[]
  readonly additions: number
  readonly deletions: number
} {
  let filePath = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
  const metaDiff = strVal(rec.metadata, "diff")
  const patchText = strVal(rec.input, "patchText", "patch", "diff")

  let lines: string[] = []
  if (metaDiff) {
    lines = metaDiff.replace(/\r\n/g, "\n").split("\n")
  } else if (patchText) {
    lines = patchText.replace(/\r\n/g, "\n").split("\n")
    if (!filePath) {
      const fm = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/m.exec(patchText)
      if (fm) filePath = fm[1].trim()
    }
  } else {
    const editList = rec.input.Edits ?? rec.input.edits
    const edits = Array.isArray(editList)
      ? (editList as Array<Record<string, unknown>>)
      : [
          {
            Target: rec.input.Target ?? rec.input.oldString ?? rec.input.old_string ?? "",
            Replacement: rec.input.Replacement ?? rec.input.newString ?? rec.input.new_string ?? "",
          },
        ]
    for (const [idx, ed] of edits.entries()) {
      const oldTxt = ed?.Target ?? ed?.oldString ?? ed?.old_string
      const newTxt = ed?.Replacement ?? ed?.newString ?? ed?.new_string
      if (!oldTxt && !newTxt) continue
      lines.push(`@@ edit ${idx + 1} @@`)
      if (typeof oldTxt === "string" && oldTxt) {
        for (const l of oldTxt.replace(/\r\n/g, "\n").split("\n")) lines.push(`-${l}`)
      }
      if (typeof newTxt === "string" && newTxt) {
        for (const l of newTxt.replace(/\r\n/g, "\n").split("\n")) lines.push(`+${l}`)
      }
    }
  }

  let additions = 0
  let deletions = 0
  for (const l of lines) {
    if (l.startsWith("+") && !l.startsWith("+++")) additions++
    else if (l.startsWith("-") && !l.startsWith("---")) deletions++
  }

  return { filePath, lines, additions, deletions }
}

function normalizedToolName(name: string): string {
  return name.toLowerCase().replace(/^(?:functions[.:]+|oc:)/, "")
}

export function classifyTool(rec: ToolRecord): ToolSummaryInfo {
  const n = normalizedToolName(rec.name)
  const duration = formatDuration(rec)

  if (
    n === "bash" ||
    n === "shell" ||
    n === "run_command" ||
    n === "acp_run_command" ||
    n === "execute_command" ||
    n === "exec_command" ||
    n === "bash_code_execution" ||
    n === "terminal"
  ) {
    const cmd = strVal(rec.input, "CommandLine", "command", "cmd")
    const summary = strVal(rec.input, "toolSummary", "description")
    const shell = extractShellOutput(rec)
    const firstCmd = cmd.split("\n")[0]?.slice(0, 80) ?? ""
    const isLive = rec.status === "running" || rec.status === "streaming"
    const failedExit = !isLive && shell.exitCode !== undefined && shell.exitCode !== 0

    return {
      category: "shell",
      verb: "Shell",
      title: summary || firstCmd || "Run command",
      cue: isLive ? "Running" : failedExit ? `exit ${shell.exitCode}` : undefined,
      cueTone: isLive ? "info" : failedExit ? "error" : "muted",
      exitCode: shell.exitCode,
      duration,
    }
  }

  if (n === "read" || n === "acp_read_file" || n === "read_file" || n === "view_file") {
    const fp = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const info = classifyFilePath(fp)
    const { base, dir } = shortenPath(fp)
    const start = numVal(rec.input, "StartLine", "offset")
    const end = numVal(rec.input, "EndLine")
    const limit = numVal(rec.input, "limit")
    const range =
      start !== undefined && end !== undefined
        ? `L${start}–${end}`
        : start !== undefined && limit !== undefined
          ? `L${start}–${start + limit - 1}`
          : undefined
    return {
      category: "read",
      verb: "Read",
      title: base || "file",
      detail: dir || undefined,
      file: fp || undefined,
      cue: range ?? (info.ext ? info.badge : undefined),
      cueTone: "muted",
      duration,
    }
  }

  if (
    n === "edit" ||
    n === "acp_edit_file" ||
    n === "edit_file" ||
    n === "patch" ||
    n === "apply_patch" ||
    n === "multi_edit" ||
    n === "multiedit"
  ) {
    const diff = extractEditDiff(rec)
    const { base, dir } = shortenPath(diff.filePath)
    return {
      category: "edit",
      verb: "Edit",
      title: base || "file",
      detail: dir || undefined,
      file: diff.filePath || undefined,
      additions: diff.additions,
      deletions: diff.deletions,
      duration,
    }
  }

  if (n === "write" || n === "acp_write_file" || n === "write_file") {
    const fp = strVal(rec.input, "Path", "filePath", "path", "file_path", "file")
    const info = classifyFilePath(fp)
    const { base, dir } = shortenPath(fp)
    const content = strVal(rec.input, "Content", "content")
    const lineCount = content ? content.split("\n").length : 0
    return {
      category: "write",
      verb: "Write",
      title: base || "file",
      detail: dir || undefined,
      file: fp || undefined,
      cue: lineCount ? `${lineCount}L` : info.ext ? info.badge : undefined,
      cueTone: "muted",
      duration,
    }
  }

  if (
    n === "grep" ||
    n === "glob" ||
    n === "find" ||
    n === "ls" ||
    n === "list_dir" ||
    n === "acp_grep" ||
    n === "acp_glob" ||
    n === "acp_find_by_name" ||
    n === "acp_list_dir"
  ) {
    const pat = strVal(rec.input, "pattern", "query", "Pattern", "Query", "path", "Path", "directory")
    const lines = rec.textOutput
      ? rec.textOutput.split("\n").filter((l) => l.trim().length > 0).length
      : 0
    return {
      category: "search",
      verb: n.includes("glob") || n.includes("find") || n.includes("list") ? "Find" : "Search",
      title: pat || n.replace(/^acp_/, ""),
      cue: lines ? `${lines}` : undefined,
      cueTone: "muted",
      duration,
    }
  }

  if (n === "todowrite" || n === "acp_update_steps" || n === "update_steps") {
    const list = Array.isArray(rec.input.steps)
      ? rec.input.steps
      : Array.isArray(rec.input.todos)
        ? rec.input.todos
        : []
    const done = list.filter((it) => {
      const s = String((it as Record<string, unknown>)?.status ?? "").toLowerCase()
      return s === "done" || s === "completed"
    }).length
    return {
      category: "steps",
      verb: "Steps",
      title: list.length ? `${done} of ${list.length} complete` : "Updated steps",
      duration,
    }
  }

  if (
    n === "web_search" ||
    n === "web_search_preview" ||
    n === "web_fetch" ||
    n.includes("websearch") ||
    n.includes("search_web") ||
    n.includes("webfetch")
  ) {
    const q = strVal(rec.input, "query", "url", "Query", "Url")
    return {
      category: "web",
      verb: n.includes("fetch") ? "Fetch" : "Search",
      title: q || n,
      duration,
    }
  }

  if (n === "execute" || n === "oc_execute" || n === "code_interpreter" || n === "code_execution") {
    const code = strVal(rec.input, "code", "script")
    return {
      category: "code",
      verb: "Run",
      title: code.split("\n")[0]?.slice(0, 72) || "script",
      duration,
    }
  }

  const prettyName = rec.name
    .replace(/^(acp_|oc_|mcp_)/, "")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
  const firstArg = Object.entries(rec.input).find(([, v]) => typeof v === "string" && v.trim())
  // Any other tool that works on a file names it the way the file tools do.
  const file = filePathFromInput(rec.input)
  const filePart = file ? shortenPath(file) : undefined
  return {
    category: "generic",
    verb: prettyName,
    title: filePart?.base ?? (firstArg ? String(firstArg[1]).slice(0, 72) : ""),
    detail: filePart?.dir || undefined,
    file,
    cue: rec.status === "error" ? "error" : undefined,
    cueTone: rec.status === "error" ? "error" : "muted",
    duration,
  }
}

// ── Shared inline controls & sub-views ────────────────────────────

const homePrefix = (path: string): string => path.replace(/^\/Users\/[^/]+/, "~")

/** A pane's file path, linked to the file viewer when there is one. */
function PanePath(props: { readonly path: string; readonly fallback: string }): JSX.Element {
  return (
    <Show when={props.path} fallback={<span class="octc-pane-path">{props.fallback}</span>}>
      {(path) => (
        <FileLink path={path()} class="octc-pane-path">
          {homePrefix(path())}
        </FileLink>
      )}
    </Show>
  )
}

function TextActionBtn(props: {
  readonly label: string
  readonly active?: boolean
  readonly onClick: (ev: MouseEvent) => void
}): JSX.Element {
  return (
    <button
      type="button"
      class="octc-action"
      data-active={props.active ? "true" : undefined}
      onClick={props.onClick}
    >
      {props.label}
    </button>
  )
}

function CopyAction(props: { readonly text: string }): JSX.Element {
  const [copied, setCopied] = createSignal(false)
  const onCopy = (ev: MouseEvent) => {
    ev.stopPropagation()
    void navigator.clipboard?.writeText(props.text).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }
  return <TextActionBtn label={copied() ? "Copied" : "Copy"} onClick={onCopy} />
}

function AnsiOutput(props: { readonly text: string; readonly live?: boolean }): JSX.Element {
  let preRef: HTMLPreElement | undefined
  const spans = createMemo(() => parseFullAnsi(props.text))

  createEffect(() => {
    const _len = props.text.length
    if (props.live && preRef && _len >= 0) {
      preRef.scrollTop = preRef.scrollHeight
    }
  })

  return (
    <pre
      ref={(el) => {
        preRef = el
      }}
      class="octc-term-out"
    >
      <For each={spans()}>
        {(s) => {
          const style: JSX.CSSProperties = {}
          if (s.fg) style.color = s.fg
          if (s.bg) style.background = s.bg
          if (s.bold) style["font-weight"] = "600"
          if (s.dim) style.opacity = "0.65"
          if (s.italic) style["font-style"] = "italic"
          if (s.underline || s.strike) {
            style["text-decoration"] = [s.underline ? "underline" : "", s.strike ? "line-through" : ""]
              .filter(Boolean)
              .join(" ")
          }
          const hasStyle = Object.keys(style).length > 0
          return hasStyle ? <span style={style}>{s.text}</span> : s.text
        }}
      </For>
      <Show when={props.live}>
        <span class="octc-cursor" aria-hidden="true">
          ▌
        </span>
      </Show>
    </pre>
  )
}

function SyntaxCodeView(props: {
  readonly code: string
  readonly language: string
  readonly startLine?: number
}): JSX.Element {
  const start = () => props.startLine ?? 1
  const lines = createMemo(() => {
    const all = props.code.replace(/\r\n/g, "\n").split("\n")
    return all.length > 500 ? all.slice(0, 500) : all
  })
  const truncated = () => props.code.replace(/\r\n/g, "\n").split("\n").length > 500

  return (
    <div class="octc-code-scroll">
      <table class="octc-code-table">
        <tbody>
          <For each={lines()}>
            {(line, idx) => {
              const toks = tokenizeCodeLine(line, props.language)
              return (
                <tr>
                  <td class="octc-ln">{start() + idx()}</td>
                  <td class="octc-code-line">
                    <For each={toks}>
                      {(tok) =>
                        tok.kind === "color" && tok.swatch ? (
                          <span class="octc-tok-color">
                            <span class="octc-swatch" style={{ background: tok.swatch }} />
                            {tok.text}
                          </span>
                        ) : tok.kind === "plain" ? (
                          tok.text
                        ) : (
                          <span class={`octc-tok-${tok.kind}`}>{tok.text}</span>
                        )
                      }
                    </For>
                  </td>
                </tr>
              )
            }}
          </For>
        </tbody>
      </table>
      <Show when={truncated()}>
        <div class="octc-trunc-note">Showing first 500 lines</div>
      </Show>
    </div>
  )
}

function InlineMdText(props: { readonly text: string }): JSX.Element {
  const parts = createMemo(() => {
    const src = props.text
    const out: JSX.Element[] = []
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*|\[([^[\]]+)\]\(([^)]+)\))/g
    let last = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(src)) !== null) {
      if (m.index > last) out.push(src.slice(last, m.index))
      const tok = m[0]
      if (tok.startsWith("**") && tok.endsWith("**")) {
        out.push(<strong>{tok.slice(2, -2)}</strong>)
      } else if (tok.startsWith("`") && tok.endsWith("`")) {
        out.push(<code class="octc-inline-code">{tok.slice(1, -1)}</code>)
      } else if (tok.startsWith("*") && tok.endsWith("*")) {
        out.push(<em>{tok.slice(1, -1)}</em>)
      } else if (m[2] && m[3] && isSafeUrl(m[3])) {
        out.push(
          <a
            class="octc-md-link"
            href={m[3]}
            target={isWebUrl(m[3]) ? "_blank" : undefined}
            rel="noopener noreferrer"
          >
            {m[2]}
          </a>,
        )
      } else {
        out.push(tok)
      }
      last = re.lastIndex
    }
    if (last < src.length) out.push(src.slice(last))
    return out
  })
  return <>{parts()}</>
}

export function MarkdownFilePreview(props: { readonly text: string }): JSX.Element {
  const preview = createMemo(() => {
    const source = props.text.slice(0, 64_000)
    const lines = source.replace(/\r\n/g, "\n").split("\n")
    return {
      lines: lines.slice(0, 500),
      truncated: source.length < props.text.length || lines.length > 500,
    }
  })
  const blocks = createMemo(() => {
    const { lines } = preview()
    const out: JSX.Element[] = []
    let i = 0
    while (i < lines.length) {
      const line = lines[i]
      if (!line.trim()) {
        i++
        continue
      }
      const fence = /^```(\w*)/.exec(line.trim())
      if (fence) {
        const lang = fence[1] || "text"
        const codeLines: string[] = []
        i++
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          codeLines.push(lines[i])
          i++
        }
        i++
        out.push(
          <div class="octc-md-code">
            <SyntaxCodeView code={codeLines.join("\n")} language={lang} />
          </div>,
        )
        continue
      }
      // Markdown pipe tables
      if (
        line.trim().startsWith("|") &&
        i + 1 < lines.length &&
        /^\|?[\s:-]+\|[\s|:-]+$/.test(lines[i + 1].trim())
      ) {
        const splitCells = (row: string) =>
          row
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((c) => c.trim())
        const headers = splitCells(line)
        i += 2
        const rows: string[][] = []
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(splitCells(lines[i]))
          i++
        }
        out.push(
          <div class="octc-md-table-wrap">
            <table class="octc-csv-table">
              <thead>
                <tr>
                  <For each={headers}>{(h) => <th><InlineMdText text={h} /></th>}</For>
                </tr>
              </thead>
              <tbody>
                <For each={rows}>
                  {(r) => (
                    <tr>
                      <For each={r}>{(cell) => <td><InlineMdText text={cell} /></td>}</For>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>,
        )
        continue
      }
      const h = /^(#{1,4})\s+(.*)$/.exec(line)
      if (h) {
        const lvl = h[1].length
        out.push(
          <div class={`octc-md-h octc-md-h${lvl}`}>
            <InlineMdText text={h[2]} />
          </div>,
        )
        i++
        continue
      }
      if (/^>\s?/.test(line)) {
        const q: string[] = []
        while (i < lines.length && /^>\s?/.test(lines[i])) {
          q.push(lines[i].replace(/^>\s?/, ""))
          i++
        }
        out.push(
          <blockquote class="octc-md-quote">
            <InlineMdText text={q.join(" ")} />
          </blockquote>,
        )
        continue
      }
      if (/^[-*]\s+/.test(line)) {
        const items: string[] = []
        while (i < lines.length && /^[-*]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^[-*]\s+/, ""))
          i++
        }
        out.push(
          <ul class="octc-md-list">
            <For each={items}>{(it) => <li><InlineMdText text={it} /></li>}</For>
          </ul>,
        )
        continue
      }
      // A line that looks like a block but didn't match one is literal text.
      const para = [line]
      i++
      while (
        i < lines.length &&
        lines[i].trim() &&
        !/^(#{1,4}\s+|[-*]\s+|>\s?|```|\|)/.test(lines[i].trim())
      ) {
        para.push(lines[i])
        i++
      }
      out.push(
        <p class="octc-md-p">
          <InlineMdText text={para.join(" ")} />
        </p>,
      )
    }
    return out
  })
  return (
    <div class="octc-md-preview">
      {blocks()}
      <Show when={preview().truncated}>
        <div class="octc-trunc-note">Preview limited to 500 lines or 64,000 characters</div>
      </Show>
    </div>
  )
}

function SvgFilePreview(props: { readonly svgText: string }): JSX.Element {
  let hostEl: HTMLDivElement | undefined
  const [valid, setValid] = createSignal(false)

  createEffect(() => {
    setValid(false)
    if (!hostEl) return
    try {
      const parsed = new DOMParser().parseFromString(props.svgText, "image/svg+xml")
      const el = parsed.documentElement
      if (el && el.tagName.toLowerCase() === "svg" && !parsed.querySelector("parsererror")) {
        for (const s of el.querySelectorAll("script")) s.remove()
        hostEl.replaceChildren(document.importNode(el, true))
        setValid(true)
      }
    } catch {
      setValid(false)
    }
  })

  return (
    <div class="octc-svg-stage">
      <div
        ref={(el) => {
          hostEl = el
        }}
        class="octc-svg-canvas"
      />
      <Show when={!valid()}>
        <div class="octc-empty">Could not render SVG preview</div>
      </Show>
    </div>
  )
}

function CsvFilePreview(props: { readonly text: string; readonly tsv?: boolean }): JSX.Element {
  const parsed = createMemo(() => parseDelimited(props.text, props.tsv ? "\t" : ","))
  return (
    <Show
      when={parsed().headers.length > 0}
      fallback={<SyntaxCodeView code={props.text} language="text" />}
    >
      <div class="octc-table-wrap">
        <table class="octc-csv-table">
          <thead>
            <tr>
              <For each={parsed().headers}>{(h) => <th>{h}</th>}</For>
            </tr>
          </thead>
          <tbody>
            <For each={parsed().rows}>
              {(row) => (
                <tr>
                  <For each={row}>{(cell) => <td>{cell}</td>}</For>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
    </Show>
  )
}

function PdfDataPreview(props: { readonly uri: string }): JSX.Element {
  const [blobUrl, setBlobUrl] = createSignal<string | undefined>(undefined)

  createEffect(() => {
    let owned: string | undefined
    const u = props.uri.trim()
    if (u.toLowerCase().startsWith("data:application/pdf")) {
      const comma = u.indexOf(",")
      if (comma > 0) {
        try {
          const bin = atob(u.slice(comma + 1).replace(/\s+/g, ""))
          const buf = new ArrayBuffer(bin.length)
          const bytes = new Uint8Array(buf)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          owned = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }))
          setBlobUrl(owned)
        } catch {
          setBlobUrl(undefined)
        }
      }
    } else if (isSafeUrl(u)) {
      setBlobUrl(u)
    }
    onCleanup(() => {
      if (owned) URL.revokeObjectURL(owned)
    })
  })

  return (
    <Show when={blobUrl()} fallback={<div class="octc-empty">PDF binary attached</div>}>
      {(src) => <iframe class="octc-pdf-preview" src={src()} title="PDF preview" />}
    </Show>
  )
}

interface RawControlProps {
  readonly showRaw: boolean
  readonly onToggleRaw: (ev: MouseEvent) => void
}

function FilePreviewRenderer(
  props: {
    readonly filePath: string
    readonly text: string
    readonly startLine: number
    readonly files: ToolRecord["files"]
    readonly isBinaryPlaceholder?: boolean
    readonly isPartial?: boolean
  } & RawControlProps,
): JSX.Element {
  const info = createMemo<FileTypeInfo>(() => classifyFilePath(props.filePath))
  const isMediaKind = () => {
    const k = info().previewKind
    return k === "image" || k === "pdf" || k === "video" || k === "audio"
  }
  const hasRichPreview = () =>
    info().previewKind === "markdown" ||
    info().previewKind === "csv" ||
    info().previewKind === "svg" ||
    info().previewKind === "html" ||
    info().previewKind === "json"

  const [mode, setMode] = createSignal<"preview" | "source">("preview")
  const [fetchedBlobUrl, setFetchedBlobUrl] = createSignal<string | undefined>(undefined)
  const [fetchedFullText, setFetchedFullText] = createSignal<string | undefined>(undefined)
  const [loadingFile, setLoadingFile] = createSignal(false)
  const [imgDims, setImgDims] = createSignal<string | undefined>(undefined)

  const inlineImage = createMemo(() =>
    props.files.find((f) => f.mime?.startsWith("image/") || f.uri.startsWith("data:image/")),
  )
  const inlinePdf = createMemo(() =>
    props.files.find((f) => f.mime === "application/pdf" || f.uri.startsWith("data:application/pdf")),
  )

  // Fetch real file bytes via OpenCode /api/fs/read for binary/media previews or partial rich-preview files
  createEffect(() => {
    const fp = props.filePath.trim()
    const kind = info().previewKind
    let cancelled = false
    let ownedBlob: string | undefined

    setFetchedBlobUrl(undefined)
    setFetchedFullText(undefined)
    setImgDims(undefined)

    if (!fp.startsWith("/")) return

    const needsMediaBlob =
      (kind === "image" && !inlineImage()) ||
      (kind === "pdf" && !inlinePdf()) ||
      kind === "video" ||
      kind === "audio"

    const needsFullText =
      !needsMediaBlob &&
      (props.isBinaryPlaceholder ||
        !props.text ||
        (hasRichPreview() && props.isPartial))

    if (needsMediaBlob) {
      setLoadingFile(true)
      void fetchLocalFileBlobUrl(fp).then((url) => {
        if (cancelled) {
          if (url) URL.revokeObjectURL(url)
          return
        }
        ownedBlob = url
        setFetchedBlobUrl(url)
        setLoadingFile(false)
      })
    } else if (needsFullText) {
      setLoadingFile(true)
      void fetchLocalFileText(fp).then((txt) => {
        if (cancelled) return
        if (txt !== undefined) setFetchedFullText(txt)
        setLoadingFile(false)
      })
    }

    onCleanup(() => {
      cancelled = true
      if (ownedBlob) URL.revokeObjectURL(ownedBlob)
    })
  })

  const effectiveText = () => fetchedFullText() ?? props.text
  const effectiveStartLine = () => (fetchedFullText() !== undefined ? 1 : props.startLine)

  const prettyJson = createMemo(() => {
    if (info().previewKind !== "json") return undefined
    try {
      const parsed = JSON.parse(effectiveText()) as unknown
      const summary = Array.isArray(parsed)
        ? `${parsed.length} items`
        : parsed && typeof parsed === "object"
          ? `${Object.keys(parsed).length} keys`
          : typeof parsed
      return { formatted: JSON.stringify(parsed, null, 2), summary }
    } catch {
      return undefined
    }
  })

  const imageSrc = () => inlineImage()?.uri ?? (info().previewKind === "image" ? fetchedBlobUrl() : undefined)
  const pdfSrc = () => inlinePdf()?.uri ?? (info().previewKind === "pdf" ? fetchedBlobUrl() : undefined)
  const videoSrc = () => (info().previewKind === "video" ? fetchedBlobUrl() : undefined)
  const audioSrc = () => (info().previewKind === "audio" ? fetchedBlobUrl() : undefined)

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <PanePath path={props.filePath} fallback="file" />
        <div class="octc-pane-actions">
          <Show when={imgDims()}>
            {(dims) => <span class="octc-pane-meta">{dims()}</span>}
          </Show>
          <Show when={prettyJson()?.summary}>
            {(sum) => <span class="octc-pane-meta">{sum()}</span>}
          </Show>
          <Show when={hasRichPreview()}>
            <TextActionBtn
              label="Preview"
              active={mode() === "preview"}
              onClick={() => setMode("preview")}
            />
            <TextActionBtn
              label="Source"
              active={mode() === "source"}
              onClick={() => setMode("source")}
            />
          </Show>
          <Show when={imageSrc() || pdfSrc()}>
            {(href) => (
              <a class="octc-action" href={href()} target="_blank" rel="noopener noreferrer">
                Open
              </a>
            )}
          </Show>
          <Show when={!isMediaKind() && effectiveText()}>
            <CopyAction text={effectiveText()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>

      <Show when={imageSrc()}>
        {(src) => (
          <div class="octc-img-stage">
            <img
              class="octc-img-preview"
              src={src()}
              alt={props.filePath}
              onLoad={(ev) => {
                const el = ev.currentTarget
                if (el.naturalWidth > 0) setImgDims(`${el.naturalWidth} × ${el.naturalHeight}`)
              }}
            />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && pdfSrc()}>
        {(src) => <PdfDataPreview uri={src()} />}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && videoSrc()}>
        {(src) => (
          <div class="octc-media-stage">
            <video class="octc-video-preview" controls src={src()} />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && !videoSrc() && audioSrc()}>
        {(src) => (
          <div class="octc-media-stage">
            <audio class="octc-audio-preview" controls src={src()} />
          </div>
        )}
      </Show>

      <Show when={!imageSrc() && !pdfSrc() && !videoSrc() && !audioSrc()}>
        <Show
          when={Boolean(props.filePath && getUniversalPreviewSpec(props.filePath) && mode() === "preview")}
          fallback={
            <Show
              when={!loadingFile()}
              fallback={<div class="octc-empty">Loading file preview…</div>}
            >
              <Show
                when={effectiveText().length > 0}
                fallback={<div class="octc-empty">Binary or unreadable file</div>}
              >
                {mode() === "preview" && info().previewKind === "markdown" ? (
                  <MarkdownFilePreview text={effectiveText()} />
                ) : mode() === "preview" && info().previewKind === "csv" ? (
                  <CsvFilePreview text={effectiveText()} tsv={info().ext === "tsv"} />
                ) : mode() === "preview" && info().previewKind === "svg" ? (
                  <SvgFilePreview svgText={effectiveText()} />
                ) : mode() === "preview" && info().previewKind === "html" ? (
                  <iframe class="octc-html-preview" sandbox="" srcdoc={effectiveText()} title={props.filePath} />
                ) : mode() === "preview" && info().previewKind === "json" && prettyJson() ? (
                  <SyntaxCodeView code={prettyJson()!.formatted} language="json" startLine={1} />
                ) : info().previewKind === "log" && hasAnsiCodes(effectiveText()) ? (
                  <AnsiOutput text={effectiveText()} />
                ) : (
                  <SyntaxCodeView
                    code={effectiveText()}
                    language={info().language}
                    startLine={effectiveStartLine()}
                  />
                )}
              </Show>
            </Show>
          }
        >
          <UniversalFilePreview path={props.filePath} compact />
        </Show>
      </Show>
    </div>
  )
}

/** Output of a shell event row ("Finished 1 shell"), read from OpenCode's shell output endpoint. */
export function ShellOutputPanel(props: { readonly shellId: string }): JSX.Element {
  const [text, setText] = createSignal("")
  const [state, setState] = createSignal<"loading" | "ready" | "unavailable">("loading")

  createEffect(() => {
    const id = props.shellId
    let cursor = 0
    let output = ""
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      const page = await fetchShellOutput(id, cursor)
      if (stopped) return
      if (page && page.cursor >= cursor) {
        output += page.output
        cursor = page.cursor
        setText(output)
        setState("ready")
      } else if (state() === "loading") {
        setState("unavailable")
      }
      // Keep following while open, in case the shell is still running.
      timer = window.setTimeout(() => void poll(), 1000)
    }
    void poll()
    onCleanup(() => {
      stopped = true
      window.clearTimeout(timer)
    })
  })

  return (
    <div class="octc-item octc-item-nested octc-event-output">
      <Show when={state() !== "loading"} fallback={<div class="octc-empty">Loading output…</div>}>
        <Show
          when={text()}
          fallback={<div class="octc-empty">{state() === "unavailable" ? "Output unavailable" : "No output"}</div>}
        >
          <AnsiOutput text={text()} />
        </Show>
      </Show>
    </div>
  )
}

function ShellToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const cmd = () => strVal(props.rec.input, "CommandLine", "command", "cmd")
  const shell = createMemo(() => extractShellOutput(props.rec))
  const shellId = () => strVal(props.rec.metadata, "shellID")
  const live = () => props.rec.status === "running"
  const [streamed, setStreamed] = createSignal("")

  // Tool events carry no output while a shell runs; OpenCode streams it from the shell output endpoint.
  createEffect(() => {
    const id = shellId()
    if (!id || !live()) return
    let cursor = 0
    let text = ""
    let stopped = false
    let timer: number | undefined
    const poll = async () => {
      const page = await fetchShellOutput(id, cursor)
      if (stopped) return
      if (page && page.cursor >= cursor) {
        text += page.output
        cursor = page.cursor
        setStreamed(text)
      }
      timer = window.setTimeout(() => void poll(), 500)
    }
    void poll()
    onCleanup(() => {
      stopped = true
      window.clearTimeout(timer)
    })
  })

  const output = () => (live() && streamed() ? streamed() : shell().text)

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar octc-shell-bar">
        <span class="octc-shell-prompt">$</span>
        <code class="octc-shell-cmd">{cmd() || props.rec.rawInput || "…"}</code>
        <div class="octc-pane-actions">
          <Show when={cmd()}>
            <CopyAction text={cmd()} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show
        when={output().length > 0 || shell().streaming}
        fallback={<div class="octc-empty">No output</div>}
      >
        <AnsiOutput text={output()} live={shell().streaming} />
      </Show>
    </div>
  )
}

function EditDiffView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const diff = createMemo(() => extractEditDiff(props.rec))
  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <PanePath path={diff().filePath} fallback="patch" />
        <div class="octc-pane-actions">
          <Show when={diff().additions > 0}>
            <span class="octc-delta-add">{`+${diff().additions}`}</span>
          </Show>
          <Show when={diff().deletions > 0}>
            <span class="octc-delta-del">{`−${diff().deletions}`}</span>
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show
        when={diff().lines.length > 0}
        fallback={<div class="octc-empty">{props.rec.textOutput || "Patch applied"}</div>}
      >
        <pre class="octc-diff-pre">
          <For each={diff().lines.slice(0, 400)}>
            {(line, idx) => {
              const cls =
                line.startsWith("+") && !line.startsWith("+++")
                  ? "octc-diff-line octc-diff-add"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "octc-diff-line octc-diff-del"
                    : line.startsWith("@@") || line.startsWith("***")
                      ? "octc-diff-line octc-diff-hunk"
                      : "octc-diff-line octc-diff-ctx"
              // Patch file headers name each file the patch touches; link the path in place.
              const header = /^(\*\*\* (?:Update|Add|Delete) File:\s*|\*\*\* Move to:\s*)(.+)$/.exec(line)
              return (
                <span class={cls}>
                  <span class="octc-diff-ln">{idx() + 1}</span>
                  <Show when={header} fallback={line}>
                    {(h) => (
                      <>
                        {h()[1]}
                        <FileLink path={h()[2].trim()}>{h()[2]}</FileLink>
                      </>
                    )}
                  </Show>
                </span>
              )
            }}
          </For>
        </pre>
      </Show>
    </div>
  )
}

function SearchResultsView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  // Directory listings print names relative to a folder (and folders themselves), so only search
  // and find results link their lines.
  const listsFiles = () => !/(?:^|_)(?:ls|list_dir|list)$/.test(normalizedToolName(props.rec.name))
  const lines = createMemo(() =>
    props.rec.textOutput
      .replace(/\r\n/g, "\n")
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .slice(0, 200),
  )
  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{`${lines().length} results`}</span>
        <div class="octc-pane-actions">
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={lines().length > 0} fallback={<div class="octc-empty">No matches</div>}>
        <ul class="octc-search-list">
          <For each={lines()}>
            {(line) => {
              const m = /^([^:\s]+):(\d+):(.*)$/.exec(line)
              if (m) {
                const { base, dir } = shortenPath(m[1])
                return (
                  <li class="octc-search-row">
                    <FileLink path={m[1]} class="octc-search-file">
                      {dir ? `${dir}/` : ""}
                      <strong>{base}</strong>:{m[2]}
                    </FileLink>
                    <code class="octc-search-snip">{m[3].trim()}</code>
                  </li>
                )
              }
              // Glob results list one path per line; grep groups matches under a "path:" line.
              const path = line.trim().replace(/:$/, "")
              return (
                <li class="octc-search-row">
                  <Show
                    when={listsFiles() && looksLikeFilePath(path)}
                    fallback={<span class="octc-search-file">{homePrefix(line)}</span>}
                  >
                    <FileLink path={path} class="octc-search-file">
                      {homePrefix(line)}
                    </FileLink>
                  </Show>
                </li>
              )
            }}
          </For>
        </ul>
      </Show>
    </div>
  )
}

function StepsToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const items = createMemo(() => {
    const raw = Array.isArray(props.rec.input.steps)
      ? props.rec.input.steps
      : Array.isArray(props.rec.input.todos)
        ? props.rec.input.todos
        : []
    return raw.map((it) => {
      const o = (it ?? {}) as Record<string, unknown>
      const st = String(o.status ?? "pending").toLowerCase()
      return {
        title: String(o.title ?? o.content ?? o.label ?? ""),
        status: st === "completed" ? "done" : st === "in_progress" ? "active" : st,
      }
    })
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">Checklist</span>
        <div class="octc-pane-actions">
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <ul class="octc-steps-list">
        <For each={items()}>
          {(item) => (
            <li class="octc-step-row" data-status={item.status}>
              <span class="octc-step-mark">
                {item.status === "done"
                  ? "✓"
                  : item.status === "active"
                    ? "●"
                    : item.status === "error" || item.status === "failed"
                      ? "✕"
                      : "○"}
              </span>
              <span>{item.title}</span>
            </li>
          )}
        </For>
      </ul>
    </div>
  )
}

function GenericToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const entries = createMemo(() => Object.entries(props.rec.input))
  const formattedOut = createMemo(() => {
    const t = props.rec.textOutput.trim()
    if (!t) return { kind: "empty" as const, text: "" }
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        return { kind: "json" as const, text: JSON.stringify(JSON.parse(t), null, 2) }
      } catch {
        // Fall through
      }
    }
    if (hasAnsiCodes(t)) return { kind: "ansi" as const, text: props.rec.textOutput }
    return { kind: "text" as const, text: props.rec.textOutput }
  })

  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{props.rec.name}</span>
        <div class="octc-pane-actions">
          <Show when={props.rec.textOutput}>
            <CopyAction text={props.rec.textOutput} />
          </Show>
          <TextActionBtn
            label={props.showRaw ? "Pretty" : "Raw"}
            active={props.showRaw}
            onClick={props.onToggleRaw}
          />
        </div>
      </div>
      <Show when={entries().length > 0}>
        <div class="octc-kv-list">
          <For each={entries()}>
            {([k, v]) => (
              <div class="octc-kv-row">
                <span class="octc-kv-k">{k}</span>
                <span class="octc-kv-v">
                  {typeof v === "string" ? v.slice(0, 300) : JSON.stringify(v).slice(0, 300)}
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>
      <Show when={formattedOut().kind === "json"}>
        <SyntaxCodeView code={formattedOut().text} language="json" />
      </Show>
      <Show when={formattedOut().kind === "ansi"}>
        <AnsiOutput text={formattedOut().text} />
      </Show>
      <Show when={formattedOut().kind === "text"}>
        <pre class="octc-plain-out">{formattedOut().text.slice(0, 8000)}</pre>
      </Show>
    </div>
  )
}

export function RawToolView(props: { readonly rec: ToolRecord } & RawControlProps): JSX.Element {
  const jsonText = createMemo(() =>
    JSON.stringify(
      {
        id: props.rec.id,
        name: props.rec.name,
        status: props.rec.status,
        input: props.rec.input,
        metadata: props.rec.metadata,
        error: props.rec.errorMessage,
        output: props.rec.textOutput.slice(0, 12000),
      },
      null,
      2,
    ),
  )
  return (
    <div class="octc-pane">
      <div class="octc-pane-bar">
        <span class="octc-pane-meta">{`${props.rec.name} · raw`}</span>
        <div class="octc-pane-actions">
          <CopyAction text={jsonText()} />
          <TextActionBtn label="Pretty" active onClick={props.onToggleRaw} />
        </div>
      </div>
      <SyntaxCodeView code={jsonText()} language="json" />
    </div>
  )
}

export function ToolBodyView(
  props: { readonly rec: ToolRecord; readonly category: ToolCategory } & RawControlProps,
): JSX.Element {
  return (
    <>
      <Show when={props.rec.errorMessage}>
        {(err) => <div class="octc-error-bar">{err()}</div>}
      </Show>
      {props.showRaw ? (
        <RawToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "shell" ? (
        <ShellToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "read" ? (
        (() => {
          const r = extractReadContent(props.rec)
          return (
            <FilePreviewRenderer
              filePath={r.filePath}
              text={r.text}
              startLine={r.startLine}
              files={props.rec.files}
              isBinaryPlaceholder={r.isBinaryPlaceholder}
              isPartial={r.isPartial}
              showRaw={props.showRaw}
              onToggleRaw={props.onToggleRaw}
            />
          )
        })()
      ) : props.category === "write" ? (
        <FilePreviewRenderer
          filePath={strVal(props.rec.input, "Path", "filePath", "path", "file_path", "file")}
          text={strVal(props.rec.input, "Content", "content") || props.rec.textOutput}
          startLine={1}
          files={props.rec.files}
          showRaw={props.showRaw}
          onToggleRaw={props.onToggleRaw}
        />
      ) : props.category === "edit" ? (
        <EditDiffView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "search" ? (
        <SearchResultsView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "steps" ? (
        <StepsToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      ) : props.category === "web" ? (
        <div class="octc-pane">
          <div class="octc-pane-bar">
            <Show
              when={strVal(props.rec.input, "url", "Url")}
              fallback={<span class="octc-pane-meta">{strVal(props.rec.input, "query", "Query") || "Web"}</span>}
            >
              {(u) => (
                <a
                  class="octc-md-link octc-pane-path"
                  href={isSafeUrl(u()) ? u() : undefined}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {u()}
                </a>
              )}
            </Show>
            <div class="octc-pane-actions">
              <TextActionBtn
                label={props.showRaw ? "Pretty" : "Raw"}
                active={props.showRaw}
                onClick={props.onToggleRaw}
              />
            </div>
          </div>
          <Show
            when={props.rec.textOutput}
            fallback={
              <div class="octc-empty">
                {props.rec.metadata.fromExecute
                  ? "This request ran inside a Code Mode script. OpenCode keeps only the script's result, not each response."
                  : props.rec.status === "completed" || props.rec.status === "error"
                    ? "No output"
                    : "Loading…"}
              </div>
            }
          >
            {props.rec.executed && /^\s*(?:\{|\[)/.test(props.rec.textOutput) ? (
              <SyntaxCodeView code={props.rec.textOutput} language="json" />
            ) : (
              <MarkdownFilePreview text={props.rec.textOutput.slice(0, 12000)} />
            )}
          </Show>
        </div>
      ) : props.category === "code" ? (
        <div class="octc-pane">
          <div class="octc-pane-bar">
            <span class="octc-pane-meta">Execute</span>
            <div class="octc-pane-actions">
              <TextActionBtn
                label={props.showRaw ? "Pretty" : "Raw"}
                active={props.showRaw}
                onClick={props.onToggleRaw}
              />
            </div>
          </div>
          <Show when={strVal(props.rec.input, "code", "script")}>
            {(code) => (
              <SyntaxCodeView
                code={code()}
                language={["code_interpreter", "code_execution"].includes(normalizedToolName(props.rec.name)) ? "python" : "js"}
              />
            )}
          </Show>
          <Show when={props.rec.textOutput}>
            <AnsiOutput text={props.rec.textOutput} live={props.rec.status === "running"} />
          </Show>
        </div>
      ) : (
        <GenericToolView rec={props.rec} showRaw={props.showRaw} onToggleRaw={props.onToggleRaw} />
      )}
      <Show when={props.category !== "read" && props.category !== "write" && props.rec.files.length}>
        <ul class="octc-search-list">
          <For each={props.rec.files}>
            {(file) => {
              const label = file.name || file.mime || "Attachment"
              const href = isSafeUrl(file.uri) ? file.uri : undefined
              return (
                <li class="octc-search-row">
                  <Show when={href} fallback={<span>{label}</span>}>
                    {(url) => (
                      <a
                        class="octc-md-link"
                        href={url()}
                        download={/^(?:data|blob):/i.test(url()) ? file.name || "attachment" : undefined}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {label}
                      </a>
                    )}
                  </Show>
                </li>
              )
            }}
          </For>
        </ul>
      </Show>
    </>
  )
}
