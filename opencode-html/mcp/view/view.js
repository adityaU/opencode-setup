// The frame's side of MCP Apps: shows the HTML of the tool's result, tells its height, follows the theme.
(() => {
  const waiting = new Map()
  let count = 0
  let rev = ""
  const post = (message) => parent.postMessage({ jsonrpc: "2.0", ...message }, "*")
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `oc-${++count}`
      waiting.set(id, { resolve, reject })
      post({ id, method, params })
    })
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
  const root = () => document.documentElement

  let theme = document.getElementById("oc-theme").textContent
  let scheme = ""
  const base = document.getElementById("oc-base").textContent
  const paint = () => {
    const style = document.getElementById("oc-theme")
    if (style) style.textContent = theme
    // Only the fallback colours need the app's light or dark; a real theme says it itself
    root().style.colorScheme = theme.includes("light-dark(") ? scheme : ""
    dispatchEvent(new Event("themechange"))
  }

  /** A theme colour's value now, for canvas and chart libraries. */
  window.css = (name) => getComputedStyle(root()).getPropertyValue(name).trim()

  let told = 0
  const measure = () => {
    if (!document.body) return
    const height = Math.ceil(Math.max(root().getBoundingClientRect().height, document.body.scrollHeight))
    if (height === told) return
    told = height
    post({ method: "ui/notifications/size-changed", params: { width: innerWidth, height } })
  }

  const listen = () => {
    addEventListener("message", (event) => {
      if (event.source === parent && event.data && typeof event.data === "object") receive(event.data)
    })
    document.addEventListener("click", (event) => {
      const link = event.target instanceof Element && event.target.closest("a[href]")
      if (!link || !/^https?:/.test(link.href)) return
      event.preventDefault()
      ask("ui/open-link", { url: link.href }).catch(() => {})
    })
    // Web's frame has some of its own (`opencode-inline-ui/proxy/web/html-touch.js`)
    globalThis.ocListen?.()
  }

  const show = ({ html, height }) => {
    // Written as a document, so scripts run in order and see the usual load events
    document.open()
    listen()
    const fixed = height ? `<style>html{height:${Number(height)}px}body{height:100%}</style>` : ""
    document.write(`<!doctype html><meta charset="utf-8"><style id="oc-theme">${theme}</style><style>${base}</style>${fixed}${html}`)
    document.close()
    paint()
    new ResizeObserver(measure).observe(root())
    if (document.body) new ResizeObserver(measure).observe(document.body)
    addEventListener("load", measure)
    measure()
  }

  const receive = (message) => {
    const { id, method, params, result, error } = message
    if (!method) {
      const asked = waiting.get(id)
      waiting.delete(id)
      return asked && (error ? asked.reject(error) : asked.resolve(result))
    }
    if (method === "ui/notifications/tool-result" && params?._meta?.html !== undefined) show(params._meta)
    if (method === "ui/notifications/host-context-changed" && params?.theme) {
      scheme = params.theme
      paint()
    }
    if (id !== undefined) post({ id, result: {} })
  }

  /** The server answers when the theme is another than `seen`, or after a while. */
  const follow = async () => {
    for (;;) {
      const now = await ask("tools/call", { name: "theme", arguments: { seen: rev } }).catch(() => null)
      const next = now?.structuredContent
      if (!next) await sleep(30000)
      else if (next.rev !== rev) {
        rev = next.rev
        theme = next.css
        paint()
      }
    }
  }

  listen()
  ask("ui/initialize", { protocolVersion: "2026-01-26", appCapabilities: {}, appInfo: { name: "html", version: "1" } }).then((host) => {
    scheme = host?.hostContext?.theme ?? ""
    paint()
    post({ method: "ui/notifications/initialized" })
    void follow()
  })
})()
