import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js"
import { Portal } from "solid-js/web"
import type { ChildRenderFn } from "./blocksCore.js"
import { InlineMd } from "./markdown.js"
import { childBlocks, isSafeUrl, isWebUrl, sf, sfOr, type RenderContext } from "./types.js"

// ── Layout: Grid & Flex ───────────────────────────────────────────

export function GridBlock(props: {
  readonly data: Record<string, unknown>
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const cols = Math.min(12, Math.max(1, Number(props.data.columns ?? 2) || 2))
  const gap = sf(props.data, "gap") || "10px"
  const minW = sf(props.data, "min_col_width")
  const kids = childBlocks(props.data)
  const template = minW ? `repeat(auto-fit, minmax(${minW}, 1fr))` : `repeat(${cols}, minmax(0, 1fr))`

  return (
    <div class="ocui-grid" style={{ "grid-template-columns": template, gap }}>
      <For each={kids}>
        {(child) => <div class="ocui-grid-cell">{props.renderChildren([child])}</div>}
      </For>
    </div>
  )
}

export function FlexBlock(props: {
  readonly data: Record<string, unknown>
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const dir = sf(props.data, "direction") || "row"
  const gap = sf(props.data, "gap") || "10px"
  const align = sf(props.data, "align") || undefined
  const justify = sf(props.data, "justify") || undefined
  const wrap = props.data.wrap ? "wrap" : undefined
  const kids = childBlocks(props.data)

  return (
    <div
      class="ocui-flex"
      style={{
        "flex-direction": dir as JSX.CSSProperties["flex-direction"],
        gap,
        "align-items": align,
        "justify-content": justify,
        "flex-wrap": wrap,
      }}
    >
      <For each={kids}>
        {(child) => <div class="ocui-flex-item">{props.renderChildren([child])}</div>}
      </For>
    </div>
  )
}

// ── Containers: Tabs & Accordion ──────────────────────────────────

let tabsSeq = 0

export function TabsBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const rawTabs = Array.isArray(props.data.tabs)
    ? (props.data.tabs as Array<Record<string, unknown>>)
    : []
  if (!rawTabs.length) return <></>

  const initial = Math.max(0, Math.min(rawTabs.length - 1, Number(props.data.active ?? 0) || 0))
  const [active, setActive] = createSignal(initial)

  const currentTab = () => rawTabs[active()] ?? rawTabs[0]
  const uid = `ocui-tabs-${++tabsSeq}`
  let bar: HTMLDivElement | undefined

  // Arrow keys, Home and End move between tabs and focus the new one.
  const onKeyDown = (ev: KeyboardEvent): void => {
    const last = rawTabs.length - 1
    const next =
      ev.key === "ArrowRight" ? (active() >= last ? 0 : active() + 1)
      : ev.key === "ArrowLeft" ? (active() <= 0 ? last : active() - 1)
      : ev.key === "Home" ? 0
      : ev.key === "End" ? last
      : undefined
    if (next === undefined) return
    ev.preventDefault()
    setActive(next)
    bar?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next]?.focus()
  }

  return (
    <div class="ocui-tabs">
      <div ref={bar} class="ocui-tabs-bar" role="tablist" onKeyDown={onKeyDown}>
        <For each={rawTabs}>
          {(tab, i) => (
            <button
              type="button"
              role="tab"
              id={`${uid}-tab-${i()}`}
              class="ocui-tab-btn"
              aria-selected={active() === i()}
              aria-controls={`${uid}-panel`}
              tabindex={active() === i() ? 0 : -1}
              onClick={() => setActive(i())}
            >
              <InlineMd text={sfOr(tab, "label", "title") || `Tab ${i() + 1}`} rc={props.rc} />
            </button>
          )}
        </For>
      </div>
      <div class="ocui-tab-panel" role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${active()}`}>
        <Show when={sfOr(currentTab(), "content", "body")}>
          {(text) => <props.rc.ctx.ui.Markdown text={text()} class="ocui-md" />}
        </Show>
        <Show when={childBlocks(currentTab()).length > 0}>
          {props.renderChildren(childBlocks(currentTab()))}
        </Show>
      </div>
    </div>
  )
}

export function AccordionBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
  readonly renderChildren: ChildRenderFn
}): JSX.Element {
  const title = sfOr(props.data, "title", "label") || "Details"
  const open = Boolean(props.data.open)
  const content = sfOr(props.data, "content", "text", "body")
  const kids = childBlocks(props.data)

  return (
    <details class="ocui-accordion" open={open}>
      <summary class="ocui-accordion-summary">
        <span class="ocui-accordion-chevron" aria-hidden="true">
          <props.rc.ctx.ui.Icon name="chevron-right" size="small" />
        </span>
        <span>
          <InlineMd text={title} rc={props.rc} />
        </span>
      </summary>
      <div class="ocui-accordion-body">
        <Show when={content}>
          <props.rc.ctx.ui.Markdown text={content} class="ocui-md" />
        </Show>
        <Show when={kids.length > 0}>{props.renderChildren(kids)}</Show>
      </div>
    </details>
  )
}

// ── Interactive: Button, Form, Toggle, TagGroup ───────────────────

export function ButtonBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const label = sf(props.data, "label") || "Action"
  const cbId = sf(props.data, "callback_id")
  const rawVariant = sf(props.data, "variant").toLowerCase()
  const variant =
    rawVariant === "primary"
      ? "contrast"
      : rawVariant === "danger"
        ? "danger"
        : rawVariant === "ghost"
          ? "ghost"
          : "neutral"

  const [sent, setSent] = createSignal(false)

  const handleClick = () => {
    if (!cbId || sent()) return
    setSent(true)
    props.rc.onCallback(cbId, props.data.payload ?? props.data.value ?? null, label)
  }

  return (
    <div class="ocui-btn-row">
      <props.rc.ctx.ui.Button
        size="small"
        variant={variant}
        disabled={sent() || !cbId}
        onClick={handleClick}
      >
        <Show when={sent()}>
          <svg
            class="ocui-btn-sent-icon"
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
            role="img"
            aria-label="Sent"
          >
            <path d="M5 12.5l4.5 4.5L19 7.5" />
          </svg>
        </Show>
        {label}
      </props.rc.ctx.ui.Button>
      <Show when={!cbId}>
        <span class="ocui-metric-desc">(no callback_id)</span>
      </Show>
    </div>
  )
}

interface FormFieldDef {
  readonly name: string
  readonly label?: string
  readonly type?: string
  readonly placeholder?: string
  readonly default?: string | boolean
  readonly options?: readonly (string | { readonly value: string; readonly label?: string })[]
}

export function FormBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const cbId = sf(props.data, "callback_id")
  const submitLabel = sf(props.data, "submit_label") || "Submit"
  const fields = Array.isArray(props.data.fields) ? (props.data.fields as FormFieldDef[]) : []

  const initial: Record<string, string | boolean> = {}
  for (const f of fields) {
    if (f.name) {
      initial[f.name] = f.type === "checkbox" ? Boolean(f.default) : String(f.default ?? "")
    }
  }

  const [values, setValues] = createSignal<Record<string, string | boolean>>(initial)
  const [submitted, setSubmitted] = createSignal(false)

  const setField = (name: string, val: string | boolean) => {
    setValues((prev) => ({ ...prev, [name]: val }))
  }

  const handleSubmit = (ev: Event) => {
    ev.preventDefault()
    if (!cbId || submitted()) return
    setSubmitted(true)
    props.rc.onCallback(cbId, values(), submitLabel)
  }

  return (
    <form class="ocui-form" onSubmit={handleSubmit}>
      <For each={fields}>
        {(field) => {
          const ftype = (field.type || "text").toLowerCase()
          const fieldLabel = field.label || field.name
          const currentVal = () => values()[field.name]

          return (
            <div class="ocui-form-field">
              <Show when={ftype !== "checkbox" && fieldLabel}>
                <label class="ocui-form-label">{fieldLabel}</label>
              </Show>
              {ftype === "textarea" ? (
                <textarea
                  class="ocui-form-input"
                  name={field.name}
                  placeholder={field.placeholder ?? ""}
                  value={String(currentVal() ?? "")}
                  disabled={submitted()}
                  onInput={(e) => setField(field.name, e.currentTarget.value)}
                />
              ) : ftype === "select" && Array.isArray(field.options) ? (
                <select
                  class="ocui-form-input"
                  name={field.name}
                  value={String(currentVal() ?? "")}
                  disabled={submitted()}
                  onChange={(e) => setField(field.name, e.currentTarget.value)}
                >
                  <For each={field.options}>
                    {(opt) => {
                      const val = typeof opt === "string" ? opt : opt.value
                      const lbl = typeof opt === "string" ? opt : opt.label ?? opt.value
                      return <option value={val}>{lbl}</option>
                    }}
                  </For>
                </select>
              ) : ftype === "checkbox" ? (
                <label class="ocui-form-check">
                  <input
                    type="checkbox"
                    name={field.name}
                    checked={Boolean(currentVal())}
                    disabled={submitted()}
                    onChange={(e) => setField(field.name, e.currentTarget.checked)}
                  />
                  <span>{fieldLabel}</span>
                </label>
              ) : (
                <input
                  class="ocui-form-input"
                  type={ftype}
                  name={field.name}
                  placeholder={field.placeholder ?? ""}
                  value={String(currentVal() ?? "")}
                  disabled={submitted()}
                  onInput={(e) => setField(field.name, e.currentTarget.value)}
                />
              )}
            </div>
          )
        }}
      </For>
      <div class="ocui-btn-row">
        <props.rc.ctx.ui.Button type="submit" size="small" variant="contrast" disabled={submitted() || !cbId}>
          <Show when={submitted()}>
            <svg
              class="ocui-btn-sent-icon"
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.2"
              stroke-linecap="round"
              stroke-linejoin="round"
              role="img"
              aria-label="Sent"
            >
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </svg>
          </Show>
          {submitLabel}
        </props.rc.ctx.ui.Button>
      </div>
    </form>
  )
}

export function ToggleBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const label = sf(props.data, "label") || "Toggle"
  const desc = sf(props.data, "description") || undefined
  const cbId = sf(props.data, "callback_id")
  const [checked, setChecked] = createSignal(Boolean(props.data.checked ?? props.data.value))

  const handleChange = (next: boolean) => {
    setChecked(next)
    if (cbId) {
      props.rc.onCallback(cbId, { checked: next }, `${label}: ${next ? "ON" : "OFF"}`)
    }
  }

  return (
    <div class="ocui-toggle-wrap">
      <props.rc.ctx.ui.Switch label={label} description={desc} checked={checked()} onChange={handleChange} />
    </div>
  )
}

export function TagGroupBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const rawTags = Array.isArray(props.data.tags) ? props.data.tags : []
  if (!rawTags.length) return <></>
  const cbId = sf(props.data, "callback_id")

  const tags = rawTags.map((t) =>
    typeof t === "string"
      ? { label: t, variant: "", selected: false }
      : {
          label: sf((t ?? {}) as Record<string, unknown>, "label"),
          variant: sf((t ?? {}) as Record<string, unknown>, "variant").toLowerCase(),
          selected: Boolean((t as Record<string, unknown>)?.selected),
        },
  )

  const [selectedSet, setSelectedSet] = createSignal<Set<string>>(
    new Set(tags.filter((t) => t.selected).map((t) => t.label)),
  )

  const clickTag = (label: string) => {
    if (!cbId) return
    const next = new Set(selectedSet())
    if (next.has(label)) next.delete(label)
    else next.add(label)
    setSelectedSet(next)
    props.rc.onCallback(cbId, { tag: label, selected: next.has(label), all_selected: [...next] }, label)
  }

  return (
    <div class="ocui-tag-group">
      <For each={tags}>
        {(tag) =>
          cbId ? (
            <button
              type="button"
              class="ocui-tag"
              data-variant={tag.variant || undefined}
              data-selected={selectedSet().has(tag.label) ? "true" : undefined}
              onClick={() => clickTag(tag.label)}
            >
              {tag.label}
            </button>
          ) : (
            <span
              class="ocui-tag"
              data-variant={tag.variant || undefined}
              data-selected={tag.selected ? "true" : undefined}
            >
              {tag.label}
            </span>
          )
        }
      </For>
    </div>
  )
}

// ── Media & Links ─────────────────────────────────────────────────

export function LinkBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const url = sfOr(props.data, "url", "href")
  const label = sfOr(props.data, "label", "text") || url
  const desc = sf(props.data, "description")

  const handleOpen = (ev: MouseEvent) => {
    if (!url || !isSafeUrl(url)) {
      ev.preventDefault()
      return
    }
    if (!isWebUrl(url)) {
      ev.preventDefault()
      props.rc.ctx.links.open({ href: url, session: props.rc.session })
    }
  }

  return (
    <a
      class="ocui-link"
      href={isSafeUrl(url) ? url : undefined}
      target={isWebUrl(url) ? "_blank" : undefined}
      rel="noopener noreferrer"
      onClick={handleOpen}
    >
      <div>
        <div class="ocui-link-label">
          <InlineMd text={label} rc={props.rc} />
        </div>
        <Show when={desc}>
          <div class="ocui-link-desc">
            <InlineMd text={desc} rc={props.rc} />
          </div>
        </Show>
      </div>
      <span class="ocui-link-icon" aria-hidden="true">
        <props.rc.ctx.ui.Icon name={isWebUrl(url) ? "arrow-up-right" : "open-file"} size="small" />
      </span>
    </a>
  )
}

export function ImageBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const url = sfOr(props.data, "url", "src")
  if (!url || !isSafeUrl(url)) return <></>
  const alt = sf(props.data, "alt")
  const caption = sf(props.data, "caption")
  const width = sf(props.data, "width") || undefined
  const height = sf(props.data, "height") || undefined

  const [zoomed, setZoomed] = createSignal(false)
  createEffect(() => {
    if (!zoomed()) return
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") setZoomed(false)
    }
    window.addEventListener("keydown", onKey, true)
    onCleanup(() => window.removeEventListener("keydown", onKey, true))
  })

  return (
    <figure class="ocui-figure">
      <button type="button" class="ocui-img-btn" title="View full size" onClick={() => setZoomed(true)}>
        <img class="ocui-img" src={url} alt={alt} style={{ width, height }} loading="lazy" />
      </button>
      <Show when={zoomed()}>
        <Portal>
          <div
            class="ocui-lightbox"
            role="dialog"
            aria-modal="true"
            aria-label={alt || caption || "Image"}
            onClick={() => setZoomed(false)}
          >
            <img class="ocui-lightbox-img" src={url} alt={alt} />
            <Show when={caption}>
              <div class="ocui-lightbox-caption">{caption}</div>
            </Show>
            <button
              type="button"
              class="ocui-lightbox-close"
              aria-label="Close"
              ref={(el) => queueMicrotask(() => el.focus())}
              onClick={() => setZoomed(false)}
            >
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
                <path d="m4 4 8 8M12 4l-8 8" />
              </svg>
            </button>
          </div>
        </Portal>
      </Show>
      <Show when={caption}>
        <figcaption class="ocui-caption">
          <InlineMd text={caption} rc={props.rc} />
        </figcaption>
      </Show>
    </figure>
  )
}

function dataPdfToBlobUrl(dataUrl: string): string | undefined {
  const comma = dataUrl.indexOf(",")
  if (comma < 0) return undefined
  const header = dataUrl.slice(0, comma).toLowerCase()
  const payload = dataUrl.slice(comma + 1)
  try {
    if (header.includes(";base64")) {
      const bin = atob(payload.replace(/\s+/g, ""))
      const buf = new ArrayBuffer(bin.length)
      const bytes = new Uint8Array(buf)
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
      return URL.createObjectURL(new Blob([buf], { type: "application/pdf" }))
    }
    return URL.createObjectURL(new Blob([decodeURIComponent(payload)], { type: "application/pdf" }))
  } catch {
    return undefined
  }
}

export function PdfBlock(props: { readonly data: Record<string, unknown>; readonly rc: RenderContext }): JSX.Element {
  const url = sfOr(props.data, "url", "src")
  if (!url || !isSafeUrl(url)) return <></>
  const title = sf(props.data, "title")
  const height = sf(props.data, "height") || "400px"
  const [frameSrc, setFrameSrc] = createSignal<string | undefined>(undefined)

  createEffect(() => {
    let revoked = false
    let ownedBlobUrl: string | undefined
    const controller = new AbortController()

    const assignBlob = (blobUrl: string) => {
      if (revoked) {
        URL.revokeObjectURL(blobUrl)
        return
      }
      ownedBlobUrl = blobUrl
      setFrameSrc(blobUrl)
    }

    const lower = url.trim().toLowerCase()
    if (lower.startsWith("data:application/pdf")) {
      const blobUrl = dataPdfToBlobUrl(url.trim())
      if (blobUrl) assignBlob(blobUrl)
      else setFrameSrc(url)
    } else if (lower.startsWith("blob:")) {
      setFrameSrc(url)
    } else {
      // Fetch into a same-origin blob: URL so Electron Desktop's `frame-src 'self' blob:`
      // and servers with restrictive `frame-ancestors` render inline whenever readable.
      void fetch(url, { signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const buf = await res.arrayBuffer()
          if (buf.byteLength === 0) throw new Error("Empty PDF")
          assignBlob(URL.createObjectURL(new Blob([buf], { type: "application/pdf" })))
        })
        .catch(() => {
          if (!revoked) setFrameSrc(url)
        })
    }

    onCleanup(() => {
      revoked = true
      controller.abort()
      if (ownedBlobUrl) URL.revokeObjectURL(ownedBlobUrl)
    })
  })

  const openHref = () => frameSrc() || url

  return (
    <div class="ocui-pdf">
      <Show when={title}>
        <div class="ocui-section-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <Show when={frameSrc()}>
        {(src) => <iframe class="ocui-pdf-frame" src={src()} title={title || "PDF document"} style={{ height }} />}
      </Show>
      <a
        class="ocui-link"
        href={openHref()}
        target={isWebUrl(url) || openHref().startsWith("blob:") ? "_blank" : undefined}
        rel="noopener noreferrer"
      >
        <span class="ocui-link-label">Open PDF</span>
        <span class="ocui-link-icon">
          <props.rc.ctx.ui.Icon name="arrow-up-right" size="small" />
        </span>
      </a>
    </div>
  )
}

export function VideoBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const url = sfOr(props.data, "url", "src")
  if (!url || !isSafeUrl(url)) return <></>
  const poster = sf(props.data, "poster")
  const caption = sfOr(props.data, "title", "caption")
  const width = sf(props.data, "width") || undefined
  const height = sf(props.data, "height") || undefined

  return (
    <figure class="ocui-figure">
      <video
        class="ocui-video"
        controls
        poster={poster && isSafeUrl(poster) ? poster : undefined}
        style={{ width, height }}
      >
        <source src={url} />
      </video>
      <Show when={caption}>
        <figcaption class="ocui-caption">
          <InlineMd text={caption} rc={props.rc} />
        </figcaption>
      </Show>
    </figure>
  )
}

export function AudioBlock(props: {
  readonly data: Record<string, unknown>
  readonly rc: RenderContext
}): JSX.Element {
  const url = sfOr(props.data, "url", "src")
  if (!url || !isSafeUrl(url)) return <></>
  const title = sfOr(props.data, "title", "label")

  return (
    <div class="ocui-audio">
      <Show when={title}>
        <div class="ocui-section-title">
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <audio class="ocui-audio-el" controls>
        <source src={url} />
      </audio>
    </div>
  )
}
