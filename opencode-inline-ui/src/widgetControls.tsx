import { Show, createSignal, onCleanup, type JSX } from "solid-js"

const svgBase = {
  width: 13,
  height: 13,
  viewBox: "0 0 16 16",
  fill: "none",
  stroke: "currentColor",
  "stroke-width": "1.4",
  "stroke-linecap": "round" as const,
  "stroke-linejoin": "round" as const,
  "aria-hidden": "true" as const,
}

export function CopyIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
      <path d="M10.5 5.5V4a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 4v5A1.5 1.5 0 0 0 4 10.5h1.5" />
    </svg>
  )
}

export function CheckIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <path d="m3.5 8.5 3 3 6-7" />
    </svg>
  )
}

export function SearchIcon(): JSX.Element {
  return (
    <svg {...svgBase}>
      <circle cx="7" cy="7" r="4.5" />
      <path d="m10.5 10.5 3 3" />
    </svg>
  )
}

export function SortIcon(props: { readonly dir: "asc" | "desc" | undefined }): JSX.Element {
  return (
    <svg {...svgBase} class="ocui-sort-icon" data-dir={props.dir}>
      <path d="m5 6.5 3-3 3 3" class="ocui-sort-up" />
      <path d="m5 9.5 3 3 3-3" class="ocui-sort-down" />
    </svg>
  )
}

export function ChevronIcon(props: { readonly open: boolean }): JSX.Element {
  return (
    <svg {...svgBase} class="ocui-chevron" data-open={props.open ? "true" : undefined}>
      <path d="m6 4 4 4-4 4" />
    </svg>
  )
}

/** Copies text to the clipboard and confirms for a moment. */
export function CopyButton(props: {
  readonly text: () => string
  readonly label?: string
  readonly title?: string
  readonly class?: string
}): JSX.Element {
  const [copied, setCopied] = createSignal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => timer && clearTimeout(timer))
  const copy = (ev: MouseEvent): void => {
    ev.stopPropagation()
    void navigator.clipboard?.writeText(props.text()).then(() => {
      setCopied(true)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => setCopied(false), 1400)
    })
  }
  return (
    <button
      type="button"
      class={props.class ? `ocui-tool-btn ${props.class}` : "ocui-tool-btn"}
      title={props.title ?? "Copy"}
      aria-label={copied() ? "Copied" : (props.title ?? "Copy")}
      data-copied={copied() ? "true" : undefined}
      onClick={copy}
    >
      <Show when={copied()} fallback={<CopyIcon />}>
        <CheckIcon />
      </Show>
      <Show when={props.label}>
        <span>{copied() ? "Copied" : props.label}</span>
      </Show>
    </button>
  )
}

/** A compact filter field; Escape clears it. */
export function FilterField(props: {
  readonly value: string
  readonly onInput: (value: string) => void
  readonly placeholder: string
  readonly label: string
}): JSX.Element {
  return (
    <label class="ocui-filter">
      <SearchIcon />
      <input
        type="search"
        value={props.value}
        placeholder={props.placeholder}
        aria-label={props.label}
        onInput={(e) => props.onInput(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && props.value) {
            e.preventDefault()
            props.onInput("")
          }
        }}
      />
    </label>
  )
}

/** Text a cell shows, without Markdown emphasis, code ticks or link targets. */
export function plainText(text: string): string {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .trim()
}

const DURATION_UNITS: Record<string, number> = { ms: 0.001, s: 1, sec: 1, m: 60, min: 60, h: 3600, hr: 3600, d: 86400 }
const SIZE_UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3 }

/**
 * A sortable value for a cell: numbers (with separators, %, currency), durations ("3h 12m"),
 * sizes ("2.1 GB") and ISO dates compare numerically; anything else compares as text.
 */
export function sortValue(cell: string): number | string | undefined {
  const t = plainText(cell)
  if (!t || t === "—" || t === "-") return undefined
  const duration = t.match(/^(\d+(?:\.\d+)?)\s*(ms|sec|min|hr|s|m|h|d)(?:\s+(\d+(?:\.\d+)?)\s*(ms|sec|min|s|m|h))?$/i)
  if (duration) {
    const first = Number(duration[1]) * (DURATION_UNITS[duration[2].toLowerCase()] ?? 1)
    const second = duration[3] ? Number(duration[3]) * (DURATION_UNITS[(duration[4] ?? "").toLowerCase()] ?? 1) : 0
    return first + second
  }
  const size = t.match(/^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|kib|mib|gib)$/i)
  if (size) return Number(size[1]) * (SIZE_UNITS[size[2].toLowerCase()] ?? 1)
  const num = t.match(/^[^\d+\-−]{0,3}([+\-−]?\d[\d,]*(?:\.\d+)?)\s*(%|[a-z]{0,3})?$/i)
  if (num) return Number(num[1].replace(/,/g, "").replace("−", "-"))
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) {
    const time = Date.parse(t)
    if (Number.isFinite(time)) return time
  }
  return t.toLowerCase()
}

/** Ascending order for two cells: numbers before text, empty cells last. */
export function compareCells(a: string, b: string): number {
  const va = sortValue(a)
  const vb = sortValue(b)
  if (va === undefined || vb === undefined) return va === vb ? 0 : va === undefined ? 1 : -1
  if (typeof va === "number" && typeof vb === "number") return va - vb
  if (typeof va === "number") return -1
  if (typeof vb === "number") return 1
  return va.localeCompare(vb, undefined, { numeric: true, sensitivity: "base" })
}
