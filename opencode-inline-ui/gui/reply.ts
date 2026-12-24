// Turns a widget interaction into the message the user sends, written the way a person would
// type it rather than as a JSON payload. Ported from src/callbackText.ts.

function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
  return words ? words[0].toUpperCase() + words.slice(1) : key
}

function describeValue(value: unknown): string {
  if (value === true) return "Yes"
  if (value === false) return "No"
  if (value === null || value === undefined || value === "") return "(empty)"
  if (Array.isArray(value)) return value.length ? value.map(describeValue).join(", ") : "(none)"
  if (typeof value === "object") return JSON.stringify(value)
  return String(value)
}

/** A submitted form: each field under the label the form showed, in the form's order. */
export interface FormReply {
  readonly kind: "form"
  readonly title?: string
  readonly entries: readonly (readonly [string, string | boolean])[]
}

function isFormReply(payload: unknown): payload is FormReply {
  if (typeof payload !== "object" || payload === null) return false
  const value = payload as Partial<FormReply>
  return value.kind === "form" && Array.isArray(value.entries) && value.entries.every((entry) =>
    Array.isArray(entry) && typeof entry[0] === "string" &&
    (typeof entry[1] === "string" || typeof entry[1] === "boolean"),
  )
}

export function callbackMessage(label: string, payload: unknown): string {
  if (payload === null || payload === undefined) return label
  // One "Label: value" line per field. No "- " bullets: the composer turns those into a list.
  if (isFormReply(payload)) {
    const lines = payload.entries.map(([name, value]) => `${name}: ${describeValue(value)}`)
    return payload.title ? [payload.title, ...lines].join("\n") : lines.join("\n")
  }
  if (typeof payload !== "object" || Array.isArray(payload)) return `${label}: ${describeValue(payload)}`

  const fields = payload as Record<string, unknown>
  // Tag groups report the full selection.
  if (Array.isArray(fields.all_selected)) {
    return fields.all_selected.length ? `Selected: ${describeValue(fields.all_selected)}` : "Cleared the selection"
  }
  // Toggles already carry their state in the label ("Label: ON").
  if (Object.keys(fields).length === 1 && typeof fields.checked === "boolean") return label

  const lines = Object.keys(fields).map((key) => `${humanize(key)}: ${describeValue(fields[key])}`)
  return lines.length ? `${label}\n${lines.join("\n")}` : label
}
