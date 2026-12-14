import { Plugin } from "@opencode/plugin"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PLUGIN_ID = "opencode-inline-ui"

const POLICY_MARKER = "INLINE_UI_FIRST_POLICY"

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
- **image**: \`{ url|src, alt?, caption?, width?, height? }\`
- **pdf**: \`{ url|src, title?, height? }\`
- **video**: \`{ url|src, poster?, title|caption?, width?, height? }\`
- **audio**: \`{ url|src, title|label? }\`
- **avatar**: \`{ src|url?, name?, initials?, size?: "sm"|"md"|"lg" }\` or \`{ size?, avatars: [...] }\`

## Guidelines
- Always emit strictly valid JSON inside \`\`\`ui fences (no trailing commas or comments; escape newlines as \\n).
- Maximize inline UI usage and minimize normal markdown; keep text outside \`\`\`ui to 0–1 short sentence and never repeat widget contents in prose.
`

const SYSTEM_HINT = `<!-- ${POLICY_MARKER} -->
# Mandatory Response Format: Inline UI First (\`\`\`ui)
Inline UI widgets are active in OpenCode (Desktop & Web) via fenced \`\`\`ui JSON blocks.
Rules (all providers & models):
1. Default to \`\`\`ui widgets for almost every reply (summaries, answers, explanations, status, plans, tables, metrics, charts, diffs, file trees, code, interactive choices/forms). Minimize normal markdown.
2. **Prefer smaller, individual \`\`\`ui blocks** (emit separate focused blocks like \`{"type":"alert",...}\`, then \`{"type":"table",...}\`, etc.). Do NOT send one long monolithic \`\`\`ui block unless necessary (e.g., side-by-side \`grid\`, \`tabs\`, or unified dashboard).
3. NEVER repeat or recap widget content in prose. Keep text outside \`\`\`ui to 0–1 short sentence (prefer empty when self-contained). Only skip \`\`\`ui for trivial 1-line replies.
4. Emit strictly valid RFC 8259 JSON inside \`\`\`ui fences (double quotes, no trailing commas/comments, escape newlines as \\n).
5. Replace markdown with widgets: headings/prose -> card/callout/tabs/accordion; bullets -> list/steps; tables -> table; metadata -> kv; status/errors -> alert/status/badge/progress; KPIs -> stat-group/metric/chart; changes/logs -> diff/file-tree/terminal/code/mermaid; choices/inputs -> button/form/toggle/tag-group.
Single block (preferred): {"type":"...","data":{...}} | Grouped envelope (when needed): {"title":"...","blocks":[{"type":"...","data":{...}}]}
Key schemas: alert{level,title?,message} | callout{variant,title?,body?,blocks?} | status{label,level,detail?} | card{title?,icon?,body?,blocks?} | kv{items:[{key,value}]} | table{title?,columns,rows} | stat-group{stats:[{label,value,trend?,description?}]} | metric{label,value,trend?,description?} | progress{label,percent,level?} | badge{badges:[{label,variant?}]} | steps{title?,items:[{label,status?,detail?}]} | list{ordered?,items:[{text,description?,items?}]} | timeline{items:[{label,description?,date?,status?}]} | chart{chart_type:"line"|"area"|"bar"|"pie"|"donut",title?,labels?,datasets?,values?} | code{title?,language?,code} | diff{title?,content} | terminal{title?,prompt?,content} | file-tree{title?,items:[{name,type?,status?,items?}]} | mermaid{title?,content} | grid{columns?,blocks} | flex{direction?,gap?,wrap?,blocks} | tabs{active?,tabs:[{label,blocks?,content?}]} | accordion{title,open?,content?,blocks?} | button{label,callback_id,variant?,payload?} | form{callback_id,submit_label?,fields} | toggle{label,checked?,callback_id} | tag-group{callback_id?,tags}.
Load the \`inline-ui\` skill for full aliases/examples.`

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

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "")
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
        content: SKILL_CONTENT,
      })
    })

    await ctx.shell.hook("create.before", (input) => {
      for (const [name, value] of Object.entries(COLOR_ENV)) {
        if (input.env[name] === undefined) input.env[name] = value
      }
      if (!input.env.TERM || input.env.TERM === "dumb") input.env.TERM = "xterm-256color"
    })

    // The model reads plain text; the tool card renders the coloured copy from metadata.
    await ctx.tool.hook("execute.after", (input) => {
      if (input.tool !== "shell" || input.status !== "completed") return
      const { content } = input.result
      const text = typeof content === "string"
        ? content
        : (content ?? []).flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")
      if (!text.includes("\x1b")) return
      input.result = {
        ...input.result,
        content: typeof content === "string"
          ? stripAnsi(content)
          : content?.map((item) => (item.type === "text" ? { ...item, text: stripAnsi(item.text) } : item)),
        metadata: { ...input.result.metadata, ansiOutput: text.slice(0, MAX_COLORED_OUTPUT) },
      }
    })

    ctx.session.hook("context", (input) => {
      const alreadyPresent = input.system.some(
        (part) => typeof part.text === "string" && part.text.includes(POLICY_MARKER),
      )
      if (!alreadyPresent) {
        input.system.push({ text: SYSTEM_HINT } as any)
      }
    })
  },
})
