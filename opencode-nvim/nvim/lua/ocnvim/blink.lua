---The AI options in blink.cmp's menu, together with what the language server and the others suggest.
---
---They come a second later than the rest, so they never take the selection: Enter keeps doing what it
---did before they came in. They are on top, one step up from the first other suggestion.
local M = {}

local ID = "opencode"

---Tells the menu's open list about new answers.
---@type fun()?
local listener
---The menu context that `offer` opened, which has only the AI options.
---@type integer?
local own
---Where `offer` opened the menu last, so that a closed one stays closed.
---@type string?
local offered

local function complete()
  return require("ocnvim.complete")
end

---blink's modules, only once blink itself is loaded.
local function loaded(name)
  return package.loaded["blink.cmp.completion." .. name]
end

---@param ctx blink.cmp.Context
---@param known table<string, true> Those the list has already
local function items(ctx, known)
  local row, col = ctx.cursor[1] - 1, ctx.cursor[2]
  local start = math.min(ctx.bounds.start_col - 1, col)
  local word = ctx.line:sub(start + 1, col)
  local found = {}
  for rank, left in ipairs(complete().fitting()) do
    if not known[left] then
      known[left] = true
      local text = word .. left
      local lines = vim.split(vim.trim(text), "\n", { plain = true })
      found[#found + 1] = {
        label = (left:sub(1, 1) == "\n" and "↵ " or "") .. lines[1],
        labelDetails = { description = #lines > 1 and ("+%d lines"):format(#lines - 1) or nil },
        filterText = text:match("^[^\n]+") or lines[1],
        sortText = ("%02d"):format(rank),
        kind_name = "OpenCode",
        kind_icon = "󰚩",
        kind_hl = "OcSuggestionKind",
        textEdit = {
          newText = text,
          -- In bytes, as blink takes it for items without a language server
          range = { start = { line = row, character = start }, ["end"] = { line = row, character = col } },
        },
        documentation = { kind = "markdown", value = ("```%s\n%s\n```"):format(vim.bo.filetype, text) },
      }
    end
  end
  return found
end

-- ── The source ─────────────────────────────────────────────────────────

local Source = {}

function M.new()
  return setmetatable({}, { __index = Source })
end

function Source:enabled()
  return complete().opts.enabled and vim.bo.buftype == ""
end

---blink hides the menu after such a character unless a source that names it has something.
function Source:get_trigger_characters()
  return { "." }
end

function Source:get_completions(ctx, callback)
  local known = {}
  local function answer()
    callback({ items = items(ctx, known), is_incomplete_forward = true, is_incomplete_backward = true })
  end
  answer()
  listener = answer
  return function()
    if listener == answer then
      listener = nil
    end
  end
end

-- ── Around the menu ────────────────────────────────────────────────────

---Whether the menu shows the selected suggestion in the text, which isn't typed then.
function M.previewing()
  local list = loaded("list")
  return list ~= nil and list.preview_undo ~= nil
end

---Puts new answers in the menu, and opens it if there is no word at the cursor for blink to do so.
function M.offer()
  local trigger = loaded("trigger")
  if not trigger then
    return
  end
  if trigger.context then
    if listener then
      listener()
    end
    return
  end
  local row, col = unpack(vim.api.nvim_win_get_cursor(0))
  local place = table.concat({ vim.api.nvim_get_current_buf(), vim.b.changedtick, row, col }, ":")
  if place == offered or vim.api.nvim_get_current_line():sub(col, col):match("[%w_]") then
    return
  end
  offered = place
  local ctx = trigger.show({ providers = { ID }, trigger_kind = "keyword", force = true })
  own = ctx and ctx.id
end

---Closes the menu if it has only the AI options.
function M.close()
  local trigger = loaded("trigger")
  if own and trigger and trigger.context and trigger.context.id == own then
    trigger.hide()
  end
end

---Takes the AI option that was chosen in the menu. False if it isn't one.
function M.accept_chosen()
  local list = loaded("list")
  local item = list and list.context and list.is_explicitly_selected and list.items[list.selected_item_idx or 0]
  if not item or item.source_id ~= ID then
    return false
  end
  return require("blink.cmp").accept() or false
end

---For blink's `completion.list.selection.preselect`: selects the first suggestion that isn't an AI option.
---@param ctx blink.cmp.Context
function M.preselect(ctx)
  local list = require("blink.cmp.completion.list")
  if not list.items[1] or list.items[1].source_id ~= ID then
    return true
  end
  vim.schedule(function()
    if list.context ~= ctx or list.is_explicitly_selected or list.selected_item_idx then
      return
    end
    for index, item in ipairs(list.items) do
      -- Without a word at the cursor Enter should only pick what the language server lists there
      if item.source_id ~= ID and (ctx.bounds.length > 0 or item.source_id == "lsp") then
        list.select(index, { auto_insert = false, is_explicit_selection = false })
        return
      end
    end
  end)
  return false
end

---Adds the AI options to blink.cmp's options; for its `opts` function in lazy.nvim.
---@param opts blink.cmp.Config
function M.extend(opts)
  opts = vim.tbl_deep_extend("force", opts, {
    completion = {
      -- Would be in the way of the grey text
      ghost_text = { enabled = false },
      list = { selection = { preselect = M.preselect } },
    },
    sources = {
      providers = { [ID] = { name = "OpenCode", module = "ocnvim.blink", async = true, score_offset = 100 } },
    },
  })
  opts.sources.default = vim.list_extend({ ID }, opts.sources.default or { "lsp", "path", "snippets", "buffer" })

  vim.api.nvim_set_hl(0, "OcSuggestionKind", { link = "Special", default = true })
  local group = vim.api.nvim_create_augroup("ocnvim.blink", { clear = true })
  vim.api.nvim_create_autocmd("InsertCharPre", {
    group = group,
    callback = function()
      -- A word begins: let blink open its menu anew, with all sources
      local trigger = loaded("trigger")
      if own and trigger and trigger.context and trigger.context.id == own and vim.v.char:match("[%w_]") then
        trigger.context = nil
      end
      own = nil
    end,
  })
  vim.api.nvim_create_autocmd("User", {
    group = group,
    pattern = "BlinkCmpAccept",
    callback = function()
      vim.schedule(complete().next)
    end,
  })
  return opts
end

return M
