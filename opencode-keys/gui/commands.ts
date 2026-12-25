// The app's commands the shortcut overlay names. Plugins can ask for a command's shortcut, but not for
// the list of commands. A command without a shortcut is left out, and so is one whose button already shows it.

export interface Named {
  id: string
  title: string
  /** Its button's identifier, for buttons whose tooltip doesn't tell the shortcut. */
  button?: string
}

const named = (id: string, title: string, button?: string): Named => ({ id, title, button })

export const COMMANDS: readonly Named[] = [
  named("command.palette", "All commands"),
  named("home.toggle", "Home", "home"),
  named("sessions.search", "Search sessions", "search"),
  named("tab.new", "New session", "new"),
  named("tab.close", "Close the tab"),
  named("tab.next", "Next tab"),
  named("tab.prev", "Previous tab"),
  named("sidebar.toggle", "Sidebar", "sidebar-toggle"),
  named("review.toggle", "Side panel", "side-toggle"),
  named("bottom.toggle", "Bottom panel"),
  named("terminal.toggle", "Terminal"),
  named("terminal.new", "New terminal"),
  named("browser.open", "Browser"),
  named("review.open", "Review"),
  named("file.open", "Find a file"),
  named("file.browse", "Open a file"),
  named("fileTree.toggle", "File tree"),
  named("opencode-nvim.pane", "Neovim pane"),
  named("project.open", "Open a project"),
  named("project.select", "Choose the project"),
  named("session.search", "Find in the conversation"),
  named("message.previous", "Previous message"),
  named("message.next", "Next message"),
  named("session.jumpToMessage", "Jump to a message"),
  named("session.rename", "Rename the session"),
  named("session.archive", "Archive the session"),
  named("session.background", "Run in the background"),
  named("session.branch.choose", "Choose the branch"),
  named("input.focus", "Message box"),
  named("model.choose", "Choose the model", "model"),
  named("model.variant.cycle", "Next model variant"),
  named("agent.cycle", "Next agent", "agent"),
  named("file.attach", "Attach files", "add"),
  named("context.addSelection", "Attach the selection"),
  named("prompt.dictate", "Dictate", "mic"),
  named("prompt.submit.alternate", "Send the other way"),
  named("prompt.mode.toggle", "Shell mode"),
  named("prompt.stop", "Stop the reply"),
  named("permissions.autoaccept", "Auto-accept permissions"),
  named("mcp.toggle", "MCP servers"),
  named("details.toggle", "Session details", "details-trigger"),
  named("settings.open", "Settings"),
  named("common.goBack", "Back"),
  named("common.goForward", "Forward"),
  named("view.zoomIn", "Zoom in"),
  named("view.zoomOut", "Zoom out"),
]
