// One settings page for these plugins, with a sample card that follows the choices. Inline UI's
// phone settings show here too: it offers them through a contract, and keeps the values itself.

import ui from "@opencode/ui"
import type { ToolRecord } from "./classify"
import { parseExtensions, sameExtensions, VIEWER_EXTENSIONS } from "./extensions"
import { renderUnifiedCard, type RenderHost } from "./render"
import { groupToolAndReasoningParts, type GroupMode, type MessagePartRef } from "./store"
import type { ReasoningRecord } from "./classify"

interface Choice {
  get(): string
  set(value: string): void
}

export interface SettingsDeps {
  readonly inlineMode: Choice
  readonly openTarget: Choice
  readonly panelExtensions: { get(): readonly string[]; set(value: readonly string[]): void }
  readonly groupMode: { get(): GroupMode; set(value: string): void }
  readonly showThoughts: StoreValue<boolean>
  readonly expandShell: StoreValue<boolean>
  readonly expandEdit: StoreValue<boolean>
  /** Web only: null elsewhere. */
  readonly lightCards: StoreValue<boolean> | null
  readonly turnSummary: StoreValue<boolean>
  readonly liveBar: StoreValue<boolean>
  readonly changed: ScriptSignal<any[]>
  onChange(): void
  makeHost(view: View): RenderHost
  version(view: View): string
}

/** A setting another plugin offers, as Inline UI's `opencode-inline-ui.settings` lists them. */
interface OfferedRow {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly value: string | boolean
  readonly items?: readonly { readonly id: string; readonly label: string }[]
}
interface OfferedSettings {
  rows(): OfferedRow[]
  /** Settings for files in the side panel; older versions of the plugin have none. */
  panelRows?(): OfferedRow[]
  set(id: string, value: string | boolean): void
}

interface Row extends OfferedRow {
  readonly set: (value: string | boolean) => void
}

const PAGE = "look"
const EXTENSIONS = {
  id: "panel-extensions",
  title: "Always open in the side panel",
  description: "File types that don't go to Neovim, by extension, with spaces between them. Saved as you type.",
}

// ── The sample ──
const at = 1_700_000_000_000
const sample = (id: string, name: string, input: Record<string, unknown>, rest: Partial<ToolRecord> = {}): ToolRecord => ({
  id: `sample:${id}`, name, status: "completed", input, textOutput: "", files: [], metadata: {},
  startedAt: at, completedAt: at + 1200, ...rest,
})
const SAMPLE_TOOLS: readonly ToolRecord[] = [
  sample("read", "read", { path: "src/greeting.ts" }, { textOutput: "export const greeting = \"Hello\"\n" }),
  sample("edit", "edit", { path: "src/greeting.ts", oldString: "export const greeting = \"Hello\"", newString: "export const greeting = \"Good morning\"\nexport const farewell = \"See you\"" }),
  sample("shell", "shell", { command: "npm test", description: "Run the tests" }, { textOutput: "12 passed\n", metadata: { exit: 0 } }),
]
const SAMPLE_THOUGHT: ReasoningRecord = {
  id: "sample:thought", messageId: "sample", text: "**Checking the greeting**\n\nThe greeting should depend on the time of day.",
  status: "completed", createdAt: at, completedAt: at + 900,
}
const SAMPLE_REFS: readonly MessagePartRef[] = [
  { kind: "reasoning", id: SAMPLE_THOUGHT.id },
  ...SAMPLE_TOOLS.map((t): MessagePartRef => ({ kind: "tool", id: t.id })),
]

export function installSettings(ctx: WindowContext, deps: SettingsDeps): void {
  const Contracts = ctx.GetService("Contracts")
  const Layout = ctx.GetService("Layout")
  const inline = Contracts.Use<OfferedSettings>("opencode-inline-ui.settings")

  const flag = (id: string, title: string, description: string, pref: StoreValue<boolean>): Row => ({
    id, title, description, value: pref.Get(), set: (v) => pref.Set(v === true),
  })
  const choice = (id: string, title: string, description: string, pref: Choice, items: OfferedRow["items"]): Row => ({
    id, title, description, value: pref.get(), items, set: (v) => pref.set(String(v)),
  })

  const cards = (): Row[] => [
    choice("grouping", "Group steps", "Consecutive steps fold into one row that says what they did. Reading only groups thoughts, reads, searches and scripts.", deps.groupMode, [
      { id: "all", label: "All steps" }, { id: "context", label: "Reading only" }, { id: "none", label: "Never" },
    ]),
    flag("show-thoughts", "Show thoughts", "The model's reasoning, as rows you can open.", deps.showThoughts),
    flag("expand-shell", "Open command output", "Finished commands show their output without a tap. Running and failed ones always do.", deps.expandShell),
    flag("expand-edit", "Open file changes", "Edits show their changed lines without a tap.", deps.expandEdit),
    choice("show-inline", "Cards under replies", "For providers that don't place their steps inside the reply. Automatic adds them only where they're missing.", deps.inlineMode, [
      { id: "auto", label: "Automatic" }, { id: "always", label: "Always" }, { id: "off", label: "Never" },
    ]),
    choice("open-target", "Open files in", "Neovim is the session's own, started if needed. You can choose file types that still open in the side panel.", deps.openTarget, [
      { id: "panel", label: "Side panel" }, { id: "neovim", label: "Neovim" },
    ]),
  ]
  const turns = (): Row[] => [
    flag("turn-summary", "Summary after each turn", "Files changed, lines added and removed, and what failed. Open a file there to see its changes.", deps.turnSummary),
    flag("live-bar", "Bar while working", "The current step, the time so far and Stop, above the message box.", deps.liveBar),
  ]
  const files = (): Row[] => {
    const offered = inline.State() === "active" ? inline.Get() : null
    return offered?.panelRows?.().map((row): Row => ({ ...row, set: (v) => offered.set(row.id, v) })) ?? []
  }
  const phone = (): Row[] => {
    const offered = inline.State() === "active" ? inline.Get() : null
    const rows = offered ? offered.rows().map((row): Row => ({ ...row, set: (v) => offered.set(row.id, v) })) : []
    if (rows.length === 0 && !deps.lightCards) return []
    return deps.lightCards
      ? [...rows, flag("phone-light-cards", "Lighter tool cards", "Rows draw less, so scrolling stays smooth. Everything is still in the details drawer.", deps.lightCards)]
      : rows
  }

  function control(view: View, row: Row): UiNode {
    const set = (value: string | boolean): void => {
      row.set(value)
      deps.onChange()
    }
    return row.items
      ? ui.segmented({ value: String(row.value), items: [...row.items], onChange: view.Handler((ev) => set(String(ev.value))) })
      : ui.switch({ checked: row.value === true, label: row.title, onChange: view.Handler((ev) => set(ev.checked === true)) })
  }
  const list = (view: View, title: string, rows: readonly Row[]): UiNode | null =>
    rows.length
      ? ui.settingsList({ key: title, title }, rows.map((row) => ui.settingsRow({ id: row.id, title: row.title, description: row.description }, control(view, row))))
      : null

  function preview(view: View): UiNode {
    const tools = new Map(SAMPLE_TOOLS.map((t) => [t.id, t]))
    const grouped = groupToolAndReasoningParts(SAMPLE_REFS, tools, new Map([[SAMPLE_THOUGHT.id, SAMPLE_THOUGHT]]), deps.showThoughts.Get(), deps.groupMode.get())
    const host: RenderHost = { ...deps.makeHost(view), light: false, openSheet: undefined, openFile: () => undefined }
    return ui.col({ w: "full", gap: 8 }, [
      ui.text("Preview", { size: 13, weight: "medium", color: "text-strong" }),
      renderUnifiedCard(host, grouped, "settings-preview"),
    ])
  }

  // Typing keeps its own text; only what it means is saved
  const extensions = ctx.CreateEditor(deps.panelExtensions.get().join(" "))
  const saveExtensions = (list: readonly string[]): void => {
    deps.panelExtensions.set(list)
    deps.onChange()
  }
  extensions.Changed.Connect((text) => saveExtensions(parseExtensions(text)))
  const extensionList = (view: View): UiNode =>
    ui.col({ key: EXTENSIONS.id, w: "full", gap: 8 }, [
      ui.row({ w: "full", gap: 12, align: "center" }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
          ui.text(EXTENSIONS.title, { size: 13, weight: "medium", color: "text-strong" }),
          ui.text(EXTENSIONS.description, { size: 12, color: "text-weak", wrap: true }),
        ]),
        ui.button({
          text: "Restore defaults",
          disabled: sameExtensions(deps.panelExtensions.get(), VIEWER_EXTENSIONS),
          onPress: view.Handler(() => {
            extensions.SetText(VIEWER_EXTENSIONS.join(" "))
            saveExtensions(VIEWER_EXTENSIONS)
          }),
        }),
      ]),
      ui.field({ editor: extensions, multiline: true, mono: true, w: "full", label: EXTENSIONS.title, placeholder: "None: every file opens in Neovim" }),
    ])

  const all = (): Row[] => [...cards(), ...turns(), ...files(), ...phone()]
  ctx.AddSettingsPage({
    id: PAGE,
    title: "Tools and replies",
    description: "How tool steps, turns and widgets look and behave.",
    icon: "sliders",
    entries: [
      ...all().map(({ id, title, description }) => ({ id, title, description, keywords: "tool output inline ui phone" })),
      { ...EXTENSIONS, keywords: "neovim nvim file type exempt exception" },
    ],
    render(view) {
      deps.changed.Version()
      return ui.col({ w: "full", gap: 28, pb: 24 }, [
        preview(view),
        list(view, "Tool steps", cards()),
        deps.openTarget.get() === "neovim" ? extensionList(view) : null,
        list(view, "Turns", turns()),
        list(view, "Files in the side panel", files()),
        list(view, "Phone", phone()),
      ])
    },
  })
  // Inline UI leaves its own rows out while this page has them
  Contracts.Provide("opencode-tool-ui.settings-page", { page: PAGE })
  inline.Changed.Connect(() => deps.onChange())

  ctx.AddSetting({
    id: "open-page",
    title: "Tools and replies",
    description: "These settings have their own page, with a preview.",
    render: (view) => ui.button({ text: "Open", onPress: view.Handler(() => Layout.OpenSettings(PAGE)) }),
  })
}
