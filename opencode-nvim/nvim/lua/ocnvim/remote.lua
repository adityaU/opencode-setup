---Answers the agent's `nvim_*` tool calls with editor state, or acts on the editor.
local M = {}

local MAX_LINES = 2000
local MAX_SELECTION = 200

local function absolute(path)
  if path:sub(1, 1) == "/" then
    return vim.fs.normalize(path)
  end
  return vim.fs.normalize(vim.fs.joinpath(vim.fn.getcwd(), path))
end

---The last or live visual selection in the current buffer.
local function selection()
  local mode = vim.fn.mode()
  local from, to
  if mode == "v" or mode == "V" or mode == "\22" then
    from, to = vim.fn.line("v"), vim.fn.line(".")
  else
    from, to = vim.fn.line("'<"), vim.fn.line("'>")
  end
  if from == 0 or to == 0 then
    return nil
  end
  if from > to then
    from, to = to, from
  end
  local lines = vim.api.nvim_buf_get_lines(0, from - 1, math.min(to, from + MAX_SELECTION - 1), false)
  return { from = from, to = to, live = mode ~= "n", text = table.concat(lines, "\n") }
end

local function diagnostics(buf)
  local out = {}
  for _, d in ipairs(vim.diagnostic.get(buf)) do
    if #out >= 50 then
      break
    end
    out[#out + 1] = {
      line = d.lnum + 1,
      column = d.col + 1,
      severity = vim.diagnostic.severity[d.severity],
      message = d.message,
      source = d.source,
    }
  end
  return out
end

---A normal file window to show things in, so a terminal or sidebar is never replaced.
local function editor_window()
  local current = vim.api.nvim_get_current_win()
  local function usable(win)
    local buf = vim.api.nvim_win_get_buf(win)
    return vim.bo[buf].buftype == "" and vim.api.nvim_win_get_config(win).relative == ""
  end
  if usable(current) then
    return current
  end
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    if usable(win) then
      return win
    end
  end
  return current
end

function M.context()
  local buf = vim.api.nvim_get_current_buf()
  local cursor = vim.api.nvim_win_get_cursor(0)
  local buffers = {}
  for _, b in ipairs(vim.api.nvim_list_bufs()) do
    local name = vim.api.nvim_buf_get_name(b)
    if vim.bo[b].buflisted and name ~= "" and vim.bo[b].buftype == "" then
      buffers[#buffers + 1] = { path = name, modified = vim.bo[b].modified }
    end
  end
  local visible = {}
  for _, win in ipairs(vim.api.nvim_tabpage_list_wins(0)) do
    local name = vim.api.nvim_buf_get_name(vim.api.nvim_win_get_buf(win))
    if name ~= "" then
      visible[#visible + 1] = name
    end
  end
  return {
    cwd = vim.fn.getcwd(),
    file = vim.api.nvim_buf_get_name(buf),
    filetype = vim.bo[buf].filetype,
    modified = vim.bo[buf].modified,
    cursor = { line = cursor[1], column = cursor[2] + 1 },
    mode = vim.fn.mode(),
    selection = selection(),
    visible = visible,
    buffers = buffers,
    diagnostics = diagnostics(buf),
  }
end

function M.open(args)
  if type(args.path) ~= "string" or args.path == "" then
    return { error = "path is required" }
  end
  local path = absolute(args.path)
  local win = editor_window()
  vim.api.nvim_set_current_win(win)
  vim.cmd.edit(vim.fn.fnameescape(path))
  local line = math.max(1, math.min(tonumber(args.line) or 1, vim.api.nvim_buf_line_count(0)))
  local column = math.max(0, (tonumber(args.column) or 1) - 1)
  vim.api.nvim_win_set_cursor(win, { line, column })
  vim.cmd("normal! zz")
  return { opened = path, line = line }
end

---A view attached to the terminal after Neovim drew: paint the whole screen again.
function M.redraw()
  vim.schedule(function()
    vim.cmd("mode")
  end)
  return { redrawn = true }
end

function M.buffer(args)
  if type(args.path) ~= "string" or args.path == "" then
    return { error = "path is required" }
  end
  local buf = vim.fn.bufnr(absolute(args.path))
  if buf <= 0 or not vim.api.nvim_buf_is_loaded(buf) then
    return { error = "That file is not open in Neovim; read it from disk instead." }
  end
  local total = vim.api.nvim_buf_line_count(buf)
  local lines = vim.api.nvim_buf_get_lines(buf, 0, math.min(total, MAX_LINES), false)
  return {
    path = vim.api.nvim_buf_get_name(buf),
    modified = vim.bo[buf].modified,
    lines = total,
    truncated = total > MAX_LINES,
    text = table.concat(lines, "\n"),
  }
end

-- Neovim's own, where nothing else is mapped to them.
local BUILTIN = {
  ["<C-D>"] = "Half a page down",
  ["<C-U>"] = "Half a page up",
  ["<C-O>"] = "Back to the last place",
  ["<C-I>"] = "Forward again",
  ["<C-R>"] = "Redo",
  ["<C-V>"] = "Select a block",
  ["<C-W>"] = "Windows",
}

---The keys with a modifier that work in this mode and buffer, for the overlay OpenCode shows while Ctrl is held.
function M.keys()
  local mode = vim.api.nvim_get_mode().mode:sub(1, 1):lower()
  mode = (mode == "v" or mode == "\22") and "x" or mode
  local titles = mode == "n" and vim.deepcopy(BUILTIN) or {}
  -- A buffer's own come last, as they win
  for _, maps in ipairs({ vim.api.nvim_get_keymap(mode), vim.api.nvim_buf_get_keymap(0, mode) }) do
    for _, map in ipairs(maps) do
      if map.desc and not map.desc:match("^:help") and map.lhs:match("^<%a%-.*>$") then
        titles[map.lhs] = map.desc
      end
    end
  end
  local keys = {}
  for lhs, title in pairs(titles) do
    keys[#keys + 1] = { keys = lhs, title = title }
  end
  return { keys = keys }
end

---@param method string
---@param args table
function M.handle(method, args)
  local handler = ({ context = M.context, open = M.open, buffer = M.buffer, redraw = M.redraw, keys = M.keys })[method]
  if not handler then
    return { error = "unknown method " .. tostring(method) }
  end
  return handler(args)
end

return M
