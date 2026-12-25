// Desktop half of the Neovim integration. Thin glue: it listens to the server plugin's
// `rpc.ocnvim.*` events and acts on the window (composer attachments, the "nvim" pill,
// handing the keyboard between Neovim's terminal tab and the composer).

import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Dir = "h" | "j" | "k" | "l"

interface Attached {
  instance: string
  terminal?: string
  file?: string
  line?: number
}

const PILL = Object.freeze({ px: 8, py: 2, radius: 99, gap: 5, align: "center" as const, fill: "surface-2" })
const PILL_TEXT = Object.freeze({ size: 11, weight: "medium" as const, color: "text-weak" })

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
const asString = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined)
const asInt = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) ? value : undefined)
const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1)

/** What one press of Ctrl-w < or > adds to a pane. */
const RESIZE_STEP = 40

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")
  const Terminal = ctx.GetService("Terminal")
  const Toast = ctx.GetService("Toast")
  const Store = ctx.GetService("Store")
  const Layout = ctx.GetService("Layout")
  const web = ctx.GetService("App").Platform === "web"

  const changed = ctx.CreateSignal()
  /** The Neovim the user touched last, per session. */
  const attached = new Map<string, Attached>()
  const asked = new Set<string>()

  const routed = () => Sessions.Routed()?.id
  // RPCs run in the plugin instance serving the session's folder.
  // `Server.RpcAsync` fails on some hosts; the same route as a plain request works.
  const rpc = async <T = unknown>(
    method: string,
    input: Record<string, unknown> & { sessionID: string },
  ): Promise<ServerResponse<T>> => {
    const options = { directory: Sessions.Get(input.sessionID)?.directory }
    try {
      const res = await Server.RpcAsync<T>("ocnvim", method, input, options)
      if (res.ok) return res
    } catch {
      // Fall through to the plain request
    }
    return Server.RequestAsync<T>("POST", `/api/rpc/ocnvim/${method}`, { input }, options)
  }

  /** Loads a session's attached Neovim once, for windows opened after Neovim started. */
  const load = (sessionID: string) => {
    if (asked.has(sessionID)) return
    asked.add(sessionID)
    void rpc<{ output?: { instances?: unknown[] }; instances?: unknown[] }>("status", { sessionID }).then((res) => {
      // RPC answers arrive as `{ output }`.
      const first = asRecord((res.json?.output ?? res.json)?.instances?.[0])
      const instance = asString(first.instance)
      if (!res.ok || !instance || attached.has(sessionID)) return
      attached.set(sessionID, {
        instance,
        terminal: asString(first.terminal),
        file: asString(first.file),
        line: asInt(first.line),
      })
      changed.Fire()
    })
  }

  // ── Neovim pane: a terminal on the window's right edge, full height and without a tab
  // strip, in its own font (OpenMono Tall: the file viewer's 1.85 em lines).
  const paneOpen = Store.Value<boolean>("paneOpen", false)
  const paneWidth = Store.Value<number>("paneWidth", 640)
  const paneFont = Store.Value<string>("paneFont", "OpenMono Tall")
  const paneFontSize = Store.Value<number>("paneFontSize", 13)
  /** Pane terminal ids per session, so a reload reattaches instead of starting another Neovim. */
  const paneIds = Store.Value<Record<string, string>>("paneTerminals", {})
  const panes = new Map<string, PtySession>()
  let dragFrom: number | null = null
  /** The pane's width as drawn: a small window gives it less than it asks for. */
  let drawnWidth = 640

  // `Running` is missing on some hosts' sessions; treat those as alive.
  const alive = (pty: PtySession | null | undefined): pty is PtySession =>
    !!pty && (typeof pty.Running !== "function" || pty.Running())

  const forgetPane = (sessionID: string) => {
    panes.delete(sessionID)
    const { [sessionID]: _gone, ...rest } = paneIds.Get()
    paneIds.Set(rest)
    changed.Fire()
  }

  // A view attached to a running terminal only gets output from then on, so ask that
  // Neovim to paint its whole screen again once the view is up.
  const repaint = (sessionID: string) => {
    const pty = panes.get(sessionID)
    if (!pty) return
    task.delay(0.3, () => void rpc("redraw", { sessionID, terminal: pty.Id }))
  }

  // Without `Exited`/`Running`, ask the server now and then whether the terminal still runs.
  const checked = new Map<string, number>()
  const verify = (sessionID: string, pty: PtySession) => {
    if (typeof pty.Running === "function") return
    const now = Date.now()
    if (now - (checked.get(pty.Id) ?? 0) < 5000) return
    checked.set(pty.Id, now)
    void Server.RequestAsync<{ data?: { status?: string } }>("GET", `/api/experimental/persistent-pty/${pty.Id}`).then(
      (res) => {
        const gone = res.status === 404 || (res.ok && res.json?.data?.status !== "running")
        if (gone && panes.get(sessionID) === pty) forgetPane(sessionID)
      },
    )
  }

  const paneFor = (sessionID: string): PtySession | null => {
    const known = panes.get(sessionID)
    if (alive(known)) {
      verify(sessionID, known)
      return known
    }
    const stored = paneIds.Get()[sessionID]
    let pty = stored ? Terminal.Attach(stored) : null
    if (!alive(pty)) {
      const directory = Sessions.Get(sessionID)?.directory
      if (!directory || !Terminal.Available()) return null
      // The user's own login shell (zsh here, bash on the Linux server) finds mise's nvim; the
      // session id lets the bridge skip discovery.
      pty = Terminal.Create({
        directory,
        title: "nvim",
        command: "/bin/sh",
        args: ["-c", `exec "\${SHELL:-/bin/sh}" -lic 'OPENCODE_SESSION_ID=${sessionID} nvim; exec "\${SHELL:-/bin/sh}" -l'`],
      })
      paneIds.Set({ ...paneIds.Get(), [sessionID]: pty.Id })
    }
    // Older hosts hand back a session without its signals.
    pty.Exited?.Connect(() => forgetPane(sessionID))
    panes.set(sessionID, pty)
    if (stored === pty.Id) {
      // Reattached from a saved id: make sure the server still runs it.
      verify(sessionID, pty)
      repaint(sessionID)
    }
    return pty
  }

  const togglePane = (force?: boolean) => {
    const open = force ?? !paneOpen.Get()
    const sessionID = routed()
    paneOpen.Set(open)
    changed.Fire()
    if (open) task.defer(() => Layout.Focus("ocnvim-pane"))
    if (open && sessionID) repaint(sessionID)
  }

  /**
   * Shows the session's Neovim in a terminal tab of the side panel, starting it when none runs.
   * Desktop's own terminal tab draws it (with its history), in the terminal font setting.
   */
  // Step trace, written to ~/.local/share/opencode/log/opencode-nvim.log.
  const diag = (message: string) => {
    try {
      void Server.RequestAsync("POST", "/api/rpc/ocnvim/log", { input: { message: `[nvim-gui] ${message}` } }).catch(
        () => undefined,
      )
    } catch {
      // Tracing is best effort
    }
  }

  const openNeovimTab = async (sessionID: string) => {
    try {
      diag(`openNeovimTab ${sessionID} attached=${attached.get(sessionID)?.terminal ?? "-"} stored=${paneIds.Get()[sessionID] ?? "-"}`)
      if (paneOpen.Get()) togglePane(false)
      // The running Neovim's terminal, if the server still runs it; else start one.
      let id = attached.get(sessionID)?.terminal ?? paneIds.Get()[sessionID]
      if (id) {
        const res = await Server.RequestAsync<{ data?: { status?: string } }>("GET", `/api/experimental/persistent-pty/${id}`)
        if (!res.ok || res.json?.data?.status !== "running") id = undefined
        diag(`check ${id ?? "dead"} http=${res.status}`)
      }
      if (!id) {
        // Forget the dead terminal's id too, or `paneFor` would reattach to it.
        forgetPane(sessionID)
        attached.delete(sessionID)
        id = paneFor(sessionID)?.Id
        diag(`started ${id ?? "nothing"} available=${Terminal.Available()}`)
      }
      if (!id) {
        Toast.Show({ title: "Couldn't start Neovim", description: "Terminals are not available on this server", duration: 3 })
        return
      }
      // Show the session's terminal tabs, then pick Neovim's once the server lists it.
      await Terminal.OpenAsync(sessionID)
      for (let attempt = 0; attempt < 20; attempt++) {
        if (Terminal.List(sessionID).some((info) => info.id === id)) break
        await task.wait(0.15)
      }
      diag(`select ${id} listed=${Terminal.List(sessionID).map((info) => info.id).join(",")}`)
      Terminal.Select(sessionID, id, true)
    } catch (err) {
      diag(`openNeovimTab threw: ${String(err)}`)
      Toast.Show({ title: "Couldn't open Neovim", description: String(err), variant: "error", duration: 4 })
    }
  }

  const resizePane = (sessionID: string, by: number): boolean => {
    if (!paneOpen.Get() || !alive(panes.get(sessionID))) return false
    paneWidth.Set(Math.max(320, drawnWidth + by))
    return true
  }

  /** The part of the window Neovim is in: its own pane, or else the side panel with its tab. */
  const resize = (sessionID: string, by: number) => {
    // One in a terminal outside OpenCode has no part of this window
    if (!resizePane(sessionID, by) && attached.get(sessionID)?.terminal && Layout.RegionOpen()) Layout.ResizeSide(Layout.SideWidth() + by)
  }

  /** Gives Neovim the keyboard; `key` is the Ctrl key pressed in OpenCode. */
  const enterNvim = (sessionID: string, key: Dir): boolean => {
    if (paneOpen.Get() && alive(panes.get(sessionID))) {
      Layout.Focus("ocnvim-pane")
    } else {
      const terminal = attached.get(sessionID)?.terminal ?? paneIds.Get()[sessionID]
      if (!terminal) return false
      // Selecting alone doesn't show the terminal tabs when another tab is in front.
      void Terminal.OpenAsync(sessionID)
        .catch(() => undefined)
        .then(() => Terminal.Select(sessionID, terminal, true))
    }
    void rpc("enter", { sessionID, from: key })
    return true
  }

  Server.OnEvent("rpc.ocnvim.").Connect((event) => {
    const data = asRecord(event.data)
    const sessionID = asString(data.sessionID)
    if (!sessionID) return
    const name = event.type.slice("rpc.ocnvim.".length)

    if (name === "location") {
      const instance = asString(data.instance)
      if (!instance) return
      if (data.attached === false) {
        if (attached.get(sessionID)?.instance === instance) attached.delete(sessionID)
      } else {
        const prev = attached.get(sessionID)
        attached.set(sessionID, {
          instance,
          terminal: asString(data.terminal) ?? (prev?.instance === instance ? prev.terminal : undefined),
          file: asString(data.file) ?? (prev?.instance === instance ? prev.file : undefined),
          line: asInt(data.line) ?? (prev?.instance === instance ? prev.line : undefined),
        })
      }
      changed.Fire()
      return
    }

    if (sessionID !== routed()) return

    if (name === "mention") {
      const path = asString(data.path)
      if (!path || !Composer.Active()) return
      const startLine = asInt(data.from)
      const stopLine = asInt(data.to)
      Composer.AttachFile({ path, startLine, stopLine, preview: asString(data.preview), origin: "file" })
      const where = startLine ? `:${startLine}${stopLine && stopLine !== startLine ? `-${stopLine}` : ""}` : ""
      Toast.Show({ title: `Added ${baseName(path)}${where}`, description: "In the message box, not sent", duration: 1.6 })
      return
    }

    if (name === "resize") return void resize(sessionID, data.wider === true ? RESIZE_STEP : -RESIZE_STEP)

    if (name === "navigate") {
      // Neovim's edge split hands the keyboard over. The terminal sits right of or
      // below the session, so h and k land in the composer.
      const dir = asString(data.dir)
      if ((dir === "h" || dir === "k") && Composer.Active()) Composer.Focus()
    }
  })

  // Ctrl-l / Ctrl-j from the composer go to Neovim; anywhere else the key keeps its usual
  // meaning. Switched off there, since a terminal never gets a key that `run` declined.
  const composing = ctx.CreateSignal()
  Composer.FocusChanged.Connect(() => composing.Fire())
  for (const key of ["l", "j"] as const) {
    ctx.AddCommand({
      id: `enter-${key}`,
      title: key === "l" ? "Neovim: Move right into Neovim" : "Neovim: Move down into Neovim",
      section: "session",
      bind: `ctrl+${key}`,
      editable: true,
      hidden: true,
      requiresSession: true,
      enabled: () => {
        composing.Version()
        return Composer.Focused()
      },
      run() {
        const sessionID = routed()
        if (!sessionID || !enterNvim(sessionID, key)) return false
      },
    })
  }

  ctx.AddCommand({
    id: "focus",
    title: "Neovim: Focus Neovim",
    section: "session",
    requiresSession: true,
    run() {
      const sessionID = routed()
      if (sessionID && !enterNvim(sessionID, "l")) void openNeovimTab(sessionID)
    },
  })

  ctx.AddCommand({
    id: "pane",
    title: "Neovim: Toggle Neovim pane",
    description: "Neovim on the window's right edge, full height, without tabs",
    section: "session",
    bind: "mod+alt+n",
    requiresSession: true,
    run() {
      togglePane()
    },
  })

  ctx.AddSlot({
    id: "pane",
    at: "window.right",
    order: 10,
    render(view, props) {
      changed.Version()
      paneOpen.Version()
      paneWidth.Version()
      if (!paneOpen.Get()) return null
      const sessionID = props.sessionId ?? routed()
      if (!sessionID) return null
      const pty = paneFor(sessionID)
      if (!pty) return null
      const width = Math.max(320, Math.min(paneWidth.Get(), (props.width ?? 1600) - 480))
      drawnWidth = width
      const height = props.height
      const handle = ui.box(
        {
          w: 5,
          h: "full",
          cursor: "col-resize",
          label: "Resize Neovim pane",
          onDrag: view.Handler((event) => {
            if (event.phase === "down") dragFrom = paneWidth.Get()
            if (event.phase === "move" && dragFrom !== null) paneWidth.Set(Math.round(dragFrom - (event.dx ?? 0)))
            if (event.phase === "up") dragFrom = null
          }),
        },
        [ui.box({ w: 1, h: "full", fill: "border-base", ml: 2 })],
      )
      return ui.row({ w: width, h: "full", fill: "bg-base" }, [
        handle,
        ui.terminalSurface({
          key: "ocnvim-pane",
          session: pty,
          fontFamily: paneFont.Get(),
          fontSize: paneFontSize.Get(),
          grow: 1,
          h: "full",
          pt: 6,
          pl: 4,
          width: width - 9,
          height: height === undefined ? undefined : height - 6,
        }),
      ])
    },
  })


  // "Neovim" in the side panel's + menu and New tab view: a terminal tab running Neovim.
  ctx.AddMenuItem({
    id: "open-neovim",
    menu: "session.panel",
    title: "Neovim",
    description: "Neovim in this session's folder, linked to the session",
    icon: "terminal",
    order: 30,
    run: (sessionId) => {
      const sessionID = sessionId ?? routed()
      if (sessionID) void openNeovimTab(sessionID)
    },
  })

  ctx.AddCommand({
    id: "open",
    title: "Neovim: Open Neovim tab",
    section: "session",
    requiresSession: true,
    run() {
      const sessionID = routed()
      diag(`command open, routed=${sessionID ?? "-"}`)
      if (sessionID) void openNeovimTab(sessionID)
    },
  })

  const shortcuts = new Map<string, { keys: string; title: string }[]>()
  const loadKeys = async (sessionID: string) => {
    const res = await rpc<{ output?: Record<string, unknown> } & Record<string, unknown>>("keys", { sessionID })
    const list = (res.json?.output ?? res.json)?.keys
    if (!res.ok || !Array.isArray(list)) return
    shortcuts.set(
      sessionID,
      list.flatMap((item) => {
        const { keys, title } = asRecord(item)
        return typeof keys === "string" && typeof title === "string" ? [{ keys, title }] : []
      }),
    )
  }

  // What other plugins may call (Commands.Run can't run another plugin's commands).
  // Tool UI uses it for file links: `Contracts.Use("opencode-nvim").Get()?.openTab(id)`.
  ctx.GetService("Contracts").Provide("opencode-nvim", {
    /** Shows the session's Neovim in a terminal tab, starting one when none runs. */
    openTab: (sessionID: string) => openNeovimTab(sessionID),
    /** Moves the keyboard to the session's Neovim; false when none is known. */
    focus: (sessionID: string) => enterNvim(sessionID, "l"),
    /** The keys with a modifier that work in Neovim, in its own notation, as last told. `refresh` also asks it
     *  again. Neither promises nor callbacks pass between plugins, so look again a moment later. */
    keys: (sessionID: string, refresh: boolean) => {
      if (refresh) void loadKeys(sessionID)
      return shortcuts.get(sessionID) ?? []
    },
    /** Makes Neovim's own pane wider or narrower; false when it isn't open. */
    resize: resizePane,
    /** The terminal the session's Neovim runs in; null when it isn't known which. */
    terminal: (sessionID: string) =>
      attached.get(sessionID)?.terminal ?? paneIds.Get()[sessionID] ?? (attached.has(sessionID) ? null : undefined),
  })

  ctx.AddSlot({
    id: "pill",
    at: "composer.toolbar",
    order: 50,
    render(view, props) {
      changed.Version()
      const sessionID = props.sessionId
      // Phones have no Neovim pane to jump to, so the pill would only take composer room
      if (!sessionID || (web && Layout.Narrow())) return null
      load(sessionID)
      const target = attached.get(sessionID)
      if (!target) return null
      const where = target.file ? `${baseName(target.file)}${target.line ? `:${target.line}` : ""}` : "attached"
      return ui.row(PILL, { onPress: view.Handler(() => void (enterNvim(sessionID, "l") || void openNeovimTab(sessionID))) }, [
        ui.text("nvim", PILL_TEXT, { color: "status-success" }),
        ui.text(`· ${where}`, PILL_TEXT),
      ])
    },
  })
})
