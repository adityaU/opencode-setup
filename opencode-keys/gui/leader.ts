// What Space opens in normal mode: OpenCode's shortcuts by group, each one a key of its name. The terminal
// app has the same keys in `tui/leader.ts`; its command names differ, and each app has some of its own.

export interface Item {
  readonly key: string
  /** OpenCode's name for the command. With `digits` the key pressed goes on its end. */
  readonly id: string
  readonly name: string
  readonly digits?: true
  /** Leaves normal mode first, as typing comes next. */
  readonly types?: true
  /** Plugins can't run it and it comes without a shortcut, so it shows only once the user gives it one. */
  readonly unbound?: true
}
export interface Group {
  readonly key: string
  readonly name: string
  readonly items: readonly Item[]
  /** Opened by its own key, not after Space. */
  readonly alone?: true
}
export type Entry = Item | Group

export const isGroup = (entry: Entry): entry is Group => "items" in entry

// The keys that can follow another one always show in this list, whatever that first key is: a new one gets a
// group here, not a hint of its own look.

/** What follows z, in the terminal too. */
export const FOLD: Group = {
  key: "z",
  name: "Fold",
  alone: true,
  items: [
    { key: "a", id: "fold.toggle", name: "Fold or unfold" },
    { key: "o", id: "fold.open", name: "Unfold" },
    { key: "c", id: "fold.close", name: "Fold" },
    { key: "R", id: "fold.open-all", name: "Unfold all replies" },
    { key: "M", id: "fold.close-all", name: "Fold all replies" },
  ],
}

/** What follows Ctrl+W. */
export const PANE: Group = {
  key: "Ctrl+W",
  name: "Panes",
  alone: true,
  items: [
    { key: "h", id: "pane.left", name: "Go left" },
    { key: "l", id: "pane.right", name: "Go right" },
    { key: "<", id: "pane.narrower", name: "Narrower" },
    { key: ">", id: "pane.wider", name: "Wider" },
  ],
}

export const LEADER: readonly Entry[] = [
  { key: "space", id: "sessions.search", name: "Recent sessions" },
  {
    key: "s",
    name: "Session",
    items: [
      { key: "l", id: "home.toggle", name: "List sessions" },
      { key: "n", id: "tab.new", name: "New session", types: true },
      { key: "f", id: "session.search", name: "Find in session" },
      { key: "t", id: "session.jumpToMessage", name: "Timeline" },
      { key: "r", id: "session.rename", name: "Rename" },
      { key: "c", id: "session.compact", name: "Compact" },
      { key: "k", id: "session.fork", name: "Fork" },
      { key: "u", id: "session.undo", name: "Undo message" },
      { key: "R", id: "session.redo", name: "Redo message" },
      { key: "b", id: "session.background", name: "Run tools in background" },
      { key: "x", id: "prompt.stop", name: "Stop" },
      { key: "e", id: "session.export", name: "Export transcript", unbound: true },
      { key: "w", id: "session.location.select", name: "Workspaces" },
    ],
  },
  {
    key: "m",
    name: "Model",
    items: [
      { key: "l", id: "model.choose", name: "List models" },
      { key: "t", id: "model.variant.cycle", name: "Next variant" },
      { key: "1-9", id: "model.preset.", name: "Preset", digits: true },
    ],
  },
  {
    key: "a",
    name: "Agent",
    items: [
      { key: "n", id: "agent.cycle", name: "Next agent" },
      { key: "p", id: "agent.cycle.reverse", name: "Previous agent" },
    ],
  },
  {
    key: "p",
    name: "Prompt",
    items: [
      { key: "a", id: "file.attach", name: "Attach files" },
      { key: "d", id: "prompt.dictate", name: "Dictate", types: true },
      { key: "m", id: "prompt.mode.toggle", name: "Shell mode", types: true },
    ],
  },
  {
    key: "f",
    name: "File",
    items: [
      { key: "f", id: "file.open", name: "Find a file" },
      { key: "o", id: "file.browse", name: "Open a file" },
      { key: "t", id: "fileTree.toggle", name: "File tree" },
    ],
  },
  {
    key: "t",
    name: "Terminal",
    items: [
      { key: "t", id: "terminal.toggle", name: "Terminal", types: true },
      { key: "n", id: "terminal.new", name: "New terminal", types: true },
    ],
  },
  {
    key: "w",
    name: "Window",
    items: [
      { key: "b", id: "sidebar.toggle", name: "Sidebar" },
      { key: "s", id: "review.toggle", name: "Side panel" },
      { key: "j", id: "bottom.toggle", name: "Bottom panel" },
      { key: "h", id: "opencode-keys.pane-left", name: "Go to the left pane" },
      { key: "l", id: "opencode-keys.pane-right", name: "Go to the right pane" },
      { key: "c", id: "tab.close", name: "Close tab" },
      { key: "o", id: "browser.open", name: "Browser", unbound: true },
    ],
  },
  {
    key: "u",
    name: "Look",
    items: [
      { key: "i", id: "view.zoomIn", name: "Larger" },
      { key: "o", id: "view.zoomOut", name: "Smaller" },
      { key: "0", id: "view.resetZoom", name: "Usual size" },
      { key: "d", id: "details.toggle", name: "Session details" },
    ],
  },
  {
    key: "o",
    name: "OpenCode",
    items: [
      { key: "s", id: "settings.open", name: "Settings" },
      { key: "m", id: "mcp.toggle", name: "MCP servers" },
    ],
  },
  { key: "d", id: "review.open", name: "Diff viewer" },
  { key: "1-9", id: "tab.", name: "Session tab", digits: true },
]

/** The entry a key stands for, and the command if it is one. */
export function choose(entries: readonly Entry[], key: string): Group | { readonly id: string; readonly types: boolean } | undefined {
  for (const entry of entries) {
    if (isGroup(entry)) {
      if (entry.key === key) return entry
    } else if (entry.digits ? /^[1-9]$/.test(key) : entry.key === key) {
      return { id: entry.digits ? entry.id + key : entry.id, types: entry.types === true }
    }
  }
  return undefined
}
