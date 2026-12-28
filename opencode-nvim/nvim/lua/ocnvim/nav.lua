---`Ctrl-h/j/k/l` across Neovim splits and OpenCode's panes, like vim-tmux-navigator.
local M = {}

local tmux = { h = "NvimTmuxNavigateLeft", j = "NvimTmuxNavigateDown", k = "NvimTmuxNavigateUp", l = "NvimTmuxNavigateRight" }
local opposite = { h = "l", j = "k", k = "j", l = "h" }

local rex_direction = { h = "left", j = "down", k = "up", l = "right" }

local function rex_bin()
  if vim.fn.executable("rex") == 1 then
    return "rex"
  end
  local app_rex = "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
  if vim.fn.executable(app_rex) == 1 then
    return app_rex
  end
  return nil
end

---Gives a Rex pane the keyboard.
---@param target string A direction or a block
function M.rex_focus(target)
  local bin = rex_bin()
  if vim.env.REX_BLOCK and bin then
    vim.system({ bin, "focus", target })
  end
end

---Moves one split in `dir`; from the edge split, OpenCode or Rex takes the keyboard.
---@param dir "h"|"j"|"k"|"l"
function M.move(dir)
  -- Inside tmux, tmux owns the panes around Neovim.
  if vim.env.TMUX and vim.fn.exists(":" .. tmux[dir]) == 2 then
    vim.cmd(tmux[dir])
    return
  end
  local before = vim.api.nvim_get_current_win()
  vim.cmd("wincmd " .. dir)
  if vim.api.nvim_get_current_win() ~= before then
    return
  end
  local oc = require("ocnvim")
  -- One linked to the OpenCode in its Rex tab has Rex's panes around it
  if oc.state.session and not oc.state.tui then
    oc.request({ op = "navigate", dir = dir })
    return
  end
  M.rex_focus(rex_direction[dir])
end

---Ctrl-w < and > across Neovim splits and OpenCode's panes: with nothing beside this split, the pane
---Neovim is in changes instead, by one step per count.
---@param key "<"|">"
function M.resize(key)
  local count = vim.v.count1
  local alone = vim.fn.winnr("h") == vim.fn.winnr() and vim.fn.winnr("l") == vim.fn.winnr()
  local oc = require("ocnvim")
  if not alone or not (oc.state.session or oc.state.tui) then
    vim.cmd(count .. "wincmd " .. key)
    return
  end
  for _ = 1, count do
    oc.request({ op = "resize", wider = key == ">" })
  end
end

---OpenCode moved the keyboard in after the user pressed `key` there: land on the split
---nearest to where they came from (pressing `l` in OpenCode enters at the leftmost split).
---@param key "h"|"j"|"k"|"l"
function M.enter(key)
  local edge = opposite[key] or "h"
  vim.cmd("999wincmd " .. edge)
end

return M
