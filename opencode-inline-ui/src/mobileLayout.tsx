import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js"
import { render } from "solid-js/web"
import { closeToolSheet, isMobileLayout, setMobileLayout, toolSheetCallId } from "./mobileMode.js"
import { ToolCard } from "./toolCards.js"

// Phone layout for OpenCode Web, applied from outside: OpenCode's own markup is restyled and its controls are driven
// by clicking them, never replaced. Everything is scoped to html[data-octm="on"].
const PHONE = "(max-width: 640px) and (pointer: coarse)"

const SEL = {
  tabs: '[data-slot="session-mobile-view-tabs"] [data-slot="tabs-v2-trigger"]',
  controls: '[data-slot="composer-controls"] > div',
  touchBar: '[data-slot="composer-touch-bar"]',
  submit: '[data-slot="composer-touch-bar"] [data-action="composer-submit"]',
  composer: '[data-component="session-composer-dock"]',
  viewport: '[data-slot="session-timeline-scroll"] .scroll-view__viewport',
  jump: 'button[aria-label="Jump to latest"]',
} as const

const ICON = {
  session: "M4 5h16v11H9l-5 4z",
  changes: "M12 4v8M8 8h8M8 18h8",
  plus: "M12 5v14M5 12h14",
  down: "M12 5v14M6 13l6 6 6-6",
  close: "m6 6 12 12M18 6 6 18",
}

function Icon(props: { readonly d: string; readonly size?: number }): JSX.Element {
  return (
    <svg
      width={props.size ?? 20}
      height={props.size ?? 20}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={props.d} />
    </svg>
  )
}

function MoreIcon(): JSX.Element {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <circle cx="5" cy="12" r="1.7" />
      <circle cx="12" cy="12" r="1.7" />
      <circle cx="19" cy="12" r="1.7" />
    </svg>
  )
}

// ── State read from OpenCode's DOM on every scan ─────────────────────

interface TabState {
  readonly labels: readonly string[]
  readonly selected: number
}

const [tabs, setTabs] = createSignal<TabState | undefined>()
const [composerHidden, setComposerHidden] = createSignal(false)
const [submit, setSubmit] = createSignal<{ label: string; icon: string; disabled: boolean } | undefined>()

const onSessionTab = () => (tabs()?.selected ?? 0) === 0

function nativeTab(index: number): HTMLElement | undefined {
  return document.querySelectorAll<HTMLElement>(SEL.tabs)[index]
}

// ── Bottom tab bar: Session, Changes, More ───────────────────────────

function TabBar(): JSX.Element {
  return (
    <Show when={tabs()}>
      {(t) => (
        <nav class="octm-tabbar" aria-label="Session view">
          <For each={t().labels}>
            {(label, index) => (
              <button
                type="button"
                class="octm-tab"
                aria-current={t().selected === index() ? "page" : undefined}
                onClick={() => {
                  nativeTab(index())?.click()
                  if (index() === 0) setComposerHidden(false)
                }}
              >
                {index() === 0 ? <Icon d={ICON.session} /> : index() === 1 ? <Icon d={ICON.changes} /> : <MoreIcon />}
                <span>{label}</span>
              </button>
            )}
          </For>
        </nav>
      )}
    </Show>
  )
}

// ── Jump to latest, which also brings the composer back ──────────────

function jumpToLatest(): void {
  setComposerHidden(false)
  const native = document.querySelector<HTMLElement>(SEL.jump)
  if (native) return native.click()
  const vp = document.querySelector<HTMLElement>(SEL.viewport)
  vp?.scrollTo({ top: vp.scrollHeight, behavior: "smooth" })
}

function JumpButton(): JSX.Element {
  return (
    <Show when={composerHidden() && onSessionTab() && tabs()}>
      <button type="button" class="octm-jump" aria-label="Jump to latest and show the composer" onClick={jumpToLatest}>
        <Icon d={ICON.down} />
      </button>
    </Show>
  )
}

// ── Composer: one row with a + menu and the send/stop button ────────

const PLUS_ITEMS = [
  { label: "Attach files", target: "Add images and files" },
  { label: "Commands", target: "Commands" },
  { label: "Context", target: "Context" },
  { label: "Shell command", target: "Shell command" },
] as const

function PlusMenu(): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [pos, setPos] = createSignal({ left: 12, bottom: 120 })
  let btn: HTMLButtonElement | undefined
  let menu: HTMLDivElement | undefined

  const toggle = () => {
    if (btn) {
      const r = btn.getBoundingClientRect()
      setPos({ left: Math.max(8, r.left), bottom: window.innerHeight - r.top + 8 })
    }
    setOpen((v) => !v)
  }

  createEffect(() => {
    if (!open()) return
    queueMicrotask(() => menu?.querySelector<HTMLElement>("button")?.focus())
    const onDown = (ev: PointerEvent) => {
      if (!menu?.contains(ev.target as Node) && !btn?.contains(ev.target as Node)) setOpen(false)
    }
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setOpen(false)
        btn?.focus()
      }
    }
    document.addEventListener("pointerdown", onDown, true)
    document.addEventListener("keydown", onKey, true)
    onCleanup(() => {
      document.removeEventListener("pointerdown", onDown, true)
      document.removeEventListener("keydown", onKey, true)
    })
  })

  return (
    <>
      <button
        ref={btn}
        type="button"
        class="octm-plus"
        aria-label="Attach, commands, context or shell"
        aria-haspopup="menu"
        aria-expanded={open()}
        onClick={toggle}
      >
        <Icon d={ICON.plus} size={18} />
      </button>
      <Show when={open()}>
        <div
          ref={menu}
          class="octm-menu"
          role="menu"
          style={{ left: `${pos().left}px`, bottom: `${pos().bottom}px` }}
        >
          <For each={PLUS_ITEMS}>
            {(item) => (
              <button
                type="button"
                role="menuitem"
                class="octm-menu-item"
                onClick={() => {
                  setOpen(false)
                  document
                    .querySelector<HTMLElement>(`${SEL.touchBar} [aria-label="${item.target}"]`)
                    ?.click()
                }}
              >
                {item.label}
              </button>
            )}
          </For>
        </div>
      </Show>
    </>
  )
}

function SubmitButton(): JSX.Element {
  return (
    <Show when={submit()}>
      {(s) => (
        <button
          type="button"
          class="octm-submit"
          aria-label={s().label || "Send"}
          disabled={s().disabled}
          innerHTML={s().icon}
          onClick={() => document.querySelector<HTMLElement>(SEL.submit)?.click()}
        />
      )}
    </Show>
  )
}

const composerMounts = new WeakMap<HTMLElement, () => void>()

function mountComposerControls(): void {
  const row = document.querySelector<HTMLElement>(SEL.controls)
  if (!row || composerMounts.has(row) || !document.querySelector(SEL.submit)) return
  const start = document.createElement("span")
  start.className = "octm-slot"
  const end = document.createElement("span")
  end.className = "octm-slot octm-slot-end"
  row.prepend(start)
  row.append(end)
  const a = render(() => <PlusMenu />, start)
  const b = render(() => <SubmitButton />, end)
  composerMounts.set(row, () => {
    a()
    b()
  })
}

// ── Tool sheet ──────────────────────────────────────────────────────

function ToolSheet(): JSX.Element {
  let panel: HTMLDivElement | undefined
  let returnFocus: HTMLElement | undefined
  const [drag, setDrag] = createSignal(0)

  createEffect(() => {
    if (toolSheetCallId()) {
      returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
      document.documentElement.dataset.octmSheet = "open"
      queueMicrotask(() => panel?.focus())
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key === "Escape") closeToolSheet()
      }
      document.addEventListener("keydown", onKey, true)
      onCleanup(() => {
        document.removeEventListener("keydown", onKey, true)
        delete document.documentElement.dataset.octmSheet
        setDrag(0)
        returnFocus?.focus({ preventScroll: true })
      })
    }
  })

  // Pull the handle down to close.
  let startY: number | undefined
  const onPointerDown = (ev: PointerEvent) => {
    if ((ev.target as HTMLElement).closest("button")) return
    startY = ev.clientY
    ;(ev.currentTarget as HTMLElement).setPointerCapture(ev.pointerId)
  }
  const onPointerMove = (ev: PointerEvent) => {
    if (startY !== undefined) setDrag(Math.max(0, ev.clientY - startY))
  }
  const onPointerUp = () => {
    if (startY === undefined) return
    startY = undefined
    if (drag() > 96) closeToolSheet()
    else setDrag(0)
  }

  return (
    <Show when={toolSheetCallId()}>
      {(id) => (
        <div class="octm-sheet-root">
          <div class="octm-scrim" onClick={closeToolSheet} />
          <div
            ref={panel}
            class="octm-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Tool details"
            tabindex="-1"
            data-dragging={drag() > 0 ? "true" : undefined}
            style={{ transform: drag() ? `translateY(${drag()}px)` : undefined }}
          >
            <div
              class="octm-sheet-head"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={onPointerUp}
              onPointerCancel={onPointerUp}
            >
              <span class="octm-grab" aria-hidden="true" />
              <button type="button" class="octm-sheet-close" aria-label="Close" onClick={closeToolSheet}>
                <Icon d={ICON.close} size={18} />
              </button>
            </div>
            <div class="octm-sheet-body">
              <ToolCard callId={id()} grouped={false} inSheet startExpanded />
            </div>
          </div>
        </div>
      )}
    </Show>
  )
}

// ── Scroll: hide the composer when reading back, show it at the bottom ──

let watchedViewport: HTMLElement | undefined
let lastTop = 0

// The composer counts as in use only while the on-screen keyboard is up; OpenCode focuses it on load.
function isTyping(): boolean {
  const vv = window.visualViewport
  const keyboardUp = vv ? window.innerHeight - vv.height > 120 : false
  return keyboardUp && Boolean(document.activeElement?.closest(SEL.composer))
}

function onTimelineScroll(this: HTMLElement): void {
  const top = this.scrollTop
  const fromBottom = this.scrollHeight - this.clientHeight - top
  if (isTyping() || fromBottom < 48) setComposerHidden(false)
  else if (top < lastTop - 6) setComposerHidden(true)
  lastTop = top
}

function watchViewport(): void {
  const vp = document.querySelector<HTMLElement>(SEL.viewport) ?? undefined
  if (vp === watchedViewport) return
  watchedViewport?.removeEventListener("scroll", onTimelineScroll)
  watchedViewport = vp
  lastTop = vp?.scrollTop ?? 0
  vp?.addEventListener("scroll", onTimelineScroll, { passive: true })
  setComposerHidden(false)
}

// ── Scan OpenCode's DOM ─────────────────────────────────────────────

function scan(): void {
  if (!isMobileLayout()) return
  const triggers = [...document.querySelectorAll<HTMLElement>(SEL.tabs)]
  const next = triggers.length
    ? {
        labels: triggers.map((t) => (t.textContent ?? "").trim().replace(/(?:\.\.\.|…)$/, "")),
        selected: Math.max(0, triggers.findIndex((t) => t.getAttribute("aria-selected") === "true")),
      }
    : undefined
  const prev = tabs()
  if (
    prev?.selected !== next?.selected ||
    prev?.labels.join("|") !== next?.labels.join("|")
  ) {
    setTabs(next)
  }
  document.documentElement.dataset.octmTabs = next ? "on" : "off"

  const native = document.querySelector<HTMLButtonElement>(SEL.submit)
  const s = native
    ? {
        label: (native.textContent ?? "").trim(),
        icon: native.querySelector("svg")?.outerHTML ?? "",
        disabled: native.disabled,
      }
    : undefined
  const cur = submit()
  if (cur?.label !== s?.label || cur?.icon !== s?.icon || cur?.disabled !== s?.disabled) setSubmit(s)

  mountComposerControls()
  watchViewport()
}

export function startMobileLayout(): () => void {
  const media = window.matchMedia(PHONE)
  const root = document.documentElement

  const apply = () => {
    setMobileLayout(media.matches)
    if (media.matches) root.dataset.octm = "on"
    else delete root.dataset.octm
    scan()
  }

  const host = document.createElement("div")
  host.className = "octm-host"
  document.body.append(host)
  const dispose = render(() => {
    createEffect(() => {
      if (composerHidden() && isMobileLayout()) root.dataset.octmComposer = "hidden"
      else delete root.dataset.octmComposer
    })
    return (
      <Show when={isMobileLayout()}>
        <TabBar />
        <JumpButton />
        <ToolSheet />
      </Show>
    )
  }, host)

  let scheduled = false
  const observer = new MutationObserver(() => {
    if (scheduled) return
    scheduled = true
    requestAnimationFrame(() => {
      scheduled = false
      scan()
    })
  })
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["aria-selected", "disabled"],
  })

  // Opening the keyboard in the composer always brings it back.
  const onFocus = () => {
    if (isTyping()) setComposerHidden(false)
  }
  window.visualViewport?.addEventListener("resize", onFocus)
  document.addEventListener("focusin", onFocus)

  media.addEventListener("change", apply)
  apply()

  return () => {
    media.removeEventListener("change", apply)
    document.removeEventListener("focusin", onFocus)
    window.visualViewport?.removeEventListener("resize", onFocus)
    observer.disconnect()
    watchedViewport?.removeEventListener("scroll", onTimelineScroll)
    dispose()
    host.remove()
    delete root.dataset.octm
  }
}
