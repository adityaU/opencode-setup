// Interactive widgets. Each interaction becomes a chat reply through `env.host.send`, worded by
// `callbackMessage` exactly as the old Electron renderer worded it.

import ui from "@opencode/ui"
import { arr, clamp, num, rec, sf, sfOr, str, type Rec } from "./parse"
import { callbackMessage, type FormReply } from "./reply"
import {
  type ButtonTone, type Child, type Env, LABEL, WEAK, WEAKER, actionButton, card, copyButton, getS, handler, iconName,
  adopt, answered, noCallback, plain, replyOnce, rich, sentBadge, setAnswered, setS, title, titled, WRAP,
} from "./kit"

// ── Fields (forms and wizards) ─────────────────────────────────────

type FieldValue = string | boolean

interface FieldOption {
  readonly value: string
  readonly label: string
}

interface InputField {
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

const TYPE_ALIASES: Record<string, string> = {
  "datetime-local": "datetime", "date-time": "datetime", slider: "range", radios: "radio", "radio-group": "radio",
  dropdown: "select", multiline: "textarea", bool: "checkbox", boolean: "checkbox", string: "text",
}

const TEXT_TYPES = new Set(["text", "textarea", "number", "email", "password", "url", "tel", "search", "date", "time", "datetime"])

const DATE_HINT: Record<string, string> = { date: "YYYY-MM-DD", time: "HH:MM", datetime: "YYYY-MM-DD HH:MM" }

function humanizeName(name: string): string {
  const words = name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim()
  return words ? words[0].toUpperCase() + words.slice(1) : name
}

function parseOptions(raw: unknown): FieldOption[] {
  const out: FieldOption[] = []
  for (const o of arr(raw)) {
    if (typeof o === "string" || typeof o === "number") {
      out.push({ value: String(o), label: String(o) })
      continue
    }
    const r = rec(o)
    const value = str(r.value) || str(r.label)
    if (value) out.push({ value, label: sfOr(r, "label", "text") || value })
  }
  return out
}

function parseFields(raw: unknown, keyPrefix = ""): InputField[] {
  const seen = new Set<string>()
  const out: InputField[] = []
  arr(raw).forEach((item, i) => {
    const f = rec(item)
    const name = typeof item === "string" ? item : sfOr(f, "name", "id", "key")
    if (!name) return
    const rawType = sf(f, "type").trim().toLowerCase() || "text"
    let type = TYPE_ALIASES[rawType] || rawType
    const options = parseOptions(f.options)
    if ((type === "select" || type === "radio") && !options.length) type = "text"
    if (!TEXT_TYPES.has(type) && type !== "select" && type !== "radio" && type !== "checkbox" && type !== "range") type = "text"
    let key = `${keyPrefix}${name}`
    if (seen.has(key)) key = `${key}#${i}`
    seen.add(key)
    out.push({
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
      initial: f.default !== undefined ? f.default : f.value,
    })
  })
  return out
}

function rangeBounds(field: InputField): { min: number; max: number; step: number } {
  const lo = num(field.min) ?? 0
  const hi = num(field.max) ?? 100
  const step = num(field.step)
  return { min: Math.min(lo, hi), max: Math.max(lo, hi), step: step && step > 0 ? step : 1 }
}

function initialValue(field: InputField): FieldValue {
  const raw = field.initial
  if (field.type === "checkbox") return raw === true || raw === "true"
  if (field.type === "range") {
    const { min, max } = rangeBounds(field)
    return String(clamp(num(raw) ?? min, min, max))
  }
  const v = str(raw)
  if (field.type === "select") return field.options.some((o) => o.value === v) ? v : (field.options[0] ? field.options[0].value : "")
  if (field.type === "radio") return field.options.some((o) => o.value === v) ? v : ""
  return v
}

function withUnit(v: string, unit: string): string {
  return unit ? `${v} ${unit}` : v
}

function replyValue(field: InputField, value: FieldValue | undefined): FieldValue {
  if (field.type === "checkbox") return value === true
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) return ""
  if (field.type === "select" || field.type === "radio") {
    const opt = field.options.find((o) => o.value === v)
    return opt ? opt.label : v
  }
  if (field.type === "range" || field.type === "number") return withUnit(v, field.unit)
  return v
}

const DATE_RE: Record<string, RegExp> = {
  date: /^\d{4}-\d{2}-\d{2}$/,
  time: /^\d{1,2}:\d{2}(:\d{2})?$/,
  datetime: /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}(:\d{2})?$/,
}

function validate(field: InputField, value: FieldValue | undefined): string | undefined {
  if (field.type === "checkbox") return field.required && value !== true ? "Tick this to continue." : undefined
  const v = typeof value === "string" ? value.trim() : ""
  if (!v) {
    if (!field.required) return undefined
    return field.type === "select" || field.type === "radio" ? "Choose an option." : "This field is required."
  }
  if (DATE_RE[field.type] && !DATE_RE[field.type].test(v)) return `Use the format ${DATE_HINT[field.type]}.`
  if (DATE_RE[field.type]) {
    if (field.min && v < field.min) return `Must be ${field.min} or later.`
    if (field.max && v > field.max) return `Must be ${field.max} or earlier.`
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

/** Field values live in block state, except text, which lives in host editors. */
interface FieldStore {
  editor(f: InputField): Editor | null
  get(f: InputField): FieldValue
  set(f: InputField, value: FieldValue): void
  errors(fields: readonly InputField[]): Record<string, string>
  entries(fields: readonly InputField[]): [string, FieldValue][]
}

function fieldStore(env: Env, path: string, fields: readonly InputField[]): FieldStore {
  const values = (): Record<string, FieldValue> =>
    getS<Record<string, FieldValue>>(env, path, "values", () => {
      const out: Record<string, FieldValue> = {}
      for (const f of fields) out[f.key] = initialValue(f)
      return out
    })
  const editor = (f: InputField): Editor | null => env.host.editor(`${env.key}|${path}|${f.key}`, str(initialValue(f)))
  const get = (f: InputField): FieldValue => {
    if (TEXT_TYPES.has(f.type)) {
      const ed = editor(f)
      if (ed) return ed.Text()
    }
    return values()[f.key]
  }
  return {
    editor,
    get,
    set(f, value) {
      values()[f.key] = value
      env.host.bump(env.st)
    },
    errors(list) {
      const out: Record<string, string> = {}
      for (const f of list) {
        const err = validate(f, get(f))
        if (err) out[f.key] = err
      }
      return out
    },
    entries(list) {
      return list.map((f): [string, FieldValue] => [f.label, replyValue(f, get(f))])
    },
  }
}

function fieldControl(env: Env, store: FieldStore, f: InputField, error: string | undefined, disabled: boolean, onEnter: () => void): UiNode {
  const head = f.type === "checkbox"
    ? null
    : ui.row({ w: "full", gap: 4 }, [
      ui.text(plain(f.label), LABEL, { wrap: true, size: 12.5 }),
      f.required ? ui.text("*", { size: 12.5, color: "status-danger" }, WRAP) : null,
    ])
  let control: Child
  if (TEXT_TYPES.has(f.type)) {
    const ed = store.editor(f)
    control = ed
      ? ui.field({
        key: `field:${f.key}`,
        editor: ed,
        w: "full",
        placeholder: f.placeholder || DATE_HINT[f.type] || (f.unit ? f.unit : undefined),
        multiline: f.type === "textarea",
        secure: f.type === "password",
        invalid: Boolean(error),
        readOnly: disabled,
        onSubmit: f.type === "textarea" ? undefined : handler(env, onEnter),
      })
      : ui.text("Text input is unavailable in this window.", WEAK, WRAP)
  } else if (f.type === "select") {
    control = ui.select({
      value: str(store.get(f)),
      options: f.options.map((o) => ({ value: o.value, label: o.label })),
      disabled,
      w: "full",
      onChange: handler(env, (ev) => store.set(f, ev.value || "")),
    })
  } else if (f.type === "radio") {
    const cur = str(store.get(f))
    control = ui.col({ w: "full", gap: 2 }, f.options.map((o) =>
      ui.radio({ text: o.label, checked: cur === o.value, disabled, onChange: handler(env, () => store.set(f, o.value)) })))
  } else if (f.type === "checkbox") {
    control = ui.checkbox({
      text: plain(f.label) + (f.required ? " *" : ""),
      description: f.description || undefined,
      checked: store.get(f) === true,
      disabled,
      onChange: handler(env, (ev) => store.set(f, ev.checked === true)),
    })
  } else {
    const { min, max, step } = rangeBounds(f)
    control = ui.row({ w: "full", gap: 10, align: "center" }, [
      ui.slider({
        value: num(store.get(f)) ?? min,
        min,
        max,
        step,
        disabled,
        grow: 1,
        onChange: handler(env, (ev) => {
          if (typeof ev.numberValue === "number") store.set(f, String(ev.numberValue))
        }),
      }),
      ui.text(withUnit(str(store.get(f)), f.unit), { size: 12, color: "text-base", tabular: true, minW: 48, textAlign: "end" }, WRAP),
    ])
  }
  return ui.col({ w: "full", gap: 5 }, [
    head,
    control,
    f.type !== "checkbox" && f.description ? ui.text(plain(f.description), WEAKER, WRAP) : null,
    error ? ui.text(error, { size: 11.5, color: "status-danger" }, WRAP) : null,
  ])
}

function submitRow(env: Env, labelText: string, sent: boolean, cbId: string, onPress: () => void, extra: Child[] = []): UiNode {
  return ui.row({ w: "full", gap: 8, align: "center" }, [
    ...extra,
    actionButton({
      text: sent ? "Sent" : labelText,
      icon: sent ? "check" : undefined,
      tone: sent ? "success" : "primary",
      disabled: sent || !cbId,
      onPress: handler(env, onPress),
    }),
    !cbId ? noCallback() : null,
  ])
}

// ── Widgets ────────────────────────────────────────────────────────

export function buttonBlock(env: Env, d: Rec, path: string): UiNode {
  const label = sf(d, "label") || sf(d, "text") || "Action"
  const cbId = sf(d, "callback_id")
  const v = sf(d, "variant").toLowerCase()
  const tone: ButtonTone = v === "primary" || v === "submit" || v === "contrast" ? "primary" : v === "danger" || v === "destructive" ? "danger" : v === "success" ? "success" : v === "ghost" || v === "ghost-muted" ? "ghost" : "neutral"
  // Buttons side by side are one question: the first tap answers it. The rest go quiet, so an old
  // reply doesn't keep looking open. Tapping the answer again reopens the choice.
  const group = path.slice(0, Math.max(0, path.lastIndexOf(".")))
  const answer = answered(env, `choice:${group}`)
  const mine = answer === path
  if (mine) {
    return ui.row({
      gap: 6, align: "center", justify: "center", px: 12, py: 5, minH: 28, radius: 6,
      fill: "surface-2", hover: "surface-hover", press: "surface-press", cursor: "pointer", role: "button",
      label: `Sent: ${plain(label)}. Choose again`, help: "Choose again", focusable: true,
      onPress: handler(env, () => setAnswered(env, `choice:${group}`, undefined)),
    }, [
      ui.icon("check", { size: 13, color: "status-success" }),
      ui.text(plain(label), { size: 12.5, weight: "medium", color: "text-strong" }, WRAP),
    ])
  }
  if (answer !== undefined) {
    return ui.row({ gap: 6, align: "center", px: 8, py: 5, minH: 28, label: `Not chosen: ${plain(label)}` }, [
      ui.text(plain(label), { size: 12.5, color: "text-weaker" }, WRAP),
    ])
  }
  return ui.row({ gap: 8, align: "center" }, [
    actionButton({
      text: plain(label),
      icon: iconName(d.icon),
      tone,
      disabled: !cbId,
      onPress: handler(env, () => {
        if (!cbId || answered(env, `choice:${group}`) !== undefined) return
        replyOnce(env, `choice:${group}`, path, label, d.payload !== undefined ? d.payload : d.value !== undefined ? d.value : null)
      }),
    }),
    !cbId ? noCallback() : null,
  ])
}

/** A form that was sent before a reload or from another device: what was sent, since its fields are gone. */
function sentCard(heading: string, text: string): UiNode {
  return titled(heading || "Your reply", [sentBadge()], [ui.text(text, { size: 13, color: "text-base", selectable: true }, WRAP)])
}

export function formBlock(env: Env, d: Rec, path: string): UiNode {
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Submit"
  const heading = sf(d, "title")
  const fields = parseFields(d.fields)
  const store = fieldStore(env, path, fields)
  const sent = getS(env, path, "sent", () => false)
  const before = sent ? undefined : answered(env, path)
  if (before !== undefined) return sentCard(heading, before)
  const attempted = getS(env, path, "attempted", () => false)
  const errors = attempted && !sent ? store.errors(fields) : {}
  const submit = (): void => {
    if (!cbId || getS(env, path, "sent", () => false)) return
    if (Object.keys(store.errors(fields)).length) {
      setS(env, path, "attempted", true)
      return
    }
    setS(env, path, "sent", true)
    const reply: FormReply = { kind: "form", title: heading || undefined, entries: store.entries(fields) }
    replyOnce(env, path, callbackMessage("", { ...reply, title: undefined }), heading || submitLabel, reply)
  }
  return card([
    title(heading),
    rich(sf(d, "description"), 12.5, "text-weak"),
    ...fields.map((f) => fieldControl(env, store, f, errors[f.key], sent, submit)),
    submitRow(env, submitLabel, sent, cbId, submit),
  ], { gap: 12 })
}

export function toggleBlock(env: Env, d: Rec, path: string): UiNode {
  const label = sf(d, "label") || "Toggle"
  const desc = sf(d, "description")
  const cbId = sf(d, "callback_id")
  adopt(env, path, (value) => { env.st.ui[`${path}:checked`] = value === "on" })
  const checked = getS(env, path, "checked", () => Boolean(d.checked !== undefined ? d.checked : d.value))
  return card([
    ui.row({ w: "full", gap: 12, align: "center" }, [
      ui.col({ grow: 1, shrink: true, minW: 0, gap: 2 }, [
        ui.text(plain(label), LABEL, WRAP),
        desc ? rich(desc, 12, "text-weak") : null,
      ]),
      ui.switch({
        checked,
        label: plain(label),
        onChange: handler(env, (ev) => {
          const next = ev.checked === true
          setS(env, path, "checked", next)
          if (!cbId) return
          setAnswered(env, path, next ? "on" : "off")
          env.host.send(`${label}: ${next ? "ON" : "OFF"}`, { checked: next })
        }),
      }),
    ]),
  ], { py: 10 })
}

const TAG_DOT: Record<string, Color> = {
  success: "status-success", warning: "status-warning", error: "status-danger", danger: "status-danger",
  info: "status-info", primary: "accent", accent: "accent",
}

export function tagGroupBlock(env: Env, d: Rec, path: string): UiNode | null {
  const cbId = sf(d, "callback_id")
  const tags = arr(d.tags).map((t) => {
    if (typeof t === "string") return { label: t, variant: "", selected: false }
    const r = rec(t)
    return { label: sfOr(r, "label", "text"), variant: sf(r, "variant").toLowerCase(), selected: r.selected === true }
  }).filter((t) => t.label)
  if (!tags.length) return null
  // The selected tags by position: labels may hold any character
  adopt(env, path, (value) => {
    const on = new Set(value.split(","))
    env.st.ui[`${path}:selected`] = tags.filter((_, i) => on.has(String(i))).map((t) => t.label)
  })
  const selected = getS<string[]>(env, path, "selected", () => tags.filter((t) => t.selected).map((t) => t.label))
  const chips = tags.map((t) => {
    const on = cbId ? selected.indexOf(t.label) >= 0 : t.selected
    const dot = TAG_DOT[t.variant]
    return ui.row({
      key: `tag-${t.label}`,
      px: 10,
      py: 4,
      gap: 6,
      align: "center",
      radius: 99,
      fill: on ? "accent-subtle" : "surface-2",
      border: on ? "accent" : "border-weak",
      hover: cbId ? "surface-hover" : undefined,
      cursor: cbId ? "pointer" : undefined,
      role: cbId ? "button" : undefined,
      label: t.label,
      onPress: cbId ? handler(env, () => {
        const cur = getS<string[]>(env, path, "selected", () => [])
        const next = cur.indexOf(t.label) >= 0 ? cur.filter((x) => x !== t.label) : cur.concat([t.label])
        setS(env, path, "selected", next)
        setAnswered(env, path, tags.flatMap((x, i) => (next.indexOf(x.label) >= 0 ? [String(i)] : [])).join(","))
        env.host.send(t.label, { tag: t.label, selected: next.indexOf(t.label) >= 0, all_selected: next })
      }) : undefined,
    }, [
      dot ? ui.box({ w: 6, h: 6, radius: 3, fill: dot }) : null,
      on && cbId ? ui.icon("check", { size: 12, color: "text-strong" }) : null,
      ui.text(plain(t.label), { size: 12, color: on ? "text-strong" : "text-base", weight: on ? "medium" : "regular" }, WRAP),
    ])
  })
  return ui.row({ w: "full", gap: 6, wrap: true }, chips)
}

export function sliderBlock(env: Env, d: Rec, path: string): UiNode {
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
  const decimals = (String(step).split(".")[1] || "").length
  const snap = (n: number): number => Number(clamp(min + Math.round((n - min) / step) * step, min, max).toFixed(decimals))
  adopt(env, path, (raw) => {
    const n = num(raw)
    if (n !== undefined) env.st.ui[`${path}:value`] = env.st.ui[`${path}:sent`] = snap(n)
  })
  const value = getS(env, path, "value", () => snap(num(d.value) ?? num(d.default) ?? min))
  const sentValue = getS<number | null>(env, path, "sent", () => null)
  const shown = (n: number): string => withUnit(n.toFixed(decimals), unit)
  const marks = arr(d.marks).map((m) => {
    if (typeof m === "number") return { value: m, label: String(m) }
    const r = rec(m)
    const v = num(r.value)
    return v === undefined ? undefined : { value: v, label: sfOr(r, "label", "text") || String(v) }
  }).filter((m): m is { value: number; label: string } => m !== undefined && m.value >= min && m.value <= max)
    .sort((a, b) => a.value - b.value)
  const sent = sentValue !== null && sentValue === value
  return card([
    ui.row({ w: "full", gap: 8, align: "center" }, [
      ui.text(plain(label), LABEL, WRAP),
      ui.spacer(),
      ui.text(shown(value), { size: 13, weight: "semibold", color: "text-strong", tabular: true }, WRAP),
    ]),
    ui.slider({
      value,
      min,
      max,
      step,
      w: "full",
      onChange: handler(env, (ev) => {
        if (typeof ev.numberValue === "number") setS(env, path, "value", snap(ev.numberValue))
      }),
    }),
    marks.length
      ? ui.row({ w: "full", gap: 4 }, marks.map((m, i) => [i > 0 ? ui.spacer() : null, ui.text(m.label, WEAKER, WRAP)]).reduce((a, b) => a.concat(b), [] as Child[]))
      : ui.row({ w: "full" }, [ui.text(shown(min), WEAKER, WRAP), ui.spacer(), ui.text(shown(max), WEAKER, WRAP)]),
    submitRow(env, submitLabel, sent, cbId, () => {
      const cur = getS(env, path, "value", () => min)
      if (!cbId || getS<number | null>(env, path, "sent", () => null) === cur) return
      setS(env, path, "sent", cur)
      setAnswered(env, path, String(cur))
      env.host.send(`${plain(label)}: ${shown(cur)}`, null)
    }),
  ])
}

export function checklistBlock(env: Env, d: Rec, path: string): UiNode | null {
  const heading = sfOr(d, "title", "label")
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Send"
  const items = arr(d.items).map((it) => {
    const r = rec(it)
    const label = typeof it === "string" ? it : sfOr(r, "label", "text", "name")
    return { label, description: sf(r, "description"), checked: r.checked === true || r.selected === true }
  }).filter((i) => i.label)
  if (!items.length) return null
  const checked = getS<boolean[]>(env, path, "checked", () => items.map((i) => i.checked))
  const sent = getS(env, path, "sent", () => false)
  const before = sent ? undefined : answered(env, path)
  if (before !== undefined) return sentCard(heading || "Checklist", before)
  const count = checked.filter(Boolean).length
  const setAll = (on: boolean): void => setS(env, path, "checked", items.map(() => on))
  return card([
    ui.row({ w: "full", gap: 8, align: "center" }, [
      title(heading || "Checklist"),
      ui.text(`${count}/${items.length}`, { size: 12, color: "text-weak", tabular: true }, WRAP),
      ui.spacer(),
      actionButton({ text: "All", small: true, tone: "ghost", disabled: sent, onPress: handler(env, () => setAll(true)) }),
      actionButton({ text: "None", small: true, tone: "ghost", disabled: sent, onPress: handler(env, () => setAll(false)) }),
    ]),
    ui.col({ w: "full", gap: 6 }, items.map((it, i) => ui.checkbox({
      key: `ck-${i}`,
      text: plain(it.label),
      description: it.description ? plain(it.description) : undefined,
      checked: checked[i] === true,
      disabled: sent,
      onChange: handler(env, (ev) => {
        const next = getS<boolean[]>(env, path, "checked", () => []).slice()
        next[i] = ev.checked === true
        setS(env, path, "checked", next)
      }),
    }))),
    submitRow(env, submitLabel, sent, cbId, () => {
      if (!cbId || getS(env, path, "sent", () => false)) return
      const cur = getS<boolean[]>(env, path, "checked", () => [])
      setS(env, path, "sent", true)
      const picked = items.filter((_, i) => cur[i]).map((i) => plain(i.label))
      const rest = items.filter((_, i) => !cur[i]).map((i) => plain(i.label))
      const entries: [string, string][] = []
      if (picked.length) entries.push(["Selected", picked.join(", ")])
      if (rest.length) entries.push(["Not selected", rest.join(", ")])
      const reply: FormReply = { kind: "form", title: plain(heading) || "Checklist", entries }
      replyOnce(env, path, callbackMessage("", { ...reply, title: undefined }), heading || "Checklist", reply)
    }),
  ])
}

export function ratingBlock(env: Env, d: Rec, path: string): UiNode {
  const label = sfOr(d, "label", "title") || "Rating"
  const cbId = sf(d, "callback_id")
  const spoken = plain(label)
  if (sf(d, "style").toLowerCase() === "thumbs") {
    const raw = str(d.value).toLowerCase()
    adopt(env, path, (value) => { env.st.ui[`${path}:choice`] = env.st.ui[`${path}:sent`] = value })
    const choice = getS<string>(env, path, "choice", () => (raw === "up" || raw === "1" || raw === "true" ? "up" : raw === "down" || raw === "0" || raw === "-1" || raw === "false" ? "down" : ""))
    const sentChoice = getS<string>(env, path, "sent", () => "")
    const pick = (c: "up" | "down"): void => {
      setS(env, path, "choice", c)
      if (!cbId || getS<string>(env, path, "sent", () => "") === c) return
      setS(env, path, "sent", c)
      setAnswered(env, path, c)
      env.host.send(`${spoken}: ${c === "up" ? "Good" : "Not good"}`, null)
    }
    return card([
      ui.text(spoken, LABEL, WRAP),
      ui.row({ gap: 8, align: "center" }, [
        actionButton({ text: "👍  Good", tone: choice === "up" ? "success" : "neutral", disabled: !cbId, onPress: handler(env, () => pick("up")) }),
        actionButton({ text: "👎  Not good", tone: choice === "down" ? "danger" : "neutral", disabled: !cbId, onPress: handler(env, () => pick("down")) }),
        sentChoice && sentChoice === choice ? sentBadge() : null,
        !cbId ? noCallback() : null,
      ]),
    ])
  }
  const max = clamp(Math.round(num(d.max) ?? 5), 1, 10)
  adopt(env, path, (raw) => { env.st.ui[`${path}:value`] = env.st.ui[`${path}:sent`] = clamp(num(raw) ?? 0, 0, max) })
  const value = getS(env, path, "value", () => clamp(Math.round(num(d.value) ?? 0), 0, max))
  const sentValue = getS(env, path, "sent", () => 0)
  const stars = Array.from({ length: max }, (_, i) => i + 1).map((n) => ui.box({
    key: `star-${n}`,
    w: 26,
    h: 26,
    center: true,
    radius: 6,
    hover: cbId ? "surface-hover" : undefined,
    cursor: cbId ? "pointer" : undefined,
    role: "radio",
    label: `${n} of ${max}`,
    onPress: cbId ? handler(env, () => {
      setS(env, path, "value", n)
      if (getS(env, path, "sent", () => 0) === n) return
      setS(env, path, "sent", n)
      setAnswered(env, path, String(n))
      env.host.send(`${spoken}: ${n}/${max}`, null)
    }) : undefined,
  }, [ui.text(n <= value ? "★" : "☆", { size: 19, color: n <= value ? "status-warning" : "text-weaker" }, WRAP)]))
  return card([
    ui.text(spoken, LABEL, WRAP),
    ui.row({ gap: 2, align: "center" }, [
      ...stars,
      ui.text(value ? `${value}/${max}` : "", { size: 12, color: "text-weak", ml: 8, tabular: true }, WRAP),
      sentValue && sentValue === value ? ui.box({ ml: 6 }, [sentBadge()]) : null,
      !cbId ? noCallback() : null,
    ]),
  ])
}

export function datetimeBlock(env: Env, d: Rec, path: string): UiNode {
  const label = sfOr(d, "label", "title") || "Date"
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Set"
  const rawMode = sf(d, "mode").toLowerCase()
  const range = rawMode === "range"
  const mode = rawMode === "time" ? "time" : rawMode === "datetime" || rawMode === "datetime-local" ? "datetime" : "date"
  const mk = (name: string, initial: unknown, fieldLabel: string): InputField => ({
    key: name, name, label: fieldLabel, type: mode, placeholder: DATE_HINT[mode], description: "", required: true,
    options: [], min: str(d.min), max: str(d.max), step: "", unit: "", initial: str(initial).replace("T", " ").slice(0, mode === "date" ? 10 : 16),
  })
  const fields = range
    ? [mk("start", d.value !== undefined ? d.value : d.start, "Start"), mk("end", d.end_value !== undefined ? d.end_value : d.end, "End")]
    : [mk("value", d.value !== undefined ? d.value : d.default, plain(label))]
  const store = fieldStore(env, path, fields)
  const attempted = getS(env, path, "attempted", () => false)
  const sentText = getS<string>(env, path, "sent", () => "")
  const before = answered(env, path)
  if (before !== undefined && before !== sentText) return sentCard(plain(label), before.startsWith(`${plain(label)}: `) ? before.slice(plain(label).length + 2) : before)
  const errors = attempted ? store.errors(fields) : {}
  if (range && attempted && !errors.end) {
    const a = str(store.get(fields[0])).trim()
    const b = str(store.get(fields[1])).trim()
    if (a && b && b < a) errors.end = "Must be on or after the start date."
  }
  const message = (): string => range
    ? `${plain(label)}: ${str(store.get(fields[0])).trim()} to ${str(store.get(fields[1])).trim()}`
    : `${plain(label)}: ${str(store.get(fields[0])).trim()}`
  const send = (): void => {
    if (!cbId) return
    const errs = store.errors(fields)
    if (range) {
      const a = str(store.get(fields[0])).trim()
      const b = str(store.get(fields[1])).trim()
      if (a && b && b < a) errs.end = "Must be on or after the start date."
    }
    if (Object.keys(errs).length) {
      setS(env, path, "attempted", true)
      return
    }
    const m = message()
    if (getS<string>(env, path, "sent", () => "") === m) return
    // Sent from here already: changing it is a new reply, not a second answer to the first
    const again = getS<string>(env, path, "sent", () => "") !== ""
    setS(env, path, "sent", m)
    if (again) {
      setAnswered(env, path, m)
      env.host.send(m, null)
    } else replyOnce(env, path, m, m, null)
  }
  return card([
    range ? ui.text(plain(label), LABEL, WRAP) : null,
    ui.row({ w: "full", gap: 10, wrap: true }, fields.map((f) =>
      ui.col({ grow: 1, minW: 160 }, [fieldControl(env, store, f, errors[f.key], false, send)]))),
    submitRow(env, submitLabel, Boolean(sentText) && sentText === message(), cbId, send),
  ])
}

export function wizardBlock(env: Env, d: Rec, path: string): UiNode | null {
  const heading = sfOr(d, "title", "label")
  const cbId = sf(d, "callback_id")
  const submitLabel = sf(d, "submit_label") || "Submit"
  const steps = arr(d.steps).map((raw, i) => {
    const r = rec(raw)
    return { title: sfOr(r, "title", "label") || `Step ${i + 1}`, description: sf(r, "description"), fields: parseFields(r.fields, `${i}.`) }
  })
  if (!steps.length) return null
  const all = steps.reduce((a, s) => a.concat(s.fields), [] as InputField[])
  const store = fieldStore(env, path, all)
  const review = steps.length
  const current = clamp(getS(env, path, "step", () => 0), 0, review)
  const checked = getS<number[]>(env, path, "checked", () => [])
  const sent = getS(env, path, "sent", () => false)
  const before = sent ? undefined : answered(env, path)
  if (before !== undefined) return sentCard(heading, before)
  const stepErrors = (i: number): Record<string, string> => store.errors(steps[i] ? steps[i].fields : [])
  const errors = checked.indexOf(current) >= 0 && current < review ? stepErrors(current) : {}
  const goTo = (target: number): void => {
    if (getS(env, path, "sent", () => false)) return
    for (let i = current; i < target; i++) {
      if (Object.keys(stepErrors(i)).length) {
        env.st.ui[`${path}:checked`] = checked.concat([i])
        setS(env, path, "step", i)
        return
      }
    }
    setS(env, path, "step", target)
  }
  const submit = (): void => {
    if (!cbId || getS(env, path, "sent", () => false)) return
    const bad = steps.findIndex((_, i) => Object.keys(stepErrors(i)).length > 0)
    if (bad >= 0) {
      env.st.ui[`${path}:checked`] = checked.concat([bad])
      setS(env, path, "step", bad)
      return
    }
    setS(env, path, "sent", true)
    const reply: FormReply = { kind: "form", title: plain(heading) || undefined, entries: store.entries(all) }
    replyOnce(env, path, callbackMessage("", { ...reply, title: undefined }), heading || submitLabel, reply)
  }
  const names = steps.map((s) => s.title).concat(["Review"])
  const rail = ui.row({ w: "full", gap: 6, align: "center", wrap: true }, names.map((n, i) => ui.row({ gap: 6, align: "center" }, [
    i > 0 ? ui.box({ w: 14, h: 1, fill: "border-base" }) : null,
    ui.box({ w: 18, h: 18, radius: 9, center: true, fill: i < current ? "accent" : i === current ? "accent-subtle" : "surface-2", border: i === current ? "accent" : undefined }, [
      i < current ? ui.icon("check", { size: 11, color: "icon-on-accent" }) : ui.text(String(i + 1), { size: 10.5, weight: "semibold", color: i === current ? "text-strong" : "text-weak" }, WRAP),
    ]),
    ui.text(plain(n), { size: 12, color: i === current ? "text-strong" : "text-weak", weight: i === current ? "medium" : "regular" }, WRAP),
  ])))
  let body: Child[]
  if (current >= review) {
    body = [ui.col({ w: "full", gap: 4 }, store.entries(all).map(([k, v]) => ui.row({ w: "full", gap: 10 }, [
      ui.text(plain(k), { size: 12.5, color: "text-weak", w: "40%" }, WRAP),
      ui.text(v === true ? "Yes" : v === false ? "No" : v || "(empty)", { size: 12.5, color: "text-base", grow: 1, shrink: true }, WRAP),
    ])))]
  } else {
    const step = steps[current]
    body = [
      step.description ? rich(step.description, 12.5, "text-weak") : null,
      ...step.fields.map((f) => fieldControl(env, store, f, errors[f.key], sent, () => goTo(current + 1))),
    ]
  }
  return card([
    title(heading),
    rail,
    ui.divider(),
    ...body,
    ui.row({ w: "full", gap: 8, align: "center" }, [
      actionButton({ text: "Back", tone: "ghost", icon: "arrow-left", disabled: current === 0 || sent, onPress: handler(env, () => setS(env, path, "step", Math.max(0, current - 1))) }),
      ui.spacer(),
      current < review
        ? actionButton({ text: current === review - 1 ? "Review" : "Next", tone: "neutral", disabled: sent, onPress: handler(env, () => goTo(current + 1)) })
        : actionButton({ text: sent ? "Sent" : submitLabel, icon: sent ? "check" : undefined, tone: sent ? "success" : "primary", disabled: sent || !cbId, onPress: handler(env, submit) }),
      !cbId ? noCallback() : null,
    ]),
  ], { gap: 12 })
}

export function commandBlock(env: Env, d: Rec, path: string): UiNode {
  const command = sfOr(d, "command", "code", "content").replace(/\s+$/, "")
  const label = sfOr(d, "label", "title")
  const cbId = sf(d, "callback_id")
  const runLabel = sf(d, "run_label") || "Run"
  const multi = command.indexOf("\n") >= 0
  const sent = answered(env, path) !== undefined
  return titled(label, [copyButton(env, command, "Copy command")], [
    rich(sf(d, "description"), 12.5, "text-weak"),
    ui.box({ w: "full", radius: 8, fill: "bg-base", border: "border-weak", px: 10, py: 8 }, [
      ui.code({ content: command, language: sf(d, "language") || "bash", wrap: true, maxLines: 16, w: "full" }),
    ]),
    cbId ? ui.row({ w: "full", gap: 8, align: "center" }, [
      actionButton({
        text: sent ? "Sent" : runLabel,
        icon: sent ? "check" : "terminal",
        tone: sent ? "success" : "primary",
        disabled: sent,
        onPress: handler(env, () => {
          if (answered(env, path) !== undefined) return
          replyOnce(env, path, runLabel, multi ? `Run this:\n${command}` : `Run: ${command}`, null)
        }),
      }),
      ui.text("Sends the command to the assistant", WEAKER, WRAP),
    ]) : null,
  ])
}
