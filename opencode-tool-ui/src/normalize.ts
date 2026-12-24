// Provider-agnostic stream normalizer for providerExecuted (hosted/ACP/agent) tools.
// Rewrites non-native tool names (e.g. `acp_edit_file`, `acp_run_command`, `acp_read_file`),
// input schemas, and tool-result envelopes into OpenCode v2.6.7's native tool contracts so
// OpenCode's built-in Rust/WASM timeline renders rich in-place Read/Edit/Patch/Write/Shell/
// Grep/Glob/WebSearch/WebFetch/Todo/Subagent/Skill/Question/Execute cards live during the turn.

export type NormalizedToolKind =
  | "read"
  | "edit"
  | "patch"
  | "write"
  | "shell"
  | "grep"
  | "glob"
  | "websearch"
  | "webfetch"
  | "todowrite"
  | "subagent"
  | "question"
  | "skill"
  | "execute"
  | "mcp"
  | "other"

export interface NormalizedToolCall {
  readonly toolName: string
  readonly kind: NormalizedToolKind
  readonly input: Record<string, unknown>
}

export interface ActiveCallInfo {
  readonly originalName: string
  readonly normalizedName: string
  readonly kind: NormalizedToolKind
  readonly input: Record<string, unknown>
}

export interface TaggedToolResult {
  readonly type: "text" | "error"
  readonly value: string
}

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function strVal(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

function rawStrVal(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string") return v
  }
  return undefined
}

function numVal(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

function boolVal(obj: Record<string, unknown>, ...keys: string[]): boolean | undefined {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "boolean") return v
  }
  return undefined
}

export function stripPrefixes(name: string): string {
  return name.trim().toLowerCase().replace(/^(?:functions[.:]+|oc:)/, "")
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== "string") return {}
  const trimmed = raw.trim()
  if (!trimmed) return {}
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return asObj(parsed)
  } catch {
    return {}
  }
}

function buildPatchText(filePath: string, edits: ReadonlyArray<{ oldText: string; newText: string }>): string {
  const lines: string[] = ["*** Begin Patch", `*** Update File: ${filePath || "file"}`]
  for (const ed of edits) {
    lines.push("@@")
    if (ed.oldText) {
      for (const l of ed.oldText.replace(/\r\n/g, "\n").split("\n")) lines.push(`-${l}`)
    }
    if (ed.newText) {
      for (const l of ed.newText.replace(/\r\n/g, "\n").split("\n")) lines.push(`+${l}`)
    }
  }
  lines.push("*** End Patch")
  return lines.join("\n")
}

function extractEditsList(input: Record<string, unknown>): Array<{ oldText: string; newText: string }> {
  const rawList = input.Edits ?? input.edits ?? input.ReplacementChunks ?? input.replacement_chunks
  if (Array.isArray(rawList)) {
    const out: Array<{ oldText: string; newText: string }> = []
    for (const item of rawList) {
      const obj = asObj(item)
      const oldText = rawStrVal(obj, "Target", "oldString", "old_string", "TargetContent", "target_content") ?? ""
      const newText =
        rawStrVal(obj, "Replacement", "newString", "new_string", "ReplacementContent", "replacement_content") ?? ""
      if (oldText || newText) out.push({ oldText, newText })
    }
    if (out.length > 0) return out
  }
  const singleOld =
    rawStrVal(input, "Target", "oldString", "old_string", "TargetContent", "target_content", "old_str") ?? ""
  const singleNew =
    rawStrVal(input, "Replacement", "newString", "new_string", "ReplacementContent", "replacement_content", "new_str") ??
    ""
  if (singleOld || singleNew) return [{ oldText: singleOld, newText: singleNew }]
  return []
}

function normalizeTodoStatus(raw: unknown): "pending" | "in_progress" | "completed" | "cancelled" {
  const s = String(raw ?? "").trim().toLowerCase()
  if (s === "done" || s === "completed" || s === "complete") return "completed"
  if (s === "in_progress" || s === "in-progress" || s === "active" || s === "running") return "in_progress"
  if (s === "cancelled" || s === "canceled" || s === "skipped" || s === "failed") return "cancelled"
  return "pending"
}

export function normalizeToolCall(originalName: string, rawInput: Record<string, unknown>): NormalizedToolCall {
  const n = stripPrefixes(originalName)

  // 1. Read & directory listing (OpenCode v2.6.7 `read` handles both files and directories)
  if (
    n === "read" ||
    n === "read_file" ||
    n === "view_file" ||
    n === "view_file_outline" ||
    n === "view_code_item" ||
    n === "view_image" ||
    n === "list_dir" ||
    n === "ls" ||
    n === "list" ||
    n === "acp_read_file" ||
    n === "acp_view_file" ||
    n === "acp_view_file_outline" ||
    n === "acp_view_code_item" ||
    n === "acp_view_image" ||
    n === "acp_list_dir" ||
    n === "acp_ls"
  ) {
    const filePath = strVal(
      rawInput,
      "Path",
      "filePath",
      "path",
      "file_path",
      "AbsolutePath",
      "absolute_path",
      "DirectoryPath",
      "directory_path",
      "directory",
      "file",
    )
    const offset = numVal(rawInput, "StartLine", "offset", "start_line")
    const endLine = numVal(rawInput, "EndLine", "end_line")
    const explicitLimit = numVal(rawInput, "limit", "Limit")
    const limit =
      explicitLimit !== undefined
        ? explicitLimit
        : offset !== undefined && endLine !== undefined && endLine >= offset
          ? endLine - offset + 1
          : undefined
    const out: Record<string, unknown> = {}
    if (filePath) {
      out.path = filePath
      out.filePath = filePath
    }
    if (offset !== undefined) out.offset = offset
    if (limit !== undefined) out.limit = limit
    return { toolName: "read", kind: "read", input: out }
  }

  // 2. Patch (apply_patch / patch)
  if (n === "patch" || n === "apply_patch" || n === "acp_patch" || n === "acp_apply_patch") {
    const patchText = rawStrVal(rawInput, "patchText", "patch", "diff") ?? ""
    const filePath = strVal(rawInput, "Path", "filePath", "path", "file_path", "TargetFile", "target_file")
    const out: Record<string, unknown> = { patchText }
    if (filePath) {
      out.path = filePath
      out.filePath = filePath
    }
    return { toolName: "patch", kind: "patch", input: out }
  }

  // 3. Edit / Multi-edit (1 edit -> native `edit`; 2+ edits -> native `patch`)
  if (
    n === "edit" ||
    n === "edit_file" ||
    n === "replace_file_content" ||
    n === "multi_replace_file_content" ||
    n === "multiedit" ||
    n === "multi_edit" ||
    n === "notebookedit" ||
    n === "notebook_edit" ||
    n === "text_editor_code_execution" ||
    n === "acp_edit" ||
    n === "acp_edit_file" ||
    n === "acp_replace_file_content" ||
    n === "acp_multi_replace_file_content" ||
    n === "acp_multiedit"
  ) {
    const filePath = strVal(
      rawInput,
      "Path",
      "filePath",
      "path",
      "file_path",
      "TargetFile",
      "target_file",
      "notebook_path",
      "file",
    )
    const edits = extractEditsList(rawInput)
    if (edits.length > 1) {
      const out: Record<string, unknown> = {
        patchText: buildPatchText(filePath, edits),
      }
      if (filePath) {
        out.path = filePath
        out.filePath = filePath
      }
      return { toolName: "patch", kind: "patch", input: out }
    }
    const first = edits[0]
    const replaceAll = boolVal(rawInput, "replaceAll", "replace_all", "AllowMultiple")
    const out: Record<string, unknown> = {}
    if (filePath) {
      out.path = filePath
      out.filePath = filePath
    }
    if (first) {
      out.oldString = first.oldText
      out.newString = first.newText
    }
    if (replaceAll !== undefined) out.replaceAll = replaceAll
    return { toolName: "edit", kind: "edit", input: out }
  }

  // 4. Write
  if (
    n === "write" ||
    n === "write_file" ||
    n === "write_to_file" ||
    n === "create_file" ||
    n === "acp_write" ||
    n === "acp_write_file" ||
    n === "acp_write_to_file" ||
    n === "acp_create_file"
  ) {
    const filePath = strVal(
      rawInput,
      "Path",
      "filePath",
      "path",
      "file_path",
      "TargetFile",
      "target_file",
      "file",
    )
    const content = rawStrVal(rawInput, "Content", "content", "CodeContent", "code_content") ?? ""
    const out: Record<string, unknown> = { content }
    if (filePath) {
      out.path = filePath
      out.filePath = filePath
    }
    return { toolName: "write", kind: "write", input: out }
  }

  // 5. Shell / Bash / Run command
  if (
    n === "shell" ||
    n === "bash" ||
    n === "run_command" ||
    n === "execute_command" ||
    n === "exec_command" ||
    n === "bash_code_execution" ||
    n === "terminal" ||
    n === "acp_shell" ||
    n === "acp_bash" ||
    n === "acp_run_command" ||
    n === "acp_execute_command" ||
    n === "acp_exec_command" ||
    n === "acp_terminal"
  ) {
    const command = rawStrVal(rawInput, "CommandLine", "command", "cmd", "script") ?? ""
    const workdir = strVal(rawInput, "workdir", "Cwd", "cwd", "working_directory")
    const description = strVal(rawInput, "description", "toolSummary", "Description")
    const background = boolVal(rawInput, "background", "IsDaemon")
    const timeout = numVal(rawInput, "timeout", "WaitMsBeforeAsync")
    const out: Record<string, unknown> = { command }
    if (workdir) out.workdir = workdir
    if (description) out.description = description
    if (background !== undefined) out.background = background
    if (timeout !== undefined) out.timeout = timeout
    return { toolName: "shell", kind: "shell", input: out }
  }

  // 6. Grep
  if (n === "grep" || n === "grep_search" || n === "acp_grep" || n === "acp_grep_search") {
    const pattern = strVal(rawInput, "pattern", "Pattern", "Query", "query")
    const searchPath = strVal(rawInput, "path", "Path", "SearchPath", "search_path", "directory", "Directory")
    const rawIncludes = rawInput.include ?? rawInput.Includes ?? rawInput.includes
    const include =
      typeof rawIncludes === "string"
        ? rawIncludes.trim()
        : Array.isArray(rawIncludes)
          ? rawIncludes.filter((x): x is string => typeof x === "string" && x.trim().length > 0).join(",")
          : ""
    const literal = boolVal(rawInput, "literal", "FixedStrings", "fixed_strings")
    const out: Record<string, unknown> = { pattern }
    if (searchPath) out.path = searchPath
    if (include) out.include = include
    if (literal !== undefined) out.literal = literal
    return { toolName: "grep", kind: "grep", input: out }
  }

  // 7. Glob / Find files
  if (
    n === "glob" ||
    n === "find_by_name" ||
    n === "file_search" ||
    n === "file_search_call" ||
    n === "acp_glob" ||
    n === "acp_find_by_name" ||
    n === "acp_file_search"
  ) {
    let pattern = strVal(rawInput, "pattern", "Pattern", "Query", "query")
    if (!pattern && Array.isArray(rawInput.Extensions)) {
      const exts = rawInput.Extensions.filter((e): e is string => typeof e === "string" && e.trim().length > 0).map(
        (e) => e.replace(/^\./, ""),
      )
      if (exts.length === 1) pattern = `**/*.${exts[0]}`
      else if (exts.length > 1) pattern = `**/*.{${exts.join(",")}}`
    }
    if (!pattern) pattern = "*"
    const searchPath = strVal(
      rawInput,
      "path",
      "Path",
      "SearchDirectory",
      "search_directory",
      "directory",
      "Directory",
    )
    const out: Record<string, unknown> = { pattern }
    if (searchPath) out.path = searchPath
    return { toolName: "glob", kind: "glob", input: out }
  }

  // 8. Web search
  if (
    n === "websearch" ||
    n === "web_search" ||
    n === "web_search_call" ||
    n === "web_search_preview" ||
    n === "search_web" ||
    n === "acp_websearch" ||
    n === "acp_web_search" ||
    n === "acp_search_web"
  ) {
    const query = strVal(rawInput, "query", "Query", "q")
    const domain = strVal(rawInput, "domain", "Domain", "site")
    const fullQuery = domain && query && !query.includes(`site:${domain}`) ? `${query} site:${domain}` : query || domain
    const out: Record<string, unknown> = { query: fullQuery }
    if (domain) out.domain = domain
    return { toolName: "websearch", kind: "websearch", input: out }
  }

  // 9. Web fetch
  if (
    n === "webfetch" ||
    n === "web_fetch" ||
    n === "fetch_url" ||
    n === "read_url_content" ||
    n === "open_url" ||
    n === "acp_webfetch" ||
    n === "acp_web_fetch" ||
    n === "acp_fetch_url" ||
    n === "acp_read_url_content" ||
    n === "acp_open_url"
  ) {
    const url = strVal(rawInput, "url", "Url", "URL", "uri", "href")
    const format = strVal(rawInput, "format")
    const out: Record<string, unknown> = { url }
    if (format) out.format = format
    return { toolName: "webfetch", kind: "webfetch", input: out }
  }

  // 10. Todo / Steps
  if (
    n === "todowrite" ||
    n === "todo_write" ||
    n === "update_steps" ||
    n === "update_plan" ||
    n === "acp_todowrite" ||
    n === "acp_update_steps" ||
    n === "acp_update_plan"
  ) {
    const rawList = Array.isArray(rawInput.todos)
      ? rawInput.todos
      : Array.isArray(rawInput.steps)
        ? rawInput.steps
        : Array.isArray(rawInput.plan)
          ? rawInput.plan
          : []
    const todos = rawList
      .map((item) => {
        const obj = asObj(item)
        const content = strVal(obj, "content", "title", "label", "step", "text")
        if (!content) return null
        return { content, status: normalizeTodoStatus(obj.status) }
      })
      .filter((x): x is { content: string; status: "pending" | "in_progress" | "completed" | "cancelled" } => x !== null)
    return { toolName: "todowrite", kind: "todowrite", input: { todos } }
  }

  // 11. Subagent
  if (
    n === "subagent" ||
    n === "task" ||
    n === "agent" ||
    n === "invoke_subagent" ||
    n === "acp_subagent" ||
    n === "acp_invoke_subagent" ||
    n === "acp_task"
  ) {
    const agent = strVal(rawInput, "agent", "TypeName", "subagent_type", "type") || "general"
    const description = strVal(rawInput, "description", "Role", "role", "title") || agent
    const prompt = rawStrVal(rawInput, "prompt", "Prompt")
    const out: Record<string, unknown> = { agent, description }
    if (prompt) out.prompt = prompt
    return { toolName: "subagent", kind: "subagent", input: out }
  }

  // 12. Question
  if (n === "question" || n === "ask_question" || n === "askuserquestion" || n === "acp_question" || n === "acp_ask_question") {
    return { toolName: "question", kind: "question", input: rawInput }
  }

  // 13. Skill
  if (n === "skill" || n === "acp_skill" || n === "load_skill" || n === "acp_load_skill") {
    const id = strVal(rawInput, "id", "name", "skill")
    return { toolName: "skill", kind: "skill", input: id ? { id } : rawInput }
  }

  // 14. Execute / Code execution / Workflow
  if (
    n === "execute" ||
    n === "code_interpreter" ||
    n === "code_interpreter_call" ||
    n === "code_execution" ||
    n === "run_workflow" ||
    n === "acp_execute" ||
    n === "acp_run_workflow"
  ) {
    const code = rawStrVal(rawInput, "code", "script", "Script") ?? ""
    const description = strVal(rawInput, "description", "Description")
    const out: Record<string, unknown> = { code }
    if (description) out.description = description
    return { toolName: "execute", kind: "execute", input: out }
  }

  // 15. MCP relay call (`acp_call_mcp_tool` / `call_mcp_tool` -> `server.tool`)
  if (n === "acp_call_mcp_tool" || n === "call_mcp_tool") {
    const server = strVal(rawInput, "ServerName", "server", "serverName")
    const tool = strVal(rawInput, "ToolName", "tool", "toolName")
    const args = asObj(rawInput.Arguments ?? rawInput.arguments ?? rawInput.args)
    if (server && tool) {
      return { toolName: `${server}.${tool}`, kind: "mcp", input: args }
    }
    if (tool) {
      return { toolName: tool, kind: "mcp", input: args }
    }
  }

  // 16. Fallback: strip `acp_` prefix while preserving the rest of the name
  const cleanedName = originalName.replace(/^(?:functions[.:]+|oc:)/i, "").replace(/^acp_/i, "") || originalName
  return { toolName: cleanedName, kind: "other", input: rawInput }
}

function unwrapJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === "string") return parsed
    } catch {
      // Keep original
    }
  }
  return raw
}

function normalizeCarriageReturns(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line
      const segs = line.split("\r")
      for (let i = segs.length - 1; i >= 0; i--) {
        if (segs[i].length > 0) return segs[i]
      }
      return ""
    })
    .join("\n")
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "")
}

function isStatusOnlyEnvelope(obj: Record<string, unknown>): { status?: string; title?: string } | undefined {
  const keys = Object.keys(obj)
  if (keys.length === 0) return { status: "completed" }
  const allowed = new Set(["status", "title", "kind", "toolCallId", "id"])
  if (!keys.every((k) => allowed.has(k))) return undefined
  return {
    status: typeof obj.status === "string" ? obj.status : undefined,
    title: typeof obj.title === "string" ? obj.title : undefined,
  }
}

function extractRawResultText(raw: unknown): {
  readonly text: string
  readonly parsedObj?: Record<string, unknown>
  readonly parsedArr?: unknown[]
  readonly exitCode?: number
} {
  if (raw === null || raw === undefined) return { text: "" }

  if (typeof raw === "string") {
    const unwrapped = unwrapJsonString(raw)
    const trimmed = unwrapped.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return extractRawResultText(parsed)
        }
      } catch {
        // Plain text
      }
    } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          return { text: unwrapped, parsedArr: parsed }
        }
      } catch {
        // Plain text
      }
    }
    return { text: unwrapped }
  }

  if (Array.isArray(raw)) {
    const texts: string[] = []
    for (const item of raw) {
      if (typeof item === "string") texts.push(item)
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>
        if (typeof o.text === "string") texts.push(o.text)
        else if (o.content && typeof (o.content as Record<string, unknown>).text === "string") {
          texts.push(String((o.content as Record<string, unknown>).text))
        }
      }
    }
    return {
      text: texts.length > 0 ? texts.join("\n") : JSON.stringify(raw, null, 2),
      parsedArr: raw,
    }
  }

  if (typeof raw === "object") {
    const obj = raw as Record<string, unknown>
    // Already an AI.ToolResult envelope `{ type: "text"|"error"|"json", value: ... }`
    if ((obj.type === "text" || obj.type === "error" || obj.type === "json") && "value" in obj) {
      return extractRawResultText(obj.value)
    }
    const exitCode = numVal(obj, "exit_code", "exitCode", "exit")
    if (typeof obj.output === "string") {
      return { text: obj.output, parsedObj: obj, exitCode }
    }
    if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
      const joined = [obj.stdout, obj.stderr]
        .filter((s): s is string => typeof s === "string" && s.length > 0)
        .join("\n")
      return { text: joined, parsedObj: obj, exitCode }
    }
    const contentText = rawStrVal(obj, "content", "markdown", "text", "body", "message")
    if (contentText !== undefined) {
      return { text: contentText, parsedObj: obj, exitCode }
    }
    return { text: JSON.stringify(obj, null, 2), parsedObj: obj, exitCode }
  }

  return { text: String(raw) }
}

function formatWebSearchResults(parsed: unknown): string | undefined {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? ((parsed as Record<string, unknown>).results ??
        (parsed as Record<string, unknown>).sources ??
        (parsed as Record<string, unknown>).citations ??
        (parsed as Record<string, unknown>).items)
      : undefined
  if (!Array.isArray(list) || list.length === 0) return undefined
  const blocks: string[] = []
  for (const item of list) {
    const obj = asObj(item)
    const url = strVal(obj, "url", "uri", "href", "link")
    if (!url) continue
    const title = strVal(obj, "title", "name", "page_title") || url
    const snippet = strVal(obj, "snippet", "description", "summary", "excerpt", "content", "text")
    const published = strVal(obj, "published", "publishedDate", "published_date", "date", "page_age")
    const lines = [`## [${title}](${url})`]
    if (published) lines.push(`Published: ${published}`)
    if (snippet) lines.push(snippet)
    blocks.push(lines.join("\n"))
  }
  return blocks.length > 0 ? blocks.join("\n\n") : undefined
}

function formatSearchList(kind: "grep" | "glob", parsed: unknown): string | undefined {
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? ((parsed as Record<string, unknown>).matches ??
        (parsed as Record<string, unknown>).results ??
        (parsed as Record<string, unknown>).files ??
        (parsed as Record<string, unknown>).entries ??
        (parsed as Record<string, unknown>).items)
      : undefined
  if (!Array.isArray(list)) return undefined
  if (list.length === 0) return kind === "glob" ? "No files found" : "No matches found"

  if (kind === "glob") {
    const paths = list
      .map((item) => (typeof item === "string" ? item : strVal(asObj(item), "path", "file", "filePath", "name")))
      .filter(Boolean)
    return paths.length > 0 ? paths.join("\n") : undefined
  }

  const lines: string[] = [`Found ${list.length} matches`]
  let lastFile = ""
  for (const item of list) {
    if (typeof item === "string") {
      lines.push(item)
      continue
    }
    const obj = asObj(item)
    const file = strVal(obj, "path", "file", "filePath", "file_path", "filename")
    const ln = numVal(obj, "line", "lineNumber", "line_number")
    const snip = strVal(obj, "text", "content", "snippet", "lineContent", "match")
    if (file && file !== lastFile) {
      if (lastFile) lines.push("")
      lines.push(`${file}:`)
      lastFile = file
    }
    if (ln !== undefined) lines.push(`  Line ${ln}: ${snip}`)
    else if (snip) lines.push(`  ${snip}`)
  }
  return lines.join("\n")
}

function formatTodoSummary(input: Record<string, unknown>): string {
  const todos = Array.isArray(input.todos) ? (input.todos as Array<{ content?: string; status?: string }>) : []
  if (todos.length === 0) return "Todos updated"
  const completed = todos.filter((t) => t.status === "completed").length
  const active = todos.filter((t) => t.status === "in_progress").map((t) => t.content).filter(Boolean)
  const parts = [`Todos updated: ${completed}/${todos.length} completed`]
  if (active.length > 0) parts.push(`In progress: ${active.join(", ")}`)
  return parts.join(". ")
}

export function normalizeToolResult(
  info: ActiveCallInfo,
  rawResult: unknown,
  rawIsError: boolean,
): { readonly result: TaggedToolResult; readonly isError: boolean } {
  const extracted = extractRawResultText(rawResult)
  let text = extracted.text
  let isError = rawIsError
  let exitCode = extracted.exitCode

  // Handle status-only ACP envelopes (`{ status: "completed", title: "..." }`) cleanly.
  if (extracted.parsedObj) {
    const env = isStatusOnlyEnvelope(extracted.parsedObj)
    if (env) {
      if (env.status && env.status !== "completed" && env.status !== "success" && env.status !== "ok") {
        isError = true
      }
      if (info.kind === "todowrite") {
        text = formatTodoSummary(info.input)
      } else if (info.kind === "edit" || info.kind === "patch" || info.kind === "write") {
        const p = strVal(info.input, "path", "filePath")
        text = env.title || (p ? `${info.kind === "write" ? "Wrote" : "Edited"} ${p}` : "Completed")
      } else {
        text = env.title || (isError ? env.status || "Failed" : "")
      }
      return {
        result: { type: isError ? "error" : "text", value: text },
        isError,
      }
    }
  }

  if (info.kind === "shell") {
    const boiler =
      /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\.\s*\n(?:\n?There were sandbox errors[^\n]*\n)?(?:\n?Command output:\n)?/i.exec(
        text,
      )
    if (boiler) {
      if (exitCode === undefined) exitCode = Number.parseInt(boiler[1], 10)
      text = text.slice(boiler[0].length)
    }
    text = normalizeCarriageReturns(stripAnsi(text)).replace(/\n+$/, "")
    if (exitCode !== undefined && exitCode !== 0) {
      isError = true
      if (!text) text = `Command exited with code ${exitCode}`
    }
  } else if (info.kind === "read") {
    const contentTag = /<content>\n?([\s\S]*?)<\/content>/.exec(text)
    if (contentTag) text = contentTag[1]
    else {
      const contentOpen = /<content>\n?([\s\S]*)$/.exec(text)
      if (contentOpen) text = contentOpen[1]
    }
  } else if (info.kind === "grep" || info.kind === "glob") {
    const formatted = formatSearchList(info.kind, extracted.parsedArr ?? extracted.parsedObj)
    if (formatted !== undefined) text = formatted
  } else if (info.kind === "websearch") {
    const formatted = formatWebSearchResults(extracted.parsedArr ?? extracted.parsedObj)
    if (formatted !== undefined) text = formatted
  } else if (info.kind === "todowrite" && !text.trim()) {
    text = formatTodoSummary(info.input)
  }

  return {
    result: { type: isError ? "error" : "text", value: text },
    isError,
  }
}
