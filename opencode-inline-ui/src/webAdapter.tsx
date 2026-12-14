import { For, Show, createEffect, createSignal, onCleanup, type JSX } from "solid-js"
import type { Context } from "@opencode/plugin/gui"
import { callbackMessage } from "./callbackText.js"
import { HighlightedCodePre, InlineMd, RichMd } from "./markdown.js"
import { isSafeUrl, isWebUrl, type RenderContext } from "./types.js"
import { CopyButton } from "./widgetControls.js"

/** Minimal SVG icon set matching the AppIconName values used across our widgets. */
function WebIcon(props: { readonly name: string; readonly size?: "small" | "normal" | "large"; readonly class?: string }): JSX.Element {
  const px = () => (props.size === "small" ? 14 : props.size === "large" ? 20 : 16)
  const common = () => ({
    width: px(),
    height: px(),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round" as const,
    "stroke-linejoin": "round" as const,
    class: props.class,
  })

  switch (props.name) {
    case "circle-check":
      return (
        <svg {...common()}>
          <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
          <polyline points="22 4 12 14.01 9 11.01" />
        </svg>
      )
    case "warning":
      return (
        <svg {...common()}>
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      )
    case "circle-exclamation":
      return (
        <svg {...common()}>
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="8" x2="12" y2="12" />
          <line x1="12" y1="16" x2="12.01" y2="16" />
        </svg>
      )
    case "chevron-right":
      return (
        <svg {...common()}>
          <polyline points="9 18 15 12 9 6" />
        </svg>
      )
    case "folder":
      return (
        <svg {...common()}>
          <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
        </svg>
      )
    case "file-document":
      return (
        <svg {...common()}>
          <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
          <polyline points="14 2 14 8 20 8" />
        </svg>
      )
    case "arrow-up-right":
    case "open-file":
      return (
        <svg {...common()}>
          <line x1="7" y1="17" x2="17" y2="7" />
          <polyline points="7 7 17 7 17 17" />
        </svg>
      )
    case "cube":
      return (
        <svg {...common()}>
          <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
          <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
          <line x1="12" y1="22.08" x2="12" y2="12" />
        </svg>
      )
    case "code":
      return (
        <svg {...common()}>
          <polyline points="16 18 22 12 16 6" />
          <polyline points="8 6 2 12 8 18" />
        </svg>
      )
    default:
      return (
        <svg {...common()}>
          <circle cx="12" cy="12" r="10" />
          <line x1="12" y1="16" x2="12" y2="12" />
          <line x1="12" y1="8" x2="12.01" y2="8" />
        </svg>
      )
  }
}

function WebButton(props: {
  readonly children: JSX.Element
  readonly onClick?: (ev: MouseEvent) => void
  readonly variant?: string
  readonly disabled?: boolean
  readonly type?: "button" | "submit"
  readonly class?: string
}): JSX.Element {
  // OpenCode's own button component, so Web buttons follow the theme exactly as in Desktop.
  return (
    <button
      type={props.type ?? "button"}
      class={props.class}
      data-component="button-v2"
      data-size="normal"
      data-variant={props.variant ?? "neutral"}
      disabled={props.disabled}
      onClick={(ev) => props.onClick?.(ev)}
    >
      {props.children}
    </button>
  )
}

function WebSwitch(props: {
  readonly checked: boolean
  readonly onChange: (next: boolean) => void
  readonly label: string
  readonly description?: string
  readonly disabled?: boolean
}): JSX.Element {
  return (
    <div class="ocui-web-switch-row">
      <div class="ocui-web-switch-meta">
        <span class="ocui-web-switch-label">
          <InlineMd text={props.label} />
        </span>
        <Show when={props.description}>
          {(desc) => (
            <span class="ocui-web-switch-desc">
              <InlineMd text={desc()} />
            </span>
          )}
        </Show>
      </div>
      <button
        type="button"
        role="switch"
        class="ocui-web-switch"
        aria-checked={props.checked}
        aria-label={props.label}
        disabled={props.disabled}
        onClick={() => props.onChange(!props.checked)}
      >
        <span class="ocui-web-switch-thumb" />
      </button>
    </div>
  )
}

interface PeleMermaidModule {
  readonly detectType?: (src: string) => unknown
  readonly renderAsync?: (
    src: string,
    opts?: Record<string, unknown>,
  ) => Promise<{ readonly svg?: string }>
  readonly t?: PeleMermaidModule
}

let peleLoaderPromise: Promise<PeleMermaidModule | undefined> | undefined
let mermaidRenderSeq = 0

async function loadPeleMermaid(): Promise<PeleMermaidModule | undefined> {
  if (peleLoaderPromise) return peleLoaderPromise
  peleLoaderPromise = (async () => {
    try {
      const mdLink = document.querySelector<HTMLLinkElement>(
        'link[rel="modulepreload"][href*="/_assets/markdown-"]',
      )
      let mdHref = mdLink?.getAttribute("href") ?? undefined
      if (!mdHref && typeof performance !== "undefined") {
        const entry = performance
          .getEntriesByType("resource")
          .find((r) => /\/_assets\/markdown-[^/]+\.js/.test(r.name))
        if (entry) {
          mdHref = new URL(entry.name, location.href).pathname
        }
      }
      if (!mdHref) return undefined
      const res = await fetch(mdHref)
      if (!res.ok) return undefined
      const jsText = await res.text()
      const match = /import\(["'`]\.\/(lazy-[^"'`]+\.js)["'`]\)/.exec(jsText)
      if (!match?.[1]) return undefined
      const lazyUrl = new URL(match[1], new URL(mdHref, location.href)).href
      const mod = (await import(/* @vite-ignore */ lazyUrl)) as PeleMermaidModule
      const engine = typeof mod.renderAsync === "function" ? mod : mod.t
      return typeof engine?.renderAsync === "function" ? engine : undefined
    } catch {
      return undefined
    }
  })()
  return peleLoaderPromise
}

function WebMermaidCode(props: { readonly content: string }): JSX.Element {
  const [rendered, setRendered] = createSignal(false)
  let hostEl: HTMLDivElement | undefined

  createEffect(() => {
    const src = props.content.trim()
    let cancelled = false
    setRendered(false)

    if (!src) return

    void loadPeleMermaid().then(async (engine) => {
      if (cancelled || !engine?.renderAsync) return
      try {
        if (engine.detectType && !engine.detectType(src)) return
        const fontFamily =
          getComputedStyle(document.documentElement).getPropertyValue("--font-family-sans").trim() ||
          "system-ui, sans-serif"
        const out = await engine.renderAsync(src, {
          idPrefix: `ocui-mermaid-${++mermaidRenderSeq}-`,
          fontFamily,
          fontSize: 14,
          images: false,
          linkRel: "noopener noreferrer",
        })
        if (cancelled || !out?.svg || !hostEl) return
        const parsed = new DOMParser().parseFromString(out.svg, "image/svg+xml")
        const svgEl = parsed.documentElement
        if (!svgEl || svgEl.tagName.toLowerCase() !== "svg" || parsed.querySelector("parsererror")) {
          return
        }
        hostEl.replaceChildren(document.importNode(svgEl, true))
        setRendered(true)
      } catch {
        if (!cancelled) setRendered(false)
      }
    })

    onCleanup(() => {
      cancelled = true
    })
  })

  return (
    <>
      <div
        ref={(el) => {
          hostEl = el
        }}
        class="ocui-web-mermaid"
        data-component="markdown-mermaid"
        style={{ display: rendered() ? "block" : "none" }}
      />
      <Show when={!rendered()}>
        <pre class="ocui-web-pre">
          <code class="language-mermaid">{props.content}</code>
        </pre>
      </Show>
    </>
  )
}

function WebCode(props: { readonly content: string; readonly language?: string }): JSX.Element {
  if (props.language?.toLowerCase() === "mermaid") {
    return <WebMermaidCode content={props.content} />
  }
  // Desktop's ctx.ui.Code has its own copy button; give Web's the same.
  return (
    <div class="ocui-web-code">
      <HighlightedCodePre code={props.content} language={props.language} />
      <CopyButton text={() => props.content} title="Copy code" class="ocui-web-code-copy ocui-reveal" />
    </div>
  )
}

function showWebToast(title: string, detail?: string): void {
  const hostId = "ocui-web-toast-host"
  let host = document.getElementById(hostId)
  if (!host) {
    host = document.createElement("div")
    host.id = hostId
    host.className = "ocui-web-toast-host"
    document.body.appendChild(host)
  }
  const el = document.createElement("div")
  el.className = "ocui-web-toast"
  const strong = document.createElement("strong")
  strong.textContent = title
  el.appendChild(strong)
  if (detail) {
    const sub = document.createElement("div")
    sub.className = "ocui-web-toast-sub"
    sub.textContent = detail
    el.appendChild(sub)
  }
  host.appendChild(el)
  window.setTimeout(() => {
    el.remove()
  }, 3600)
}

function sendWebCallback(callbackId: string, payload: unknown, label?: string): boolean {
  const message = callbackMessage(label || callbackId, payload)
  const editor = document.querySelector<HTMLElement>('[data-component="composer"] [data-component="composer-editor"]')
  if (!editor) {
    void navigator.clipboard?.writeText(message).catch(() => {})
    showWebToast("Couldn't find the message box", "The reply was copied to your clipboard instead.")
    return false
  }

  // Never send someone's unfinished draft along with the reply.
  const hasDraft = (editor.textContent ?? "").trim().length > 0
  editor.focus()
  const selection = window.getSelection()
  selection?.selectAllChildren(editor)
  selection?.collapseToEnd()
  // Insert line by line: the composer turns a "\n" inside insertText into a paragraph and then joins
  // the first two lines when it serialises, so "A\nB" would arrive as "AB".
  const lines = (hasDraft ? `\n${message}` : message).split("\n")
  lines.forEach((line, i) => {
    if (i > 0) document.execCommand("insertLineBreak")
    if (line) document.execCommand("insertText", false, line)
  })
  if (hasDraft) {
    showWebToast("Added to your draft", "Send it when you're ready.")
    return false
  }

  // Enter sends, or queues the message while the session is busy. The send button turns into
  // Stop while busy, so clicking it could interrupt the run.
  window.requestAnimationFrame(() => {
    editor.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }),
    )
  })
  return true
}

export function createWebRenderContext(): RenderContext {
  let rcRef: RenderContext | undefined

  function WebMarkdown(props: { readonly text: string; readonly class?: string }): JSX.Element {
    return <RichMd text={props.text} rc={rcRef} class={props.class} />
  }

  const ctx = {
    id: "opencode-inline-ui",
    ui: {
      Icon: WebIcon,
      Button: WebButton,
      Switch: WebSwitch,
      Markdown: WebMarkdown,
      Code: WebCode,
    },
    links: {
      open(link: { readonly href: string }) {
        if (isSafeUrl(link.href) && isWebUrl(link.href)) {
          window.open(link.href, "_blank", "noopener,noreferrer")
        } else {
          showWebToast("Local path", link.href)
        }
      },
    },
    toast: {
      show(opts: { readonly title: string; readonly description?: string }) {
        showWebToast(opts.title, opts.description)
      },
    },
  } as unknown as Context

  const rc: RenderContext = {
    ctx,
    onCallback: sendWebCallback,
  }
  rcRef = rc
  return rc
}
