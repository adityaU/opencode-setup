
// Inline-UI proxy: phone layout for OpenCode Web (the wasm app), loaded before the app boots.
//
// The app draws itself on one canvas, with an accessibility tree of positioned elements over it
// (tabs, buttons, the title). Its narrow layout stacks the title, a Session / Changes / More row and
// a project row above the conversation. The old Web phone layout had only a title bar on top and an
// icon tab bar at the bottom, below the composer. This restores that from outside:
//
// - The canvas (and the accessibility tree with it) moves up by the tab and project rows and loses
//   the bottom bar's height, so the app lays itself out in the space left between the two bars.
// - The title bar covering those rows is a live copy of the app's own title row (project icon,
//   title, quota, session count), taken from the canvas; taps on it go to the app at that spot.
// - The bottom bar shows the tabs with icons and presses the app's own tab when tapped.
// - Scrolling back through the conversation hides the composer (the canvas grows below the screen
//   edge); a jump arrow, or scrolling to the bottom, brings it back.
// - A framed + button sits over the composer's own + and offers attach, commands, context and shell.
// - Speed settings from the Inline UI plugin: the app draws at most 2x the CSS pixels, the composer
//   hides only once scrolling stops (each hide resizes the canvas), and an FPS meter.
// - A sideways swipe over the conversation switches between Session and Changes, and pulling the
//   title bar down reloads the page.
// - With notifications on (Inline UI's settings), it subscribes this browser to the proxy's Web Push.
//
// Colors come from the OpenCode theme: the Inline UI GUI plugin resolves them and leaves them in
// the accessibility tree (its `theme-bridge` slot), since page elements can't ask the app. Until
// that node is there (plugin off or not enabled yet) the bars stay out of the way.
//
// Desktop browsers never get it. On phones the app's own layout comes back on wide windows and on
// pages without the session tabs. While one of its menus or dialogs is open the bars stay and dim,
// and hand taps through to its backdrop.
;(() => {
  // One copy per page, the newest: a newer one loaded first makes an older proxied copy step back
  const VERSION = 16
  if ((window.__ocxNav ?? 0) >= VERSION) return
  window.__ocxNav = VERSION

  const SETTINGS_KEY = "opencode.global.dat:settings.v3"
  const MIGRATED_KEY = "inline-ui:mobile-nav"
  const NARROW_MAX = 768

  // Phones only: a touch screen that is phone-sized. Desktop browsers keep OpenCode's own layout
  // at any window size, so nothing below runs there (asked before anything here changes the answers).
  const touch = navigator.maxTouchPoints > 0 || window.matchMedia("(pointer: coarse)").matches
  if (!touch || Math.min(window.screen.width, window.screen.height) >= NARROW_MAX) return
  const BAR_HEIGHT = 60
  const KEYBOARD_GAP = 120
  /** How far back the reader must scroll before the composer hides. */
  const HIDE_AFTER_PX = 40
  const FRAME_MIN_MS = 250
  /** After a flick the app's scroll slows by e every COAST_MS; under COAST_SLOW px/ms it counts as over. */
  const COAST_MS = 480
  const COAST_SLOW = 0.25
  /** The shortest wait after a finger lifts, or the wheel stops, before the composer goes or comes. */
  const SETTLE_MS = 100
  /** How long the canvas must have kept its height for the app's element positions to match it. */
  const FRESH_MS = 1200
  const SLIDE_MS = 220

  // ── Phone speed settings ──
  // Chosen in the Inline UI plugin's settings, which publishes them in the accessibility tree; kept
  // here too, since the resolution must be known before the app boots.
  const PERF_KEY = "inline-ui:phone-perf"
  const PERF_DEFAULTS = { fps: false, hide: "settle", dpr: "2", gestures: true }
  function normalizePerf(raw) {
    const p = raw && typeof raw === "object" ? raw : {}
    return {
      fps: p.fps === true,
      hide: p.hide === "scroll" || p.hide === "off" ? p.hide : "settle",
      dpr: p.dpr === "native" ? "native" : "2",
      gestures: p.gestures !== false,
    }
  }
  let perf = PERF_DEFAULTS
  try {
    perf = normalizePerf(JSON.parse(localStorage.getItem(PERF_KEY) || "null"))
  } catch {
    // Unreadable: the defaults
  }

  // ── Render resolution ──
  // The app draws at the screen's pixel density. Capped at 2, a 2.6x phone draws ~40% fewer pixels
  // each frame, which the browser scales up. It reads the density from `devicePixelRatio`, the
  // canvas's device-pixel size from its ResizeObserver, and watches a resolution media query.
  const REAL_DPR = window.devicePixelRatio || 1
  const dprCap = () => (perf.dpr === "2" && REAL_DPR > 2 ? 2 : REAL_DPR)
  if (REAL_DPR > 2) {
    try {
      Object.defineProperty(window, "devicePixelRatio", { configurable: true, get: dprCap })
      const NativeObserver = window.ResizeObserver
      const scaled = (entry) => {
        const box = entry.contentBoxSize?.[0]
        if (!box) return Reflect.get(entry, "devicePixelContentBoxSize", entry)
        const k = dprCap()
        return Object.freeze([Object.freeze({ inlineSize: Math.round(box.inlineSize * k), blockSize: Math.round(box.blockSize * k) })])
      }
      const wrap = (entry) =>
        new Proxy(entry, {
          get(target, prop) {
            if (prop === "devicePixelContentBoxSize") return scaled(target)
            const value = Reflect.get(target, prop, target)
            return typeof value === "function" ? value.bind(target) : value
          },
        })
      window.ResizeObserver = class extends NativeObserver {
        constructor(callback) {
          super((entries, observer) => callback(dprCap() === REAL_DPR ? entries : entries.map(wrap), observer))
        }
      }
    } catch {
      // Not redefinable here: the app keeps the screen's density
    }
  }

  // The bars need the app's title bar on top (Settings > General > Bottom navigation off).
  // Set once per browser, so a later choice in Settings sticks; with it on, the bars stay out.
  try {
    if (localStorage.getItem(MIGRATED_KEY) !== "1") {
      const raw = localStorage.getItem(SETTINGS_KEY)
      const settings = raw ? JSON.parse(raw) : {}
      if (settings && typeof settings === "object") {
        const general = settings.general && typeof settings.general === "object" ? settings.general : {}
        general.mobileTitlebarPosition = "top"
        settings.general = general
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
      }
      localStorage.setItem(MIGRATED_KEY, "1")
    }
  } catch {
    // Storage blocked or unreadable: keep OpenCode's own defaults
  }

  // On touch screens the app moves the composer's + / @ ! and send (or Queue / Steer / Stop) into a
  // separate row under it. It decides from the touch point count and the pointer and hover media
  // queries, so phones are told they have a fine pointer that hovers: the composer keeps those
  // controls inside itself, as on a laptop. Touch input itself still arrives as touch pointer events.
  {
    for (const target of [Navigator.prototype, navigator]) {
      try {
        Object.defineProperty(target, "maxTouchPoints", { configurable: true, get: () => 0 })
      } catch {
        // Not redefinable here: the app keeps its touch row
      }
    }
    // Answer as a laptop: a coarse or non-hovering pointer never matches, a fine or hovering one
    // always does. (Rewriting "coarse" to "fine" answered the wrong question on laptops, which
    // then drew the phone row.)
    const NEVER = "((pointer: fine) and (pointer: coarse))"
    const ALWAYS = "((pointer: fine) or (pointer: coarse) or (pointer: none))"
    const matchMedia = window.matchMedia.bind(window)
    // The app watches "(resolution: Ndppx)" for its density changing: asked with the capped density,
    // it is told about the screen's, so the capped density reads as current
    const density = (n) => (Math.abs(Number(n) - dprCap()) < 1e-6 ? String(REAL_DPR) : n)
    window.matchMedia = (query) =>
      matchMedia(
        String(query)
          .replace(/\((?:any-)?(pointer|hover):\s*(coarse|none|fine|hover)\)/g, (feature, kind, value) => {
            if (value === "coarse" || (kind === "hover" && value === "none")) return NEVER
            if (value === "fine" || value === "hover") return ALWAYS
            return feature
          })
          .replace(/\(resolution:\s*([\d.]+)dppx\)/g, (_, n) => `(resolution: ${density(n)}dppx)`)
          .replace(/\(-webkit-device-pixel-ratio:\s*([\d.]+)\)/g, (_, n) => `(-webkit-device-pixel-ratio: ${density(n)})`),
      )
  }

  const FONT = `-apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif`
  const STYLE = `
html.ocx-nav {
  --ocx-bar: calc(${BAR_HEIGHT}px + env(safe-area-inset-bottom));
  --ocx-hide: 0px;
  --ocx-ease: cubic-bezier(0.22, 1, 0.36, 1);
}
html.ocx-nav.ocx-keyboard { --ocx-bar: 0px; }
/* What shows past the canvas, under the system bars, is the bars' colour too */
html.ocx-nav, html.ocx-nav body { background: var(--ocx-bg); }
html.ocx-nav canvas {
  top: calc(-1 * var(--ocx-shift)) !important;
  bottom: auto !important;
  height: calc(100% + var(--ocx-shift) - var(--ocx-bar) + var(--ocx-hide) - var(--ocx-nudge, 0px)) !important;
}
html.ocx-nav .ocx-a11y-root { transform: translateY(calc(-1 * var(--ocx-shift))); }
.ocx-title, .ocx-tabbar, .ocx-jump, .ocx-plus, .ocx-menu, .ocx-pull, .ocx-slip { display: none; }
/* A picture of the part that slides away, over the canvas and under the bars */
html.ocx-nav .ocx-slip.ocx-on { display: block; position: fixed; left: 0; width: 100%; z-index: 2147482998; pointer-events: none; }
html.ocx-nav .ocx-pull { display: grid; }
html.ocx-nav .ocx-title,
html.ocx-nav:not(.ocx-keyboard) .ocx-tabbar { display: flex; }
html.ocx-nav.ocx-plus-on:not(.ocx-hidden):not(.ocx-popup) .ocx-plus { display: flex; }
/* The arrow and the menu stay laid out and fade in and out */
html.ocx-nav .ocx-jump { display: grid; }
html.ocx-nav .ocx-menu { display: flex; }
.ocx-jump, .ocx-menu {
  opacity: 0; visibility: hidden; pointer-events: none;
  transition: opacity 180ms ease, transform 220ms var(--ocx-ease), visibility 0s linear 220ms;
}
.ocx-jump { transform: translateY(10px) scale(0.92); }
.ocx-menu { transform: translateY(6px) scale(0.97); transform-origin: 0 100%; }
html.ocx-nav.ocx-hidden:not(.ocx-keyboard):not(.ocx-popup) .ocx-jump,
html.ocx-nav.ocx-menu-on:not(.ocx-hidden):not(.ocx-popup) .ocx-menu {
  opacity: 1; visibility: visible; pointer-events: auto; transform: none;
  transition: opacity 180ms ease, transform 220ms var(--ocx-ease), visibility 0s;
}
.ocx-tabbar { transition: filter 200ms ease; }
html.ocx-nav.ocx-popup .ocx-tabbar { filter: brightness(0.45); }
.ocx-title {
  position: fixed; left: 0; right: 0; top: 0; z-index: 2147483000;
  height: var(--ocx-title-h); overflow: hidden; box-sizing: border-box;
  margin: 0; border: 0; padding: 0; width: 100%;
  background: var(--ocx-bg); color: var(--ocx-fg);
  font: 600 16px/1.2 ${FONT}; text-align: left;
  align-items: center; gap: 10px; touch-action: none;
  -webkit-tap-highlight-color: transparent; -webkit-user-select: none; user-select: none;
}
.ocx-title video { position: absolute; left: 0; top: 0; pointer-events: none; object-fit: fill; }
.ocx-title.ocx-text { padding: env(safe-area-inset-top) 20px 0 18px; }
.ocx-title.ocx-text video, .ocx-title:not(.ocx-text) span { display: none; }
.ocx-title-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ocx-title-count { flex: none; color: var(--ocx-muted); font-weight: 500; font-variant-numeric: tabular-nums; }
.ocx-tabbar {
  position: fixed; left: 0; right: 0; bottom: 0; z-index: 2147483000;
  height: var(--ocx-bar); box-sizing: border-box;
  padding: 4px 8px env(safe-area-inset-bottom);
  background: var(--ocx-bg); border-top: 1px solid var(--ocx-line);
}
.ocx-tab {
  flex: 1; height: 52px; margin: 0; padding: 0; border: 0; border-radius: 10px;
  background: transparent; color: var(--ocx-muted); font: 500 11.5px/1 ${FONT};
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  -webkit-tap-highlight-color: transparent;
  transition: color 160ms ease, background-color 160ms ease;
}
.ocx-tab svg { transition: color 160ms ease, transform 200ms var(--ocx-ease); }
.ocx-tab:active svg, .ocx-jump:active, .ocx-plus:active span { transform: scale(0.92); }
.ocx-plus span, .ocx-menu button { transition: background-color 120ms ease, transform 160ms var(--ocx-ease); }
.ocx-tab[aria-current="page"] { color: var(--ocx-fg); }
.ocx-tab[aria-current="page"] svg { color: var(--ocx-accent); }
.ocx-tab:active, .ocx-text:active, .ocx-menu button:active { background: var(--ocx-hover); }
.ocx-jump {
  position: fixed; left: 50%; bottom: calc(var(--ocx-bar) + 14px); z-index: 2147483000;
  width: 44px; height: 44px; margin: 0 0 0 -22px; padding: 0; border-radius: 22px;
  border: 1px solid var(--ocx-line); background: var(--ocx-raised); color: var(--ocx-fg);
  place-items: center; box-shadow: 0 6px 18px #0006; -webkit-tap-highlight-color: transparent;
}
.ocx-plus {
  position: fixed; z-index: 2147483000; box-sizing: border-box; margin: 0; padding: 0; border: 0; border-radius: 10px;
  background: var(--ocx-surface); color: var(--ocx-fg);
  align-items: stretch; justify-content: stretch; -webkit-tap-highlight-color: transparent;
}
.ocx-plus span {
  flex: 1; box-sizing: border-box; border-radius: 10px; border: 1px solid var(--ocx-edge);
  display: grid; place-items: center;
}
.ocx-plus:active span, .ocx-plus[aria-expanded="true"] span { background: var(--ocx-hover); }
.ocx-menu {
  position: fixed; z-index: 2147483001; min-width: 210px; box-sizing: border-box; padding: 6px;
  flex-direction: column; gap: 2px; border-radius: 14px;
  border: 1px solid var(--ocx-line); background: var(--ocx-raised); box-shadow: 0 12px 32px #0008;
}
.ocx-menu button {
  display: flex; align-items: center; gap: 12px; height: 44px; margin: 0; padding: 0 12px;
  border: 0; border-radius: 9px; background: transparent; color: var(--ocx-fg);
  font: 500 15px/1 ${FONT}; text-align: left; -webkit-tap-highlight-color: transparent;
}
.ocx-menu button span:first-child { width: 20px; text-align: center; color: var(--ocx-muted); }
/* Slides out from under the title bar as it is pulled down */
.ocx-pull {
  position: fixed; left: 50%; top: calc(var(--ocx-title-h) - 44px); z-index: 2147482999;
  width: 40px; height: 40px; margin-left: -20px; border-radius: 20px; place-items: center; pointer-events: none;
  background: var(--ocx-raised); color: var(--ocx-muted); border: 1px solid var(--ocx-line); box-sizing: border-box;
  opacity: 0;
}
.ocx-pull.ocx-back { transition: transform 220ms var(--ocx-ease), opacity 220ms ease; }
.ocx-pull.ocx-ready { color: var(--ocx-accent); }
.ocx-pull.ocx-going svg { animation: ocx-spin 800ms linear infinite; }
@keyframes ocx-spin { to { transform: rotate(360deg); } }
.ocx-fps {
  position: fixed; right: 8px; top: calc(var(--ocx-title-h, 0px) + 6px); z-index: 2147483002; text-align: right;
  padding: 4px 7px; border-radius: 7px; pointer-events: none; white-space: pre;
  background: #000000b3; color: #fff; font: 500 10.5px/1.35 ui-monospace, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}
@media (prefers-reduced-motion: reduce) {
  .ocx-pull.ocx-going svg { animation: none; }
  .ocx-pull.ocx-back, .ocx-jump, .ocx-menu, .ocx-tab, .ocx-tab svg, .ocx-tabbar, .ocx-plus span, .ocx-menu button { transition: none !important; }
}
`

  const SVG_NS = "http://www.w3.org/2000/svg"
  const TAB_ICONS = [{ stroke: "M4 5h16v11H9l-5 4z" }, { stroke: "M12 4v8M8 8h8M8 18h8" }, { dots: [5, 12, 19] }]

  function svgIcon(spec, size) {
    const svg = document.createElementNS(SVG_NS, "svg")
    svg.setAttribute("width", String(size))
    svg.setAttribute("height", String(size))
    svg.setAttribute("viewBox", "0 0 24 24")
    svg.setAttribute("aria-hidden", "true")
    if (spec.stroke) {
      svg.setAttribute("fill", "none")
      svg.setAttribute("stroke", "currentColor")
      svg.setAttribute("stroke-width", "1.8")
      svg.setAttribute("stroke-linecap", "round")
      svg.setAttribute("stroke-linejoin", "round")
      const path = document.createElementNS(SVG_NS, "path")
      path.setAttribute("d", spec.stroke)
      svg.append(path)
    } else {
      svg.setAttribute("fill", "currentColor")
      for (const cx of spec.dots) {
        const dot = document.createElementNS(SVG_NS, "circle")
        dot.setAttribute("cx", String(cx))
        dot.setAttribute("cy", "12")
        dot.setAttribute("r", "1.7")
        svg.append(dot)
      }
    }
    return svg
  }

  /** Our own element, of a tag, marked so the observer and the popup check pass over it. */
  function own(tag, className) {
    const el = document.createElement(tag)
    el.className = className
    el.dataset.ocx = ""
    return el
  }

  /** Sets a custom property on the page root only when it differs (each set restyles the page). */
  function setVar(name, value) {
    const root = document.documentElement
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value)
  }

  /** Sets an inline style only when it differs, so repeated layout passes cause no mutations. */
  function setStyle(el, css) {
    if (el.getAttribute("style") !== css) el.setAttribute("style", css)
  }

  function start() {
    const root = document.documentElement
    const style = document.createElement("style")
    style.textContent = STYLE
    document.head.append(style)

    // ── Elements ──
    const title = own("div", "ocx-title")
    title.setAttribute("aria-hidden", "true")
    const video = document.createElement("video")
    video.muted = true
    video.playsInline = true
    video.autoplay = true
    video.setAttribute("aria-hidden", "true")
    const titleText = document.createElement("span")
    titleText.className = "ocx-title-text"
    const titleCount = document.createElement("span")
    titleCount.className = "ocx-title-count"
    title.append(video, titleText, titleCount)

    const bar = own("nav", "ocx-tabbar")
    bar.setAttribute("aria-label", "Session view")

    const jump = own("button", "ocx-jump")
    jump.type = "button"
    jump.setAttribute("aria-label", "Jump to latest")
    jump.append(svgIcon({ stroke: "M12 5v14M6 13l6 6 6-6" }, 20))

    const plus = own("button", "ocx-plus")
    plus.type = "button"
    plus.setAttribute("aria-label", "Add to message")
    plus.setAttribute("aria-haspopup", "menu")
    plus.setAttribute("aria-expanded", "false")
    const plusIcon = document.createElement("span")
    plusIcon.append(svgIcon({ stroke: "M12 5v14M5 12h14" }, 20))
    plus.append(plusIcon)

    const menu = own("div", "ocx-menu")
    menu.setAttribute("role", "menu")
    menu.setAttribute("aria-label", "Add to message")

    const pull = own("div", "ocx-pull")
    pull.setAttribute("aria-hidden", "true")
    pull.append(svgIcon({ stroke: "M20 11a8 8 0 1 0-2.3 6.3M20 4v7h-7" }, 20))

    const slip = own("div", "ocx-slip")
    slip.setAttribute("aria-hidden", "true")
    // In a shadow root: the page's only canvas must stay the app's
    const slipCanvas = document.createElement("canvas")
    slipCanvas.style.cssText = "display:block;width:100%;height:100%"
    slip.attachShadow({ mode: "open" }).append(slipCanvas)

    document.body.append(title, bar, jump, plus, menu, pull, slip)

    // ── FPS meter ──
    // Frames the page gets per second, and the ones that ran long: over 16.7 ms misses even 60 Hz,
    // over 50 ms is a visible stutter. Counted over the last second; the worst over the last five.
    let meter = null
    let meterFrame = 0
    function setMeter(on) {
      if (!on) {
        if (meterFrame) cancelAnimationFrame(meterFrame)
        meterFrame = 0
        meter?.remove()
        meter = null
        return
      }
      if (meter) return
      meter = own("div", "ocx-fps")
      meter.setAttribute("aria-hidden", "true")
      document.body.append(meter)
      const times = []
      let last = 0
      let shown = 0
      const tick = (now) => {
        meterFrame = requestAnimationFrame(tick)
        if (document.visibilityState !== "visible") {
          last = 0
          return
        }
        if (last) times.push([now, now - last])
        last = now
        while (times.length && now - times[0][0] > 5000) times.shift()
        if (now - shown < 500 || !meter) return
        shown = now
        const second = times.filter(([at]) => now - at <= 1000)
        const spent = second.reduce((sum, [, d]) => sum + d, 0)
        const fps = spent > 0 ? Math.round((second.length * 1000) / spent) : 0
        // The screen's rate from the usual frame; a frame over 1.5 of those missed at least one
        const sorted = times.map(([, d]) => d).sort((a, b) => a - b)
        const usual = sorted.length ? sorted[sorted.length >> 1] : 16.7
        const hz = Math.round(1000 / usual)
        const slow = second.filter(([, d]) => d > usual * 1.5).length
        const stutter = second.filter(([, d]) => d > 50).length
        const worst = Math.round(sorted.length ? sorted[sorted.length - 1] : 0)
        meter.textContent = `${fps} fps of ${hz} Hz  missed ${slow}  stutter ${stutter}\nworst ${worst} ms  ${dprCap().toFixed(2)}x of ${REAL_DPR.toFixed(2)}x  v${VERSION}`
      }
      meterFrame = requestAnimationFrame(tick)
    }

    // ── Settings from the plugin ──
    let perfRaw = ""
    /** Reads the settings the Inline UI plugin publishes, and applies the ones that changed. */
    function readPerf() {
      const node = document.querySelector('[aria-label^="inline-ui-phone "]')
      const raw = node?.getAttribute("aria-label")?.slice("inline-ui-phone ".length) ?? ""
      if (!raw || raw === perfRaw) return
      perfRaw = raw
      if (node.getAttribute("aria-hidden") !== "true") node.setAttribute("aria-hidden", "true")
      let next
      try {
        const published = JSON.parse(raw)
        next = normalizePerf(published)
        void syncPush(published?.notify === true, published?.push ?? null)
      } catch {
        return
      }
      const densityChanged = next.dpr !== perf.dpr
      perf = next
      try {
        localStorage.setItem(PERF_KEY, JSON.stringify(perf))
      } catch {
        // Storage blocked: applies for this page only
      }
      setMeter(perf.fps)
      if (densityChanged && REAL_DPR > 2) {
        // The app sizes its canvas when its ResizeObserver reports: a one-pixel nudge makes it report
        setVar("--ocx-nudge", "1px")
        requestAnimationFrame(() => requestAnimationFrame(() => setVar("--ocx-nudge", "0px")))
      }
    }
    setMeter(perf.fps)

    // ── Notifications ──
    // Off leaves nothing behind: no service worker is registered until they are turned on.
    const PUSH_SCOPE = "/_inline-ui/push/"
    let pushWanted = false
    let pushAsked = false

    /** Asks the browser's leave, which needs a tap: now if one just happened, else on the next. */
    async function pushAllowed() {
      if (Notification.permission !== "default") return Notification.permission === "granted"
      if (!navigator.userActivation?.isActive) {
        if (pushAsked) return false
        pushAsked = true
        await new Promise((resolve) => document.addEventListener("pointerup", resolve, { capture: true, once: true }))
        pushAsked = false
        if (!pushWanted) return false
      }
      return (await Notification.requestPermission()) === "granted"
    }

    /** `access` is the server's proxy and a token for it, from the plugin. */
    async function syncPush(on, access) {
      if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return
      pushWanted = on
      const known = await navigator.serviceWorker.getRegistration(PUSH_SCOPE)
      // The app's own worker covers "/", and answers for this folder while ours isn't there
      const ours = known && new URL(known.scope).pathname === PUSH_SCOPE ? known : null
      if (!on) {
        const sub = await ours?.pushManager.getSubscription()
        await sub?.unsubscribe()
        await ours?.unregister()
        return
      }
      if (!access || typeof access.url !== "string" || !(await pushAllowed())) return
      const call = async (name, body) => {
        const res = await fetch(`${access.url}/_inline-ui/push/${name}?t=${encodeURIComponent(access.token ?? "")}`, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) })
        if (!res.ok) throw new Error(`push ${name}: ${res.status}`)
        return res.json()
      }
      try {
        const { key } = await call("key")
        const bytes = Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0))
        const registration = await navigator.serviceWorker.register(`${PUSH_SCOPE}sw.js`, { scope: PUSH_SCOPE })
        if (!registration.active) {
          const worker = registration.installing ?? registration.waiting
          await new Promise((resolve) => worker?.addEventListener("statechange", () => worker.state === "activated" && resolve()))
        }
        let sub = await registration.pushManager.getSubscription()
        const used = sub?.options.applicationServerKey ? new Uint8Array(sub.options.applicationServerKey) : null
        // Made for another server's key: that one couldn't send to it any more
        if (sub && !(used?.length === bytes.length && used.every((b, i) => b === bytes[i]))) {
          await sub.unsubscribe()
          sub = null
        }
        sub ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes })
        await call("subscribe", sub.toJSON())
      } catch (err) {
        console.warn("[ocx] notifications are off:", err)
      }
    }
    // A tapped notification brings this page forward and names its session
    navigator.serviceWorker?.addEventListener("message", (ev) => {
      const id = ev.data?.type === "ocx-open-session" ? ev.data.session : null
      if (typeof id !== "string" || !/^ses_[A-Za-z0-9]+$/.test(id)) return
      if (new URLSearchParams(location.search).get("session") !== id) location.assign(`/?session=${id}`)
    })

    // ── The app's own elements, found again every pass: it replaces them freely ──
    const canvas = () => document.querySelector("canvas")
    const nativeTabs = () => {
      const list = document.getElementById("narrow-view-tabs")
      return list ? { list, tabs: [...list.querySelectorAll('[role="tab"]')] } : null
    }
    const nativeTitle = () => document.querySelector('button[aria-label="Tabs"]')
    const nativeButton = (label) => document.querySelector(`button[aria-label="${label}"]`)
    const agentButton = () => document.querySelector('button[aria-label^="Choose agent"]')

    // ── Title: a live copy of the app's title row ──
    let stream = null
    let track = null
    let mirror = false
    let lastFrame = 0
    let frameTimer = 0

    function startMirror() {
      const c = canvas()
      if (!c || stream || typeof c.captureStream !== "function") return
      try {
        stream = c.captureStream(0)
        track = stream.getVideoTracks()[0] ?? null
        if (!track || typeof track.requestFrame !== "function") {
          stream = c.captureStream(4)
          track = null
        }
        video.srcObject = stream
        void video.play().catch(() => {})
      } catch {
        stream = null
      }
    }

    /** Asks for a fresh copy of the canvas, at most every FRAME_MIN_MS. */
    function requestFrame() {
      if (!track) return
      const now = performance.now()
      if (now - lastFrame >= FRAME_MIN_MS) {
        lastFrame = now
        // The copy plays only until its new frame is shown: a playing video on the page can lead
        // the phone to run its screen at a video's rate instead of its fastest
        if (typeof video.requestVideoFrameCallback === "function") {
          void video.play().catch(() => {})
          video.requestVideoFrameCallback(() => video.pause())
        }
        track.requestFrame()
        return
      }
      if (frameTimer) return
      frameTimer = setTimeout(() => {
        frameTimer = 0
        requestFrame()
      }, FRAME_MIN_MS)
    }

    /** A few copies over the next moments, for changes that animate (a press, a backdrop fading in). */
    function burstFrames() {
      for (const delay of [0, 120, 260, 450]) setTimeout(requestFrame, delay)
    }
    let lastFrameKey = ""
    // The quota and other title items change on their own now and then
    setInterval(() => {
      if (root.classList.contains("ocx-nav") && document.visibilityState === "visible") requestFrame()
    }, 3000)

    // A tap on the copy goes to the app at the same spot of its (now off-screen) title row
    // ── Pull the title bar down to reload ──
    const PULL_START = 12
    const PULL_RELOAD = 72
    let pullFrom = null
    let pulling = false
    function drawPull(dy, back) {
      const y = Math.max(0, Math.min(96, dy * 0.75))
      pull.classList.toggle("ocx-back", back)
      pull.classList.toggle("ocx-ready", dy >= PULL_RELOAD)
      pull.style.transform = `translateY(${y}px) rotate(${Math.round(y * 2.5)}deg)`
      pull.style.opacity = String(Math.min(1, y / 40))
    }
    /** True while the pointer is pulling, so the app doesn't see it. */
    function pullMove(ev) {
      if (ev.type === "pointerdown") {
        pullFrom = perf.gestures && !root.classList.contains("ocx-popup") ? { x: ev.clientX, y: ev.clientY } : null
        pulling = false
        return false
      }
      if (!pullFrom) return false
      const dy = ev.clientY - pullFrom.y
      if (ev.type === "pointermove") {
        if (!pulling && (dy < PULL_START || dy < Math.abs(ev.clientX - pullFrom.x) * 1.5)) return false
        if (!pulling) {
          pulling = true
          // The app has the press already: it ends there without a tap
          sendToApp(ev, "pointercancel")
        }
        drawPull(dy, false)
        return true
      }
      pullFrom = null
      if (!pulling) return false
      pulling = false
      if (ev.type === "pointerup" && dy >= PULL_RELOAD) {
        drawPull(PULL_RELOAD, true)
        pull.classList.add("ocx-going")
        location.reload()
      } else drawPull(0, true)
      return true
    }

    const forward = (ev) => {
      if (ev.type === "pointerdown") title.setPointerCapture?.(ev.pointerId)
      if (pullMove(ev)) return
      if (!canvas() || !mirror) return
      ev.preventDefault()
      sendToApp(ev, ev.type)
      burstFrames()
    }
    function sendToApp(ev, type) {
      canvas()?.dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: ev.clientX,
          clientY: ev.clientY - shift,
          // Its own pointer id: the app may capture it, and the real one must stay with the copy
          pointerId: 9000 + ev.pointerId,
          pointerType: ev.pointerType,
          isPrimary: ev.isPrimary,
          button: ev.button,
          buttons: ev.buttons,
        }),
      )
    }
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) title.addEventListener(type, forward)
    title.addEventListener("click", () => {
      if (!mirror) nativeTitle()?.click()
    })

    // ── Bottom bar ──
    let barKey = ""
    bar.addEventListener("click", (ev) => {
      // With one of the app's menus or sheets open, a tap on the dimmed bar closes it, as a tap on
      // its backdrop would: pressed on the canvas just under the title bar, clear of bottom sheets
      if (root.classList.contains("ocx-popup")) {
        const c = canvas()
        const y = Number.parseFloat(root.style.getPropertyValue("--ocx-title-h")) + 24
        if (c) for (const type of ["pointerdown", "pointerup"]) c.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientX: 24, clientY: y, pointerId: 9100, pointerType: "touch", isPrimary: true, button: 0, buttons: type === "pointerup" ? 0 : 1 }))
        return
      }
      const target = ev.target instanceof Element ? ev.target.closest(".ocx-tab") : null
      if (!target) return
      nativeTabs()?.tabs[Number(target.dataset.index)]?.click()
    })

    function renderBar(tabs) {
      const labels = tabs.map((t) => (t.textContent || "").trim().replace(/\.{3}$|…$/, ""))
      const selected = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true")
      const key = `${labels.join("|")}#${selected}`
      if (key === barKey) return
      barKey = key
      bar.replaceChildren(
        ...labels.map((label, index) => {
          const tab = document.createElement("button")
          tab.type = "button"
          tab.className = "ocx-tab"
          tab.dataset.index = String(index)
          if (index === selected) tab.setAttribute("aria-current", "page")
          const text = document.createElement("span")
          text.textContent = label
          tab.append(svgIcon(TAB_ICONS[Math.min(index, TAB_ICONS.length - 1)], 22), text)
          return tab
        }),
      )
    }

    // ── Swipe between Session and Changes ──
    // The canvas follows the finger a little, and the tab changes on release. Left to the app: drags
    // from the screen's edge (the phone's own back gesture), and ones that start on something that
    // scrolls sideways itself.
    const SWIPE_LOCK = 14
    const SWIPE_EDGE = 28
    let swipe = null
    const SIDEWAYS = '[role="slider"], [role="tablist"], pre, code, table, [role="table"], [role="grid"], input, textarea'
    function overSideways(x, y) {
      for (const el of document.querySelectorAll(SIDEWAYS)) {
        if (el.closest("[data-ocx]")) continue
        const box = el.getBoundingClientRect()
        if (box.height > 28 && x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return true
      }
      return false
    }
    function endSwipe(commit) {
      const c = canvas()
      const s = swipe
      swipe = null
      if (!s?.locked || !c) return
      const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      const from = c.style.transform
      c.style.transform = ""
      if (commit) nativeTabs()?.tabs[s.to]?.click()
      if (!calm) {
        const start = commit ? `translateX(${s.to > s.at ? 36 : -36}px)` : from
        c.animate([{ transform: start, opacity: commit ? 0.6 : 1 }, { transform: "none", opacity: 1 }], { duration: 220, easing: "cubic-bezier(0.22, 1, 0.36, 1)" })
      }
    }
    window.addEventListener("pointerdown", (ev) => {
      endSwipe(false)
      if (!perf.gestures || !ev.isPrimary || ev.pointerType !== "touch" || ev.target !== canvas()) return
      if (!root.classList.contains("ocx-nav") || root.classList.contains("ocx-popup") || root.classList.contains("ocx-keyboard")) return
      if (ev.clientX < SWIPE_EDGE || ev.clientX > window.innerWidth - SWIPE_EDGE) return
      const composerTop = document.getElementById("composer")?.getBoundingClientRect().top ?? window.innerHeight
      if (!shownHidden && ev.clientY >= composerTop) return
      const at = nativeTabs()?.tabs.findIndex((t) => t.getAttribute("aria-selected") === "true") ?? -1
      if (at !== 0 && at !== 1) return
      swipe = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, t: ev.timeStamp, at, to: 1 - at, locked: false }
    }, { capture: true, passive: true })
    window.addEventListener("pointermove", (ev) => {
      if (!swipe || ev.pointerId !== swipe.id) return
      const dx = ev.clientX - swipe.x
      const dy = ev.clientY - swipe.y
      if (!swipe.locked) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < SWIPE_LOCK) return
        const forwards = swipe.to > swipe.at ? dx < 0 : dx > 0
        if (!forwards || Math.abs(dx) < Math.abs(dy) * 2 || overSideways(swipe.x, swipe.y)) {
          swipe = null
          return
        }
        swipe.locked = true
      }
      const c = canvas()
      if (c) c.style.transform = `translateX(${Math.round(dx * 0.35)}px)`
    }, { capture: true, passive: true })
    window.addEventListener("pointerup", (ev) => {
      if (!swipe || ev.pointerId !== swipe.id) return
      const dx = Math.abs(ev.clientX - swipe.x)
      const speed = dx / Math.max(1, ev.timeStamp - swipe.t)
      endSwipe(dx > window.innerWidth * 0.3 || (dx > 48 && speed > 0.45))
    }, { capture: true, passive: true })
    window.addEventListener("pointercancel", () => endSwipe(false), { capture: true, passive: true })

    // ── Composer: hides while reading back, returns at the bottom or from the arrow ──
    // The app moves its elements only every 0.8 s or so while it scrolls, so their positions tell
    // where the timeline was, not where it is or which way it goes. The direction comes from the
    // finger, and the canvas takes its new height in one step once the scroll has slowed down.
    /** Whether the reader has scrolled back far enough for the composer to go. */
    let hidden = false
    /** Whether it is gone now: follows `hidden`, in "settle" mode once the scroll is over. */
    let shownHidden = false
    let applyNow = false
    let settleTimer = 0
    /** The room the composer takes, up to the canvas's bottom. */
    let composerBlock = 0
    /** From the composer's bottom to the canvas's, null until measured. */
    let composerGap = null
    let canvasHeight = 0
    let canvasSince = 0
    let lastTimelineBottom = null
    /** The reader's last scroll: 1 back, -1 forward, and the timeline's bottom when it began. */
    let direction = 0
    let scrollBase = null
    let finger = null
    /** When that scroll counts as over. */
    let quietAt = 0

    const scrollOver = (after) => {
      quietAt = performance.now() + after
      schedule()
    }
    window.addEventListener("pointerdown", (ev) => {
      if (!ev.isPrimary || ev.pointerId >= 9000 || ev.target !== canvas()) return
      finger = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moves: [], scrolling: false }
    }, { capture: true, passive: true })
    window.addEventListener("pointermove", (ev) => {
      if (finger?.id !== ev.pointerId) return
      const dy = ev.clientY - (finger.moves.at(-1)?.y ?? finger.y)
      if (!finger.scrolling) {
        const far = Math.abs(ev.clientY - finger.y)
        if (far < 8 || far < Math.abs(ev.clientX - finger.x)) return
        finger.scrolling = true
        scrollBase = lastTimelineBottom
      }
      if (dy !== 0) direction = dy > 0 ? 1 : -1
      finger.moves.push({ y: ev.clientY, t: ev.timeStamp })
      while (finger.moves.length > 2 && ev.timeStamp - finger.moves[0].t > 100) finger.moves.shift()
    }, { capture: true, passive: true })
    const fingerUp = (ev) => {
      if (finger?.id !== ev.pointerId) return
      const [first] = finger.moves
      const last = finger.moves.at(-1)
      const speed = first && last && last.t > first.t && ev.timeStamp - last.t < 80 ? Math.abs(last.y - first.y) / (last.t - first.t) : 0
      finger = null
      scrollOver(Math.max(SETTLE_MS, COAST_MS * Math.log(speed / COAST_SLOW)))
    }
    window.addEventListener("pointerup", fingerUp, { capture: true, passive: true })
    window.addEventListener("pointercancel", fingerUp, { capture: true, passive: true })
    window.addEventListener("wheel", (ev) => {
      if (ev.deltaY === 0) return
      if (performance.now() > quietAt) scrollBase = lastTimelineBottom
      direction = ev.deltaY < 0 ? 1 : -1
      scrollOver(SETTLE_MS * 2)
    }, { capture: true, passive: true })

    // The canvas changes height at once: sliding it would make the app lay everything out on every
    // frame. A picture of what goes slides instead, taken from the title's live copy of the canvas.
    let slide = null
    function endSlide() {
      slide?.cancel()
      slide = null
      slip.classList.remove("ocx-on")
    }
    /** Copies a strip of the canvas, `top` in page coordinates, from the newest frame. */
    function takeSlip(top, height) {
      const cbox = canvas()?.getBoundingClientRect()
      const k = cbox ? video.videoWidth / cbox.width : 0
      const pen = slipCanvas.getContext("2d")
      if (!k || !cbox || !pen || height < 1) return false
      slipCanvas.width = video.videoWidth
      slipCanvas.height = Math.round(height * k)
      slip.style.top = `${top}px`
      slip.style.height = `${height}px`
      pen.drawImage(video, 0, Math.round((top - cbox.top) * k), slipCanvas.width, slipCanvas.height, 0, 0, slipCanvas.width, slipCanvas.height)
      return true
    }
    /** Runs `then` once a frame of the canvas as it is now has arrived, or false after a moment without one. */
    function withFrame(then) {
      let done = false
      const finish = (fresh) => {
        if (done) return
        done = true
        clearTimeout(timer)
        // As in requestFrame: left playing, it can hold the phone's screen at a video's rate
        video.pause()
        then(fresh)
      }
      const timer = setTimeout(finish, 120, false)
      if (!track || !mirror || typeof video.requestVideoFrameCallback !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return finish(false)
      video.requestVideoFrameCallback(() => finish(true))
      void video.play().catch(() => {})
      track.requestFrame()
    }
    let changing = false
    /** Hides or shows the composer, sliding it if a picture of the canvas can be had. */
    function applyHidden() {
      changing = true
      endSlide()
      // The app follows the end only once it has settled there. Still bouncing back from a flick, it
      // would keep its place when the canvas shrinks and leave the last lines under the composer.
      if (!hidden && direction <= 0) scrollToEnd()
      withFrame((fresh) => {
        changing = false
        if (hidden === shownHidden || (finger && perf.hide !== "scroll")) return schedule()
        const cbox = canvas()?.getBoundingClientRect()
        const block = composerBlock
        const going = hidden
        const titleHeight = title.getBoundingClientRect().bottom
        // Hiding: the composer slides down off the conversation, which stays where it is. Showing: the
        // app stays at the bottom, so the conversation and the composer come up together, and the
        // strip that leaves at the top goes with them.
        const pictured = fresh && cbox && (going ? takeSlip(cbox.bottom - block, block) : takeSlip(titleHeight, block))
        shownHidden = going
        root.classList.toggle("ocx-hidden", going)
        setVar("--ocx-hide", going ? `${block}px` : "0px")
        if (pictured) {
          const timing = { duration: SLIDE_MS, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
          slip.classList.add("ocx-on")
          slide = slip.animate([{ transform: "none" }, { transform: `translateY(${going ? block : -block}px)` }], timing)
          slide.onfinish = () => {
            endSlide()
            schedule()
          }
          if (!going) canvas()?.animate([{ transform: `translateY(${block}px)` }, { transform: "none" }], timing)
        }
        schedule()
      })
    }

    /** Takes the conversation to its end, as the End key does. */
    function scrollToEnd() {
      const c = canvas()
      if (!c) return
      c.focus({ preventScroll: true })
      for (const type of ["keydown", "keyup"]) {
        c.dispatchEvent(new KeyboardEvent(type, { key: "End", code: "End", keyCode: 35, bubbles: true, cancelable: true }))
      }
    }

    jump.addEventListener("click", () => {
      scrollToEnd()
      hidden = false
      applyNow = true
      direction = 0
      schedule()
    })

    // ── + menu over the composer's own + ──
    let menuOpen = false

    /** Types `text` into the prompt, as pressing the key would: the app opens its picker for / @ !. */
    function typeIntoPrompt(text) {
      const c = canvas()
      const composer = document.getElementById("composer")
      if (!c || !composer) return
      const box = composer.getBoundingClientRect()
      for (const type of ["pointerdown", "pointerup"]) {
        c.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: box.left + 60,
            clientY: box.top + 22,
            pointerId: 9200,
            pointerType: "touch",
            isPrimary: true,
            button: 0,
            buttons: type === "pointerup" ? 0 : 1,
          }),
        )
      }
      setTimeout(() => {
        if (document.activeElement instanceof HTMLTextAreaElement) document.execCommand("insertText", false, text)
      }, 120)
    }

    /** Presses the app's button, or types its key when the app shows no button for it. */
    const pressOrType = (label, key) => () => {
      const btn = nativeButton(label)
      if (btn) btn.click()
      else typeIntoPrompt(key)
    }
    const MENU_ITEMS = [
      { glyph: "+", text: () => "Attach files", show: () => nativeButton("Add images and files"), run: () => nativeButton("Add images and files")?.click() },
      { glyph: "/", text: () => "Commands", show: () => true, run: pressOrType("Commands", "/") },
      { glyph: "@", text: () => "Context", show: () => true, run: pressOrType("Context", "@") },
      { glyph: "!", text: () => "Shell command", show: () => true, run: pressOrType("Shell command", "!") },
    ]

    function setMenu(open) {
      menuOpen = open
      plus.setAttribute("aria-expanded", open ? "true" : "false")
      root.classList.toggle("ocx-menu-on", open)
      if (!open) return
      menu.replaceChildren(
        ...MENU_ITEMS.filter((item) => item.show()).map((item) => {
          const row = document.createElement("button")
          row.type = "button"
          row.setAttribute("role", "menuitem")
          const glyph = document.createElement("span")
          glyph.textContent = item.glyph
          const text = document.createElement("span")
          text.textContent = item.text()
          row.append(glyph, text)
          row.addEventListener("click", () => {
            setMenu(false)
            item.run()
          })
          return row
        }),
      )
      const box = plus.getBoundingClientRect()
      setStyle(menu, `left:${Math.max(8, Math.round(box.left))}px;bottom:${Math.round(window.innerHeight - box.top + 8)}px`)
      menu.querySelector("button")?.focus({ preventScroll: true })
    }
    plus.addEventListener("click", () => setMenu(!menuOpen))
    document.addEventListener(
      "pointerdown",
      (ev) => {
        if (menuOpen && ev.target instanceof Node && !menu.contains(ev.target) && !plus.contains(ev.target)) setMenu(false)
      },
      true,
    )
    document.addEventListener(
      "keydown",
      (ev) => {
        if (menuOpen && ev.key === "Escape") setMenu(false)
      },
      true,
    )

    // ── Theme ──
    let themeKey = ""
    /** Applies the theme colors the Inline UI plugin publishes. False while there are none. */
    function applyTheme() {
      const node = document.querySelector('[aria-label^="inline-ui-theme "]')
      const raw = node?.getAttribute("aria-label")?.slice("inline-ui-theme ".length) ?? ""
      if (!raw) return false
      if (node.getAttribute("aria-hidden") !== "true") node.setAttribute("aria-hidden", "true")
      if (raw === themeKey) return true
      let colors
      try {
        colors = JSON.parse(raw)
      } catch {
        return false
      }
      if (!colors || typeof colors !== "object") return false
      for (const name of ["bg", "fg", "muted", "line", "edge", "hover", "accent", "surface", "raised"]) {
        const value = colors[name]
        if (typeof value !== "string" || !CSS.supports("color", value)) return false
        root.style.setProperty(`--ocx-${name}`, value)
      }
      themeKey = raw
      rememberBarColor()
      requestFrame()
      return true
    }

    // ── System bars ──
    // Installed as an app, the phone's status bar takes the page's theme colour, and where the page
    // runs under the gesture bar that shows its background. Both get the title and tab bars' colour.
    // Android paints the gesture bar with the manifest's theme colour instead, which a page can't set:
    // the proxy puts in the colour from these cookies, one for the phone's light mode and one for dark.
    function rememberBarColor() {
      const rgb = getComputedStyle(bar).backgroundColor.match(/^rgb\((\d+), (\d+), (\d+)\)$/)
      if (!rgb) return
      const hex = rgb.slice(1).map((n) => Number(n).toString(16).padStart(2, "0")).join("")
      const mode = window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"
      document.cookie = `ocx-bar-${mode}=${hex}; path=/; max-age=31536000; samesite=lax`
    }
    let pageThemeMetas = null
    function syncSystemBars(on) {
      const color = on ? root.style.getPropertyValue("--ocx-bg").trim() : ""
      let ours = document.querySelector('meta[name="theme-color"][data-ocx]')
      if (color) {
        if (!ours) {
          pageThemeMetas = [...document.querySelectorAll('meta[name="theme-color"]')]
          for (const meta of pageThemeMetas) meta.remove()
          ours = document.createElement("meta")
          ours.name = "theme-color"
          ours.setAttribute("data-ocx", "")
          document.head.append(ours)
        }
        if (ours.content !== color) ours.content = color
      } else if (ours) {
        ours.remove()
        if (pageThemeMetas) document.head.append(...pageThemeMetas)
        pageThemeMetas = null
      }
    }

    // ── Layout pass ──
    let shift = 0
    let a11yRoot = null

    function popupOpen() {
      const sel = '[role="dialog"], [role="menu"], [role="listbox"], [aria-modal="true"]'
      for (const el of document.querySelectorAll(sel)) if (!el.closest("[data-ocx]")) return true
      // Tool UI's bottom sheets: plugin nodes can't take a dialog role, so each is a named region
      // (a `<section>` in the accessibility tree)
      if (document.querySelector('section[aria-label="Tool details"], section[aria-label="Jump to"]')) return true
      if (nativeTitle()?.getAttribute("aria-expanded") === "true") return true
      return Boolean(document.querySelector('#narrow-view-tabs [aria-expanded="true"]'))
    }

    function deactivate() {
      if (!root.classList.contains("ocx-nav")) return
      root.classList.remove("ocx-nav", "ocx-keyboard", "ocx-hidden", "ocx-popup", "ocx-plus-on", "ocx-menu-on")
      a11yRoot?.classList.remove("ocx-a11y-root")
      shift = 0
      hidden = false
      shownHidden = false
      menuOpen = false
      lastTimelineBottom = null
      direction = 0
      endSlide()
      syncSystemBars(false)
    }

    /** Where the project row right under the tabs ends (its button plus the same padding below as
     * above), inside the shown tab's panel, if there is one. Canvas coordinates. */
    function projectRowBottom(tabsBottom) {
      for (const panel of document.querySelectorAll('[role="tabpanel"]')) {
        for (const btn of panel.querySelectorAll("button[aria-expanded]")) {
          const box = btn.getBoundingClientRect()
          const gap = box.top + shift - tabsBottom
          if (box.height > 0 && box.height <= 64 && gap >= -1 && gap <= 12) return box.bottom + shift + Math.max(0, gap)
        }
      }
      return null
    }

    function update() {
      readPerf()
      const found = nativeTabs()
      const titleBtn = nativeTitle()
      if (!found || found.tabs.length === 0 || !titleBtn || window.innerWidth >= NARROW_MAX || !applyTheme()) {
        deactivate()
        return
      }
      // Accessibility boxes sit where the app draws, so undo our own shift when measuring
      const listBox = found.list.getBoundingClientRect()
      const tabsTop = listBox.top + shift
      const tabsBottom = tabsTop + listBox.height
      const titleTop = titleBtn.getBoundingClientRect().top + shift
      // Only the title-on-top layout: with Bottom navigation on, the app's own layout stays
      if (listBox.height <= 0 || titleTop > tabsTop || tabsTop > 160) {
        deactivate()
        return
      }
      const contentTop = projectRowBottom(tabsBottom) ?? tabsBottom
      const nextShift = Math.max(0, Math.round(contentTop - tabsTop))
      setVar("--ocx-shift", `${nextShift}px`)
      setVar("--ocx-title-h", `${Math.round(tabsTop)}px`)
      shift = nextShift

      const rootEl = [...document.body.children].find((el) => el.contains(found.list)) || null
      if (rootEl !== a11yRoot) {
        a11yRoot?.classList.remove("ocx-a11y-root")
        a11yRoot = rootEl
      }
      a11yRoot?.classList.add("ocx-a11y-root")

      // Title: the copy once frames arrive, else the title text
      startMirror()
      const c = canvas()
      const cbox = c?.getBoundingClientRect()
      mirror = Boolean(stream && video.videoWidth > 0 && cbox)
      title.classList.toggle("ocx-text", !mirror)
      // Scaled so the copied frame is as wide as the canvas, and its height from the frame itself:
      // while the canvas resizes (the composer going), the last frame keeps its scale until a new
      // one comes. Not from the pixel density: with the resolution capped, and on phones that copy
      // the canvas at their own size, frame pixels aren't density pixels.
      if (mirror && cbox) {
        const scale = cbox.width / video.videoWidth
        setStyle(video, `width:${Math.round(cbox.width)}px;height:${Math.round(video.videoHeight * scale)}px`)
      }
      const spans = titleBtn.querySelectorAll("span")
      const name = (spans[0]?.textContent || titleBtn.textContent || "").trim()
      const count = spans.length > 1 ? (spans[spans.length - 1].textContent || "").trim() : ""
      if (titleText.textContent !== name) titleText.textContent = name
      if (titleCount.textContent !== count) titleCount.textContent = count

      renderBar(found.tabs)

      const vv = window.visualViewport
      const keyboard = Boolean(vv && vv.height < window.innerHeight - KEYBOARD_GAP)
      root.classList.toggle("ocx-keyboard", keyboard)
      const popup = popupOpen()
      root.classList.toggle("ocx-popup", popup)
      // New copies of the title row only when something in it may have changed: copying the
      // canvas on every pass would cost frames while scrolling
      const frameKey = `${name}|${count}|${popup ? 1 : 0}|${themeKey}|${Math.round(cbox?.width ?? 0)}`
      if (frameKey !== lastFrameKey) {
        lastFrameKey = frameKey
        burstFrames()
      }

      // Composer hiding
      const composer = document.getElementById("composer")
      const timeline = document.getElementById("timeline")
      if (composer && timeline && cbox && !keyboard && perf.hide !== "off") {
        const comp = composer.getBoundingClientRect()
        const tl = timeline.getBoundingClientRect()
        // Tool UI's bar for the running turn sits right on the composer and goes with it
        let top = comp.top
        for (const el of document.querySelectorAll('[role="status"]')) {
          const box = el.getBoundingClientRect()
          if (box.height > 20 && box.height < 60 && box.top < comp.top && box.bottom > comp.top - 16) top = box.top
        }
        // After a resize the app's elements keep their old places for a while, so the space under the
        // composer is measured only while the height has been the same for long enough. The rest is
        // measured between elements, which move together.
        const now = performance.now()
        if (Math.abs(cbox.height - canvasHeight) > 0.5) {
          canvasHeight = cbox.height
          canvasSince = now
        }
        const fresh = now - canvasSince >= FRESH_MS
        if (!shownHidden && !popup && (fresh || composerGap === null)) composerGap = Math.max(0, cbox.bottom - comp.bottom)
        const block = Math.round(comp.bottom - top + (composerGap ?? 0))
        const over = !finger?.scrolling && now >= quietAt
        if (!shownHidden || (over && fresh)) composerBlock = block
        const fromBottom = tl.bottom - comp.top
        lastTimelineBottom = tl.bottom
        if (hidden) {
          // At the bottom again, or turned back before the composer went
          if (shownHidden ? fromBottom <= 4 && direction <= 0 : fromBottom <= 4 || direction < 0) hidden = false
        } else if (shownHidden && direction > 0) {
          // Scrolled back again before the composer came: it stays away
          hidden = true
        } else if (direction > 0 && scrollBase !== null) {
          // Far enough back that the extra room can't pull the timeline to the bottom again
          if (tl.bottom - scrollBase > HIDE_AFTER_PX && fromBottom > composerBlock + 80 && !menuOpen) hidden = true
        }
        // The timeline now moves for other reasons, such as a reply being written
        if (over && now - quietAt > FRESH_MS) direction = 0
      } else {
        hidden = false
        lastTimelineBottom = null
        direction = 0
      }
      // Hiding or showing the composer resizes the canvas, and the app lays everything out again.
      // In "settle" mode that waits until the scroll is over, so it never lands mid-scroll.
      if (hidden !== shownHidden && !changing) {
        // A finger on the screen may be about to scroll
        const wait = finger ? Infinity : quietAt - performance.now()
        if (applyNow || popup || !composer || keyboard) {
          endSlide()
          shownHidden = hidden
        } else if (perf.hide === "scroll" || wait <= 0) {
          applyHidden()
        } else if (!settleTimer && wait !== Infinity) {
          settleTimer = setTimeout(() => {
            settleTimer = 0
            schedule()
          }, wait + 16)
        }
      }
      applyNow = false
      root.classList.toggle("ocx-hidden", shownHidden)
      // A hidden composer lets the canvas run on under the tab bar. A popup drawn at the canvas's
      // bottom, such as Tool UI's sheet, would then go under it too, so it gets the room back.
      setVar("--ocx-hide", shownHidden && !popup ? `${composerBlock}px` : "0px")

      // A framed + square over the composer's own +, as the old layout had it, opening our menu.
      // As large as fits before the agent picker, centred on the app's button.
      const attach = composer?.querySelector('button[aria-label="Add images and files"]')?.getBoundingClientRect()
      const plusOn = Boolean(!shownHidden && !slide && attach && attach.height > 0 && attach.bottom > 0 && attach.top < window.innerHeight)
      root.classList.toggle("ocx-plus-on", plusOn)
      if (plusOn && attach) {
        const cx = attach.left + attach.width / 2
        const cy = attach.top + attach.height / 2
        const agentLeft = agentButton()?.getBoundingClientRect().left ?? cx + 20
        const size = Math.round(Math.max(attach.width, Math.min(36, 2 * (agentLeft - cx) - 2)))
        setStyle(plus, `left:${Math.round(cx - size / 2)}px;top:${Math.round(cy - size / 2)}px;width:${size}px;height:${size}px`)
      }
      if (!plusOn && menuOpen) setMenu(false)

      root.classList.add("ocx-nav")
      syncSystemBars(true)
    }

    let queued = false
    const schedule = () => {
      if (queued) return
      queued = true
      requestAnimationFrame(() => {
        queued = false
        update()
      })
    }
    const ours = (node) => {
      const el = node instanceof Element ? node : node.parentElement
      return Boolean(el?.closest("[data-ocx]"))
    }
    new MutationObserver((records) => {
      if (records.every((r) => ours(r.target))) return
      schedule()
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["aria-selected", "aria-expanded", "aria-label", "role", "style"],
      characterData: true,
    })
    video.addEventListener("resize", schedule)
    video.addEventListener("loadeddata", schedule)
    window.addEventListener("resize", schedule)
    window.visualViewport?.addEventListener("resize", schedule)
    schedule()
  }

  if (document.body) start()
  else document.addEventListener("DOMContentLoaded", start, { once: true })
})()
