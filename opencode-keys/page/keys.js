// The keys of `opencode-keys` inside web pages: OpenCode keeps its pages from plugins, so this is an extension.
// Colours are the browser's own for marked text, as a page has no theme of the app's.
{
  /** Easiest keys to reach first, as in helper/src/labels.rs. */
  const KEYS = "sadfjklewcmpgh"
  const TARGETS =
    "a[href],button,input:not([type=hidden]),select,textarea,summary,label,video[controls],audio[controls],[onclick],[contenteditable=''],[contenteditable=true]," +
    "[tabindex]:not([tabindex^='-']),[role=button],[role=link],[role=tab],[role=checkbox],[role=radio],[role=switch],[role=option],[role^=menuitem],[role=combobox]"
  const TYPED = /^(?:color|date|datetime-local|email|month|number|password|search|tel|text|time|url|week)$/

  /** The letters on screen: `{ host, typed, chips: [{ label, element, chip }] }`. */
  let shown
  /** When `g` was pressed; another soon after goes to the top. */
  let leader = 0

  const isField = (element) =>
    element.isContentEditable || element.matches?.("textarea,select") || (element.matches?.("input") && TYPED.test(element.type))

  /** The element with the keyboard, also inside web components. */
  const focused = () => {
    let at = document.activeElement
    while (at?.shadowRoot?.activeElement) at = at.shadowRoot.activeElement
    return at
  }

  /** `count` labels, none the start of another. */
  const labels = (count) => {
    const all = [""]
    let next = 0
    while (all.length - next < count || all.length === 1) {
      const stem = all[next++]
      for (const key of KEYS) all.push(stem + key)
    }
    return all.slice(next, next + count)
  }

  const everything = (root, found = []) => {
    for (const element of root.querySelectorAll("*")) {
      if (element.matches(TARGETS) || (getComputedStyle(element).cursor === "pointer" && getComputedStyle(element.parentElement ?? element).cursor !== "pointer"))
        found.push(element)
      if (element.shadowRoot) everything(element.shadowRoot, found)
    }
    return found
  }

  /** The first box of it in view that nothing covers. */
  const place = (element) => {
    for (const box of element.getClientRects()) {
      const left = Math.max(box.left, 0)
      const top = Math.max(box.top, 0)
      const right = Math.min(box.right, innerWidth)
      const bottom = Math.min(box.bottom, innerHeight)
      if (right - left < 4 || bottom - top < 4) continue
      const hit = element.getRootNode().elementFromPoint((left + right) / 2, (top + bottom) / 2)
      if (hit && (element.contains(hit) || hit.contains(element))) return { left, top }
    }
  }

  const close = () => {
    shown?.host.remove()
    shown = undefined
  }

  const open = () => {
    const spots = everything(document)
      .filter((element) => !element.disabled && element.checkVisibility({ visibilityProperty: true }))
      .map((element) => ({ element, at: place(element) }))
      .filter(({ at }) => at)
    if (!spots.length) return
    spots.sort((a, b) => a.at.top - b.at.top || a.at.left - b.at.left)
    const host = document.createElement("div")
    host.style.cssText = "all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none"
    const names = labels(spots.length)
    const chips = spots.map(({ element, at }, i) => {
      const chip = document.createElement("span")
      chip.style.cssText = `position:fixed;left:${Math.max(0, at.left - 2)}px;top:${Math.max(0, at.top - 2)}px;padding:1px 4px;border:1px solid MarkText;border-radius:4px;background:Mark;color:MarkText;font:600 11px ui-monospace,monospace`
      chip.textContent = names[i].toUpperCase()
      return { label: names[i], element, chip }
    })
    host.attachShadow({ mode: "closed" }).append(...chips.map(({ chip }) => chip))
    document.documentElement.append(host)
    shown = { host, typed: "", chips }
  }

  const click = (element) => {
    if (isField(element)) return element.focus()
    const { left, top, width, height } = element.getBoundingClientRect()
    const at = { bubbles: true, cancelable: true, composed: true, view: window, clientX: left + width / 2, clientY: top + height / 2 }
    // Some pages act on the press, not on the click
    for (const [Kind, name] of [[PointerEvent, "pointerdown"], [MouseEvent, "mousedown"], [PointerEvent, "pointerup"], [MouseEvent, "mouseup"]])
      element.dispatchEvent(new Kind(name, at))
    element.focus?.({ preventScroll: true })
    element.click()
  }

  const letter = (key) => {
    if (key === "Escape") return close()
    const typed = key === "Backspace" ? shown.typed.slice(0, -1) : shown.typed + key.toLowerCase()
    const left = shown.chips.filter(({ label }) => label.startsWith(typed))
    // A slip of the finger: the letter is dropped and the rest stays
    if (!left.length) return
    if (left[0].label === typed) {
      close()
      return click(left[0].element)
    }
    shown.typed = typed
    for (const { label, chip } of shown.chips) chip.hidden = !label.startsWith(typed)
  }

  /** The part that scrolls around the keyboard, or else around the middle of the page. */
  const scroller = () => {
    const first = focused()
    let at = first && first !== document.body ? first : document.elementFromPoint(innerWidth / 2, innerHeight / 2)
    for (; at; at = at.parentElement ?? at.getRootNode().host)
      if (at.scrollHeight > at.clientHeight + 1 && /auto|scroll|overlay/.test(getComputedStyle(at).overflowY)) return at
    return document.scrollingElement
  }

  const by = (top) => scroller()?.scrollBy({ top, behavior: "smooth" })
  const to = (top) => scroller()?.scrollTo({ top, behavior: "smooth" })
  const PLAIN = {
    f: open,
    j: () => by(80),
    k: () => by(-80),
    d: () => by(innerHeight / 2),
    u: () => by(-innerHeight / 2),
    G: () => to(scroller()?.scrollHeight),
    g: () => {
      if (Date.now() - leader < 600) to(0)
      leader = Date.now()
    },
  }

  addEventListener(
    "keydown",
    (event) => {
      const { key, ctrlKey, metaKey, altKey, isComposing } = event
      if (ctrlKey || metaKey || altKey || isComposing || !event.isTrusted) return
      const field = focused()
      if (shown) {
        if (key === "Shift") return
        letter(key)
      } else if (field && isField(field)) {
        // As in the message box, Escape leaves a field; the page still hears it
        if (key === "Escape") field.blur()
        return
      } else if (Object.hasOwn(PLAIN, key)) PLAIN[key]()
      else return
      event.preventDefault()
      event.stopImmediatePropagation()
    },
    true,
  )
  addEventListener("scroll", close, { capture: true, passive: true })
  addEventListener("resize", close)
  addEventListener("blur", close)
}
