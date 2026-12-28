# opencode-setup

A personal OpenCode V2 setup for **OpenCode Desktop** and **OpenCode Web**, built only from plugins, a config file and a small local proxy. OpenCode itself is not modified.

What it adds:

- **Inline `ui` widgets.** The model replies with fenced ```` ```ui ```` JSON blocks (37 types: tables, cards, charts, steps, diffs, forms, buttons and more). They render as themed widgets. Button clicks send their message immediately, as readable text.
- **Tool and Thought cards.** Compact, themed cards for native OpenCode, OpenAI, Claude and Code Mode tools, grouped Read/Grep/Glob rows, and restyled Thought, Updates and "Finished shell" rows.
- **Colored, live shell output.** Shells get `FORCE_COLOR`/`TERM=xterm-256color`. The model reads ANSI-stripped text while the card renders the colored copy, and Web output updates live.
- **File previews** for images, PDFs, 3D meshes, rich text and Quick Look formats, rendered by the Rust proxy.
- **A redesigned context usage panel** and **per-project avatar colors** taken from the active theme.
- **A provider quota bar** next to the context icon, showing only the providers you are signed in to (Claude, ChatGPT, Antigravity).
- **Community plugins:** Plannotator (plan review), opencode-pty (interactive terminals) and Antigravity through Google's official ACP server.

Everything follows the active OpenCode theme.

## Repository layout

| Path | What it is |
| --- | --- |
| `opencode-inline-ui/` | Main plugin. Server part (`src/index.ts`): adds the `ui` system hint and the shell color hooks. It also keeps what you answered in each widget (`src/answers.ts`), so a reply given on one device is locked on the others, and only the first of two is sent. Command output over about 2,000 tokens reaches the model as its start and end, with the rest in a file under `~/.local/share/opencode/tool-output`; tool cards still show all of it. Desktop GUI part (`gui/plugin.toml` + `gui/*.ts`, loaded as source): renders ```` ```ui ```` JSON blocks with the app's native `ui.*` nodes and hands non-JSON outlines to the built-in `ui.genUi`. Web bundle (`src/web.tsx` → `dist/web/widget.{js,css}`): the same UI for Web. In Desktop, a file in the side panel starts right under the tabs (`gui/panel.ts`): a small floating bar at its top right opens on hover, with the file's name and what you can do with it, instead of OpenCode's two rows above every file. That covers PDFs, images, 3D models, audio, Markdown, code and text. Office files, videos and files without an extension keep OpenCode's rows, because it doesn't offer those to plugins. PDFs open in a pdf.js page (`src/pdf/` → `dist/web/pdf`, [pdf.js](https://github.com/mozilla/pdf.js) is Apache-2.0) with page number, zoom and find in the bar; **PDF tools** there switches to OpenCode's own PDF viewer for printing, drawing and forms. OpenCode's own code view can jump to a line and take comments on lines, which the floating one can't: turn off **Settings › Tools and replies › Floating buttons on code and text** to get it back. In the terminal app, `tui/panel.ts` draws the widgets' rounded panels, and `tui/corners.ts` rounds what OpenCode draws itself (messages, the message box, menus, dialogs, notices) by painting over the finished screen. Corners of boxes taller than a row are small Kitty pictures, with the same curve as a button; without Kitty graphics they are cut off straight. The same file takes out the bars OpenCode draws down the left of its boxes and tints the box with the bar's colour instead. Pictures get round corners, and thumbnails of attached ones keep their own shape, up to 5 rows and 32 columns; they go beside a short message and above a long one, without the chip naming the file. The empty first and last row of a message are drawn half as high. |
| `opencode-inline-ui/proxy/` | Rust reverse proxy (`opencode-web-proxy`). It sits in front of the OpenCode service, injects the Web bundle into OpenCode Web's HTML, passes HTTP/SSE/WebSocket through, and serves `/_inline-ui/preview` for file previews and `/_inline-ui/pdf/` for the PDF page. It also injects `web/native-web.js`, which gives OpenCode Web the phone layout on narrow screens: a title bar on top, a bottom Session / Changes / More tab bar, a composer that slides away while you scroll up, and a framed + menu. Its colours come from the theme through inline-ui's `theme-bridge` slot. Swiping sideways switches between Session and Changes, and pulling the title bar down reloads. An installed app's gesture bar takes its colour from the manifest, so the proxy puts the theme's bar colour in there, from a cookie the phone layout leaves. `web/html-frames.js` shows the HTML of `opencode-html` in the chat, on every window size: Tool UI (`gui/html.ts`) keeps the room free, and the frame over it follows the chat as it scrolls. `web/keys-web.js` moves the cursor of `opencode-keys` on Web. `/_inline-ui/outline` sums a session up by turn (files changed, failures), and `/_inline-ui/push/*` sends Web Push notifications; its key and subscriptions are in `~/.local/share/opencode/inline-ui-push.json`. |
| `opencode-inline-ui/viewer/` | `oc-view` (Rust): previews beside OpenCode's terminal app in Rex. Rex only has terminal blocks, so this draws a page in one: headless Chrome sends pictures over a private pipe, Kitty graphics show them, and the mouse and keyboard go back to the page. The terminal plugins (`tui/viewer.ts`) open files and MCP App views in it, one block per chat pane. Images, 3D models, documents and sound use the proxy's `/_inline-ui/file/view` page, PDFs its PDF page; HTML and video load straight from disk. Keys: `q` close, `r` reload, `o` open outside, `+` `-` `0` zoom, `j` `k` `d` `u` `g` `G` scroll, `/` find in a PDF, `y` copy the selection; while you type into the page only Ctrl+Q closes it. It needs Chrome, Edge, Brave or Chromium (`OPENCODE_CHROME_BIN` names another). |
| `opencode-inline-ui/start-opencode-web.sh` | Starts and stops the service and proxy. install.sh links it as `~/.local/bin/opencode-web`. |
| `opencode-project-colors/` | Web only: colors gray project avatars from the theme's avatar palette (by initial letter, never red), loaded through inline-ui's Web bundle. Desktop 2.6+ colors avatars natively, so it is no longer in the plugin list. |
| `opencode-quota-bar/` | Desktop GUI (`gui/plugin.toml` + `gui/init.js`, which calls the server part through `Server.RpcAsync`) + server plugin showing Claude, ChatGPT and Antigravity quota windows, for the providers you're signed in to; the others don't appear. In the terminal (`tui/`) an icon under the message box shows what is left for the chosen model's provider; click it or type `/quota` for all of them. It reads the credentials those tools already store locally (`~/.claude`, `~/.codex`, `~/.gemini`, OpenCode's `auth.json`). |
| `opencode-tool-ui/` | Desktop GUI plugin (`gui/plugin.toml`): tool output cards, grouped Read/Grep/Glob rows and expandable shell output in a **Tool Output** side panel (`mod+shift+o`). The native app has no hook for replacing timeline tool rows, so the cards live in the panel. On phones the cards open in a bottom drawer. It also adds a summary under each finished turn, a bar with the current step and Stop while a turn runs, a **Jump to** list (messages, changes, failures), and the **Settings › Tools and replies** page, which has inline-ui's phone settings too. Terminal part (`tui/`): the same cards inside the chat, for Antigravity's tools and OpenCode's own (`tui/native.ts`), and each compaction as an accordion with its summary (`tui/compaction.ts`). `/tools-cards` turns both off. `/tools-settings` (Space o t) has all settings of these cards. One of them, off at first, is the **Details pane** (also `/tools-pane`): a click, Enter or `za` on a step shows it in a Rex pane on the right instead of under it, with its input above its output, file or changes. The pane is a program of its own (`tui/pane/`), run by OpenCode's Bun with `opencode-inline-ui`'s packages; `tui/details.ts` opens it and tells it over a socket what to show, and `tui/sections.ts` decides what there is of a step. Every step uses the same pane, and choosing the same step again closes it. The keyboard stays in the chat until you go to the pane as to any other in Rex (Ctrl+L here); its keys are listed at its bottom. Outside Rex, steps open in the chat. Attached PDFs and documents show their first page as a thumbnail that opens large (`tui/attachments.ts`), beside the pictures OpenCode shows itself; that needs `"experimental": { "rich_media": true }` in `cli.json`. `test/gallery.bun.ts` here and in `opencode-inline-ui` draw every card and widget to an HTML page. |
| `opencode-nvim/` | Neovim in an OpenCode terminal tab. `nvim/lua/ocnvim` (Lua glue) talks to `bridge/` (`oc-nvim`, Rust), which talks to the server plugin (`src/index.ts`: RPC and the agent's `nvim_*` tools) and the GUI plugin (a "Neovim" entry in the + menu and New tab page, file mentions into the message box). Point your Neovim config at `~/opencode-tools/opencode-nvim/nvim` (for lazy.nvim: `{ dir = ..., name = "ocnvim" }`) and call `require("ocnvim").setup({})`. To open files from tool cards in it, set **Settings › Tools and replies › Open files in** to Neovim; file types listed below that setting still open in the side panel (by default images, PDFs, 3D models, media, office documents and archives). In Rex, a Neovim links itself to the OpenCode terminal app in the same tab, never to one in another tab, and follows it as it changes sessions (`tui/` and `bridge/src/rex.rs`): what you mention lands in its message box, it shows Neovim's file and line, and `/nvim` goes to Neovim or opens one. It also suggests code when you stop typing for 0.3 s (`nvim/lua/ocnvim/complete.lua`, `bridge/src/complete.rs`): up to 3 options on top of blink.cmp's menu (`nvim/lua/ocnvim/blink.lua`; add them with `opts = function(_, opts) return require("ocnvim.blink").extend(opts) end`) and the best one as grey text, through your own subscriptions in OpenCode: ChatGPT first, then Claude, then Antigravity if one fails. The model sees your file and up to 8 matching pieces of the project from a search index that stays on your machine (`bridge/src/index.rs`); files that may hold secrets and what Git ignores are left out. `<Tab>` takes the grey one, `<C-l>` its next word, `<C-]>` hides it, and `<Enter>` takes what is selected in the menu, which is never an AI option unless you move to it. `setup({ complete = { delay = 300, options = 3 } })` changes the pause and the number. `:OcComplete` turns it on or off, `:OcCompleteModel` picks the model, `:OcCompleteStatus` shows what the last one was based on; `setup({ complete = false })` leaves it out. |
| `opencode-model-fallback/` | When the selected model's provider fails, the same turn carries on with the next of your primary, secondary and tertiary models, once round and back to the one it started on. Only for sessions already on one of the three. Choose them under **Settings › Model fallback**; they're kept on the server, so every device shares them. `src/policy.ts` decides (tested with `npm test`), `src/index.ts` acts on it from OpenCode's `retry` hook. Antigravity ends a turn that ran out of quota as a finished reply, so those are caught in the `experimental.idle` hook and the next model is asked to carry on. |
| `opencode-keys/` | Vim-style keys for OpenCode Desktop on a Mac, OpenCode Web in a desktop browser, and the terminal app. A label in the message box says which mode you are in: INSERT, NORMAL, VISUAL, V-LINE, TERMINAL or BROWSER. Escape (or Ctrl+[) leaves the message box and `i` goes back; a click or a scroll anywhere else leaves it too. In normal mode a cursor sits on the conversation and goes line by line over all text that is drawn: Vim's motions move it, Enter clicks what it is on, such as a tool call's header, `y` copies the paragraph, code block or tool call header it is in, `za`, `zo` and `zc` fold, open and close the step the cursor is in, or else the whole reply (`zM` and `zR` all replies): folded, a reply shows only its end, and while it runs only that it is working (on Desktop and Web this needs the proxy), `v` and `V` select, `s` puts the cursor anywhere by letters, `f` clicks anything by letters, `:` opens the command palette, Space lists OpenCode's shortcuts by group (`gui/leader.ts`), and `?` lists all keys. Plugins may run only some of OpenCode's commands, so the helper presses the shortcut of the others; a command without one can't be run from there. Hold ⌘ or ⌃ for a moment and every button and tab shows the key to press next, with a list of the shortcuts that have no button; in Neovim, holding ⌃ lists its own keys. Ctrl+H and Ctrl+L move between the sidebar, the conversation and the side panel; Neovim moves between its own splits first. `<` and `>` make a pane narrower or wider, also after Ctrl+W, and from inside Neovim with Ctrl+W when it has no split beside it. OpenCode keeps web pages in its browser from plugins, so `page/` is a small browser extension with `f` and the scroll keys for them: add it once under Settings > Browser with "Load from folder". Under **Settings › Shortcuts**, move **Stop session** from Escape to Ctrl+C, so Escape only leaves the message box, and clear **Focus input**, which otherwise takes Ctrl+L in the message box and in terminals. `gui/init.ts` catches keys and draws; `helper/` (`oc-keys`, Rust) reads the window through macOS accessibility, so OpenCode must be allowed under **Privacy & Security › Accessibility**. OpenCode keeps Escape in the message box from plugins, so the helper asks macOS about that one key while the box has the keyboard or something is selected. It also asks which modifier keys are down and how many key presses and clicks there were, never which keys. `gui/commands.ts` names the commands in the list, as plugins can't ask the app for them. On Web the proxy's `web/keys-web.js` does the helper's work inside the page, so the keys need the proxy there; phones don't get them, and holding ⌘ or ⌃, `S` and pane sizes are only for Desktop. Terminal part (`tui/`): the same modes and keys for the conversation in the terminal app, on any system and without the helper. It reads the screen as drawn, so it also works on cards and widgets. Enter clicks what the cursor is on, `:` opens the command palette, `/vim` turns it all off. Space takes the place of OpenCode's leader key, in normal mode only: it lists all shortcuts by group at the bottom of the window (`tui/leader.ts`), such as Space `s` `l` for the session list. OpenCode's own leader shortcuts must be off for that, as in `config/cli.json`; the command palette then shows these instead. Ctrl+H and Ctrl+L go to the left and right pane, also out of a terminal pane. OpenCode has a few shortcuts as fixed text, such as "esc interrupt"; `tui/labels.ts` puts the real ones there and follows changes to `cli.json`. If **Stop session** is still on Escape there, Escape does both. |
| `opencode-html/` | An MCP server (`html`, Rust). Its tool `html_show` is for what no `ui` widget can show: the model's own HTML, CSS and JavaScript, drawn in the chat in a sandboxed frame. The model gets your theme's colours as CSS variables, and what is already on screen changes with the theme. Things that come up again use a saved template, so they always look the same and later calls send only the data. An `issues` template for Jira-like cards comes with it; the others the model saves go to `~/.config/opencode/html-templates/<name>.html`, where you can edit or delete them. If you don't like how one looks, say so in the chat: the model reads it with `html_template`, changes it with `html_update` and shows the result. That also works for `issues`. The version before the last change is kept, so you can ask for it back. Frames can load libraries from jsDelivr, unpkg, cdnjs, esm.sh and Google Fonts, and nothing else; add `--allow https://…` to the command for more. Needs `experimental.mcp_apps`. Desktop draws the frame in the chat itself, so the Web proxy leaves these calls out of the tool cards it makes for Desktop. OpenCode Web doesn't draw such frames, so there the proxy lays them over the chat, without the addresses from `--allow`. |
| `opencode-pty-v2/` | Three-line wrapper that loads `opencode-pty/v2` (pinned to 0.4.0). It's needed because OpenCode reads a `pkg/subpath` plugin entry as a GitHub repository and only loads a package's `.` or `./server` export. |
| `config/opencode.json` | Template for `~/.config/opencode/opencode.json`. `__OPENCODE_SETUP_DIR__` and `__OPENCODE_CONFIG_DIR__` are filled in by install.sh. |
| `opencode-inline-ui/policy.md` | Instruction file telling every model and provider to answer with small ```` ```ui ```` blocks. |
| `config/cli.json` | OpenCode V2 UI preferences: azurite theme, `ctrl+w` interrupt, no leader key (`opencode-keys` has Space instead), word-wrapped diffs, hidden sidebar, thinking shown. |
| `config/web-proxy.env.example` | Proxy bind and upstream settings. |
| `install.sh` | Builds everything and installs the config (with backups). |

## Install (for an AI agent reproducing this setup)

Prerequisites: macOS (file previews use `sips`, `qlmanage` and `textutil`; everything else also works on Linux), OpenCode V2 ≥ 2.4 installed at `~/.opencode/bin/opencode`, Node.js ≥ 22 with npm, a Rust toolchain (edition 2024, so Rust ≥ 1.85) and git.

1. Clone the repo to a permanent location. The config stores absolute `file://` paths to it, so don't move it afterwards without re-running install.sh.
   ```bash
   git clone https://github.com/adityaU/opencode-setup.git ~/opencode-tools
   cd ~/opencode-tools
   ```
2. Run the installer. It runs `npm ci`, builds the GUI and Web bundles, `cargo build --release` the proxy and the Neovim bridge, installs the config files into `~/.config/opencode` (an existing file that would change is first copied to `<file>.bak-<timestamp>`), installs the impeccable skill and links `opencode-web`.
   ```bash
   ./install.sh                 # options: --skip-build, --skip-impeccable
   ```
   Set `OPENCODE_CONFIG_DIR=/some/dir` to install the config somewhere else.
3. Set the OpenCode service password. It's needed for Web and for anything other than loopback:
   ```bash
   ~/.opencode/bin/opencode service set password "<password>"
   ```
4. Start Web with widgets and open `http://127.0.0.1:4096`:
   ```bash
   opencode-web start      # also: stop [--all] | restart | status | fg
   ```
   To reach it from your LAN or Tailscale, set `OPENCODE_PROXY_BIND="0.0.0.0:4096"` in `~/.config/opencode/web-proxy.env` and run `opencode-web start` again.
5. Restart OpenCode Desktop. It loads the GUI plugins from `opencode.json` on its own; no proxy is needed for Desktop.

Adjust to taste in `~/.config/opencode/opencode.json`: `model` and `agent.compaction.model` assume a GitHub Copilot sign-in, and `opencode-antigravity-acp` assumes Google's `agy` CLI is installed. Remove whatever you don't use.

### Verify

```bash
~/.opencode/bin/opencode plugin list
```

You should see `opencode-inline-ui`, `opencode-quota-bar`, `opencode-tool-ui`, `opencode-nvim` and `opencode-pty` (all `local`), plus `plannotator` and `antigravity-acp`. Then:

- Ask any model for a status table. It should reply with a rendered ```` ```ui ```` table, not raw JSON.
- Run `ls --color=always` or `cargo build` through the agent. The shell card should show colors.
- `opencode-web status` should show the proxy running and the service URL.
- Plannotator registers `/plannotator-review`, `/plannotator-annotate`, `/plannotator-last` and `/plannotator-inbox`. The `pty_*` tools only appear in sessions started after the plugin loaded.

## How the pieces fit

```
Browser ──► opencode-web-proxy :4096 ──► OpenCode service :49374 (loopback)
              │  injects /_inline-ui/widget.{js,css} into HTML
              │  /_inline-ui/preview?path=… → file previews (Rust)
              └─ HTTP / SSE / WebSocket passthrough

OpenCode Desktop ──► loads ./gui-experimental (a gui/plugin.toml folder) of each local plugin as source
                     (file previews call the proxy at 127.0.0.1:4096 if it's running)
```

- **Auth:** the proxy adds no auth of its own. OpenCode's in-app password protects everything. `/_inline-ui/preview` checks the caller against the upstream `/api/config`. Only requests from a loopback peer, addressed to a loopback host and coming from a Desktop (`oc://`, `app://`) or loopback origin skip that check. Previews are limited to paths under `/Users`, `/home`, `/tmp` and `/Volumes`.
- **Widgets in both clients:** Desktop runs the GUI part through `ctx.AddCodeBlock` in the native plugin API (contract 1.23). Web has no GUI plugin host, so `src/webAdapter.tsx` mounts the same components onto OpenCode Web's DOM.
- **Shell color:** a `shell.create.before` hook sets `FORCE_COLOR`, `CLICOLOR`, `CARGO_TERM_COLOR`, `PY_COLORS`, `COLORTERM` and `TERM`. git and ls are deliberately left alone so piped output stays clean. A `tool.execute.after` hook strips ANSI codes from what the model reads and keeps the colored text (capped at 256k) in `metadata.ansiOutput`.
- **Buttons:** `src/callbackText.ts` turns a button's `callback_id` and payload into a plain sentence. Desktop sends it with `Composer.AttachNote` + `Composer.SendAttachment`. Web types it into the composer and presses Enter.

## Live data in widgets

Use `data.source` on any widget to load its data directly from the proxy. The
agent only writes the connection name, operation name and field mapping. For
example, once `status/services` is configured:

```ui
{
  "type": "table",
  "data": {
    "title": "Service status",
    "columns": ["Service", "State"],
    "source": { "connection": "status", "operation": "services", "refresh": 30 },
    "bind": { "rows": { "$each": "$.services", "$map": ["$.name", "$.state"] } }
  }
}
```

1. Copy `config/ui-sources.example.json` to `~/.config/opencode/ui-sources.json`
   (or set `OPENCODE_UI_SOURCES` to a different file in the proxy's environment).
   Replace the example hosts and operations with your own. The proxy rereads the
   file on request. The Desktop plugin also uses the local Web proxy for live data.
2. Give each connection a `base_url` and one or more named `operations`. Use
   `kind: "rest"` for a GET, `"graphql"` for a fixed query and its optional
   `variables`, or `"grpc"` for a unary read method and its optional JSON
   `request`. gRPC uses local `proto_files`/`import_paths` or server reflection
   when `proto_files` is omitted. Configure only read-only operations on an API
   you trust to return data suitable for everyone who can access this proxy.
3. Keep credentials outside chat and Git. `auth` can be `none`, `bearer`
   (`token`), `basic` (`username`, `password`), `header` or `query` (`name`,
   `value`), `cookie` (`value`), or `oauth2_client_credentials` (`token_url`,
   `client_id`, `client_secret`, optionally `scope` and `audience`). A secret
   value can reference `{"env":"VAR"}`, `{"file":"~/path"}` or
   `{"keychain":{"service":"name","account":"name"}}` on macOS. Start the proxy
   with access to those credentials. Use HTTPS for authenticated remote APIs.
4. Agents call `ui_sources_list` and `ui_sources_describe`. The latter uses a
   configured OpenAPI/Swagger response schema, protobuf descriptors, or
   infers the shape from the selected operation. It does not return record
   values. GraphQL's `data` envelope is removed before binding.

Response formats: JSON, NDJSON, CSV, TSV, XML, YAML, Prometheus/OpenMetrics and
plain text. MIME type selects the parser; set the REST operation's `format` to
override it. The model can't set destination URLs, request methods, GraphQL
documents, protobuf methods, or auth. The proxy doesn't follow redirects.

`bind` merges fields into the normal widget `data`. `$` names the current value
and `$$` names the whole response. Use dotted keys, bracket indexes or `[*]`
for lists. Templates support `$each`/`$map` with optional `$filter`, `$sort`,
`$limit`; `$count`, `$sum`, `$avg`, `$min`, `$max`, `$group`; `$keys`, `$values`,
`$entries`, `$first`, `$last`, `$join`; `$if`, `$text`, `$fmt`, and `$literal`.
Omit `refresh` for a manual refresh; automatic refresh runs while the widget is
visible and can be paused.

Generic standalone widgets include gauge, sparkline, heatmap, Sankey, Gantt, JSON,
logs, comparison, Kanban, countdown, command, slider, checklist, rating,
date/time and wizard. Charts also support scatter, histogram and stacking.

## Development

```bash
cd opencode-inline-ui
npm run typecheck && npm run build:web              # Desktop GUI typecheck + Web bundle
cd proxy && cargo clippy --all-targets -- -D warnings && cargo test && cargo build --release
cd .. && ./start-opencode-web.sh stop && ./start-opencode-web.sh start   # reload the proxy only
```

`opencode-web restart` restarts both the OpenCode service and the proxy. Desktop reloads a changed `gui/` folder from **Settings > Extensions > Plugins** (it asks to approve the plugin again whenever its files change).

The Rust proxy follows strict rules, enforced through `Cargo.toml` lints: no `unsafe`, no `unwrap`/`expect`/`panic!`/panicking indexing, and clippy-clean.

## Not included

Secrets and machine state stay out of this repo: `service.json` (the password), `web-proxy.env`, provider credentials, OpenCode's database and session state, and build output (`node_modules`, `dist`, `target`). Rebuild them locally with install.sh.
