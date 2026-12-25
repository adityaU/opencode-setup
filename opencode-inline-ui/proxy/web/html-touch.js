// Runs in a frame of model-drawn HTML, before `view.js`. The frame lies over the chat and would
// swallow its scrolling, so drags and wheel turns that nothing in here scrolls by go to the page.
globalThis.ocListen = () => {
  // Screen positions too: the frame moves with the chat while it is dragged, the screen doesn't
  const tell = (type, at) =>
    parent.postMessage({ ocx: type, x: at.clientX, y: at.clientY, sx: at.screenX, sy: at.screenY, dx: at.deltaX, dy: at.deltaY, mode: at.deltaMode }, "*")

  /** Whether something from `node` up can still scroll by `dy` itself. */
  const scrolls = (node, dy) => {
    for (let el = node instanceof Element ? node : null; el && el !== document.body; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight + 1 || !/auto|scroll/.test(getComputedStyle(el).overflowY)) continue
      if (dy < 0 ? el.scrollTop > 0 : el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true
    }
    return false
  }

  let first = null
  let dragging = false
  const stop = (type) => (ev) => {
    if (dragging && ev.touches.length !== 1) {
      dragging = false
      tell(type, ev.changedTouches[0])
    }
    first = null
  }
  addEventListener("touchstart", (ev) => {
    stop("cancel")(ev)
    if (ev.touches.length === 1) first = ev.touches[0]
  }, { passive: true })
  addEventListener("touchmove", (ev) => {
    const at = ev.touches[0]
    if (dragging) return tell("move", at)
    if (!first) return
    const dx = at.clientX - first.clientX
    const dy = at.clientY - first.clientY
    if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return
    // Sideways, taken by the HTML's own script, or by something in here that scrolls or drags
    const kept = Math.abs(dx) > Math.abs(dy) || ev.defaultPrevented || getComputedStyle(ev.target).touchAction === "none" || scrolls(ev.target, -dy)
    if (!kept) {
      dragging = true
      tell("down", first)
      tell("move", at)
    }
    first = null
  }, { passive: true })
  addEventListener("touchend", stop("up"), { passive: true })
  addEventListener("touchcancel", stop("cancel"), { passive: true })
  addEventListener("wheel", (ev) => {
    if (!ev.defaultPrevented && !ev.ctrlKey && !scrolls(ev.target, ev.deltaY)) tell("wheel", ev)
  }, { passive: true })
}
