// Inline-UI proxy: the model's own HTML in the chat of OpenCode Web, on phones and computers.
//
// The app draws itself on one canvas and doesn't draw MCP Apps. The Tool UI plugin keeps the room
// free where the HTML belongs and marks it in the accessibility tree, whose elements move with the
// chat (`ochtml-view {s,m,c}`). Here each mark gets a sandboxed frame over it, cut off where the
// chat is and under whatever the app draws on top. The frame's side is `opencode-html/mcp/view/view.js`,
// the same as on Desktop, and speaks the same MCP Apps messages.
"use strict"
;(() => {
  const VIEW = "ochtml-view "
  const HOST = "ochtml-host "
  const SIZE = "ochtml-size "
  /** Frames kept, also those scrolled away: a new one starts its scripts over. */
  const MAX_FRAMES = 6
  /** How far outside the screen a frame is already made. */
  const AHEAD_PX = 500
  /** How long after the chat last moved, or a finger or wheel moved it, every picture is followed. */
  const CALM_MS = 400
  /** Drawn over the chat by the app, so frames make room for them. */
  const POPUP = '[role="menu"], [role="listbox"], [role="tooltip"]'
  const ABOVE = `button, ${POPUP}, [role="alert"], [role="status"]`

  /** Every frame there is, by its mark's label. */
  const frames = new Map()
  /** The proxy's address, a token for it and the theme's CSS, from the plugin. */
  let host = null
  let hostRaw = ""
  let marks = []
  let above = []
  /** Where the chat ends under its header, which is part of its scroll box in a wide window. */
  let headerEnd = 0
  let covered = false
  let turn = 0
  let calmAt = 0
  let following = false
  let pressed = false
  let lastTop = 0

  const layer = document.createElement("div")
  layer.dataset.ocx = ""
  layer.style.cssText = "position:fixed;inset:0;z-index:2147482000;pointer-events:none;overflow:hidden;visibility:hidden"
  const tick = document.createElement("div")
  tick.dataset.ocx = ""
  tick.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none"

  const parse = (raw) => {
    try {
      return JSON.parse(raw)
    } catch {
      return null
    }
  }

  // ── A frame ──

  function call(frame, path, more = {}) {
    const { s: session, m: message, c: id } = frame.of
    const query = new URLSearchParams({ session, message, call: id, t: host.token, ...more })
    return fetch(`${host.url}/_inline-ui/${path}?${query}`).then((res) => {
      if (!res.ok) throw new Error(`${path}: ${res.status}`)
      return res.json()
    })
  }

  function make(label) {
    const of = parse(label.slice(VIEW.length))
    if (!of?.s || !of.m || !of.c) return null
    const box = document.createElement("div")
    box.style.cssText = "position:absolute;left:0;top:0;overflow:hidden;border-radius:8px;visibility:hidden"
    const el = document.createElement("iframe")
    el.setAttribute("sandbox", "allow-scripts")
    el.title = "HTML from the assistant"
    el.style.cssText = "position:absolute;left:0;top:0;width:100%;height:100%;border:0;opacity:0;transition:opacity 120ms ease;pointer-events:auto"
    const frame = { label, of, box, el, css: null, asked: null, height: 0, told: 0, timer: 0, used: 0, shown: false, drag: null, rect: null }
    frame.html = call(frame, "html").catch((err) => ({ html: `<p class="muted">Couldn't load this: ${String(err.message).replace(/[<&]/g, "")}</p>` }))
    el.src = `${host.url}/_inline-ui/html/frame`
    box.append(el)
    layer.append(box)
    frames.set(label, frame)
    return frame
  }

  const post = (frame, message) => frame.el.contentWindow?.postMessage({ jsonrpc: "2.0", ...message }, "*")

  /** Answers the frame's question for a theme, once it is another than the frame has. */
  function theme(frame) {
    if (frame.asked === null || frame.css === host.css) return
    post(frame, { id: frame.asked, result: { structuredContent: { rev: host.css, css: host.css } } })
    frame.asked = null
    frame.css = host.css
    if (frame.shown) return
    frame.shown = true
    void frame.html.then((meta) => post(frame, { method: "ui/notifications/tool-result", params: { content: [], _meta: meta } }))
  }

  /** Tells the plugin how much room the HTML needs, by way of the proxy (see `html_view.rs`). */
  function tellHeight(frame) {
    // At most five times a second, for HTML that grows step by step
    frame.timer ||= setTimeout(async () => {
      frame.timer = 0
      const mark = marks.find((el) => el.getAttribute("aria-label") === frame.label)
      if (!mark || frame.told === frame.height || Math.abs(mark.getBoundingClientRect().height - frame.height) <= 1) return
      const height = frame.height
      frame.told = height
      try {
        await call(frame, "html/height", { h: String(height) })
        document.querySelector(`[aria-label="${CSS.escape(SIZE + frame.of.c)}"]`)?.click()
      } catch {
        frame.told = 0
      }
    }, 200)
  }

  /** Scrolling that started on the frame, given to the app as if it were on its canvas. */
  function scroll(frame, msg) {
    const canvas = document.querySelector("canvas")
    if (!canvas || !frame.rect) return
    if (msg.ocx === "wheel") {
      const at = { bubbles: true, cancelable: true, clientX: frame.rect.left + msg.x, clientY: frame.rect.top + msg.y }
      // The app scrolls what it last saw the mouse over
      canvas.dispatchEvent(new PointerEvent("pointermove", { ...at, pointerId: 1, pointerType: "mouse", isPrimary: true, button: -1 }))
      canvas.dispatchEvent(new WheelEvent("wheel", { ...at, deltaX: msg.dx, deltaY: msg.dy, deltaMode: msg.mode }))
      return
    }
    if (msg.ocx === "down") frame.drag = { x: frame.rect.left + msg.x - msg.sx, y: frame.rect.top + msg.y - msg.sy }
    if (!frame.drag) return
    const up = msg.ocx === "up" || msg.ocx === "cancel"
    canvas.dispatchEvent(new PointerEvent(`pointer${msg.ocx}`, {
      bubbles: true, cancelable: true, clientX: frame.drag.x + msg.sx, clientY: frame.drag.y + msg.sy,
      pointerId: 9300, pointerType: "touch", isPrimary: true, button: msg.ocx === "move" ? -1 : 0, buttons: up ? 0 : 1,
    }))
    if (up) frame.drag = null
  }

  addEventListener("message", (ev) => {
    const msg = ev.data
    if (!msg || typeof msg !== "object" || !host) return
    const frame = [...frames.values()].find((f) => f.el.contentWindow === ev.source)
    if (!frame) return
    if (typeof msg.ocx === "string") {
      if (["down", "move", "up", "cancel", "wheel"].includes(msg.ocx) && [msg.x, msg.y].every(Number.isFinite)) scroll(frame, msg)
      return
    }
    if (msg.method === "ui/initialize") post(frame, { id: msg.id, result: { hostContext: {} } })
    else if (msg.method === "tools/call") {
      frame.asked = msg.id
      theme(frame)
    } else if (msg.method === "ui/notifications/size-changed") {
      const height = Math.round(Number(msg.params?.height))
      if (!(height > 0) || height > 20000) return
      frame.height = height
      frame.el.style.height = `${height}px`
      frame.el.style.opacity = "1"
      tellHeight(frame)
    } else if (msg.method === "ui/open-link") {
      const url = String(msg.params?.url ?? "")
      // Only while the tap on it is fresh, which the browser checks
      if (/^https?:/.test(url)) window.open(url, "_blank", "noopener")
      post(frame, { id: msg.id, result: {} })
    }
  })

  // ── Where they are ──

  /** What of the page `mark` can show in: the chat's scroll box, and any other box around it that cuts off. */
  function room(mark) {
    const cut = { left: 0, top: headerEnd, right: innerWidth, bottom: innerHeight }
    for (let el = mark.parentElement; el && el !== document.body; el = el.parentElement) {
      if (el.style.overflow !== "clip" && el.style.overflow !== "hidden") continue
      const box = el.getBoundingClientRect()
      cut.left = Math.max(cut.left, box.left)
      cut.top = Math.max(cut.top, box.top)
      cut.right = Math.min(cut.right, box.right)
      cut.bottom = Math.min(cut.bottom, box.bottom)
    }
    return cut
  }

  const css = (el, name, value) => {
    if (el.style[name] !== value) el.style[name] = value
  }

  function place() {
    if (!host || (marks.length === 0 && frames.size === 0)) return
    turn++
    for (const mark of marks) {
      const rect = mark.getBoundingClientRect()
      const cut = room(mark)
      const label = mark.getAttribute("aria-label")
      let frame = frames.get(label)
      if (!frame) {
        if (rect.bottom < cut.top - AHEAD_PX || rect.top > cut.bottom + AHEAD_PX) continue
        frame = make(label)
        if (!frame) continue
      }
      frame.used = turn
      frame.rect = rect
      css(frame.box, "transform", `translate(${rect.left}px, ${rect.top}px)`)
      css(frame.box, "width", `${rect.width}px`)
      css(frame.box, "height", `${rect.height}px`)
      const left = Math.max(0, cut.left - rect.left)
      const top = Math.max(0, cut.top - rect.top)
      const right = Math.min(rect.width, cut.right - rect.left)
      const bottom = Math.min(rect.height, cut.bottom - rect.top)
      const seen = !covered && right > left && bottom > top
      css(frame.box, "visibility", seen ? "visible" : "hidden")
      if (!seen) continue
      const hole = ([x0, y0, x1, y1]) => `M${x0} ${y0}H${x1}V${y1}H${x0}Z`
      const holes = above
        .map(([x0, y0, x1, y1]) => [x0 - rect.left, y0 - rect.top, x1 - rect.left, y1 - rect.top])
        .filter(([x0, y0, x1, y1]) => x0 < right && x1 > left && y0 < bottom && y1 > top)
        .map(([x0, y0, x1, y1]) => [Math.max(x0, left), Math.max(y0, top), Math.min(x1, right), Math.min(y1, bottom)])
      const whole = left === 0 && top === 0 && right === rect.width && bottom === rect.height && holes.length === 0
      css(frame.box, "clipPath", whole ? "none" : `path(evenodd, "${[[left, top, right, bottom], ...holes].map(hole).join("")}")`)
    }
    for (const frame of frames.values()) if (frame.used !== turn) css(frame.box, "visibility", "hidden")
    if (frames.size > MAX_FRAMES) {
      const [oldest] = [...frames.values()].filter((f) => f.used !== turn || f.box.style.visibility === "hidden").sort((a, b) => a.used - b.used)
      if (oldest) {
        clearTimeout(oldest.timer)
        oldest.box.remove()
        frames.delete(oldest.label)
      }
    }
  }

  function look() {
    const raw = document.querySelector(`[aria-label^="${HOST}"]`)?.getAttribute("aria-label") ?? ""
    if (raw && raw !== hostRaw) {
      hostRaw = raw
      const next = parse(raw.slice(HOST.length))
      if (typeof next?.url === "string" && typeof next.token === "string" && typeof next.css === "string") {
        host = next
        for (const frame of frames.values()) theme(frame)
      }
    }
    marks = [...document.querySelectorAll(`[aria-label^="${VIEW}"]`)]
    for (const mark of marks) if (mark.getAttribute("aria-hidden") !== "true") mark.setAttribute("aria-hidden", "true")
    if (marks.length === 0) return
    const chat = marks[0].closest('[id^="scroll-"]')
    covered = [...document.querySelectorAll('[role="dialog"], [aria-modal="true"], section[aria-label="Tool details"], section[aria-label="Jump to"]')].some((el) => !el.closest("[data-ocx]"))
    const chatTop = chat?.getBoundingClientRect().top ?? 0
    headerEnd = 0
    above = []
    for (const el of document.querySelectorAll(ABOVE)) {
      if (!el.closest("[data-rune-a11y]") || chat?.contains(el) || el.parentElement?.closest(POPUP)) continue
      const box = el.getBoundingClientRect()
      if (box.width <= 1 || box.height <= 1 || box.bottom <= chatTop) continue
      const under = box.top - chatTop
      if (under >= 0 && under < 24 && box.height <= 40) {
        headerEnd = Math.max(headerEnd, box.bottom + under)
        continue
      }
      // Popups are drawn a little larger than what is in them
      const edge = el.matches(POPUP) ? 8 : 0
      cutOut([box.left - edge, box.top - edge, box.right + edge, box.bottom + edge])
    }
  }

  /** Adds to `above`, joined with what it overlaps: two holes in one place would cancel out. */
  function cutOut(box) {
    const apart = ([x0, y0, x1, y1]) => x0 >= box[2] || x1 <= box[0] || y0 >= box[3] || y1 <= box[1]
    for (let at = above.findIndex((other) => !apart(other)); at >= 0; at = above.findIndex((other) => !apart(other))) {
      const [[x0, y0, x1, y1]] = above.splice(at, 1)
      box = [Math.min(x0, box[0]), Math.min(y0, box[1]), Math.max(x1, box[2]), Math.max(y1, box[3])]
    }
    above.push(box)
  }

  // ── While the chat scrolls ──
  // The app brings its accessibility tree up to date only once scrolling has settled. It does so at
  // once before the page prints, so for as long as the chat moves it is told that every picture.
  // Resizes are reported after the app has drawn and before the picture is shown: the right moment.

  function follow() {
    if (!host) return
    calmAt = performance.now() + CALM_MS
    if (following) return
    following = true
    requestAnimationFrame(step)
  }
  function step() {
    tick.style.width = tick.style.width === "1px" ? "2px" : "1px"
  }
  function drawn() {
    if (!following) return
    window.dispatchEvent(new Event("beforeprint"))
    const top = marks[0]?.isConnected ? marks[0].getBoundingClientRect().top : 0
    if (top !== lastTop || pressed) calmAt = performance.now() + CALM_MS
    lastTop = top
    look()
    place()
    if (performance.now() < calmAt) requestAnimationFrame(step)
    else following = false
  }

  function start() {
    document.body.append(layer, tick)
    new ResizeObserver(drawn).observe(tick)
    const press = (down) => (ev) => {
      if (!ev.isPrimary) return
      pressed = down
      follow()
    }
    addEventListener("pointerdown", press(true), { capture: true, passive: true })
    for (const type of ["pointerup", "pointercancel"]) addEventListener(type, press(false), { capture: true, passive: true })
    for (const type of ["wheel", "keydown"]) addEventListener(type, follow, { capture: true, passive: true })
    new MutationObserver((records) => {
      const other = records.filter((r) => !(r.target instanceof Element && r.target.closest("[data-ocx]")))
      if (other.length === 0) return
      // Only the chat's own box moving is a scroll: nothing else to look for
      if (!other.every((r) => r.attributeName === "style" && r.target.style.transform)) look()
      place()
      const top = marks[0]?.getBoundingClientRect().top ?? 0
      if (top !== lastTop) follow()
    }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "aria-label", "role"] })
    addEventListener("resize", () => requestAnimationFrame(() => (look(), place())))
    look()
    place()
  }
  if (document.body) start()
  else document.addEventListener("DOMContentLoaded", start, { once: true })
})()
