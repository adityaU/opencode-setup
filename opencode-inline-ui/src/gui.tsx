import {
  CodeBlock,
  CodeBlockAction,
  Command,
  Plugin,
  Style,
  type Context,
} from "@opencode/plugin/gui"
import { createEffect, onCleanup } from "solid-js"
import css from "./styles.css?inline"
import widgetCss from "./widgetsExtra.css?inline"
import toolCss from "./toolCards.css?inline"
import filePreviewCss from "./filePreview.css?inline"
import usagePanelCss from "./usagePanel.css?inline"
import { registerDesktopFileOpener, startNativeFileLinks } from "./fileLinks.js"
import { startFilePreviewEnhancer } from "./filePreviewEnhancer.js"
import { callbackMessage } from "./callbackText.js"
import { InlineUIRenderer } from "./renderer.js"
import { startUiStreamEnhancer } from "./streamView.js"
import { startToolEnhancer } from "./toolEnhancer.js"
import {
  ingestEvent,
  ingestMessages,
  installWebFetchTap,
  registerDesktopFileReader,
  registerDesktopShellReader,
  setWorkspaceDirectory,
} from "./toolStore.js"
import { parseUIPayload, type UIPayload } from "./types.js"

const LANGUAGES = ["ui", "opman-ui", "a2ui"] as const

const DEMO_PAYLOAD: UIPayload = {
  title: "OpenCode Inline UI — Widget Gallery",
  blocks: [
    {
      type: "alert",
      data: {
        level: "success",
        title: "Inline UI Active",
        message: "All **37 opman A2UI block types** render natively inside OpenCode Desktop chat.",
      },
    },
    {
      type: "stat-group",
      data: {
        stats: [
          { label: "Widgets", value: "37", trend: "up", description: "Full opman parity" },
          { label: "Runtime", value: "SolidJS", trend: "flat", description: "Zero innerHTML" },
          { label: "Latency", value: "<1ms", trend: "up", description: "Local render" },
        ],
      },
    },
    {
      type: "tabs",
      data: {
        tabs: [
          {
            label: "Status & Charts",
            blocks: [
              {
                type: "status",
                data: { label: "Home Assistant", level: "success", detail: "Connected · 35 controllers online" },
              },
              {
                type: "progress",
                data: { label: "Build pipeline", percent: 78, level: "info" },
              },
              {
                type: "chart",
                data: {
                  chart_type: "bar",
                  title: "Weekly Alerts",
                  labels: ["Mon", "Tue", "Wed", "Thu", "Fri"],
                  datasets: [
                    { label: "Person", data: [12, 19, 8, 15, 11] },
                    { label: "Vehicle", data: [7, 11, 5, 9, 6] },
                  ],
                },
              },
            ],
          },
          {
            label: "Tables & Steps",
            blocks: [
              {
                type: "table",
                data: {
                  columns: ["Service", "Status", "Latency"],
                  rows: [
                    ["Frigate NVR", "Online", "14ms"],
                    ["Jarvis STT", "Online", "482ms"],
                    ["OpenCode ACP", "Connected", "120ms"],
                  ],
                },
              },
              {
                type: "steps",
                data: {
                  title: "Deployment Checklist",
                  items: [
                    { label: "Compile SolidJS GUI bundle", status: "done" },
                    { label: "Register CodeBlock renderers", status: "done" },
                    { label: "Verify in OpenCode Desktop", status: "active" },
                  ],
                },
              },
            ],
          },
          {
            label: "Interactive",
            blocks: [
              {
                type: "callout",
                data: {
                  variant: "tip",
                  title: "Interactive Callbacks",
                  body: "Buttons, forms, toggles, and tag groups send their payload back to the active session composer.",
                },
              },
              {
                type: "toggle",
                data: {
                  label: "Pause TV person alerts",
                  checked: false,
                  callback_id: "demo_toggle_alerts",
                  description: "Sends a callback note to the active session",
                },
              },
              {
                type: "button",
                data: {
                  label: "Run Demo Callback",
                  callback_id: "demo_button",
                  variant: "primary",
                },
              },
            ],
          },
        ],
      },
    },
  ],
}

function sendCallback(ctx: Context, callbackId: string, payload: unknown, label?: string): void {
  const screen = ctx.screen.current()
  const message = callbackMessage(label || callbackId, payload)

  if (screen && screen.composer.delivery()) {
    const commentID = `inline-ui-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    screen.composer.attach({
      type: "note",
      origin: ctx.id,
      commentID,
      label: label || callbackId,
      subtitle: "Reply",
      icon: "cube",
      subject: label || callbackId,
      comment: message,
    })
    screen.composer.send(commentID)
    return
  }

  ctx.toast.show({
    title: "Couldn't send the reply",
    description: message,
    variant: "default",
  })
}

export default Plugin.define({
  setup(ctx) {
    // Combine inline-UI, tool-card, and universal file-preview CSS into one Style contribution
    ctx.add(Style, `${css}\n${toolCss}\n${filePreviewCss}\n${usagePanelCss}\n${widgetCss}`)

    // Also tap loopback HTTP fetches in Electron renderer as a secondary live data path
    installWebFetchTap()

    // Tool cards' file links open in the file viewer through the app's own link routing.
    registerDesktopFileOpener((path) =>
      ctx.links.open({ href: path, session: ctx.sessions.current(), exact: true }),
    )
    onCleanup(() => registerDesktopFileOpener(undefined))
    if (typeof document !== "undefined") onCleanup(startNativeFileLinks())

    if (typeof document !== "undefined") {
      let stopTools: (() => void) | undefined
      let stopPreviews: (() => void) | undefined
      let stopStream: (() => void) | undefined
      const start = () => {
        if (!stopTools && document.body) {
          stopTools = startToolEnhancer()
          stopPreviews = startFilePreviewEnhancer()
          // The host renders a ```ui block only after its closing fence; until then this shows it.
          stopStream = startUiStreamEnhancer({
            ctx,
            get session() {
              return ctx.sessions.current()
            },
            onCallback: (callbackId, data, label) => sendCallback(ctx, callbackId, data, label),
          })
        }
      }
      if (document.body) {
        start()
      } else {
        document.addEventListener("DOMContentLoaded", start, { once: true })
      }
      onCleanup(() => {
        document.removeEventListener("DOMContentLoaded", start)
        stopTools?.()
        stopPreviews?.()
        stopStream?.()
      })
    }

    // Effect 1: Subscribe once per connected Desktop server for real-time tool events (zero churn)
    createEffect(() => {
      const serverIds = ctx.servers.list()
      const unsubs: Array<() => void> = []
      for (const id of serverIds) {
        const srv = ctx.servers.get(id)
        if (!srv?.data?.listen) continue
        try {
          unsubs.push(
            srv.data.listen((evt) => {
              ingestEvent(evt)
            }),
          )
        } catch {
          // Server not yet ready
        }
      }
      onCleanup(() => {
        for (const u of unsubs) {
          try {
            u()
          } catch {
            // Ignore
          }
        }
      })
    })

    // Effect 2: Reactively sync current session's messages & bind Desktop file reader for real file previews
    createEffect(() => {
      const session = ctx.sessions.current()
      if (!session) {
        registerDesktopFileReader(undefined)
        return
      }
      const locDir = (session as unknown as { location?: { directory?: string } }).location?.directory
      if (locDir) setWorkspaceDirectory(locDir)
      const list = session.server.data.session.message.list(session.id)
      if (list && list.length > 0) {
        ingestMessages(list)
      }
      const client = session.server.client
      registerDesktopFileReader(async (absPath: string) => {
        const idx = absPath.lastIndexOf("/")
        if (idx <= 0 || idx === absPath.length - 1) return undefined
        const dir = absPath.slice(0, idx)
        const base = absPath.slice(idx + 1)
        const res = await client.file.read({ path: base, location: { directory: dir } })
        return res instanceof Uint8Array ? res : undefined
      })
      registerDesktopShellReader(async (id, directory, cursor) => {
        const res = await client.shell.output({ id, cursor, location: { directory: directory ?? locDir } })
        return { output: res.data.output, cursor: res.data.cursor }
      })
      onCleanup(() => {
        registerDesktopFileReader(undefined)
        registerDesktopShellReader(undefined)
      })
    })

    ctx.add(CodeBlock, {
      languages: LANGUAGES,
      render(props) {
        const payload = parseUIPayload(props.code)
        if (!payload) return undefined
        return (
          <InlineUIRenderer
            payload={payload}
            rc={{
              ctx,
              get session() {
                return props.session
              },
              onCallback: (callbackId, data, label) => sendCallback(ctx, callbackId, data, label),
            }}
          />
        )
      },
    })

    ctx.add(CodeBlockAction, {
      id: "inspect-json",
      languages: LANGUAGES,
      icon: "code",
      title: "Inspect UI JSON",
      order: 10,
      run(input) {
        let formatted = input.code
        try {
          formatted = JSON.stringify(JSON.parse(input.code), null, 2)
        } catch {
          // Keep original source if not valid JSON
        }
        ctx.dialogs.open((dialog) => (
          <ctx.ui.Dialog
            title="Inline UI JSON"
            size="large"
            footer={
              <ctx.ui.Button variant="neutral" onClick={dialog.close}>
                Close
              </ctx.ui.Button>
            }
          >
            <ctx.ui.Code content={formatted} language="json" />
          </ctx.ui.Dialog>
        ))
      },
    })

    ctx.add(Command, {
      id: "demo",
      title: "Preview Inline UI Widgets",
      description: "Open a gallery of opman-compatible inline UI widgets",
      keywords: "ui widget a2ui opman alert card chart",
      section: "general",
      slash: { name: "ui-demo" },
      run() {
        ctx.dialogs.open((dialog) => (
          <ctx.ui.Dialog
            title="Inline UI Widget Gallery"
            size="large"
            footer={
              <ctx.ui.Button variant="neutral" onClick={dialog.close}>
                Close
              </ctx.ui.Button>
            }
          >
            <InlineUIRenderer
              payload={DEMO_PAYLOAD}
              rc={{
                ctx,
                session: ctx.sessions.current(),
                onCallback: (callbackId, data, label) => sendCallback(ctx, callbackId, data, label),
              }}
            />
          </ctx.ui.Dialog>
        ))
      },
    })
  },
})
