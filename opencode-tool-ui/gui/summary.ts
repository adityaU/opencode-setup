// Tool activity in words: what a group of steps did ("Edited init.ts, render.ts · ran npm test"),
// and what the running step is doing now ("Editing init.ts").

import {
  classifyTool,
  isQuestion,
  nestedScriptRecords,
  shortenPath,
  strVal,
  thoughtSummary,
  type ToolCategory,
  type ToolRecord,
} from "./classify"
import type { GroupMember } from "./store"

export interface GroupSummary {
  readonly title: string
  /** The kind of step that matters most in it, for its icon; null when it is all thinking. */
  readonly category: ToolCategory | null
  readonly additions: number
  readonly deletions: number
  readonly failed: number
}

const MAX_PHRASES = 3
/** Files in temporary folders are scratch work, not changes to name. */
const SCRATCH = /^(?:\/private)?\/(?:tmp|var\/folders)\//

/** A command as someone would name it: "npm run typecheck" out of `cd ~/x && FOO=1 npm run typecheck 2>&1 | tail`. */
export function commandName(command: string): string {
  const parts = command
    // What is quoted may hold separators of its own, over several lines
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, '""')
    .split("\n")
    .find((line) => line.trim() && !line.trim().startsWith("#"))
    ?.split(/&&|\|\||;|\|/)
    .map((part) => part.trim().replace(/^(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, ""))
    .filter(Boolean) ?? []
  // Getting to the folder and setting variables isn't what the command is for
  const main = parts.find((part) => !/^(?:cd|export|set|source|\.|pushd|popd|echo|sleep|[A-Za-z_]\w*=\S*$)(?:\s|$)/.test(part) && !/^[A-Za-z_]\w*=/.test(part))
    ?? parts[0] ?? ""
  const words = main.replace(/\s+\d?>.*$/, "").split(/\s+/)
  const kept: string[] = []
  for (const [i, word] of words.entries()) {
    if (kept.length === 3) break
    if (i > 0 && /^[-"'`({[$]|[/\\]/.test(word)) break
    kept.push(i === 0 ? word.slice(word.lastIndexOf("/") + 1) : word)
  }
  const name = kept.join(" ")
  return name.length > 32 ? `${name.slice(0, 31)}…` : name
}

/** What a shell call ran. Its description isn't used: those are orders ("Run the tests"), which don't
 * read after "ran" or "Running". */
function shellName(rec: ToolRecord): string {
  return commandName(strVal(rec.input, "CommandLine", "command", "cmd")) || "a command"
}

export function isFailed(rec: ToolRecord): boolean {
  if (rec.status === "error") return true
  const code = rec.status === "completed" ? classifyTool(rec).exitCode : undefined
  return code !== undefined && code !== 0
}

function names(all: readonly string[]): string {
  const unique = [...new Set(all)]
  if (unique.length <= 2) return unique.join(", ")
  return `${unique[0]}, ${unique[1]} and ${unique.length - 2} more`
}

const times = (n: number): string => (n === 1 ? "once" : n === 2 ? "twice" : `${n} times`)

export function describeGroup(members: readonly GroupMember[]): GroupSummary {
  const tools = members.flatMap((m) => (m.kind === "tool" ? [m.item] : []))
  // The edits a script made are what it did
  const done = tools.flatMap((rec) => [rec, ...(classifyTool(rec).category === "code" ? nestedScriptRecords(rec) : [])])
  let additions = 0
  let deletions = 0
  const changed: string[] = []
  const read: string[] = []
  const shells: ToolRecord[] = []
  const servers: string[] = []
  const others: string[] = []
  let scratch = 0
  let searches = 0
  let pages = 0
  let scripts = 0
  for (const rec of done) {
    const s = classifyTool(rec)
    if (s.category === "edit" || s.category === "write") {
      if (s.file && SCRATCH.test(s.file)) {
        scratch++
        continue
      }
      if (rec.status !== "error") changed.push(s.title)
      additions += s.additions ?? 0
      deletions += s.deletions ?? 0
    } else if (s.category === "read") read.push(s.title)
    else if (s.category === "shell") shells.push(rec)
    else if (s.category === "search") searches++
    else if (s.category === "web") pages++
    else if (s.category === "code") scripts++
    else if (s.category === "mcp") {
      if (!rec.metadata.fromExecute) servers.push(s.detail || s.title)
    } else if (s.category === "steps") others.push("updated the plan")
    else if (s.verb === "Skill") others.push(`loaded the ${s.title} skill`)
    else if (isQuestion(rec)) others.push("asked you a question")
    else if (s.verb === "Subagent") others.push("started a subagent")
    else if (s.verb !== "Notice" && !rec.metadata.fromExecute) others.push(`used ${s.verb}`)
  }

  const phrases: { readonly text: string; readonly category: ToolCategory }[] = []
  const add = (category: ToolCategory, text: string): void => void phrases.push({ category, text })
  if (changed.length) add("edit", `edited ${names(changed)}`)
  if (shells.length) add("shell", shells.length === 1 ? `ran ${shellName(shells[0])}` : `ran ${shells.length} commands`)
  if (servers.length) add("mcp", `used ${names(servers)}`)
  if (scripts && !changed.length) add("code", scripts === 1 ? "ran a script" : `ran ${scripts} scripts`)
  for (const text of new Set(others)) add("generic", text)
  if (pages) add("web", pages === 1 ? "looked something up online" : `looked up ${pages} pages`)
  if (searches) add("search", searches === 1 ? "searched the files" : `searched the files ${times(searches)}`)
  if (read.length) {
    const unique = new Set(read).size
    add("read", unique === 1 ? `read ${read[0]}` : `read ${unique} files`)
  }

  if (scratch) add("write", scratch === 1 ? "wrote a scratch file" : `wrote ${scratch} scratch files`)

  let title = phrases.slice(0, MAX_PHRASES).map((p) => p.text).join(" · ")
  if (!title) {
    const thought = members.flatMap((m) => (m.kind === "reasoning" ? m.items : [])).map((r) => thoughtSummary(r.text)).find(Boolean)
    title = tools.length ? "notices" : thought || "thinking"
  }
  return {
    title: title[0].toUpperCase() + title.slice(1),
    category: phrases[0]?.category ?? null,
    additions,
    deletions,
    failed: tools.filter(isFailed).length,
  }
}

/** What a running step is doing: "Editing init.ts", "Running npm test". */
export function describeStep(rec: ToolRecord): string {
  const s = classifyTool(rec)
  switch (s.category) {
    case "edit": return `Editing ${s.title}`
    case "write": return `Writing ${s.title}`
    case "read": return `Reading ${s.title}`
    case "shell": return `Running ${shellName(rec)}`
    case "search": return "Searching the files"
    case "web": return s.verb === "Fetch" ? `Opening ${s.detail || "a page"}` : "Searching the web"
    case "steps": return "Updating the plan"
    case "code": {
      const inner = nestedScriptRecords(rec).filter((r) => r.status === "running").pop()
      return inner ? describeStep(inner) : "Running a script"
    }
    case "mcp": return `Using ${s.detail || s.title}`
    default:
      if (s.verb === "Skill") return `Loading the ${s.title} skill`
      if (isQuestion(rec)) return "Waiting for your answer"
      if (s.verb === "Subagent") return "Waiting for a subagent"
      return `Using ${s.verb}`
  }
}

/** "4m 12s", from milliseconds. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  return m < 60 ? `${m}m ${s % 60}s` : `${Math.floor(m / 60)}h ${m % 60}m`
}

/** "just now", "12 min ago", "3 h ago", "2 days ago". */
export function ago(at: number, now = Date.now()): string {
  const min = Math.floor((now - at) / 60_000)
  if (min < 1) return "just now"
  if (min < 60) return `${min} min ago`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ago`
  const d = Math.floor(h / 24)
  return d === 1 ? "yesterday" : `${d} days ago`
}

export function fileName(path: string): { base: string; dir: string } {
  return shortenPath(path)
}
