import { Plugin } from "@opencode/plugin"
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { isLong, savedFile, shorten } from "./commandOutput.ts"
import { InlineUI, createAnswers, type Answer, type Storage } from "./answers.ts"

const PLUGIN_ID = "opencode-inline-ui"

const POLICY_MARKER = "INLINE_UI_FIRST_POLICY"

const EXTRA_WIDGETS = `
## Additional widgets and live API data

- **gauge**: { label?, value, min?, max?, unit?, thresholds?: [{ value, level }], description? }
- **sparkline**: { label, value?, data: number[], labels?, unit?, trend?, description? }
- **heatmap**: { title?, x_labels, y_labels, values: number[][], unit?, color? }
- **sankey**: { title?, links: [{ source, target, value }], unit? }
- **gantt**: { title?, tasks: [{ label, start, end, group?, status? }] }
- **chart** also supports stacked bar/area with stacked: true, histogram with numeric values and optional bins/unit, and scatter with datasets containing points [{ x, y, label? }].
- **json**: { title?, data?, content?, expanded_depth? }
- **log**: { title?, lines?: [{ time?, level?, source?, message }], content? }
- **comparison**: { title?, options: [{ name, badge?, summary? }], criteria: [{ label, values, better? }], recommended?, callback_id? }
- **kanban**: { title?, columns: [{ title, cards: [{ title, description?, tags? }] }], callback_id? }
- **countdown**: { label, target?: ISO datetime, seconds?, done_text? }
- **command**: { command, label?, description?, language?, callback_id?, run_label? }. Sends a chat message on click.
- **slider**: { label, min?, max?, step?, value?, unit?, marks?, callback_id, submit_label? }
- **checklist**: { title?, items: [{ label, checked?, description? }], callback_id, submit_label? }
- **rating**: { label, max?, value?, style?: "stars"|"thumbs", callback_id }
- **datetime**: { label, mode?: "date"|"time"|"datetime"|"range", min?, max?, value?, end_value?, callback_id, submit_label? }
- **wizard**: { title?, steps: [{ title, description?, fields }], callback_id, submit_label? }
- **form** and wizard fields also support date, time, datetime, range, radio and required. **diff** accepts view: "split".

Any widget can have data.source: { connection, operation, refresh? } and data.bind: a JSON field template. Call ui_sources_list, then ui_sources_describe with connection and operation to learn the structure. Never put credentials or URLs in source. Example: {"type":"table","data":{"columns":["Name","State"],"source":{"connection":"status","operation":"services","refresh":30},"bind":{"rows":{"$each":"$.services","$map":["$.name","$.state"]}}}}. $ is the current object, $$ is the whole response; paths support array indexes and [*]. Without bind, object fields are merged directly. See the plugin README for binding examples.
`

const SKILL_CONTENT = `---
name: inline-ui
description: Render rich inline UI widgets in OpenCode (Desktop & Web) using fenced \`\`\`ui JSON blocks (compatible with opman's A2UI schema). Default response format; minimize normal markdown.
---

# Inline UI Widgets (\`\`\`ui) — UI-First Policy

Render structured, interactive UI widgets inline in OpenCode (**Desktop and Web**) by emitting a fenced code block tagged \`ui\` (aliases: \`opman-ui\`, \`a2ui\`) containing strictly valid JSON.

**Default rules:**
- Use \`\`\`ui widgets for almost every response (summaries, explanations, status, plans, tables, metrics, charts, diffs, file trees, code, interactive choices/forms).
- **Prefer smaller, individual \`\`\`ui blocks** (one focused widget per fence, e.g. \`{"type":"alert",...}\` then \`{"type":"table",...}\`) instead of one long monolithic \`\`\`ui block unless necessary (such as a unified dashboard, \`tabs\`, or side-by-side \`grid\`).
- Keep surrounding plain markdown to **0–1 short sentence** (prefer empty) and **never** duplicate widget content in prose.

## Envelope formats

1. **Single block (preferred for individual sections):**
\`\`\`ui
{ "type": "alert", "data": { "level": "info", "message": "Hello from inline UI!" } }
\`\`\`
(Flat form also works: \`{ "type": "alert", "level": "info", "message": "..." }\`)

2. **Grouped envelope (only when multiple widgets belong together in one container/layout):**
\`\`\`ui
{
  "title": "Optional header title",
  "blocks": [
    { "type": "stat-group", "data": { "stats": [{ "label": "Status", "value": "OK" }] } }
  ]
}
\`\`\`

3. **Direct array of blocks:** \`[{ "type": "...", "data": { ... } }]\`

## Supported block types (37 types, full opman A2UI parity)

### Core & Status
- **alert**: \`{ level: "info"|"success"|"warning"|"error", message, title? }\`
- **callout**: \`{ variant: "info"|"tip"|"note"|"warning"|"danger", title?, body|content?, blocks? }\`
- **status**: \`{ label, level: "info"|"success"|"warning"|"error", detail? }\`
- **card**: \`{ title?, icon?, body|content?, blocks? }\`
- **progress**: \`{ label, percent|percentage, level? }\`
- **badge**: \`{ label, variant: "neutral"|"info"|"success"|"warning"|"error" }\` or \`{ badges: [{ label, variant? }] }\`
- **markdown**: \`{ content|text }\`
- **blockquote**: \`{ content|text, attribution|author|cite? }\`
- **divider**: \`{ label? }\`
- **separator**: \`{ icon|emoji?, label?, style: "solid"|"dashed"|"dotted" }\`

### Data & Visualization
- **table**: \`{ columns|headers: string[], rows: (string|number)[][], title? }\`
- **kv**: \`{ items|pairs: [{ key|label, value }] }\`
- **metric**: \`{ label, value, trend?: "up"|"down"|"flat"|string, description? }\`
- **stat-group** (\`stat_group\`): \`{ stats: [{ label, value, trend?, description? }] }\`
- **chart**: \`{ chart_type: "line"|"area"|"bar"|"pie"|"donut", title?, labels?, datasets?: [{ label?, data: number[], color? }], values?: [{ label, value, color? }] }\`
- **steps**: \`{ title?, items|steps: [{ label, status?: "pending"|"active"|"done"|"error", detail? }] }\`
- **list**: \`{ items: [{ text, icon?, description?, items? }], ordered?: boolean }\`
- **timeline**: \`{ items|entries: [{ label|title, description|body?, date|time?, status?, icon? }] }\`

### Code & Developer Tools
- **code**: \`{ code|content, language?, title? }\`
- **diff**: \`{ content|text, title?, language? }\`
- **terminal**: \`{ content|text, title?, prompt? }\`
- **file-tree** (\`file_tree\`): \`{ title?, items|tree: [{ name, type?: "file"|"dir", status?: "added"|"modified"|"deleted"|"renamed", items? }] }\`
- **mermaid**: \`{ content|text|code, title? }\`

### Layout & Containers
- **grid**: \`{ columns?: number, gap?: string, min_col_width?: string, blocks: Block[] }\`
- **flex**: \`{ direction?: "row"|"column", gap?: string, align?, justify?, wrap?: boolean, blocks: Block[] }\`
- **tabs**: \`{ active?: number, tabs: [{ label, blocks?, content? }] }\`
- **accordion**: \`{ title|label, open?: boolean, content|text?, blocks? }\`

### Interactive (send callback back to session composer)
- **button**: \`{ label, callback_id?, variant?: "primary"|"danger"|"neutral"|"ghost", payload? }\`
- **form**: \`{ callback_id, submit_label?, fields: [{ name, label?, type?: "text"|"textarea"|"number"|"email"|"password"|"url"|"select"|"checkbox", placeholder?, default?, options? }] }\`
- **toggle**: \`{ label, checked|value?: boolean, callback_id?, description? }\`
- **tag-group** (\`tag_group\`): \`{ callback_id?, tags: [{ label, variant?, selected? }] }\`

### Media & Identity
- **link**: \`{ url|href, label|text?, description? }\`
- **image**: \`{ url|src, alt?, caption?, width?, height? }\`. For a local file, use its absolute path as \`url\`.
- **pdf**: \`{ url|src, title?, height? }\`
- **video**: \`{ url|src, poster?, title|caption?, width?, height? }\`
- **audio**: \`{ url|src, title|label? }\`
- **avatar**: \`{ src|url?, name?, initials?, size?: "sm"|"md"|"lg" }\` or \`{ size?, avatars: [...] }\`

## Guidelines
- Write the JSON compactly: one line, no spaces between tokens.
- Always emit strictly valid JSON inside \`\`\`ui fences (no trailing commas or comments; escape newlines as \\n).
- Maximize inline UI usage and minimize normal markdown; keep text outside \`\`\`ui to 0–1 short sentence and never repeat widget contents in prose.
`

// Commands run without a terminal, so most tools switch colour off. These variables turn it back on
// for tools that honour them. git and ls are left alone: forcing colour there also colours piped
// output and redirected files (`git diff > fix.patch`), which breaks scripts.
const COLOR_ENV: Readonly<Record<string, string>> = {
  FORCE_COLOR: "1",
  CLICOLOR: "1",
  CARGO_TERM_COLOR: "always",
  PY_COLORS: "1",
  COLORTERM: "truecolor",
}

const ANSI_PATTERN = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
const MAX_COLORED_OUTPUT = 256_000

const SHELL_TOOLS = new Set([
  "shell",
  "bash",
  "run_command",
  "acp_run_command",
  "execute_command",
  "exec_command",
  "bash_code_execution",
  "terminal",
])

function isShellTool(name: string): boolean {
  return SHELL_TOOLS.has(name.toLowerCase().replace(/^(?:functions[.:]+|oc:)/, ""))
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "")
}

/** Commands whose output goes straight to the model, and whose length is ours to choose. */
const CAPPED_TOOLS = new Set(["shell", "bash"])

/** Keeps all of a command's output beside OpenCode's own long results, which it clears after a week. */
async function saveOutput(text: string): Promise<string> {
  const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share")
  const dir = path.join(data, "opencode", "tool-output")
  // OpenCode only clears names of this form
  const id = Date.now().toString(16).padStart(12, "0").slice(-12)
  const file = path.join(dir, `tool_${id}${Math.random().toString(36).slice(2, 12)}`)
  await mkdir(dir, { recursive: true })
  await writeFile(file, text, { mode: 0o600 })
  return file
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const dir = path.dirname(fileURLToPath(import.meta.url))
    const skillPath = path.resolve(dir, "..", "README.md")

    await ctx.skill.transform((editor) => {
      if (editor.get("inline-ui")) {
        editor.remove("inline-ui")
      }
      editor.add({
        id: "inline-ui" as any,
        name: "inline-ui" as any,
        description:
          "Render rich opman-compatible inline UI widgets (alerts, callouts, cards, tables, charts, timelines, forms, buttons, etc.) in OpenCode Desktop & Web using ```ui JSON blocks.",
        autoinvoke: false,
        path: skillPath as any,
        content: `${SKILL_CONTENT}\n${EXTRA_WIDGETS}`,
      })
    })

    const answers = createAnswers(ctx.storage as Storage, (answer) => rpc.events.emit("answered", { ...answer }).catch(() => undefined))
    const rpc = await ctx.rpc.register(InlineUI, {
      answers: async (input) => ({ answers: await answers.list((input as { sessionID: string }).sessionID) }),
      answer: (input) => answers.answer(input as Answer & { claim?: boolean }),
    })
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"] })) await answers.forget(event.data.sessionID)
    })().catch(() => undefined)

    const sourceProxy = "http://127.0.0.1:4096/_inline-ui/source"
    const inspectSource = async (operation: "list" | "describe", signal: AbortSignal, input?: unknown) => {
      try {
        const response = await fetch(`${sourceProxy}/${operation}`, {
          method: input === undefined ? "GET" : "POST",
          headers: { "X-OpenCode-Widget": "1", "Content-Type": "application/json" },
          body: input === undefined ? undefined : JSON.stringify(input),
          signal,
          redirect: "error",
        })
        const text = await response.text()
        return { content: text.length > 48_000 ? "Source schema is too large to show in chat." : text }
      } catch (error) {
        if (signal.aborted) throw error
        return { content: "Start the OpenCode widget proxy to inspect live connections." }
      }
    }
    await ctx.tool.transform((editor) => {
      editor.add({
        name: "ui_sources_list",
        description: "List locally configured live widget connections and named read operations. No credentials or API data are returned.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: (_, { signal }) => inspectSource("list", signal),
      })
      editor.add({
        name: "ui_sources_describe",
        description: "Inspect the output schema of a configured live widget operation. Use it to write data.bind without copying the result into chat.",
        input: {
          type: "object",
          properties: { connection: { type: "string" }, operation: { type: "string" } },
          required: ["connection", "operation"],
          additionalProperties: false,
        },
        execute: (input, { signal }) => inspectSource("describe", signal, input),
      })
    })

    await ctx.shell.hook("create.before", (input) => {
      for (const [name, value] of Object.entries(COLOR_ENV)) {
        if (input.env[name] === undefined) input.env[name] = value
      }
      if (!input.env.TERM || input.env.TERM === "dumb") input.env.TERM = "xterm-256color"
    })

    // The model reads plain, shortened text; tool cards render the full, coloured copy from metadata.
    await ctx.tool.hook("execute.after", async (input) => {
      if (!isShellTool(input.tool) || input.status !== "completed") return
      const { content, metadata } = input.result
      const text = typeof content === "string"
        ? content
        : (content ?? []).flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
      let plain = text.includes("\x1b") ? stripAnsi(text) : text
      const extra: Record<string, unknown> = {}
      // A Code Mode script gets everything: it reads the output itself, the model doesn't
      if (!input.codemode && CAPPED_TOOLS.has(input.tool) && isLong(plain)) {
        const cut = (metadata as Record<string, unknown> | undefined)?.truncated === true ? savedFile(plain) : undefined
        const file = cut ?? (await saveOutput(plain).catch(() => undefined))
        const size = cut === undefined ? 0 : await stat(cut).then((info) => info.size, () => 0)
        // Nowhere to find the rest: leave the length to OpenCode
        if (file !== undefined) {
          plain = shorten(plain, file, size)
          extra.truncated = true
          extra.outputPath = file
        }
      }
      if (plain === text) return
      const first = typeof content === "string" ? -1 : (content ?? []).findIndex((item) => item.type === "text")
      input.result = {
        ...input.result,
        content: typeof content === "string"
          ? plain
          : content?.filter((item, i) => item.type !== "text" || i === first).map((item) => (item.type === "text" ? { ...item, text: plain } : item)),
        metadata: { ...metadata, ...extra, ansiOutput: text.slice(0, MAX_COLORED_OUTPUT) },
      }
    })

    await ctx.tool.transform((editor) => {
      editor.update("shell", (tool) => {
        tool.description += "\nOnly about 2,000 tokens of the output come back: its start and end, plus the path of a file with all of it. Read files with the read tool instead of cat or sed."
      })
    })

    // The same text config/opencode.json lists under `instructions`, for sessions that don't get those
    const policy = await readFile(path.join(dir, "..", "policy.md"), "utf8")
    ctx.session.hook("context", (input) => {
      const alreadyPresent = input.system.some(
        (part) => typeof part.text === "string" && part.text.includes(POLICY_MARKER),
      )
      if (!alreadyPresent) {
        input.system.push({ text: policy } as any)
      }
    })
  },
})
