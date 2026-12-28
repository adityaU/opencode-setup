// What Space opens in normal mode: the shortcuts by group, each one a key of its name.

export interface Item {
  readonly key: string
  /** OpenCode's name for the command. With `digits` the key pressed goes on its end. */
  readonly id: string
  /** Instead of OpenCode's own title. */
  readonly name?: string
  readonly digits?: true
  /** OpenCode asks for the command a second time to be sure; the keys after Space are sure enough. */
  readonly twice?: true
  /** Leaves normal mode first, as typing comes next. */
  readonly types?: true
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

export const LEADER: readonly Entry[] = [
  { key: "space", id: "open.menu", name: "Recent sessions" },
  {
    key: "s",
    name: "Session",
    items: [
      { key: "l", id: "session.list", name: "List sessions" },
      { key: "n", id: "session.new", types: true },
      { key: "f", id: "session.find" },
      { key: "t", id: "session.timeline", name: "Timeline" },
      { key: "r", id: "session.rename" },
      { key: "c", id: "session.compact" },
      { key: "k", id: "session.fork" },
      { key: "u", id: "session.undo", name: "Undo message" },
      { key: "R", id: "session.redo", name: "Redo message" },
      { key: "a", id: "session.aside", types: true },
      { key: "q", id: "session.queued_prompts", name: "Queued prompts" },
      { key: "b", id: "session.background", name: "Run tools in background" },
      { key: "x", id: "session.interrupt", name: "Stop", twice: true },
      { key: "e", id: "session.export", name: "Export transcript" },
      { key: "w", id: "session.move", name: "Workspaces" },
    ],
  },
  {
    key: "m",
    name: "Model",
    items: [
      { key: "l", id: "model.list", name: "List models" },
      { key: "n", id: "model.cycle_recent", name: "Next recent model" },
      { key: "p", id: "model.cycle_recent_reverse", name: "Previous recent model" },
      { key: "v", id: "variant.list", name: "List variants" },
      { key: "t", id: "variant.cycle", name: "Next variant" },
      { key: "u", id: "usage.show", name: "Usage limits" },
    ],
  },
  {
    key: "a",
    name: "Agent",
    items: [
      { key: "l", id: "agent.list", name: "List agents" },
      { key: "n", id: "agent.cycle", name: "Next agent" },
      { key: "p", id: "agent.cycle.reverse", name: "Previous agent" },
      { key: "s", id: "session.child.first", name: "Subagents" },
    ],
  },
  {
    key: "p",
    name: "Prompt",
    items: [
      { key: "e", id: "prompt.editor", name: "Edit in your editor", types: true },
      { key: "s", id: "prompt.skills", types: true },
      { key: "q", id: "prompt.queue" },
    ],
  },
  {
    key: "i",
    name: "Images and video",
    items: [
      { key: "p", id: "prompt.images.view", name: "In the prompt" },
      { key: "s", id: "session.media.view", name: "In the session" },
      { key: "t", id: "media.pip.toggle" },
      { key: "o", id: "media.pip.expand" },
    ],
  },
  {
    key: "y",
    name: "Copy",
    items: [
      { key: "m", id: "messages.copy", name: "Last reply" },
      { key: "s", id: "session.copy", name: "Session transcript" },
      { key: "i", id: "session.copy.id", name: "Session ID" },
    ],
  },
  {
    key: "t",
    name: "Terminal",
    items: [
      { key: "t", id: "terminal.toggle", types: true },
      { key: "n", id: "session.terminal", types: true },
      { key: "l", id: "terminal.select", name: "List terminals", types: true },
      { key: "c", id: "terminal.close", name: "Close terminal pane", types: true },
    ],
  },
  {
    key: "w",
    name: "Window",
    items: [
      { key: "b", id: "session.sidebar.toggle" },
      { key: "h", id: "pane.focus.left", name: "Go to the left pane", types: true },
      { key: "l", id: "pane.focus.right", name: "Go to the right pane", types: true },
      { key: "c", id: "session.tab.close", name: "Close tab" },
      { key: "r", id: "session.tab.reopen", name: "Reopen closed tab" },
    ],
  },
  {
    key: "u",
    name: "Look",
    items: [
      { key: "t", id: "theme.switch" },
      { key: "m", id: "theme.switch_mode" },
      { key: "h", id: "session.toggle.thinking" },
      { key: "g", id: "session.toggle.exploration_grouping" },
      { key: "v", id: "session.verbosity.cycle" },
      { key: "s", id: "session.toggle.scrollbar", name: "Scrollbar" },
    ],
  },
  {
    key: "o",
    name: "OpenCode",
    items: [
      { key: "s", id: "opencode.settings", name: "Settings" },
      { key: "t", id: "tool-ui.settings", name: "Settings: tools and replies" },
      { key: "i", id: "opencode.status", name: "Status" },
      { key: "p", id: "plugins.list" },
      { key: "m", id: "mcp.list" },
      { key: "c", id: "provider.connect" },
      { key: "d", id: "docs.open" },
      { key: "h", id: "help.show" },
      { key: "l", id: "server.pair" },
      { key: "r", id: "location.reload" },
      { key: "R", id: "service.restart" },
      { key: "u", id: "opencode.update" },
    ],
  },
  { key: "q", name: "Quit", items: [{ key: "q", id: "app.exit", name: "Exit OpenCode" }] },
  { key: "d", id: "diff.open", name: "Diff viewer" },
  // Only one of these can run, depending on whether tabs are on
  { key: "1-9", id: "session.quick_switch.", name: "Pinned session", digits: true },
  { key: "1-9", id: "session.tab.select.", name: "Session tab", digits: true },
]

/** A key as OpenCode's keybinds write it. */
const written = (key: string): string => (/^[A-Z]$/.test(key) ? `shift+${key.toLowerCase()}` : key)

/** Every command with its whole shortcut, for OpenCode to show beside it. */
export function shortcuts(entries: readonly Entry[] = LEADER, before = "space"): { readonly id: string; readonly bind: string }[] {
  return entries.flatMap((entry) => {
    if (isGroup(entry)) return shortcuts(entry.items, before + written(entry.key))
    if (!entry.digits) return [{ id: entry.id, bind: before + written(entry.key) }]
    return Array.from({ length: 9 }, (_, i) => ({ id: `${entry.id}${i + 1}`, bind: `${before}${i + 1}` }))
  })
}

/** What there is to choose now, by the titles of the commands that can run; groups without any are left out. */
export function choices(entries: readonly Entry[], titles: ReadonlyMap<string, string>): Entry[] {
  return entries.flatMap((entry): Entry[] => {
    if (isGroup(entry)) {
      const items = choices(entry.items, titles) as Item[]
      return items.length ? [{ ...entry, items }] : []
    }
    const title = titles.get(entry.digits ? `${entry.id}1` : entry.id)
    return title === undefined ? [] : [{ ...entry, name: entry.name ?? title }]
  })
}

/** The entry a key stands for, and the command if it is one. */
export function choose(entries: readonly Entry[], key: string): Group | { readonly id: string; readonly types: boolean; readonly twice: boolean } | undefined {
  for (const entry of entries) {
    if (isGroup(entry)) {
      if (entry.key === key) return entry
    } else if (entry.digits ? /^[1-9]$/.test(key) : entry.key === key) {
      return { id: entry.digits ? entry.id + key : entry.id, types: entry.types === true, twice: entry.twice === true }
    }
  }
  return undefined
}

/** Fits entries into columns, read from top to bottom. */
export function columns(count: number, widest: number, width: number): { readonly rows: number; readonly width: number } {
  const most = Math.max(1, Math.min(4, Math.floor(width / widest)))
  const rows = Math.max(Math.ceil(count / most), Math.min(count, 4))
  return { rows, width: Math.floor(width / Math.ceil(count / rows)) }
}
