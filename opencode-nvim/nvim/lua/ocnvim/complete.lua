---Suggestions while typing: a few options in blink.cmp's menu (`ocnvim.blink`), the best one also as
---grey text at the cursor. The Rust bridge gathers the context and asks the model through OpenCode;
---this module decides when to ask and shows the grey text.
local M = {}

---@class ocnvim.CompleteOpts
---@field enabled? boolean
---@field models? string[] `provider/model#variant`, in the order to try them; the next one when one fails.
---@field delay? integer Milliseconds without typing before it asks.
---@field options? integer How many different suggestions to ask for, 5 at most.
---@field accept? string Insert-mode key that takes it all. In LazyVim its own <Tab> does.
---@field accept_word? string Insert-mode key that takes the next word.
---@field dismiss? string Insert-mode key that hides the suggestion.
M.opts = {
  enabled = true,
  models = { "openai/gpt-6-luna-fast#none", "claude-agent/haiku#low", "antigravity-acp/gemini-4-hydrogen#low" },
  delay = 300,
  options = 3,
  accept = "<Tab>",
  accept_word = "<C-l>",
  dismiss = "<C-]>",
}

local LINES_BEFORE, LINES_AFTER, RECENT, KEPT = 200, 60, 8, 12
local ns = vim.api.nvim_create_namespace("ocnvim.complete")
local timer = assert((vim.uv or vim.loop).new_timer())

---A suggestion or question belongs to a place: `prefix` is the line up to it, `above` the line before.
---@class ocnvim.Place
---@field buf integer
---@field row integer
---@field col integer
---@field prefix string
---@field above string

---@class ocnvim.Suggestion
---@field place ocnvim.Place
---@field text string

---@type ocnvim.Suggestion?
local current
---Answers that came lately, best and newest first. They may still fit after more typing.
---@type ocnvim.Suggestion[]
local ready = {}
---@type string? The part of `current` that is shown, which is what is still missing.
local shown
---Where it asked last, so that it doesn't ask twice.
---@type string?
local asked

local function settings_file()
  return vim.fs.joinpath(vim.fn.stdpath("state"), "ocnvim-complete.json")
end

local function save()
  vim.fn.writefile({ vim.json.encode({ enabled = M.opts.enabled, model = M.opts.models[1] }) }, settings_file())
end

local function hide()
  if shown and current and vim.api.nvim_buf_is_valid(current.place.buf) then
    vim.api.nvim_buf_clear_namespace(current.place.buf, ns, 0, -1)
  end
  shown = nil
end

local function clear()
  hide()
  current = nil
end

---What was typed since `place`, or nil if the cursor is elsewhere or the line changed before it.
---@param place ocnvim.Place
local function typed_since(place)
  if vim.api.nvim_get_current_buf() ~= place.buf then
    return nil
  end
  local row, col = unpack(vim.api.nvim_win_get_cursor(0))
  row = row - 1
  if row < place.row or (row == place.row and col < place.col) then
    return nil
  end
  local above = place.row > 0 and vim.api.nvim_buf_get_lines(place.buf, place.row - 1, place.row, false)[1] or ""
  local line = vim.api.nvim_buf_get_lines(place.buf, place.row, place.row + 1, false)[1] or ""
  if above ~= place.above or line:sub(1, place.col) ~= place.prefix then
    return nil
  end
  return table.concat(vim.api.nvim_buf_get_text(place.buf, place.row, place.col, row, col, {}), "\n")
end

---What is left of a suggestion after what was typed, or nil if it doesn't fit.
---@param suggestion ocnvim.Suggestion
local function missing(suggestion)
  local typed = typed_since(suggestion.place)
  if typed and #typed < #suggestion.text and suggestion.text:sub(1, #typed) == typed then
    return suggestion.text:sub(#typed + 1)
  end
end

---What is left of the suggestions that fit at the cursor, without repeats, the shown one first.
---@return string[]
function M.fitting()
  local all = {}
  for _, suggestion in ipairs(vim.list_extend({ current }, ready)) do
    local left = missing(suggestion)
    if left and not vim.tbl_contains(all, left) and #all < M.opts.options then
      all[#all + 1] = left
    end
  end
  return all
end

---Shows the current suggestion, or else another one that fits. False if none does.
local function show()
  local left = current and missing(current)
  for _, suggestion in ipairs(ready) do
    if left then
      break
    end
    current = suggestion
    left = missing(suggestion)
  end
  if not left then
    clear()
    return false
  end
  hide()
  shown = left
  local row, col = unpack(vim.api.nvim_win_get_cursor(0))
  local lines = vim.split(shown, "\n", { plain = true })
  local below = {}
  for i = 2, #lines do
    -- Virtual lines don't expand tabs
    local text = lines[i]:gsub("\t", (" "):rep(vim.fn.shiftwidth()))
    below[#below + 1] = { { text == "" and " " or text, "OcSuggestion" } }
  end
  vim.api.nvim_buf_set_extmark(current.place.buf, ns, row - 1, col, {
    virt_text = { { lines[1], "OcSuggestion" } },
    virt_text_pos = "inline",
    virt_lines = #below > 0 and below or nil,
    hl_mode = "combine",
  })
  return true
end

local function wanted()
  return M.opts.enabled
    and vim.api.nvim_get_mode().mode == "i"
    and vim.bo.buftype == ""
    and vim.bo.modifiable
    and vim.api.nvim_buf_get_name(0) ~= ""
    and vim.b.ocnvim_complete ~= false
    and vim.fn.reg_recording() == ""
    and not (vim.snippet and vim.snippet.active())
end

---The files the user was in last, besides this one.
local function recent(buf)
  local infos = vim.tbl_filter(function(info)
    return info.bufnr ~= buf and info.name ~= "" and vim.bo[info.bufnr].buftype == ""
  end, vim.fn.getbufinfo({ bufloaded = 1 }))
  table.sort(infos, function(a, b)
    return a.lastused > b.lastused
  end)
  return vim.tbl_map(function(info)
    return info.name
  end, vim.list_slice(infos, 1, RECENT))
end

---Asks what belongs at the cursor.
local function ask()
  -- One that fits is no choice
  if not wanted() or #M.fitting() > 1 then
    return
  end
  local buf = vim.api.nvim_get_current_buf()
  local row, col = unpack(vim.api.nvim_win_get_cursor(0))
  row = row - 1
  local line = vim.api.nvim_get_current_line()
  local key = table.concat({ buf, vim.api.nvim_buf_get_changedtick(buf), row, col }, ":")
  -- In the middle of a word there is nothing to add
  if key == asked or line:sub(col + 1, col + 1):match("[%w_]") then
    return
  end
  asked = key
  local top = math.max(0, row - LINES_BEFORE)
  local before = vim.api.nvim_buf_get_lines(buf, top, row, false)
  ---@type ocnvim.Place
  local place = { buf = buf, row = row, col = col, prefix = line:sub(1, col), above = before[#before] or "" }
  before[#before + 1] = place.prefix
  local after = vim.api.nvim_buf_get_lines(buf, row + 1, row + 1 + LINES_AFTER, false)
  table.insert(after, 1, line:sub(col + 1))
  local files = recent(buf)
  require("ocnvim").request({
    op = "complete",
    path = vim.api.nvim_buf_get_name(buf),
    language = vim.bo[buf].filetype,
    before = table.concat(before, "\n"),
    after = table.concat(after, "\n"),
    first = top + 1,
    options = M.opts.options,
    recent = #files > 0 and files or nil,
    models = M.opts.models,
  }, function(ok, data)
    if not ok then
      if data ~= "superseded" then
        M.last = { error = data }
      end
      return
    end
    M.last = data
    if #data.texts == 0 or not wanted() then
      return
    end
    local answers = vim.tbl_map(function(text)
      return { place = place, text = text }
    end, data.texts)
    ready = vim.list_slice(vim.list_extend(answers, ready), 1, KEPT)
    -- What was typed in the meantime may still fit
    if not require("ocnvim.blink").previewing() and show() then
      require("ocnvim.blink").offer()
    end
  end)
end

---@param delay? integer
local function typed(delay)
  timer:stop()
  if not wanted() then
    return clear()
  end
  if require("ocnvim.blink").previewing() then
    -- The menu shows its choice in the text itself
    return hide()
  end
  show()
  if #M.fitting() < 2 then
    timer:start(delay or M.opts.delay, 0, vim.schedule_wrap(ask))
  end
end

---Asks without waiting for a pause, as after taking a suggestion.
function M.next()
  typed(10)
end

function M.visible()
  return shown ~= nil
end

---@param text string
local function insert(text)
  local row, col = unpack(vim.api.nvim_win_get_cursor(0))
  local lines = vim.split(text, "\n", { plain = true })
  vim.api.nvim_buf_set_text(0, row - 1, col, row - 1, col, lines)
  vim.api.nvim_win_set_cursor(0, { row + #lines - 1, #lines == 1 and col + #text or #lines[#lines] })
end

---Takes the suggestion, or only its next word. False if there is none.
---@param word? boolean
function M.accept(word)
  if not shown then
    return false
  end
  local text = word and (shown:match("^%s*[%w_]+") or shown:match("^%s*[^%w%s_]+") or shown) or shown
  -- Keys that insert text run while the buffer is locked
  vim.schedule(function()
    -- An undo step of its own
    vim.api.nvim_feedkeys(vim.api.nvim_replace_termcodes("<C-g>u", true, false, true), "n", false)
    clear()
    insert(text)
    M.next()
  end)
  return true
end

function M.toggle()
  M.opts.enabled = not M.opts.enabled
  clear()
  save()
  vim.notify("Suggestions while typing are " .. (M.opts.enabled and "on" or "off"), vim.log.levels.INFO, { title = "OpenCode" })
end

---Puts another of the models first.
function M.pick_model()
  vim.ui.select(M.opts.models, { prompt = "Model for suggestions" }, function(choice)
    if choice then
      M.prefer(choice)
      save()
    end
  end)
end

function M.prefer(model)
  local rest = vim.tbl_filter(function(other)
    return other ~= model
  end, M.opts.models)
  M.opts.models = vim.list_extend({ model }, rest)
end

---Says what the last answer came from, for when suggestions stay away.
function M.status()
  local last = M.last
  local text = "Suggestions " .. (M.opts.enabled and "on" or "off") .. "\n" .. M.opts.models[1]
  if last and last.error then
    text = text .. "\nLast failed: " .. last.error
  elseif last then
    text = text .. ("\nLast: %d ms"):format(last.ms) .. (last.model ~= M.opts.models[1] and " from " .. last.model or "")
    if #last.used > 0 then
      text = text .. "\nAlso saw:\n  " .. table.concat(vim.fn.uniq(vim.fn.sort(last.used)), "\n  ")
    end
  end
  vim.notify(text, vim.log.levels.INFO, { title = "OpenCode" })
end

---@param opts? ocnvim.CompleteOpts
function M.setup(opts)
  M.opts = vim.tbl_extend("force", M.opts, opts or {})
  if vim.fn.filereadable(settings_file()) == 1 then
    local ok, saved = pcall(vim.json.decode, table.concat(vim.fn.readfile(settings_file()), "\n"))
    if ok and type(saved) == "table" then
      M.opts.enabled = saved.enabled ~= false
      if vim.tbl_contains(M.opts.models, saved.model) then
        M.prefer(saved.model)
      end
    end
  end

  local function colour()
    vim.api.nvim_set_hl(0, "OcSuggestion", { link = "Comment", default = true })
  end
  colour()

  local group = vim.api.nvim_create_augroup("ocnvim.complete", { clear = true })
  local function on(events, callback)
    vim.api.nvim_create_autocmd(events, { group = group, callback = callback })
  end
  on("ColorScheme", colour)
  on({ "TextChangedI", "TextChangedP", "CursorMovedI", "InsertEnter" }, function()
    typed()
  end)
  on({ "InsertLeave", "BufLeave" }, function()
    timer:stop()
    asked, ready = nil, {}
    clear()
  end)
  -- Reads the project before the first suggestion is needed
  on({ "BufReadPost", "InsertEnter" }, function(event)
    if M.opts.enabled and vim.bo[event.buf].buftype == "" and event.match ~= "" then
      require("ocnvim").request({ op = "warm", path = vim.api.nvim_buf_get_name(event.buf) })
    end
  end)
  on("BufWritePost", function(event)
    if M.opts.enabled and vim.bo[event.buf].buftype == "" then
      require("ocnvim").request({ op = "saved", path = vim.api.nvim_buf_get_name(event.buf) })
    end
  end)

  local map = vim.keymap.set
  if _G.LazyVim then
    -- Its <Tab> also handles snippets and the completion menu
    LazyVim.cmp.actions.ai_accept = function()
      return require("ocnvim.blink").accept_chosen() or M.accept() or nil
    end
  elseif M.opts.accept then
    map("i", M.opts.accept, function()
      return M.accept() and "" or M.opts.accept
    end, { expr = true, desc = "Accept the suggestion" })
  end
  if M.opts.accept_word then
    map("i", M.opts.accept_word, function()
      -- Without a suggestion the key would only insert a control character
      M.accept(true)
      return ""
    end, { expr = true, desc = "Accept the suggestion's next word" })
  end
  if M.opts.dismiss then
    map("i", M.opts.dismiss, function()
      if M.visible() then
        vim.schedule(function()
          ready = {}
          clear()
          require("ocnvim.blink").close()
        end)
        return ""
      end
      return M.opts.dismiss
    end, { expr = true, desc = "Hide the suggestion" })
  end

  local command = vim.api.nvim_create_user_command
  command("OcComplete", M.toggle, { desc = "Turn suggestions while typing on or off" })
  command("OcCompleteModel", M.pick_model, { desc = "Pick the model for suggestions" })
  command("OcCompleteStatus", M.status, { desc = "Show how the last suggestion came about" })
end

return M
