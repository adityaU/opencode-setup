import { createEffect, createRoot } from "solid-js"
import { render } from "solid-js/web"
import { ThoughtCard, ToolCard } from "./toolCards.js"
import { ShellOutputPanel } from "./toolRenderers.js"
import { findShellId, peekReasoningRecord, peekToolRecord, toolStoreVersion } from "./toolStore.js"
import { enhanceSourceToggles } from "./sourceToggle.js"
import { enhanceUsagePanels } from "./usagePanel.js"

interface MountedPartCard {
  readonly kind: "tool" | "reasoning"
  readonly partId: string
  readonly grouped: boolean
  readonly mountEl: HTMLDivElement
  readonly dispose: () => void
}

const mountedParts = new WeakMap<HTMLElement, MountedPartCard>()
const trackedParts = new Set<HTMLElement>()

const shellEventPanels = new Map<HTMLElement, () => void>()

// Shell event rows ("Finished 1 shell") only name the command; expand them to show its output.
function enhanceShellEvents(root: ParentNode): void {
  const items = root.querySelectorAll<HTMLElement>('[data-slot="timeline-event-item"][data-kind="shell"]:not([data-octc-shell-event])')
  for (const item of items) {
    const title = item.querySelector('[data-slot="timeline-event-item-title"]')?.textContent?.trim()
    const shellId = title ? findShellId(title) : undefined
    if (!shellId) continue

    item.dataset.octcShellEvent = "true"
    item.dataset.octcOpen = "false"
    item.setAttribute("role", "button")
    item.setAttribute("tabindex", "0")
    item.removeAttribute("aria-disabled")

    let mount: HTMLDivElement | undefined
    const close = () => {
      shellEventPanels.get(item)?.()
      shellEventPanels.delete(item)
      mount?.remove()
      mount = undefined
      item.dataset.octcOpen = "false"
    }
    const toggle = (ev: Event) => {
      ev.stopPropagation()
      if (mount?.contains(ev.target as Node)) return
      ev.preventDefault()
      if (mount) return close()
      mount = document.createElement("div")
      mount.className = "octc-event-mount"
      item.append(mount)
      shellEventPanels.set(item, render(() => <ShellOutputPanel shellId={shellId} />, mount))
      item.dataset.octcOpen = "true"
    }
    item.addEventListener("click", toggle)
    item.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") toggle(ev)
    })
  }
  for (const [item, dispose] of shellEventPanels) {
    if (!item.isConnected) {
      dispose()
      shellEventPanels.delete(item)
    }
  }
}

function cleanupStaleParts(): void {
  for (const el of trackedParts) {
    if (!el.isConnected) {
      const state = mountedParts.get(el)
      if (state) {
        state.dispose()
        mountedParts.delete(el)
      }
      trackedParts.delete(el)
    }
  }
}

function timelinePartIds(el: HTMLElement): string[] {
  return (el.dataset.timelinePartIds ?? el.dataset.timelinePartId ?? "").split(",").map(id => id.trim()).filter(Boolean)
}

function enhancePart(wrapper: HTMLElement, kind: MountedPartCard["kind"], partIds: readonly string[]): void {
  const grouped = Boolean(wrapper.closest('[data-component="context-tool-group-list"]'))
  const existing = mountedParts.get(wrapper)
  const partId = partIds.join(",")
  const ready = partIds.length > 0 && partIds.every(kind === "tool" ? peekToolRecord : peekReasoningRecord)
  if (
    ready &&
    existing &&
    existing.kind === kind &&
    existing.partId === partId &&
    existing.grouped === grouped &&
    existing.mountEl.isConnected
  ) {
    return
  }

  if (existing) {
    existing.dispose()
    existing.mountEl.remove()
    mountedParts.delete(wrapper)
    trackedParts.delete(wrapper)
    delete wrapper.dataset.octcEnhanced
    delete wrapper.dataset.octcGrouped
  }
  if (!ready) return

  const mountEl = document.createElement("div")
  mountEl.className = "octc-mount"
  wrapper.dataset.octcEnhanced = "true"
  wrapper.dataset.octcGrouped = grouped ? "true" : "false"
  wrapper.appendChild(mountEl)

  const dispose = render(
    () => kind === "reasoning"
      ? <ThoughtCard partIds={partIds} grouped={grouped} />
      : partIds.map(callId => <ToolCard callId={callId} grouped={grouped} />),
    mountEl,
  )
  mountedParts.set(wrapper, { kind, partId, grouped, mountEl, dispose })
  trackedParts.add(wrapper)
}

function enhanceCompactToolRows(group: HTMLElement): void {
  const list = group.querySelector('[data-component="context-tool-group-list"]')
  if (!list) return

  // OpenCode renders compact context tools as summaries without per-row IDs.
  // Match them within the ordered spans between rows that still carry IDs.
  const ids = timelinePartIds(group)
  let cursor = 0
  let pending: HTMLElement[] = []
  function mountSpan(end: number): void {
    const span = ids.slice(cursor, end)
    const matches = span.length === pending.length && span.every(peekToolRecord)
    pending.forEach((row, index) => enhancePart(row, "tool", matches ? span.slice(index, index + 1) : []))
    pending = []
  }

  for (const row of list.children) {
    if (!(row instanceof HTMLElement) || row.dataset.slot !== "context-tool-group-item") continue
    const anchor = row.querySelector<HTMLElement>("[data-timeline-part-id], [data-timeline-part-ids]")
    if (anchor) {
      const anchorIds = timelinePartIds(anchor)
      const start = ids.indexOf(anchorIds[0] ?? "", cursor)
      if (start !== -1 && anchorIds.every((id, index) => ids[start + index] === id)) {
        mountSpan(start)
        cursor = start + anchorIds.length
      }
    } else if (row.querySelector(':scope > [data-component="tool-trigger"]')) {
      pending.push(row)
    }
  }
  mountSpan(ids.length)
}

function classifyGroupItem(item: HTMLElement): "step" | "text" | "empty" {
  if (
    item.querySelector(
      '[data-component="tool-part-wrapper"], [data-component="reasoning-part"], [data-component="tool-trigger"], [data-component="tool-loaded-item"], [data-component="read-tool-group"], [data-script-change]',
    )
  ) {
    return "step"
  }
  if (
    item.querySelector(
      '[data-component="text-part"], [data-component="markdown"], [data-component="session-shell-message"], [data-component="task-tool-card"], [data-component="timeline-subagent"]',
    )
  ) {
    return "text"
  }
  return (item.textContent ?? "").trim().length > 0 ? "text" : "empty"
}

function enhanceGroupSplitSegments(collapsible: HTMLElement): void {
  const list = collapsible.querySelector<HTMLElement>('[data-component="context-tool-group-list"]')
  if (!list) {
    delete collapsible.dataset.octcSplitGroup
    delete collapsible.dataset.octcTriggerSolo
    return
  }

  const items = Array.from(list.children).filter(
    (el): el is HTMLElement => el instanceof HTMLElement && el.dataset.slot === "context-tool-group-item",
  )
  const kinds = items.map((item) => classifyGroupItem(item))
  const hasBreak = kinds.some((k) => k === "text")

  if (!hasBreak) {
    delete collapsible.dataset.octcSplitGroup
    delete collapsible.dataset.octcTriggerSolo
    for (const item of items) {
      delete item.dataset.octcItemKind
      delete item.dataset.octcSegStart
      delete item.dataset.octcSegEnd
    }
    return
  }

  collapsible.dataset.octcSplitGroup = "true"
  const firstVisibleKind = kinds.find((k) => k !== "empty")
  if (firstVisibleKind === "text") {
    collapsible.dataset.octcTriggerSolo = "true"
  } else {
    delete collapsible.dataset.octcTriggerSolo
  }

  // Track whether we are still in the leading segment attached to the collapsible trigger
  let afterFirstBreak = false
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const kind = kinds[i]
    item.dataset.octcItemKind = kind
    delete item.dataset.octcSegStart
    delete item.dataset.octcSegEnd

    if (kind === "text") {
      afterFirstBreak = true
      continue
    }
    if (kind !== "step") continue

    // Find previous and next non-empty sibling kinds
    let prevKind: "step" | "text" | undefined
    for (let p = i - 1; p >= 0; p--) {
      if (kinds[p] !== "empty") {
        prevKind = kinds[p] as "step" | "text"
        break
      }
    }
    let nextKind: "step" | "text" | undefined
    for (let n = i + 1; n < items.length; n++) {
      if (kinds[n] !== "empty") {
        nextKind = kinds[n] as "step" | "text"
        break
      }
    }

    if (afterFirstBreak && prevKind !== "step") {
      item.dataset.octcSegStart = "true"
    }
    if (nextKind !== "step") {
      item.dataset.octcSegEnd = "true"
    }
  }
}

function enhanceTimelineGroups(root: ParentNode): void {
  const triggers = root.querySelectorAll<HTMLElement>('[data-component="context-tool-group-trigger"]')
  for (const trigger of triggers) {
    if (trigger.closest('[data-component="reasoning-part"]')) continue
    const collapsible = trigger.closest<HTMLElement>('[data-component="collapsible"]')
    if (!collapsible) continue
    const hasCount = Boolean(trigger.querySelector('[data-slot="context-tool-group-count"]'))
    const text = (trigger.textContent ?? "").trim()
    const isNotice = !hasCount && /^updates$/i.test(text)
    if (isNotice) {
      delete collapsible.dataset.octcGroupCard
      collapsible.dataset.octcNoticeCard = "true"
    } else {
      delete collapsible.dataset.octcNoticeCard
      collapsible.dataset.octcGroupCard = "true"
      enhanceGroupSplitSegments(collapsible)
    }
  }
}

// OpenCode's "New Code Mode timeline" splits a script into one row per call, with ids like `<script id>:call:2`.
const SCRIPT_ROW_ID = /^(.+?):(?:call:\d+|error)$/
const hiddenScriptRows = new Set<HTMLElement>()

/**
 * Folds a script's split-out rows back into one Code Mode card: the script's first row shows the card (its code, calls
 * and output) and the rest are hidden. Returns the row wrappers it handled so the generic pass leaves them alone.
 */
function groupScriptRows(root: ParentNode): Set<HTMLElement> {
  const handled = new Set<HTMLElement>()
  const hidden = new Set<HTMLElement>()
  const anchored = new Set<string>()
  for (const wrapper of root.querySelectorAll<HTMLElement>('[data-component="tool-part-wrapper"][data-timeline-part-id]')) {
    const scriptId = SCRIPT_ROW_ID.exec(wrapper.dataset.timelinePartId ?? "")?.[1]
    if (!scriptId || !peekToolRecord(scriptId)) continue
    handled.add(wrapper)
    if (!anchored.has(scriptId)) {
      anchored.add(scriptId)
      enhancePart(wrapper, "tool", [scriptId])
      continue
    }
    const row = wrapper.closest<HTMLElement>('[data-slot="context-tool-group-item"]') ?? wrapper
    row.dataset.octcScriptHidden = "true"
    hidden.add(row)
  }
  for (const row of hiddenScriptRows) {
    if (!hidden.has(row)) delete row.dataset.octcScriptHidden
  }
  hiddenScriptRows.clear()
  for (const row of hidden) hiddenScriptRows.add(row)
  return handled
}

export function scanTools(root: ParentNode = document): void {
  enhanceTimelineGroups(root)
  enhanceShellEvents(root)
  enhanceUsagePanels(root)
  enhanceSourceToggles(root)
  const scriptRows = groupScriptRows(root)
  const toolWrappers = root.querySelectorAll<HTMLElement>(
    '[data-component="tool-part-wrapper"][data-timeline-part-id], [data-component="read-tool-group"][data-timeline-part-ids]',
  )
  for (const w of toolWrappers) {
    if (scriptRows.has(w)) continue
    const hasNestedTools = w.dataset.component === "read-tool-group" && w.querySelector('[data-component="tool-part-wrapper"]')
    enhancePart(w, "tool", hasNestedTools ? [] : timelinePartIds(w))
  }
  for (const group of root.querySelectorAll<HTMLElement>(
    '[data-component="collapsed-tool-group"][data-timeline-part-ids]',
  )) {
    enhanceCompactToolRows(group)
  }
  const reasoningParts = root.querySelectorAll<HTMLElement>(
    '[data-component="reasoning-part"]:is([data-timeline-part-id], [data-timeline-part-ids])',
  )
  for (const r of reasoningParts) {
    enhancePart(r, "reasoning", timelinePartIds(r))
  }
  cleanupStaleParts()
}

export function startToolEnhancer(): () => void {
  let scheduled = false
  const schedule = () => {
    if (scheduled) return
    scheduled = true
    window.requestAnimationFrame(() => {
      scheduled = false
      scanTools(document)
    })
  }

  scanTools(document)

  const observer = new MutationObserver(() => schedule())
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["data-timeline-part-id", "data-timeline-part-ids", "data-expanded", "aria-expanded", "data-slot"],
  })

  const disposeStoreWatcher = createRoot((dispose) => {
    createEffect(() => {
      toolStoreVersion()
      schedule()
    })
    return dispose
  })

  return () => {
    observer.disconnect()
    disposeStoreWatcher()
    for (const el of trackedParts) {
      const state = mountedParts.get(el)
      if (state) {
        state.dispose()
        state.mountEl.remove()
        delete el.dataset.octcEnhanced
        delete el.dataset.octcGrouped
        mountedParts.delete(el)
      }
    }
    trackedParts.clear()
  }
}
