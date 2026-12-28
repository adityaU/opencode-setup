---Neovim side of the OpenCode integration. Thin glue around the `oc-nvim` Rust bridge,
---which talks to the OpenCode server; this module only maps keys, runs commands and
---applies what the bridge reports (reloads, quickfix, statusline, notifications).
local M = {}

local uv = vim.uv or vim.loop

---@class ocnvim.Opts
---@field bin? string Path to the `oc-nvim` binary.
---@field keymaps? boolean Set the default keymaps (`go`, `goo`, `<C-a>`, `<C-x>`, `<C-h/j/k/l>`).
---@field notify? boolean Show turn and permission notifications.
---@field quickfix? boolean Fill a quickfix list with each turn's changed hunks.
---@field complete? ocnvim.CompleteOpts|false Suggestions while typing.
M.opts = { keymaps = true, notify = true, quickfix = true, complete = {} }

---`tui` is the Rex block of the OpenCode terminal app this Neovim is linked to, in the same tab.
---@type { job: integer?, session: string?, tui: string?, instance: string?, server: string?, activity: string, next_id: integer, waiting: table<integer, fun(ok: boolean, data: any)>, partial: string }
M.state = { job = nil, session = nil, instance = nil, server = nil, activity = "idle", next_id = 0, waiting = {}, partial = "" }

local function root()
  local source = debug.getinfo(1, "S").source:sub(2)
  -- <repo>/nvim/lua/ocnvim/init.lua → <repo>
  return vim.fn.fnamemodify(source, ":p:h:h:h:h")
end

local function notify(message, level)
  if M.opts.notify then
    vim.schedule(function()
      vim.notify(message, level or vim.log.levels.INFO, { title = "OpenCode" })
    end)
  end
end

---Sends one request to the bridge; `done(ok, data)` runs with its reply.
---@param request table
---@param done? fun(ok: boolean, data: any)
function M.request(request, done)
  if not M.state.job then
    if done then
      done(false, "oc-nvim is not running")
    end
    return
  end
  M.state.next_id = M.state.next_id + 1
  request.id = M.state.next_id
  if done then
    M.state.waiting[request.id] = done
  end
  vim.fn.chansend(M.state.job, vim.json.encode(request) .. "\n")
end

local function report(ok, data)
  if not ok then
    notify(tostring(data), vim.log.levels.WARN)
  end
end

-- ── Events from the bridge ─────────────────────────────────────────────

local function absolute(path)
  if path:sub(1, 1) == "/" then
    return path
  end
  return vim.fs.normalize(vim.fs.joinpath(vim.fn.getcwd(), path))
end

local handlers = {}

function handlers.reply(event)
  local done = M.state.waiting[event.id]
  M.state.waiting[event.id] = nil
  if done then
    done(event.ok, event.data)
  end
end

function handlers.connected(event)
  M.state.session = event.session ~= vim.NIL and event.session or nil
  M.state.tui = event.tui ~= vim.NIL and event.tui or nil
  M.state.activity = "idle"
  M.state.instance = event.instance
  M.state.server = event.server
  vim.cmd.redrawstatus()
  M.report_focus(true)
end

function handlers.status(event)
  M.state.activity = event.state
  vim.cmd.redrawstatus()
end

function handlers.edited(event)
  for _, file in ipairs(event.files or {}) do
    local buf = vim.fn.bufnr(absolute(file))
    if buf > 0 and vim.api.nvim_buf_is_loaded(buf) and not vim.bo[buf].modified then
      vim.cmd.checktime(buf)
    end
  end
end

function handlers.turn(event)
  if not M.opts.quickfix then
    return
  end
  local items = {}
  for _, hunk in ipairs(event.hunks or {}) do
    items[#items + 1] = { filename = absolute(hunk.file), lnum = hunk.line, text = hunk.text }
  end
  vim.fn.setqflist({}, " ", { title = "OpenCode (turn " .. os.date("%H:%M:%S") .. ")", items = items })
  notify(("%d changed hunk%s in the quickfix list (:copen)"):format(#items, #items == 1 and "" or "s"))
end

function handlers.notice(event)
  notify(event.message, event.level == "warn" and vim.log.levels.WARN or vim.log.levels.INFO)
end

function handlers.request(event)
  local ok, result = pcall(require("ocnvim.remote").handle, event.method, event.args or {})
  if not ok then
    result = { error = tostring(result) }
  end
  M.request({ op = "respond", request = event.request, result = result })
end

function handlers.enter(event)
  require("ocnvim.nav").enter(event.from)
end

local last_error
function handlers.error(event)
  if event.message ~= last_error then
    last_error = event.message
    notify(event.message, vim.log.levels.WARN)
  end
end

local function on_stdout(_, chunks)
  if not chunks then
    return
  end
  chunks[1] = M.state.partial .. chunks[1]
  M.state.partial = table.remove(chunks)
  for _, line in ipairs(chunks) do
    if line ~= "" then
      local ok, event = pcall(vim.json.decode, line)
      local handler = ok and type(event) == "table" and handlers[event.ev]
      if handler then
        handler(event)
      end
    end
  end
end

-- ── Bridge lifecycle ───────────────────────────────────────────────────

function M.start()
  if M.state.job then
    return
  end
  local bin = M.opts.bin or vim.fs.joinpath(root(), "bridge", "target", "release", "oc-nvim")
  if vim.fn.executable(bin) ~= 1 then
    notify("oc-nvim not found at " .. bin .. " (run `cargo build --release` in bridge/)", vim.log.levels.WARN)
    return
  end
  M.state.partial = ""
  M.state.job = vim.fn.jobstart({ bin, "serve", "--pid", tostring(vim.fn.getpid()), "--cwd", vim.fn.getcwd() }, {
    on_stdout = on_stdout,
    on_exit = function(job)
      -- A restarted bridge's old job exits after the new one started.
      if M.state.job == job then
        M.state.job = nil
        M.state.session = nil
        M.state.tui = nil
        vim.cmd.redrawstatus()
      end
    end,
  })
  if M.state.job <= 0 then
    M.state.job = nil
  end
end

function M.stop()
  if M.state.job then
    vim.fn.jobstop(M.state.job)
    M.state.job = nil
  end
end

-- ── Neovim → OpenCode ─────────────────────────────────────────────────

local function relative(path)
  local cwd = vim.fn.getcwd() .. "/"
  return path:sub(1, #cwd) == cwd and path:sub(#cwd + 1) or path
end

---Attaches `path` (optionally lines `from`-`to`) to the session's message box.
function M.mention(path, from, to)
  if path == "" then
    return
  end
  local preview
  if from and to then
    local buf = vim.fn.bufnr(path)
    if buf > 0 then
      preview = table.concat(vim.api.nvim_buf_get_lines(buf, from - 1, math.min(to, from + 19), false), "\n")
    end
  end
  M.request({ op = "mention", path = path, from = from, to = to, preview = preview }, report)
end

---`go{motion}` / visual `go`: mention the covered lines.
function M.operator()
  vim.o.operatorfunc = "v:lua.require'ocnvim'.opfunc"
  return "g@"
end

function M.opfunc()
  local from = vim.api.nvim_buf_get_mark(0, "[")[1]
  local to = vim.api.nvim_buf_get_mark(0, "]")[1]
  M.mention(vim.api.nvim_buf_get_name(0), from, to)
end

---The visual selection or current line as a fenced snippet for a prompt.
local function snippet(from, to)
  local path = vim.api.nvim_buf_get_name(0)
  if path == "" then
    return ""
  end
  local lines = vim.api.nvim_buf_get_lines(0, from - 1, to, false)
  local where = from == to and ("%s:%d"):format(relative(path), from) or ("%s:%d-%d"):format(relative(path), from, to)
  return ("\n\n%s\n```%s\n%s\n```"):format(where, vim.bo.filetype, table.concat(lines, "\n"))
end

---Asks the session a question, with the visual selection (or cursor line) attached.
function M.ask(opts)
  opts = opts or {}
  local from, to
  if opts.range and opts.range > 0 then
    from, to = opts.line1, opts.line2
  else
    local mode = vim.fn.mode()
    if mode == "v" or mode == "V" or mode == "\22" then
      from, to = vim.fn.line("v"), vim.fn.line(".")
      if from > to then
        from, to = to, from
      end
      vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<Esc>", true, false, true), "n", false)
    end
  end
  local context = from and snippet(from, to) or ""
  local function send(question)
    if question and question ~= "" then
      M.request({ op = "ask", text = question .. context }, report)
    end
  end
  if opts.args and opts.args ~= "" then
    send(opts.args)
  else
    vim.ui.input({ prompt = "Ask OpenCode: " }, send)
  end
end

---Sends the buffer's diagnostics and asks the agent to fix them.
function M.fix()
  local path = vim.api.nvim_buf_get_name(0)
  local items = {}
  for _, d in ipairs(vim.diagnostic.get(0)) do
    local severity = vim.diagnostic.severity[d.severity] or "INFO"
    items[#items + 1] = ("- line %d [%s] %s%s"):format(d.lnum + 1, severity, d.message, d.source and (" (" .. d.source .. ")") or "")
  end
  if #items == 0 then
    notify("No diagnostics in this buffer")
    return
  end
  M.request({ op = "ask", text = ("Fix these diagnostics in %s:\n%s"):format(relative(path), table.concat(items, "\n")) }, report)
end

function M.interrupt()
  M.request({ op = "interrupt" }, report)
end

---Picks which session this Neovim talks to.
function M.pick_session()
  M.request({ op = "sessions" }, function(ok, sessions)
    if not ok then
      return report(ok, sessions)
    end
    vim.schedule(function()
      vim.ui.select(sessions, {
        prompt = "OpenCode session",
        format_item = function(item)
          local mark = item.id == M.state.session and "● " or "  "
          return mark .. (item.title ~= "" and item.title or item.id)
        end,
      }, function(choice)
        if choice then
          M.request({ op = "bind", session = choice.id }, report)
        end
      end)
    end)
  end)
end

local last_focus = ""
---Tells the session where the cursor is; `again` also when it was told before.
function M.report_focus(again)
  if again then
    last_focus = ""
  end
  local path = vim.api.nvim_buf_get_name(0)
  if vim.bo.buftype ~= "" or path == "" then
    return
  end
  local line = vim.fn.line(".")
  local key = path .. ":" .. line
  if key ~= last_focus then
    last_focus = key
    M.request({ op = "focus", file = path, line = line })
  end
end

---Statusline component: the session's activity, or nothing when not connected.
function M.statusline()
  if not M.state.session then
    -- OpenCode is on its home screen
    return M.state.tui and "○ oc" or ""
  end
  local icons = { idle = "● oc", busy = "◐ oc working", waiting = "◆ oc waiting" }
  return icons[M.state.activity] or "● oc"
end

---Moves to the split in `dir`, or into OpenCode from the edge split.
function M.navigate(dir)
  require("ocnvim.nav").move(dir)
end

---Hands the keyboard to OpenCode's message box from any split.
function M.navigate_out()
  if M.state.tui then
    return require("ocnvim.nav").rex_focus(M.state.tui)
  end
  M.request({ op = "navigate", dir = "h" }, report)
end

-- ── Setup ─────────────────────────────────────────────────────────────

local function command(name, fn, opts)
  vim.api.nvim_create_user_command(name, fn, opts or {})
end

---@param opts? ocnvim.Opts
function M.setup(opts)
  M.opts = vim.tbl_deep_extend("force", M.opts, opts or {})

  command("OcAsk", function(o)
    M.ask(o)
  end, { nargs = "*", range = true, desc = "Ask OpenCode (with the selected lines)" })
  command("OcFix", M.fix, { desc = "Ask OpenCode to fix this buffer's diagnostics" })
  command("OcStop", M.interrupt, { desc = "Stop OpenCode's running turn" })
  command("OcSession", M.pick_session, { desc = "Pick the OpenCode session for this Neovim" })
  command("OcMention", function(o)
    local path = vim.api.nvim_buf_get_name(0)
    if o.range > 0 then
      M.mention(path, o.line1, o.line2)
    else
      M.mention(path)
    end
  end, { range = true, desc = "Attach this file (or lines) to OpenCode's message box" })
  command("OcRestart", function()
    M.stop()
    M.start()
  end, { desc = "Restart the oc-nvim bridge" })

  if M.opts.keymaps then
    local map = vim.keymap.set
    map("n", "goo", function()
      return M.operator() .. "_"
    end, { expr = true, desc = "Mention line to OpenCode" })
    map({ "n", "x" }, "go", M.operator, { expr = true, desc = "Mention motion to OpenCode" })
    map({ "n", "x" }, "<C-a>", function()
      M.ask()
    end, { desc = "Ask OpenCode" })
    map({ "n", "x" }, "<C-x>", function()
      vim.ui.select({ "Ask", "Fix diagnostics", "Mention file", "Stop turn", "Pick session" }, { prompt = "OpenCode" }, function(choice)
        local actions = {
          ["Ask"] = M.ask,
          ["Fix diagnostics"] = M.fix,
          ["Mention file"] = function()
            M.mention(vim.api.nvim_buf_get_name(0))
          end,
          ["Stop turn"] = M.interrupt,
          ["Pick session"] = M.pick_session,
        }
        if choice then
          actions[choice]()
        end
      end)
    end, { desc = "OpenCode actions" })
    local function nav_keys()
      for dir, where in pairs({ h = "left", j = "down", k = "up", l = "right" }) do
        map({ "n", "x" }, "<C-" .. dir .. ">", function()
          M.navigate(dir)
        end, { desc = "Go " .. where .. ", to a split or OpenCode" })
      end
    end
    for _, key in ipairs({ "<", ">" }) do
      map("n", "<C-w>" .. key, function()
        require("ocnvim.nav").resize(key)
      end, { desc = "Resize split or OpenCode pane" })
    end
    nav_keys()
    -- LazyVim maps <C-h/j/k/l> to window moves on VeryLazy; take them back afterwards.
    vim.api.nvim_create_autocmd("User", {
      pattern = "VeryLazy",
      once = true,
      callback = function()
        vim.schedule(nav_keys)
      end,
    })
  end

  local group = vim.api.nvim_create_augroup("ocnvim", { clear = true })
  vim.api.nvim_create_autocmd({ "BufEnter", "CursorHold", "FocusGained" }, {
    group = group,
    callback = function()
      M.report_focus()
    end,
  })
  vim.api.nvim_create_autocmd("FocusGained", {
    group = group,
    callback = function()
      -- Panes may have moved, or another OpenCode may be beside this one now
      if vim.env.REX_BLOCK then
        M.request({ op = "locate" })
      end
      M.report_focus(true)
    end,
  })
  vim.api.nvim_create_autocmd("VimLeavePre", { group = group, callback = M.stop })

  if M.opts.complete then
    require("ocnvim.complete").setup(M.opts.complete)
  end

  M.start()
end

return M
