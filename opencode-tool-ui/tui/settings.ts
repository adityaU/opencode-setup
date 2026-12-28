// The settings of the tool cards in the terminal. OpenCode's own Settings dialog has a fixed list, so these
// have a dialog of their own.

import type { Plugin } from "@opencode/plugin/tui"
import type { GroupMode } from "../gui/store.ts"

export interface Preferences {
  autoPopout: boolean
  groupMode: GroupMode
  showThoughts: boolean
  autoExpandShell: boolean
  autoExpandEdit: boolean
  nativeCards: boolean
  /** Steps show what they did in a pane beside the chat. */
  detailsPane: boolean
}
export const INITIAL: Preferences = {
  autoPopout: false,
  groupMode: "all",
  showThoughts: true,
  autoExpandShell: false,
  autoExpandEdit: false,
  nativeCards: true,
  detailsPane: false,
}

export const GROUPS: readonly GroupMode[] = ["all", "context", "none"]
export const GROUP_NAMES: Readonly<Record<GroupMode, string>> = { all: "All steps", context: "Context", none: "Ungrouped" }

type Switch = Exclude<keyof Preferences, "groupMode">
interface Setting {
  readonly key: keyof Preferences
  readonly title: string
  readonly description: string
  /** Does nothing now, because of another setting. */
  readonly idle?: (prefs: Readonly<Preferences>) => boolean
}
const SETTINGS: readonly Setting[] = [
  { key: "detailsPane", title: "Details pane", description: "Input and output of a step in a Rex pane on the right" },
  { key: "nativeCards", title: "Cards for every model", description: "Off: only for Antigravity" },
  { key: "groupMode", title: "Grouping", description: "Which steps in a row become one line" },
  { key: "showThoughts", title: "Thoughts", description: "Show them among the steps" },
  { key: "autoExpandShell", title: "Open commands", description: "Show their output under them right away", idle: (prefs) => prefs.detailsPane },
  { key: "autoExpandEdit", title: "Open edits", description: "Show the changes under them right away", idle: (prefs) => prefs.detailsPane },
  { key: "autoPopout", title: "Open MCP Apps", description: "Open a new view beside the chat by itself" },
]

/** What a setting is after it is chosen. */
export function changed(prefs: Readonly<Preferences>, key: keyof Preferences): Preferences {
  if (key !== "groupMode") return { ...prefs, [key satisfies Switch]: !prefs[key] }
  return { ...prefs, groupMode: GROUPS[(GROUPS.indexOf(prefs.groupMode) + 1) % GROUPS.length] }
}

/** Stays open until it is closed, so that several can be changed. */
export async function openSettings(ctx: Plugin.Context, read: () => Preferences, change: (key: keyof Preferences) => Promise<void>): Promise<void> {
  let current: keyof Preferences | undefined = "detailsPane"
  while (current) {
    const prefs = read()
    const choice: Promise<keyof Preferences | undefined> = ctx.ui.dialog.select({
      title: "Settings: tools and replies",
      placeholder: "Search settings",
      current,
      options: SETTINGS.map(({ key, title, description, idle }) => ({
        title,
        value: key,
        description: idle?.(prefs) ? "Not while the details pane is on" : description,
        footer: key === "groupMode" ? GROUP_NAMES[prefs.groupMode] : prefs[key] ? "On" : "Off",
      })),
    })
    // Room for what each one does
    ctx.ui.dialog.set({ size: "large" })
    const picked = await choice
    if (picked) await change(picked)
    current = picked
  }
}
