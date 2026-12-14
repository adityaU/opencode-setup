// Turns a widget interaction into the message the user sends, written the way a person would
// type it rather than as a JSON payload.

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

export function callbackMessage(label: string, payload: unknown): string {
  if (payload === null || payload === undefined) return label
  if (typeof payload !== "object" || Array.isArray(payload)) return `${label}: ${describeValue(payload)}`

  const fields = payload as Record<string, unknown>
  // Tag groups report the full selection.
  if (Array.isArray(fields.all_selected)) {
    return fields.all_selected.length ? `Selected: ${describeValue(fields.all_selected)}` : "Cleared the selection"
  }
  // Toggles already carry their state in the label ("Label: ON").
  if (Object.keys(fields).length === 1 && typeof fields.checked === "boolean") return label

  const lines = Object.entries(fields).map(([key, value]) => `- ${humanize(key)}: ${describeValue(value)}`)
  return lines.length ? `${label}\n${lines.join("\n")}` : label
}
