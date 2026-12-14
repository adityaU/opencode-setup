import { For, Index, Show, createMemo, createSignal, type JSX } from "solid-js"
import type { FormReply } from "./callbackText.js"
import { InlineMd } from "./markdown.js"
import { sf, sfOr, type RenderContext } from "./types.js"
import { plainText } from "./widgetControls.js"

type BlockProps = { readonly data: Record<string, unknown>; readonly rc: RenderContext }

let inputSeq = 0

/** A page-unique id prefix, so labels, errors and radio names never collide across widgets. */
export function nextInputUid(prefix: string): string {
  return `ocui-${prefix}-${++inputSeq}`
}

export function humanizeName(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim()
  return words ? words[0].toUpperCase() + words.slice(1) : name
}

function rec(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function str(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return ""
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value)
  return undefined
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n))
}

function decimalsOf(step: number): number {
  const s = String(step)
  const dot = s.indexOf(".")
  return dot < 0 ? 0 : Math.min(6, s.length - dot - 1)
}

/** "45" + "s" → "45 s"; symbols that hug the number ("%", "°C") stay attached. */
export function withUnit(value: string, unit: string): string {
  const u = unit.trim()
  if (!u || !value) return value
  return /^[%°′″'"]/.test(u) ? `${value}${u}` : `${value} ${u}`
}

// ── Icons ─────────────────────────────────────────────────────────

function SentIcon(): JSX.Element {
  return (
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
  )
}

function ErrorIcon(): JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.75v3.75M8 11.25v.01" />
    </svg>
  )
}

function StarIcon(): JSX.Element {
  return (
    <svg class="ocui-rating-star" width="22" height="22" viewBox="0 0 24 24" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 3.2l2.7 5.5 6 .9-4.35 4.25 1.03 6L12 17l-5.38 2.85 1.03-6L3.3 9.6l6-.9L12 3.2z" />
    </svg>
  )
}

function ThumbIcon(props: { readonly down?: boolean }): JSX.Element {
  return (
    <svg
      class="ocui-rating-thumb-icon"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.7"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      style={props.down ? { transform: "scaleY(-1)" } : undefined}
    >
      <path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1h3z" />
      <path d="M7 10l4-7a2.5 2.5 0 0 1 2.5 2.9L13 10h5.6a2 2 0 0 1 2 2.4l-1.6 7A2 2 0 0 1 17 21H7" />
    </svg>
  )
}

/** The send button every input widget ends with: accent while there is something to send, a check once sent. */
export function SendButton(props: {
  readonly rc: RenderContext
  readonly label: string
  readonly sent: boolean
  readonly disabled?: boolean
  readonly type?: "button" | "submit"
  readonly onClick?: () => void
}): JSX.Element {
  return (
    <props.rc.ctx.ui.Button
      type={props.type ?? "button"}
      size="small"
      variant="contrast"
      disabled={props.sent || Boolean(props.disabled)}
      onClick={() => props.onClick?.()}
    >
      <Show when={props.sent}>
        <SentIcon />
      </Show>
      {props.label}
    </props.rc.ctx.ui.Button>
  )
}

function NoCallback(props: { readonly when: boolean }): JSX.Element {
  return (
    <Show when={props.when}>
      <span class="ocui-metric-desc">(no callback_id)</span>
    </Show>
  )
}

// ── Dates ─────────────────────────────────────────────────────────

export type DateMode = "date" | "time" | "datetime"

const two = (n: number): string => String(n).padStart(2, "0")
const isoDate = (d: Date): string => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`
const isoTime = (d: Date): string => `${two(d.getHours())}:${two(d.getMinutes())}`

function fromDate(d: Date, mode: DateMode): string {
  return mode === "date" ? isoDate(d) : mode === "time" ? isoTime(d) : `${isoDate(d)}T${isoTime(d)}`
}

/** A value in the form the native input takes ("2026-12-15", "18:30", "2026-12-15T18:30"), or "". */
export function normalizeDateValue(raw: unknown, mode: DateMode): string {
  const s = str(raw).trim()
  if (!s) return ""
  const lower = s.toLowerCase()
  if (lower === "now" || lower === "today") return fromDate(new Date(), mode)
  // A zoned timestamp means an instant: show it in the reader's time zone.
  if (/\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})$/i.test(s) && /^\d{4}-/.test(s)) {
    const t = Date.parse(s)
    if (Number.isFinite(t)) return fromDate(new Date(t), mode)
  }
  const date = s.match(/^(\d{4})-(\d{2})-(\d{2})/)
  const time = s.match(/(?:^|[T\s])(\d{1,2}):(\d{2})/)
  const hhmm = time && Number(time[1]) < 24 && Number(time[2]) < 60 ? `${two(Number(time[1]))}:${time[2]}` : ""
  if (mode === "time") return hhmm
  if (date) {
    const day = `${date[1]}-${date[2]}-${date[3]}`
    return mode === "date" ? day : `${day}T${hhmm || "00:00"}`
  }
  const t = Date.parse(s)
  return Number.isFinite(t) ? fromDate(new Date(t), mode) : ""
}

function toDate(value: string, mode: DateMode): Date | undefined {
  const date = value.match(/^(\d{4})-(\d{2})-(\d{2})/)
  const time = value.match(/(\d{2}):(\d{2})$/)
  if (mode === "time") return time ? new Date(2000, 0, 1, Number(time[1]), Number(time[2])) : undefined
  if (!date) return undefined
  const d = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), time ? Number(time[1]) : 0, time ? Number(time[2]) : 0)
  return Number.isFinite(d.getTime()) ? d : undefined
}

const DATE_FMT: Intl.DateTimeFormatOptions = { weekday: "short", day: "numeric", month: "short", year: "numeric" }
const TIME_FMT: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" }

/** A normalized value as the reader would write it, in their locale ("Tue 15 Dec 2026, 18:30"). */
export function formatDateValue(value: string, mode: DateMode): string {
  const d = toDate(value, mode)
  if (!d) return value
  const opts = mode === "date" ? DATE_FMT : mode === "time" ? TIME_FMT : { ...DATE_FMT, ...TIME_FMT }
  try {
    return new Intl.DateTimeFormat(undefined, opts).format(d)
  } catch {
    return value
  }
}

const isDateMode = (type: string): type is DateMode => type === "date" || type === "time" || type === "datetime"

// ── Fields shared by form and wizard ──────────────────────────────

export interface FieldOption {
  readonly value: string
  readonly label: string
}

export interface InputField {
  /** Unique within its widget; values are stored under it. */
  readonly key: string
  readonly name: string
  readonly label: string
  readonly type: string
  readonly placeholder: string
  readonly description: string
  readonly required: boolean
  readonly options: readonly FieldOption[]
  readonly min: string
  readonly max: string
  readonly step: string
  readonly unit: string
  readonly initial: unknown
}

export type FieldValue = string | boolean
export type FieldValues = Readonly<Record<string, FieldValue>>

const TYPE_ALIASES: Readonly<Record<string, string>> = {
  "datetime-local": "datetime",
  "date-time": "datetime",
  slider: "range",
  radios: "radio",
  "radio-group": "radio",
  dropdown: "select",
  multiline: "textarea",
  bool: "checkbox",
  boolean: "checkbox",
  string: "text",
}

function parseOptions(raw: unknown): FieldOption[] {
  if (!Array.isArray(raw)) return []
  return raw.flatMap((o): FieldOption[] => {
    if (typeof o === "string" || typeof o === "number") return [{ value: String(o), label: String(o) }]
    const r = rec(o)
    const value = str(r.value) || str(r.label)
    return value ? [{ value, label: sfOr(r, "label", "text") || value }] : []
  })
}

/** Field definitions as forms and wizards accept them; entries without a name are skipped. */
export function parseFields(raw: unknown, keyPrefix = ""): InputField[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  return raw.flatMap((item, i): InputField[] => {
    const f = rec(item)
    const name = typeof item === "string" ? item : sfOr(f, "name", "id", "key")
    if (!name) return []
    const rawType = sf(f, "type").trim().toLowerCase() || "text"
    let type = TYPE_ALIASES[rawType] ?? rawType
    const options = parseOptions(f.options)
    if ((type === "select" || type === "radio") && !options.length) type = "text"
    let key = `${keyPrefix}${name}`
    if (seen.has(key)) key = `${key}#${i}`
    seen.add(key)
    return [
      {
        key,
        name,
        label: sfOr(f, "label", "title") || humanizeName(name),
        type,
        placeholder: sf(f, "placeholder"),
        description: sfOr(f, "description", "hint", "help"),
        required: f.required === true || f.required === "true",
        options,
        min: str(f.min),
        max: str(f.max),
        step: str(f.step),
        unit: sf(f, "unit"),
        initial: f.default ?? f.value,
      },
    ]
  })
}

function rangeBounds(field: InputField): { min: number; max: number; step: number } {
  const lo = num(field.min) ?? 0
  const hi = num(field.max) ?? 100
  const step = num(field.step)
  return { min: Math.min(lo, hi), max: Math.max(lo, hi), step: step && step > 0 ? step : 1 }
}

function initialFieldValue(field: InputField): FieldValue {
  const raw = field.initial
  if (field.type === "checkbox") return raw === true || raw === "true"
  if (isDateMode(field.type)) return normalizeDateValue(raw, field.type)
  if (field.type === "range") {
    const { min, max } = rangeBounds(field)
    return String(clamp(num(raw) ?? min, min, max))
  }
  const v = str(raw)
  if (field.type === "select") return field.options.some((o) => o.value === v) ? v : (field.options[0]?.value ?? "")
  if (field.type === "radio") return field.options.some((o) => o.value === v) ? v : ""
  return v
}

export function initialValues(fields: readonly InputField[]): Record<string, FieldValue> {
  const out: Record<string, FieldValue> = {}
  for (const f of fields) out[f.key] = initialFieldValue(f)
  return out
}

/** What the reply says for a field: dates in the reader's words, option labels, units. */
export function fieldReplyValue(field: InputField, value: FieldValue | undefined): FieldValue {
  if (field.type === "checkbox") return value === true
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) return ""
  if (field.type === "select" || field.type === "radio") return field.options.find((o) => o.value === v)?.label ?? v
  if (isDateMode(field.type)) return formatDateValue(v, field.type)
  if (field.type === "range" || field.type === "number") return withUnit(v, field.unit)
  return v
}

export function validateField(field: InputField, value: FieldValue | undefined): string | undefined {
  if (field.type === "checkbox") return field.required && value !== true ? "Tick this to continue." : undefined
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) {
    if (!field.required) return undefined
    return field.type === "select" || field.type === "radio" ? "Choose an option." : "This field is required."
  }
  if (isDateMode(field.type)) {
    const min = normalizeDateValue(field.min, field.type)
    const max = normalizeDateValue(field.max, field.type)
    if (min && v < min) return `Must be ${formatDateValue(min, field.type)} or later.`
    if (max && v > max) return `Must be ${formatDateValue(max, field.type)} or earlier.`
  }
  if (field.type === "number") {
    const n = num(v)
    if (n === undefined) return "Enter a number."
    const min = num(field.min)
    const max = num(field.max)
    if (min !== undefined && n < min) return `Must be at least ${withUnit(String(min), field.unit)}.`
    if (max !== undefined && n > max) return `Must be at most ${withUnit(String(max), field.unit)}.`
  }
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return "Enter an email address like name@example.com."
  return undefined
}

export function validateFields(fields: readonly InputField[], values: FieldValues): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of fields) {
    const err = validateField(f, values[f.key])
    if (err) out[f.key] = err
  }
  return out
}

export function replyEntries(fields: readonly InputField[], values: FieldValues): [string, FieldValue][] {
  return fields.map((f) => [f.label, fieldReplyValue(f, values[f.key])])
}

/** Moves focus to the first field showing an error, so screen readers announce it. */
export function focusFirstInvalid(root: HTMLElement | undefined): void {
  queueMicrotask(() => {
    const field = root?.querySelector<HTMLElement>('[data-invalid="true"]')
    field?.querySelector<HTMLElement>("input:not([disabled]), select, textarea")?.focus()
  })
}

function RangeInput(props: {
  readonly id: string
  readonly min: number
  readonly max: number
  readonly step: number
  readonly value: number
  readonly valueText: string
  readonly disabled?: boolean
  readonly invalid?: boolean
  readonly describedBy?: string
  readonly labelledBy?: string
  readonly onInput: (value: number) => void
  readonly onKeyDown?: (ev: KeyboardEvent) => void
}): JSX.Element {
  const pct = (): number => (props.max === props.min ? 0 : ((props.value - props.min) / (props.max - props.min)) * 100)
  return (
    <input
      type="range"
      class="ocui-range"
      id={props.id}
      min={props.min}
      max={props.max}
      step={props.step}
      value={props.value}
      disabled={props.disabled}
      aria-valuetext={props.valueText}
      aria-invalid={props.invalid ? "true" : undefined}
      aria-describedby={props.describedBy}
      aria-labelledby={props.labelledBy}
      style={{ "--ocui-fill": `${clamp(pct(), 0, 100)}%` }}
      onInput={(e) => props.onInput(Number(e.currentTarget.value))}
      onKeyDown={(e) => props.onKeyDown?.(e)}
    />
  )
}

function RequiredMark(props: { readonly when: boolean }): JSX.Element {
  return (
    <Show when={props.when}>
      <span class="ocui-input-req" aria-hidden="true">
        *
      </span>
    </Show>
  )
}

/** One form or wizard field: label, control, hint and inline error, all tied together for assistive tech. */
export function FieldControl(props: {
  readonly field: InputField
  readonly uid: string
  readonly value: FieldValue | undefined
  readonly error?: string
  readonly disabled: boolean
  readonly onChange: (value: FieldValue) => void
}): JSX.Element {
  const f = props.field
  const id = `${props.uid}-${f.key.replace(/[^\w-]/g, "_")}`
  const labelId = `${id}-label`
  const descId = `${id}-desc`
  const errId = `${id}-err`
  const text = (): string => (typeof props.value === "string" ? props.value : "")
  const invalid = (): "true" | undefined => (props.error ? "true" : undefined)
  const describedBy = (): string | undefined =>
    [f.description ? descId : "", props.error ? errId : ""].filter(Boolean).join(" ") || undefined
  const required = f.required ? "true" : undefined

  const control = (): JSX.Element => {
    if (f.type === "textarea") {
      return (
        <textarea
          class="ocui-form-input"
          id={id}
          name={f.name}
          placeholder={f.placeholder}
          value={text()}
          disabled={props.disabled}
          aria-required={required}
          aria-invalid={invalid()}
          aria-describedby={describedBy()}
          onInput={(e) => props.onChange(e.currentTarget.value)}
        />
      )
    }
    if (f.type === "select") {
      return (
        <select
          class="ocui-form-input"
          id={id}
          name={f.name}
          value={text()}
          disabled={props.disabled}
          aria-required={required}
          aria-invalid={invalid()}
          aria-describedby={describedBy()}
          onChange={(e) => props.onChange(e.currentTarget.value)}
        >
          <For each={f.options}>{(opt) => <option value={opt.value}>{opt.label}</option>}</For>
        </select>
      )
    }
    if (f.type === "range") {
      const b = rangeBounds(f)
      const n = (): number => num(text()) ?? b.min
      const shown = (): string => withUnit(n().toFixed(decimalsOf(b.step)), f.unit)
      return (
        <div class="ocui-input-range-row">
          <RangeInput
            id={id}
            min={b.min}
            max={b.max}
            step={b.step}
            value={n()}
            valueText={shown()}
            disabled={props.disabled}
            invalid={Boolean(props.error)}
            describedBy={describedBy()}
            onInput={(v) => props.onChange(String(v))}
          />
          <output class="ocui-range-out" for={id}>
            {shown()}
          </output>
        </div>
      )
    }
    if (isDateMode(f.type)) {
      const mode = f.type
      return (
        <input
          class="ocui-form-input ocui-input-date"
          type={mode === "datetime" ? "datetime-local" : mode}
          id={id}
          name={f.name}
          min={normalizeDateValue(f.min, mode) || undefined}
          max={normalizeDateValue(f.max, mode) || undefined}
          step={f.step || undefined}
          value={text()}
          disabled={props.disabled}
          aria-required={required}
          aria-invalid={invalid()}
          aria-describedby={describedBy()}
          onInput={(e) => props.onChange(e.currentTarget.value)}
          onChange={(e) => props.onChange(e.currentTarget.value)}
        />
      )
    }
    return (
      <input
        class="ocui-form-input"
        type={f.type}
        id={id}
        name={f.name}
        placeholder={f.placeholder}
        min={f.min || undefined}
        max={f.max || undefined}
        step={f.step || undefined}
        value={text()}
        disabled={props.disabled}
        aria-required={required}
        aria-invalid={invalid()}
        aria-describedby={describedBy()}
        onInput={(e) => props.onChange(e.currentTarget.value)}
      />
    )
  }

  return (
    <div class="ocui-form-field ocui-input-field" data-type={f.type} data-invalid={invalid()}>
      {f.type === "checkbox" ? (
        <label class="ocui-form-check">
          <input
            type="checkbox"
            id={id}
            name={f.name}
            checked={props.value === true}
            disabled={props.disabled}
            aria-required={required}
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
            onChange={(e) => props.onChange(e.currentTarget.checked)}
          />
          <span>
            {f.label}
            <RequiredMark when={f.required} />
          </span>
        </label>
      ) : f.type === "radio" ? (
        <>
          <span class="ocui-form-label" id={labelId}>
            {f.label}
            <RequiredMark when={f.required} />
          </span>
          <div
            class="ocui-input-radios"
            role="radiogroup"
            aria-labelledby={labelId}
            aria-required={required}
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
          >
            <For each={f.options}>
              {(opt) => (
                <label class="ocui-input-radio">
                  <input
                    type="radio"
                    name={id}
                    value={opt.value}
                    checked={text() === opt.value}
                    disabled={props.disabled}
                    onChange={() => props.onChange(opt.value)}
                  />
                  <span>{opt.label}</span>
                </label>
              )}
            </For>
          </div>
        </>
      ) : (
        <>
          <label class="ocui-form-label" id={labelId} for={id}>
            {f.label}
            <RequiredMark when={f.required} />
          </label>
          {control()}
        </>
      )}
      <Show when={f.description}>
        <div class="ocui-input-hint" id={descId}>
          {f.description}
        </div>
      </Show>
      <Show when={props.error}>
        <div class="ocui-input-error" id={errId}>
          <ErrorIcon />
          <span>{props.error}</span>
        </div>
      </Show>
    </div>
  )
}

// ── Slider ────────────────────────────────────────────────────────

interface SliderMark {
  readonly value: number
  readonly label: string
}

function parseMarks(raw: unknown, min: number, max: number): SliderMark[] {
  if (!Array.isArray(raw)) return []
  return raw
    .flatMap((m): SliderMark[] => {
      const r = rec(m)
      const value = typeof m === "number" ? m : num(r.value)
      if (value === undefined || value < min || value > max) return []
      return [{ value, label: typeof m === "number" ? String(m) : sfOr(r, "label", "text") || String(value) }]
    })
    .sort((a, b) => a.value - b.value)
}

export function SliderBlock(props: BlockProps): JSX.Element {
  const d = props.data
  const label = sfOr(d, "label", "title") || "Value"
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Set"
  const unit = sf(d, "unit")
  const lo = num(d.min) ?? 0
  const hi = num(d.max) ?? 100
  const min = Math.min(lo, hi)
  const max = Math.max(lo, hi)
  const rawStep = num(d.step)
  const step = rawStep && rawStep > 0 ? rawStep : 1
  const decimals = decimalsOf(step)
  const snap = (n: number): number => Number(clamp(min + Math.round((n - min) / step) * step, min, max).toFixed(decimals))
  const marks = parseMarks(d.marks, min, max)
  const id = nextInputUid("slider")

  const [value, setValue] = createSignal(snap(num(d.value) ?? num(d.default) ?? min))
  const [sentValue, setSentValue] = createSignal<number | undefined>(undefined)
  const shown = (n: number): string => withUnit(n.toFixed(decimals), unit)
  const valueText = (): string => {
    const mark = marks.find((m) => m.value === value())
    return mark && mark.label !== String(mark.value) ? `${shown(value())}, ${mark.label}` : shown(value())
  }
  const sent = (): boolean => sentValue() !== undefined && sentValue() === value()
  const pct = (n: number): number => (max === min ? 0 : ((n - min) / (max - min)) * 100)

  const send = (): void => {
    if (!cbId || sent()) return
    setSentValue(value())
    props.rc.onCallback(cbId, null, `${plainText(label)}: ${shown(value())}`)
  }

  return (
    <div class="ocui-slider" role="group" aria-labelledby={`${id}-label`}>
      <div class="ocui-slider-head">
        <label class="ocui-input-title" id={`${id}-label`} for={id}>
          <InlineMd text={label} rc={props.rc} />
        </label>
        <output class="ocui-slider-value" for={id}>
          {shown(value())}
        </output>
      </div>
      <div class="ocui-slider-track">
        <RangeInput
          id={id}
          min={min}
          max={max}
          step={step}
          value={value()}
          valueText={valueText()}
          onInput={(v) => setValue(snap(v))}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault()
              send()
            }
          }}
        />
        <Show when={marks.length > 0}>
          <div class="ocui-slider-marks" aria-hidden="true">
            <For each={marks}>
              {(m) => (
                <span
                  class="ocui-slider-mark"
                  style={{ "--ocui-at": String(pct(m.value) / 100) }}
                  data-edge={m.value === min ? "start" : m.value === max ? "end" : undefined}
                  data-active={value() >= m.value ? "true" : undefined}
                >
                  <span class="ocui-slider-tick" />
                  <span class="ocui-slider-mark-label">{m.label}</span>
                </span>
              )}
            </For>
          </div>
        </Show>
      </div>
      <div class="ocui-input-actions">
        <SendButton rc={props.rc} label={submitLabel} sent={sent()} disabled={!cbId} onClick={send} />
        <Show when={sentValue() !== undefined && !sent()}>
          <span class="ocui-input-note">Last sent: {shown(sentValue() ?? min)}</span>
        </Show>
        <NoCallback when={!cbId} />
      </div>
    </div>
  )
}

// ── Checklist ─────────────────────────────────────────────────────

export function ChecklistBlock(props: BlockProps): JSX.Element {
  const d = props.data
  const title = sfOr(d, "title", "label")
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Send"
  const items = (Array.isArray(d.items) ? d.items : []).flatMap((it) => {
    const r = rec(it)
    const label = typeof it === "string" ? it : sfOr(r, "label", "text", "name")
    return label ? [{ label, description: sf(r, "description"), checked: r.checked === true || r.selected === true }] : []
  })
  if (!items.length) return <></>
  const id = nextInputUid("checklist")

  const [checked, setChecked] = createSignal<readonly boolean[]>(items.map((i) => i.checked))
  const [sent, setSent] = createSignal(false)
  const count = (): number => checked().filter(Boolean).length
  const setAll = (on: boolean) => setChecked(items.map(() => on))
  const toggle = (index: number, on: boolean) => setChecked((prev) => prev.map((c, j) => (j === index ? on : c)))

  const send = (): void => {
    if (!cbId || sent()) return
    setSent(true)
    const picked = items.filter((_, i) => checked()[i]).map((i) => plainText(i.label))
    const rest = items.filter((_, i) => !checked()[i]).map((i) => plainText(i.label))
    const entries: [string, string][] = []
    if (picked.length) entries.push(["Selected", picked.join(", ")])
    if (rest.length) entries.push(["Not selected", rest.join(", ")])
    const reply: FormReply = { kind: "form", title: plainText(title) || "Checklist", entries }
    props.rc.onCallback(cbId, reply, title || "Checklist")
  }

  return (
    <div class="ocui-checklist" role="group" aria-labelledby={title ? `${id}-title` : undefined} aria-label={title ? undefined : "Checklist"}>
      <div class="ocui-checklist-head">
        <Show when={title}>
          <div class="ocui-input-title" id={`${id}-title`}>
            <InlineMd text={title} rc={props.rc} />
          </div>
        </Show>
        <div class="ocui-checklist-tools">
          <span class="ocui-input-note" aria-live="polite">
            {count()} of {items.length} selected
          </span>
          <Show when={!sent()}>
            <button type="button" class="ocui-link-btn" disabled={count() === items.length} onClick={() => setAll(true)}>
              Select all
            </button>
            <button type="button" class="ocui-link-btn" disabled={count() === 0} onClick={() => setAll(false)}>
              Select none
            </button>
          </Show>
        </div>
      </div>
      <ul class="ocui-checklist-items">
        <Index each={items}>
          {(item, i) => (
            <li class="ocui-checklist-item" data-checked={checked()[i] ? "true" : undefined}>
              <input
                type="checkbox"
                id={`${id}-${i}`}
                checked={checked()[i] === true}
                disabled={sent()}
                aria-describedby={item().description ? `${id}-${i}-desc` : undefined}
                onChange={(e) => toggle(i, e.currentTarget.checked)}
              />
              <div class="ocui-checklist-text">
                <label for={`${id}-${i}`}>
                  <InlineMd text={item().label} rc={props.rc} />
                </label>
                <Show when={item().description}>
                  <div class="ocui-input-hint" id={`${id}-${i}-desc`}>
                    <InlineMd text={item().description} rc={props.rc} />
                  </div>
                </Show>
              </div>
            </li>
          )}
        </Index>
      </ul>
      <div class="ocui-input-actions">
        <SendButton rc={props.rc} label={submitLabel} sent={sent()} disabled={!cbId} onClick={send} />
        <NoCallback when={!cbId} />
      </div>
    </div>
  )
}

// ── Rating ────────────────────────────────────────────────────────

function thumbFromValue(v: unknown): "up" | "down" | undefined {
  if (v === true || v === 1) return "up"
  if (v === false || v === 0 || v === -1) return "down"
  const s = str(v).toLowerCase()
  if (["up", "good", "yes", "like", "positive", "1"].includes(s)) return "up"
  if (["down", "bad", "no", "not good", "dislike", "negative", "0", "-1"].includes(s)) return "down"
  return undefined
}

export function RatingBlock(props: BlockProps): JSX.Element {
  const d = props.data
  const label = sfOr(d, "label", "title") || "Rating"
  const cbId = sf(d, "callback_id")
  const thumbs = sf(d, "style").toLowerCase() === "thumbs"
  const id = nextInputUid("rating")
  const spoken = plainText(label)

  if (thumbs) {
    const [choice, setChoice] = createSignal(thumbFromValue(d.value))
    const [sentChoice, setSentChoice] = createSignal<"up" | "down" | undefined>(undefined)
    const pick = (c: "up" | "down"): void => {
      setChoice(c)
      if (!cbId || sentChoice() === c) return
      setSentChoice(c)
      props.rc.onCallback(cbId, null, `${spoken}: ${c === "up" ? "Good" : "Not good"}`)
    }
    const thumb = (c: "up" | "down", text: string): JSX.Element => (
      <button
        type="button"
        class="ocui-rating-thumb"
        aria-pressed={choice() === c}
        data-dir={c}
        disabled={!cbId}
        onClick={() => pick(c)}
      >
        <ThumbIcon down={c === "down"} />
        <span>{text}</span>
      </button>
    )
    return (
      <div class="ocui-rating" data-style="thumbs" role="group" aria-labelledby={`${id}-label`}>
        <div class="ocui-input-title" id={`${id}-label`}>
          <InlineMd text={label} rc={props.rc} />
        </div>
        <div class="ocui-rating-row">
          {thumb("up", "Good")}
          {thumb("down", "Not good")}
          <Show when={sentChoice() !== undefined && sentChoice() === choice()}>
            <span class="ocui-sent-tag">Sent</span>
          </Show>
          <NoCallback when={!cbId} />
        </div>
      </div>
    )
  }

  const max = clamp(Math.round(num(d.max) ?? 5), 1, 10)
  const [value, setValue] = createSignal(clamp(Math.round(num(d.value) ?? 0), 0, max))
  const [hover, setHover] = createSignal(0)
  const [sentValue, setSentValue] = createSignal(0)
  const shown = (): number => hover() || value()
  const stars = Array.from({ length: max }, (_, i) => i + 1)
  let group: HTMLDivElement | undefined

  const commit = (n: number): void => {
    setValue(n)
    if (!cbId || sentValue() === n) return
    setSentValue(n)
    props.rc.onCallback(cbId, null, `${spoken}: ${n}/${max}`)
  }

  // Arrow keys, Home and End move the choice like any radio group; Enter or Space sends it.
  const onKeyDown = (ev: KeyboardEvent): void => {
    const cur = value() || 0
    const next =
      ev.key === "ArrowRight" || ev.key === "ArrowUp" ? Math.min(max, cur + 1)
      : ev.key === "ArrowLeft" || ev.key === "ArrowDown" ? Math.max(1, cur - 1)
      : ev.key === "Home" ? 1
      : ev.key === "End" ? max
      : undefined
    if (next === undefined) return
    ev.preventDefault()
    setValue(next)
    group?.querySelectorAll<HTMLButtonElement>("[role=radio]")[next - 1]?.focus()
  }

  return (
    <div class="ocui-rating" data-style="stars">
      <div class="ocui-input-title" id={`${id}-label`}>
        <InlineMd text={label} rc={props.rc} />
      </div>
      <div class="ocui-rating-row">
        <div
          ref={group}
          class="ocui-rating-stars"
          role="radiogroup"
          aria-labelledby={`${id}-label`}
          aria-describedby={`${id}-hint`}
          onKeyDown={onKeyDown}
          onMouseLeave={() => setHover(0)}
        >
          <For each={stars}>
            {(n) => (
              <button
                type="button"
                role="radio"
                class="ocui-rating-btn"
                aria-checked={value() === n}
                aria-label={`${n} of ${max}`}
                tabindex={n === (value() || 1) ? 0 : -1}
                data-on={shown() >= n ? "true" : undefined}
                data-preview={hover() > 0 ? "true" : undefined}
                disabled={!cbId}
                onMouseEnter={() => setHover(n)}
                onClick={() => commit(n)}
              >
                <StarIcon />
              </button>
            )}
          </For>
        </div>
        <span class="ocui-input-note" aria-hidden="true">
          {shown() ? `${shown()}/${max}` : `–/${max}`}
        </span>
        <Show when={sentValue() > 0 && sentValue() === value()}>
          <span class="ocui-sent-tag">Sent</span>
        </Show>
        <NoCallback when={!cbId} />
      </div>
      <span class="ocui-sr-only" id={`${id}-hint`}>
        Use the arrow keys to choose, then Enter to send.
      </span>
    </div>
  )
}

// ── Date & time ───────────────────────────────────────────────────

type DateWidgetMode = DateMode | "range"

function parseDateWidgetMode(raw: string): DateWidgetMode {
  const m = raw.trim().toLowerCase()
  if (m === "time") return "time"
  if (m === "datetime" || m === "datetime-local" || m === "date-time") return "datetime"
  if (m === "range" || m === "date-range" || m === "daterange") return "range"
  return "date"
}

export function DateTimeBlock(props: BlockProps): JSX.Element {
  const d = props.data
  const label = sfOr(d, "label", "title") || "Date"
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Set"
  const mode = parseDateWidgetMode(sf(d, "mode"))
  const range = mode === "range"
  const inputMode: DateMode = range ? "date" : mode
  const inputType = inputMode === "datetime" ? "datetime-local" : inputMode
  const min = normalizeDateValue(d.min, inputMode)
  const max = normalizeDateValue(d.max, inputMode)
  const id = nextInputUid("datetime")
  const noun = inputMode === "time" ? "time" : "date"
  let root: HTMLDivElement | undefined

  const [start, setStart] = createSignal(normalizeDateValue(d.value ?? d.start ?? d.default, inputMode))
  const [end, setEnd] = createSignal(normalizeDateValue(d.end_value ?? d.end, inputMode))
  const [attempted, setAttempted] = createSignal(false)
  const [sentText, setSentText] = createSignal<string | undefined>(undefined)

  const fmt = (v: string): string => formatDateValue(v, inputMode)
  const boundsError = (v: string): string | undefined =>
    min && v < min ? `Must be ${fmt(min)} or later.` : max && v > max ? `Must be ${fmt(max)} or earlier.` : undefined
  const startError = (): string | undefined =>
    !start() ? (attempted() ? (range ? "Choose a start date." : `Choose a ${noun}.`) : undefined) : boundsError(start())
  const endError = (): string | undefined => {
    if (!range) return undefined
    if (!end()) return attempted() ? "Choose an end date." : undefined
    if (start() && end() < start()) return "Must be on or after the start date."
    return boundsError(end())
  }
  const readable = (): string => (range ? `${fmt(start())} to ${fmt(end())}` : fmt(start()))
  const message = (): string => `${plainText(label)}: ${readable()}`
  const complete = (): boolean => Boolean(start()) && (!range || Boolean(end()))
  const sent = (): boolean => sentText() !== undefined && sentText() === message()

  const send = (): void => {
    if (!cbId) return
    setAttempted(true)
    if (startError() || endError()) {
      focusFirstInvalid(root)
      return
    }
    const m = message()
    if (sentText() === m) return
    setSentText(m)
    props.rc.onCallback(cbId, null, m)
  }

  const input = (o: {
    readonly id: string
    readonly value: () => string
    readonly set: (v: string) => void
    readonly error: () => string | undefined
    readonly min?: () => string
    readonly labelledBy?: string
  }): JSX.Element => (
    <input
      class="ocui-form-input ocui-input-date"
      type={inputType}
      id={o.id}
      value={o.value()}
      min={(o.min?.() || min) || undefined}
      max={max || undefined}
      aria-required="true"
      aria-invalid={o.error() ? "true" : undefined}
      aria-describedby={o.error() ? `${o.id}-err` : undefined}
      aria-labelledby={o.labelledBy}
      onInput={(e) => o.set(e.currentTarget.value)}
      onChange={(e) => o.set(e.currentTarget.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault()
          send()
        }
      }}
    />
  )

  const errorLine = (fieldId: string, error: () => string | undefined): JSX.Element => (
    <Show when={error()}>
      <div class="ocui-input-error" id={`${fieldId}-err`}>
        <ErrorIcon />
        <span>{error()}</span>
      </div>
    </Show>
  )

  return (
    <div ref={root} class="ocui-datetime" data-mode={mode} role="group" aria-labelledby={`${id}-label`}>
      {range ? (
        <>
          <div class="ocui-input-title" id={`${id}-label`}>
            <InlineMd text={label} rc={props.rc} />
          </div>
          <div class="ocui-datetime-range">
            <div class="ocui-form-field" data-invalid={startError() ? "true" : undefined}>
              <label class="ocui-form-label" for={`${id}-from`}>
                From
              </label>
              {input({ id: `${id}-from`, value: start, set: setStart, error: startError })}
              {errorLine(`${id}-from`, startError)}
            </div>
            <div class="ocui-form-field" data-invalid={endError() ? "true" : undefined}>
              <label class="ocui-form-label" for={`${id}-to`}>
                To
              </label>
              {input({ id: `${id}-to`, value: end, set: setEnd, error: endError, min: start })}
              {errorLine(`${id}-to`, endError)}
            </div>
          </div>
        </>
      ) : (
        <div class="ocui-form-field" data-invalid={startError() ? "true" : undefined}>
          <label class="ocui-input-title" id={`${id}-label`} for={id}>
            <InlineMd text={label} rc={props.rc} />
          </label>
          {input({ id, value: start, set: setStart, error: startError })}
          {errorLine(id, startError)}
        </div>
      )}
      <div class="ocui-input-actions">
        <SendButton rc={props.rc} label={submitLabel} sent={sent()} disabled={!cbId} onClick={send} />
        <Show when={complete() && !sent()}>
          <span class="ocui-input-note">{readable()}</span>
        </Show>
        <NoCallback when={!cbId} />
      </div>
    </div>
  )
}

// ── Wizard ────────────────────────────────────────────────────────

interface WizardStep {
  readonly title: string
  readonly description: string
  readonly fields: readonly InputField[]
}

export function WizardBlock(props: BlockProps): JSX.Element {
  const d = props.data
  const title = sfOr(d, "title", "label")
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Submit"
  const steps: readonly WizardStep[] = (Array.isArray(d.steps) ? d.steps : []).map((raw, i) => {
    const r = rec(raw)
    return {
      title: sfOr(r, "title", "label") || `Step ${i + 1}`,
      description: sf(r, "description"),
      fields: parseFields(r.fields, `${i}.`),
    }
  })
  if (!steps.length) return <></>
  const allFields = steps.flatMap((s) => s.fields)
  const reviewIndex = steps.length
  const uid = nextInputUid("wizard")
  let body: HTMLDivElement | undefined
  let heading: HTMLDivElement | undefined

  const [values, setValues] = createSignal<FieldValues>(initialValues(allFields))
  const [current, setCurrent] = createSignal(0)
  const [furthest, setFurthest] = createSignal(0)
  const [checked, setChecked] = createSignal<ReadonlySet<number>>(new Set())
  const [sent, setSent] = createSignal(false)

  const stepErrors = (i: number): Record<string, string> => validateFields(steps[i]?.fields ?? [], values())
  const shownErrors = createMemo(() => (checked().has(current()) ? stepErrors(current()) : {}))
  const markChecked = (i: number) => setChecked((prev) => new Set(prev).add(i))

  const goTo = (target: number): void => {
    if (sent()) return
    // Moving forward checks every step in between and stops at the first one with problems.
    for (let i = current(); i < target; i++) {
      if (Object.keys(stepErrors(i)).length) {
        markChecked(i)
        setCurrent(i)
        focusFirstInvalid(body)
        return
      }
    }
    setCurrent(target)
    setFurthest((f) => Math.max(f, target))
    queueMicrotask(() => heading?.focus())
  }

  const submit = (): void => {
    if (!cbId || sent()) return
    const bad = steps.findIndex((_, i) => Object.keys(stepErrors(i)).length > 0)
    if (bad >= 0) {
      markChecked(bad)
      setCurrent(bad)
      focusFirstInvalid(body)
      return
    }
    setSent(true)
    const reply: FormReply = { kind: "form", title: plainText(title) || undefined, entries: replyEntries(allFields, values()) }
    props.rc.onCallback(cbId, reply, title || submitLabel)
  }

  const onSubmit = (ev: Event): void => {
    ev.preventDefault()
    if (current() >= reviewIndex) submit()
    else goTo(current() + 1)
  }

  const stepTitle = (i: number): string => (i >= reviewIndex ? "Review" : (steps[i]?.title ?? ""))

  return (
    <form class="ocui-wizard" novalidate onSubmit={onSubmit} aria-labelledby={title ? `${uid}-title` : undefined}>
      <Show when={title}>
        <div class="ocui-section-title" id={`${uid}-title`}>
          <InlineMd text={title} rc={props.rc} />
        </div>
      </Show>
      <ol class="ocui-wizard-steps">
        <For each={[...steps.map((s) => s.title), "Review"]}>
          {(name, i) => {
            const state = (): "done" | "current" | "todo" =>
              i() === current() ? "current" : sent() || i() < current() || i() <= furthest() ? "done" : "todo"
            const reachable = (): boolean => !sent() && i() !== current() && i() <= furthest()
            const inner = (): JSX.Element => (
              <>
                <span class="ocui-wizard-num" aria-hidden="true">
                  <Show when={state() === "done" && i() !== current()} fallback={i() + 1}>
                    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                      <path d="m3.5 8.5 3 3 6-7" />
                    </svg>
                  </Show>
                </span>
                <span class="ocui-wizard-step-name">
                  <InlineMd text={name} rc={props.rc} />
                </span>
              </>
            )
            return (
              <li class="ocui-wizard-step" data-state={state()} aria-current={i() === current() ? "step" : undefined}>
                <Show when={reachable()} fallback={<span class="ocui-wizard-step-inner">{inner()}</span>}>
                  <button type="button" class="ocui-wizard-step-inner" onClick={() => goTo(i())}>
                    <span class="ocui-sr-only">Go to step {i() + 1}: </span>
                    {inner()}
                  </button>
                </Show>
              </li>
            )
          }}
        </For>
      </ol>
      <div class="ocui-wizard-body" ref={body}>
        <div class="ocui-wizard-step-head" tabindex="-1" ref={heading}>
          <span class="ocui-input-note">
            {current() >= reviewIndex ? "Check your answers" : `Step ${current() + 1} of ${steps.length}`}
          </span>
          <div class="ocui-input-title">
            <InlineMd text={stepTitle(current())} rc={props.rc} />
          </div>
        </div>
        <Index each={steps}>
          {(step, si) => (
            <Show when={current() === si}>
              <Show when={step().description}>
                <div class="ocui-input-hint">
                  <InlineMd text={step().description} rc={props.rc} />
                </div>
              </Show>
              <For each={step().fields}>
                {(field) => (
                  <FieldControl
                    field={field}
                    uid={uid}
                    value={values()[field.key]}
                    error={shownErrors()[field.key]}
                    disabled={sent()}
                    onChange={(v) => setValues((prev) => ({ ...prev, [field.key]: v }))}
                  />
                )}
              </For>
            </Show>
          )}
        </Index>
        <Show when={current() >= reviewIndex}>
          <div class="ocui-wizard-review">
            <Index each={steps}>
              {(step, si) => (
                <section class="ocui-wizard-review-step" aria-labelledby={`${uid}-rv-${si}`}>
                  <div class="ocui-wizard-review-head">
                    <span class="ocui-wizard-review-title" id={`${uid}-rv-${si}`}>
                      <InlineMd text={step().title} rc={props.rc} />
                    </span>
                    <Show when={!sent()}>
                      <button type="button" class="ocui-link-btn" onClick={() => goTo(si)} aria-describedby={`${uid}-rv-${si}`}>
                        Edit
                      </button>
                    </Show>
                  </div>
                  <Show when={step().fields.length > 0} fallback={<div class="ocui-input-hint">No questions in this step.</div>}>
                    <dl class="ocui-wizard-review-list">
                      <For each={step().fields}>
                        {(field) => {
                          const answer = (): FieldValue => fieldReplyValue(field, values()[field.key])
                          return (
                            <>
                              <dt>{field.label}</dt>
                              <dd data-empty={answer() === "" ? "true" : undefined}>
                                {answer() === true ? "Yes" : answer() === false ? "No" : answer() || "Not answered"}
                              </dd>
                            </>
                          )
                        }}
                      </For>
                    </dl>
                  </Show>
                </section>
              )}
            </Index>
          </div>
        </Show>
      </div>
      <div class="ocui-wizard-nav">
        <Show when={current() > 0 && !sent()}>
          <props.rc.ctx.ui.Button type="button" size="small" variant="neutral" onClick={() => goTo(current() - 1)}>
            Back
          </props.rc.ctx.ui.Button>
        </Show>
        <span class="ocui-wizard-spacer" />
        <NoCallback when={!cbId} />
        <Show
          when={current() >= reviewIndex}
          fallback={
            <props.rc.ctx.ui.Button type="submit" size="small" variant="contrast">
              Next
            </props.rc.ctx.ui.Button>
          }
        >
          <SendButton rc={props.rc} type="submit" label={submitLabel} sent={sent()} disabled={!cbId} />
        </Show>
      </div>
    </form>
  )
}
