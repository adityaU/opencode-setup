import { For, Show, createEffect, createMemo, createSignal, type JSX } from "solid-js"
import { Dynamic } from "solid-js/web"
import { FileLink } from "./fileLinks.js"
import { classifyTool, MarkdownFilePreview, ToolBodyView, type ToolCategory } from "./toolRenderers.js"
import { isMobileLayout, openToolSheet } from "./mobileMode.js"
import { getReasoningRecord, getToolRecord, scriptCallIds, type ReasoningRecord } from "./toolStore.js"

function ToolIcon(props: { readonly category: ToolCategory }): JSX.Element {
  const base = {
    width: 14,
    height: 14,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round" as const,
    "stroke-linejoin": "round" as const,
  }
  switch (props.category) {
    case "shell":
      return (
        <svg {...base}>
          <polyline points="4 17 10 11 4 5" />
          <line x1="12" y1="19" x2="20" y2="19" />
        </svg>
      )
    case "read":
      return (
        <svg {...base}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </svg>
      )
    case "edit":
      return (
        <svg {...base}>
          <path d="M12 20h9" />
          <path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z" />
        </svg>
      )
    case "write":
      return (
        <svg {...base}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
          <line x1="12" y1="18" x2="12" y2="12" />
          <line x1="9" y1="15" x2="15" y2="15" />
        </svg>
      )
    case "search":
      return (
        <svg {...base}>
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
      )
    case "steps":
      return (
        <svg {...base}>
          <polyline points="9 11 12 14 22 4" />
          <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
        </svg>
      )
    case "web":
      return (
        <svg {...base}>
          <circle cx="12" cy="12" r="10" />
          <line x1="2" y1="12" x2="22" y2="12" />
          <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" />
        </svg>
      )
    case "mcp":
      return (
        <svg {...base}>
          <path d="M9 2v6" />
          <path d="M15 2v6" />
          <path d="M6 8h12v3a6 6 0 0 1-12 0z" />
          <path d="M12 17v5" />
        </svg>
      )
    case "code":
      return (
        <svg {...base}>
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      )
    default:
      return (
        <svg {...base}>
          <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
        </svg>
      )
  }
}

export function ToolCard(props: {
  readonly callId: string
  readonly grouped: boolean
  /** A call drawn inside its Code Mode script's card. */
  readonly nestedCall?: boolean
  /** Drawn inside the mobile tool sheet, where rows expand in place instead of opening another sheet. */
  readonly inSheet?: boolean
  readonly startExpanded?: boolean
}): JSX.Element {
  const rec = createMemo(() => getToolRecord(props.callId))
  const summary = createMemo(() => {
    const r = rec()
    return r ? classifyTool(r) : undefined
  })

  const [expanded, setExpanded] = createSignal(props.startExpanded ?? false)
  const [userToggled, setUserToggled] = createSignal(false)
  const [showRaw, setShowRaw] = createSignal(false)
  // On phones a row opens the tool sheet; nothing expands in the timeline itself.
  const opensSheet = () => isMobileLayout() && !props.inSheet

  // Auto-expand standalone live-running shell/code commands so colored output streams in real time
  createEffect(() => {
    const r = rec()
    const s = summary()
    if (!r || !s || userToggled() || opensSheet()) return
    const isLive = r.status === "running" || r.status === "streaming"
    if (!props.grouped && isLive && (s.category === "shell" || s.category === "code")) {
      setExpanded(true)
    } else if (!props.grouped && r.status === "error") {
      setExpanded(true)
    }
  })

  const toggleExpand = () => {
    if (opensSheet()) return openToolSheet(props.callId)
    setUserToggled(true)
    setExpanded((v) => !v)
  }

  const toggleRaw = (ev: MouseEvent) => {
    ev.stopPropagation()
    setShowRaw((v) => !v)
  }

  return (
    <Show when={summary()}>
      {(s) => (
        <Show when={rec()}>
          {(recVal) => {
            const isFailed = () =>
              recVal().status === "error" || (s().exitCode !== undefined && s().exitCode !== 0)
            const isLive = () => recVal().status === "running" || recVal().status === "streaming"
            const effectiveStatus = () => (isLive() ? "running" : isFailed() ? "error" : "completed")

            return (
              <div
                class={props.grouped ? "octc-item octc-item-nested" : "octc-item octc-item-standalone"}
                data-category={s().category}
                data-status={effectiveStatus()}
                data-expanded={expanded() ? "true" : "false"}
              >
                {/* A row naming a file can't be one button (the file name is a link), so a
                    full-row toggle sits underneath and the link sits on top of it. */}
                <Dynamic
                  component={s().file ? "div" : "button"}
                  type={s().file ? undefined : "button"}
                  class="octc-row"
                  data-linked={s().file ? "true" : undefined}
                  aria-expanded={s().file || opensSheet() ? undefined : expanded()}
                  aria-haspopup={!s().file && opensSheet() ? "dialog" : undefined}
                  onClick={s().file ? undefined : toggleExpand}
                >
                  <Show when={s().file}>
                    <button
                      type="button"
                      class="octc-row-toggle"
                      aria-expanded={opensSheet() ? undefined : expanded()}
                      aria-haspopup={opensSheet() ? "dialog" : undefined}
                      aria-label={`${s().verb} ${s().title}: ${expanded() && !opensSheet() ? "hide" : "show"} details`}
                      onClick={toggleExpand}
                    />
                  </Show>

                  <span class="octc-icon" data-status={effectiveStatus()} aria-hidden="true">
                    <ToolIcon category={s().category} />
                  </span>

                  <span class="octc-verb">{s().verb}</span>

                  <span class="octc-main">
                    <Show
                      when={s().file}
                      fallback={
                        <>
                          <Show when={s().title}>
                            <span class="octc-title">{s().title}</span>
                          </Show>
                          <Show when={s().detail}>
                            {(det) => <span class="octc-detail">{det()}</span>}
                          </Show>
                        </>
                      }
                    >
                      {(file) => (
                        <FileLink path={file()} class="octc-row-file">
                          <span class="octc-title">{s().title}</span>
                          <Show when={s().detail}>
                            {(det) => <span class="octc-detail">{det()}</span>}
                          </Show>
                        </FileLink>
                      )}
                    </Show>
                  </span>

                  <span class="octc-trailing">
                    <Show when={s().additions !== undefined || s().deletions !== undefined}>
                      <span class="octc-diff-counts">
                        <Show when={(s().additions ?? 0) > 0}>
                          <span class="octc-delta-add">{`+${s().additions}`}</span>
                        </Show>
                        <Show when={(s().deletions ?? 0) > 0}>
                          <span class="octc-delta-del">{`−${s().deletions}`}</span>
                        </Show>
                      </span>
                    </Show>
                    <Show when={s().cue}>
                      {(cue) => (
                        <span class="octc-cue" data-tone={s().cueTone ?? "muted"}>
                          {cue()}
                        </span>
                      )}
                    </Show>
                    <Show when={s().duration}>
                      {(dur) => <span class="octc-dur">{dur()}</span>}
                    </Show>
                    <span class="octc-chev" data-open={expanded() ? "true" : "false"} aria-hidden="true">
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="9 18 15 12 9 6" />
                      </svg>
                    </span>
                  </span>
                </Dynamic>

                <Show when={expanded() && !opensSheet()}>
                  <div class="octc-body" data-status={effectiveStatus()}>
                    <ToolBodyView
                      rec={recVal()}
                      category={s().category}
                      showRaw={showRaw()}
                      onToggleRaw={toggleRaw}
                    />
                  </div>
                </Show>

                {/* A Code Mode script's calls, each drawn as the same card it gets when called directly, nested under
                    the script and visible whether or not the script is open. */}
                <Show when={s().category === "code" && !props.nestedCall && scriptCallIds(recVal().id).length > 0}>
                  <div class="octc-script-calls">
                    <For each={scriptCallIds(recVal().id)}>
                      {(id) => <ToolCard callId={id} grouped nestedCall inSheet={props.inSheet} />}
                    </For>
                  </div>
                </Show>
              </div>
            )
          }}
        </Show>
      )}
    </Show>
  )
}

function formatReasoningDuration(records: readonly ReasoningRecord[]): string | undefined {
  if (!records.length) return undefined
  let ms = 0
  for (const { createdAt, completedAt } of records) {
    if (createdAt === undefined || completedAt === undefined || completedAt < createdAt) return undefined
    ms += completedAt - createdAt
  }
  if (ms < 1000) return `${ms}ms`
  const seconds = Math.round(ms / 1000)
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

function thoughtSummary(text: string): string {
  const clean = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(/^#+\s*/, "").replace(/\*\*/g, "").trim())
    .find((l) => l.length > 0)
  if (!clean) return ""
  return clean.length > 96 ? `${clean.slice(0, 95)}…` : clean
}

export function ThoughtCard(props: {
  readonly partIds: readonly string[]
  readonly grouped: boolean
}): JSX.Element {
  const records = createMemo(() => props.partIds.map(getReasoningRecord).filter(record => record !== undefined))
  const text = createMemo(() => records().map(record => record.text).filter(summary => summary.trim()).join("\n\n"))
  const hasSummary = () => text().length > 0
  const isLive = () => records().some(record => record.status === "streaming")
  const preview = createMemo(() => thoughtSummary(text()))
  const duration = createMemo(() => formatReasoningDuration(records()))
  const [expanded, setExpanded] = createSignal(false)
  const [copied, setCopied] = createSignal(false)
  const open = () => hasSummary() && expanded()
  const status = () => isLive() ? "running" : "completed"

  const onCopy = (ev: MouseEvent) => {
    ev.stopPropagation()
    void navigator.clipboard?.writeText(text()).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
    })
  }

  return (
    <div
      class={props.grouped ? "octc-item octc-item-nested octc-thought" : "octc-item octc-item-standalone octc-thought"}
      data-category="thought"
      data-status={status()}
      data-expanded={open() ? "true" : "false"}
    >
      <Dynamic
        component={hasSummary() ? "button" : "div"}
        type={hasSummary() ? "button" : undefined}
        class="octc-row"
        aria-expanded={hasSummary() ? open() : undefined}
        onClick={hasSummary() ? () => setExpanded(value => !value) : undefined}
      >
        <span class="octc-icon" data-status={status()} aria-hidden="true">
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
          </svg>
        </span>
        <span class="octc-verb">{isLive() ? "Thinking" : "Thought"}</span>
        <span class="octc-main">
          <Show when={preview()}>
            {(value) => <span class="octc-thought-excerpt">{value()}</span>}
          </Show>
        </span>
        <span class="octc-trailing">
          <Show when={isLive()}>
            <span class="octc-cue" data-tone="info">Streaming</span>
          </Show>
          <Show when={duration()}>
            {(value) => <span class="octc-dur">{value()}</span>}
          </Show>
          <Show when={hasSummary()}>
            <span class="octc-chev" data-open={open() ? "true" : "false"} aria-hidden="true">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </span>
          </Show>
        </span>
      </Dynamic>
      <Show when={open()}>
        <div class="octc-body" data-status={status()}>
          <div class="octc-pane">
            <div class="octc-pane-bar">
              <span class="octc-pane-meta">Reasoning</span>
              <div class="octc-pane-actions">
                <button type="button" class="octc-action" onClick={onCopy}>
                  {copied() ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
            <div class="octc-thought-body">
              <MarkdownFilePreview text={text()} />
            </div>
          </div>
        </div>
      </Show>
    </div>
  )
}
