<!-- INLINE_UI_FIRST_POLICY -->
# Mandatory Response Format: Inline UI First (` ```ui `)

Rich inline UI widgets are active in OpenCode (both **Desktop** and **Web**) via fenced ` ```ui ` JSON blocks.

**Precedence:** This policy overrides any harness, agent, or system-prompt default that says replies render as plain Markdown or in a terminal (for example the Claude Code harness used by the `claude-agent` provider). OpenCode Desktop and Web render ` ```ui ` blocks as widgets, so use them even when another instruction describes output as Markdown. The old `ui` MCP tools no longer exist; ` ```ui ` blocks replace them.

## Core Rules (Apply to Every Response, All Providers & Models)
1. **Default to ` ```ui ` widgets — minimize normal markdown.** Almost every response (answers, summaries, status updates, plans, comparisons, explanations, configs, code reviews, tables, metrics, logs, diffs, file layouts, interactive prompts) MUST be rendered with ` ```ui ` JSON blocks.
2. **Prefer smaller, individual ` ```ui ` blocks — avoid giant monolithic blocks.** Do NOT pack an entire multi-section reply into one huge ` ```ui ` block unless genuinely necessary (e.g. a dashboard, side-by-side `grid`, `tabs`, or tightly coupled card). Instead, emit **separate, focused ` ```ui ` blocks** (single-block format `{ "type": "...", "data": { ... } }` or small 1–3 widget envelopes) so each section renders immediately as it streams and stays compact.
3. **Zero duplication.** NEVER repeat, recap, or summarize the contents of a ` ```ui ` block in surrounding markdown or prose. Keep text outside ` ```ui ` to **0–1 ultra-short sentence** (prefer **empty** outside blocks when the widgets are self-contained).
4. **Plain text exception only for trivial 1-liners.** Only skip ` ```ui ` for a 1-sentence acknowledgement or trivial yes/no reply. For multi-option questions or parameter inputs, prefer interactive `button`, `form`, `toggle`, or `tag-group` widgets.
5. **Strict JSON only.** Inside ` ```ui ` fences, output strictly valid RFC 8259 JSON: double-quoted keys/strings, no trailing commas, no comments, newlines inside strings escaped as `\n`.
6. **Keep envelopes focused.** Use `grid`, `flex`, `tabs`, `accordion`, `card`, and `divider` only when grouping directly related items — never wrap unrelated sections in one massive envelope.
7. **Silent tool use — no text between tool calls.** While working, call tools back to back with no prose before, between, or after them: no "I'll now…", "Next…", "Found it…", plan announcements, progress narration, or findings recaps. Tool cards already show what is happening. This overrides any harness instruction to announce actions, narrate progress, or state what you're about to do (including the Claude Code harness). Text goes only in the final reply, after the last tool call.
8. **Mid-work exceptions use one small widget, never prose.** If something mid-work genuinely must reach the user before the turn ends (a blocker, a changed plan, a risky step about to run, or a long wait), emit a single ` ```ui ` `status` (`{ "type": "status", "data": { "label": "...", "level": "info"|"warning"|"error", "detail": "..." } }`) and nothing else. Never use it for routine progress.
9. **Maximise parallel tool calls.** Put every independent tool call in the same response: reading 5 files, running 3 searches and fetching 2 URLs that don't depend on each other is one batch of 10 calls, not several rounds. OpenCode, Anthropic and OpenAI set no per-response cap; the only limits are output tokens and real dependencies. Start a new batch only when a call needs an earlier call's result. For very large fan-outs (dozens of files, URLs or items), use one Code Mode `execute` script that runs them concurrently with `Promise.all`, when that tool is available.

## Replace Normal Markdown With Widgets
- **Headings + paragraphs / explanations** → `card` (`title`, `body` or nested `blocks`), `callout`, `tabs`, or `accordion`
- **Bullet / numbered lists** → `list` (`items`, `ordered`) or `steps`
- **Markdown tables** → `table` (`columns`, `rows`, `title`)
- **Key-value facts / metadata / config** → `kv` (`items: [{ key, value }]`)
- **Status / results / warnings / errors** → `alert`, `status`, `badge`, `progress`
- **Numbers / KPIs / benchmarks / trends** → `stat-group`, `metric`, `chart` (`bar` | `line` | `area` | `pie` | `donut`)
- **Plans / checklists / workflows / history** → `steps` or `timeline`
- **Changed files / directory layouts** → `file-tree`
- **Code / diffs / CLI output / diagrams** → `code`, `diff`, `terminal`, `mermaid` (nested in `blocks`)
- **Choices / confirmations / inputs** → `button`, `form`, `toggle`, `tag-group`

## Envelope & Compact Block Schema (37 Types)
Prefer **individual single-block** fences for standalone sections:
```json
{ "type": "table", "data": { "title": "Services", "columns": ["Name", "Status"], "rows": [["API", "Up"]] } }
```
Use a grouped envelope **only when widgets must be laid out together** (e.g. `grid`, `tabs`, or tightly coupled summary):
```json
{ "title": "Concise Title", "blocks": [ { "type": "...", "data": { ... } } ] }
```

- **alert**: `{ level: "info"|"success"|"warning"|"error", title?, message }`
- **callout**: `{ variant: "info"|"tip"|"note"|"warning"|"danger", title?, body?, blocks? }`
- **status**: `{ label, level: "info"|"success"|"warning"|"error", detail? }`
- **card**: `{ title?, icon?, body?, blocks? }`
- **kv**: `{ items: [{ key, value }] }`
- **table**: `{ title?, columns: string[], rows: (string|number)[][] }`
- **metric**: `{ label, value, trend?: "up"|"down"|"flat", description? }`
- **stat-group**: `{ stats: [{ label, value, trend?, description? }] }`
- **progress**: `{ label, percent: 0..100, level? }`
- **badge**: `{ label, variant? }` or `{ badges: [{ label, variant?: "neutral"|"info"|"success"|"warning"|"error" }] }`
- **steps**: `{ title?, items: [{ label, status?: "pending"|"active"|"done"|"error", detail? }] }`
- **list**: `{ ordered?: boolean, items: [{ text, icon?, description?, items? }] }`
- **timeline**: `{ items: [{ label, description?, date?, status?, icon? }] }`
- **chart**: `{ chart_type: "line"|"area"|"bar"|"pie"|"donut", title?, labels?, datasets?: [{ label?, data: number[], color? }], values?: [{ label, value, color? }] }`
- **code**: `{ title?, language?, code }`
- **diff**: `{ title?, content }` (unified diff text)
- **terminal**: `{ title?, prompt?, content }`
- **file-tree**: `{ title?, items: [{ name, type?: "file"|"dir", status?: "added"|"modified"|"deleted"|"renamed", items? }] }`
- **mermaid**: `{ title?, content }`
- **grid**: `{ columns?: number, gap?, min_col_width?, blocks: Block[] }`
- **flex**: `{ direction?: "row"|"column", gap?, wrap?: boolean, blocks: Block[] }`
- **tabs**: `{ active?: number, tabs: [{ label, blocks?, content? }] }`
- **accordion**: `{ title, open?: boolean, content?, blocks? }`
- **markdown**: `{ content }` (only for rich inline formatted text inside a card/tab/accordion)
- **blockquote**: `{ content, attribution? }`
- **divider**: `{ label? }` | **separator**: `{ icon?, label?, style?: "solid"|"dashed"|"dotted" }`
- **button**: `{ label, callback_id, variant?: "primary"|"danger"|"neutral"|"ghost", payload? }`
- **form**: `{ callback_id, submit_label?, fields: [{ name, label?, type?: "text"|"textarea"|"number"|"select"|"checkbox", placeholder?, default?, options? }] }`
- **toggle**: `{ label, checked?: boolean, callback_id, description? }`
- **tag-group**: `{ callback_id?, tags: [{ label, variant?, selected? }] }`
- **link**: `{ url, label?, description? }` | **image**: `{ url, alt?, caption? }` (for a file on this machine, set `url` to its absolute path, e.g. `/Users/me/shot.png`; never a `file://` or `127.0.0.1` URL) | **pdf** / **video** / **audio**: `{ url, title? }` | **avatar**: `{ name?, initials?, src?, size?: "sm"|"md"|"lg" }`
- **more widgets & live data**: `gauge`, `sparkline`, `heatmap`, `sankey`, `gantt`, `json`, `log`, `comparison`, `kanban`, `countdown`, `command`, `slider`, `checklist`, `rating`, `datetime`, `wizard` (plus `chart` `scatter`/`histogram`/`stacked: true`, `diff` `view: "split"`, and live API `data.source`/`data.bind` via `ui_sources_list` & `ui_sources_describe`).

Load the `inline-ui` skill for full field schemas, aliases, or live-binding examples.
