// Ported from src/liveBind.ts for the native host (no Intl, ES2021).
/**
 * Maps a live API response onto a widget's data with a small JSON template language, so a model can
 * describe once how to read an API instead of copying its data into chat.
 *
 * Paths: "$" is the current value (the response, or the item inside "$each"), "$$" the whole response.
 *   "$.a.b", "$.items[0]", "$.items[-1]", "$.items[*].name" (one value per item), "$['odd key']".
 * Directives (objects whose first key starts with "$"):
 *   {"$each": path, "$map": template, "$filter"?: cond | cond[], "$sort"?: [path, "asc"|"desc"], "$limit"?: n}
 *   {"$count"|"$sum"|"$avg"|"$min"|"$max": path}
 *   {"$group": path, "$by": path, "$agg"?: "count"|"sum"|"avg", "$value"?: path, "$sort"?: "asc"|"desc", "$limit"?: n}
 *       → [{ "label": key, "value": number }]
 *   {"$keys"|"$values": path}, {"$entries": path} → [{ "key", "value" }]
 *   {"$text": "CPU {$.cpu}% on {$.host}"} string interpolation
 *   {"$fmt": path, "as": "number"|"percent"|"bytes"|"duration"|"date"|"datetime"|"time"|"relative", "digits"?: n}
 *   {"$first"|"$last": path}, {"$join": path, "sep"?: ", "}, {"$literal": value}
 *   {"$if": cond, "then": template, "else"?: template}
 * A cond is [path, op, value?] with op one of eq ne gt gte lt lte contains startsWith endsWith in exists
 * or {"$and": cond[]} / {"$or": cond[]} / {"$not": cond}.
 */

interface Scope {
  readonly root: unknown
  readonly current: unknown
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** Splits "$.a.b[0][*]['x y']" into steps. Returns undefined for anything that isn't a path. */
function parsePath(path: string): { readonly fromRoot: boolean; readonly steps: readonly (string | number | "*")[] } | undefined {
  let rest: string
  let fromRoot = false
  if (path.startsWith("$$")) {
    fromRoot = true
    rest = path.slice(2)
  } else if (path.startsWith("$")) {
    rest = path.slice(1)
  } else return undefined
  const steps: (string | number | "*")[] = []
  const re = /\.([A-Za-z_@][\w@-]*)|\.\*|\[(-?\d+)\]|\[\*\]|\[(['"])(.*?)\3\]/gy
  while (rest.length > 0) {
    re.lastIndex = 0
    const m = re.exec(rest)
    if (!m) return undefined
    if (m[0] === ".*" || m[0] === "[*]") steps.push("*")
    else if (m[1] !== undefined) steps.push(m[1])
    else if (m[2] !== undefined) steps.push(Number(m[2]))
    else if (m[4] !== undefined) steps.push(m[4])
    rest = rest.slice(m[0].length)
  }
  return { fromRoot, steps }
}

function step(value: unknown, key: string | number): unknown {
  if (typeof key === "number") {
    if (!Array.isArray(value)) return undefined
    return value[key < 0 ? value.length + key : key]
  }
  if (Array.isArray(value) && key === "length") return value.length
  return isRecord(value) && Object.prototype.hasOwnProperty.call(value, key) ? value[key] : undefined
}

/** Resolves a path. A "*" step maps the rest of the path over every item and returns an array. */
export function readPath(path: string, scope: Scope): unknown {
  const parsed = parsePath(path)
  if (!parsed) return undefined
  const walk = (value: unknown, steps: readonly (string | number | "*")[]): unknown => {
    let cur = value
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i]
      if (s === "*") {
        const items = Array.isArray(cur) ? cur : isRecord(cur) ? Object.values(cur) : []
        const tail = steps.slice(i + 1)
        return items.map((item) => walk(item, tail))
      }
      if (s === undefined) return undefined
      cur = step(cur, s)
      if (cur === undefined) return undefined
    }
    return cur
  }
  return walk(parsed.fromRoot ? scope.root : scope.current, parsed.steps)
}

const isPath = (v: unknown): v is string => typeof v === "string" && /^\$\$?(?:$|[.[])/.test(v)

function toNumber(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  if (typeof v === "boolean") return v ? 1 : 0
  return undefined
}

function compare(a: unknown, b: unknown): number {
  const na = toNumber(a)
  const nb = toNumber(b)
  if (na !== undefined && nb !== undefined) return na - nb
  return String(a ?? "").localeCompare(String(b ?? ""), undefined, { numeric: true, sensitivity: "base" })
}

function test(cond: unknown, scope: Scope): boolean {
  if (Array.isArray(cond) && cond.length > 0 && Array.isArray(cond[0])) return cond.every((c) => test(c, scope))
  if (isRecord(cond)) {
    if (Array.isArray(cond.$and)) return cond.$and.every((c) => test(c, scope))
    if (Array.isArray(cond.$or)) return cond.$or.some((c) => test(c, scope))
    if ("$not" in cond) return !test(cond.$not, scope)
    return false
  }
  if (!Array.isArray(cond)) return Boolean(evaluate(cond, scope))
  const [path, op, raw] = cond
  const left = isPath(path) ? readPath(path, scope) : path
  const right = isPath(raw) ? readPath(raw, scope) : raw
  switch (op) {
    case "eq":
      return left === right || (toNumber(left) !== undefined && toNumber(left) === toNumber(right)) || String(left) === String(right)
    case "ne":
      return !test([path, "eq", raw], scope)
    case "gt":
      return compare(left, right) > 0
    case "gte":
      return compare(left, right) >= 0
    case "lt":
      return compare(left, right) < 0
    case "lte":
      return compare(left, right) <= 0
    case "contains":
      return Array.isArray(left) ? left.some((x) => String(x) === String(right)) : String(left ?? "").toLowerCase().includes(String(right ?? "").toLowerCase())
    case "startsWith":
      return String(left ?? "").startsWith(String(right ?? ""))
    case "endsWith":
      return String(left ?? "").endsWith(String(right ?? ""))
    case "in":
      return Array.isArray(right) && right.some((x) => String(x) === String(left))
    case "exists":
      return left !== undefined && left !== null
    default:
      return false
  }
}

function asArray(v: unknown): unknown[] {
  if (Array.isArray(v)) return v
  if (isRecord(v)) return Object.values(v)
  return v === undefined || v === null ? [] : [v]
}

function numbers(v: unknown): number[] {
  return asArray(v).flatMap((x) => {
    const n = toNumber(x)
    return n === undefined ? [] : [n]
  })
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** A number with thousands separators and at most `digits` decimals; the host has no Intl. */
function groupDigits(n: number, digits: number): string {
  const raw = Math.abs(n).toFixed(digits)
  const fixed = raw.indexOf(".") >= 0 ? raw.replace(/\.?0+$/, "") : raw
  const [int, frac] = fixed.split(".")
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")
  return `${n < 0 ? "-" : ""}${grouped}${frac ? `.${frac}` : ""}`
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB", "PB"]

export function formatValue(value: unknown, as: string, digits?: number): string {
  const n = toNumber(value)
  const d = digits === undefined ? undefined : Math.min(20, Math.max(0, Math.floor(digits)))
  switch (as) {
    case "number":
      return n === undefined ? String(value ?? "") : groupDigits(n, d ?? 2)
    case "percent":
      return n === undefined ? String(value ?? "") : `${groupDigits(n, d ?? 1)}%`
    case "bytes": {
      if (n === undefined) return String(value ?? "")
      let v = Math.abs(n)
      let i = 0
      while (v >= 1000 && i < BYTE_UNITS.length - 1) {
        v /= 1000
        i++
      }
      return `${n < 0 ? "-" : ""}${groupDigits(v, d ?? (v < 10 ? 1 : 0))} ${BYTE_UNITS[i]}`
    }
    case "duration": {
      if (n === undefined) return String(value ?? "")
      const s = Math.round(Math.abs(n))
      const days = Math.floor(s / 86400)
      const h = Math.floor((s % 86400) / 3600)
      const m = Math.floor((s % 3600) / 60)
      const sec = s % 60
      return days ? `${days}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`
    }
    case "date":
    case "datetime":
    case "time":
    case "relative": {
      const t = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : Date.parse(String(value ?? ""))
      if (!Number.isFinite(t)) return String(value ?? "")
      const date = new Date(t)
      const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
      const dm = `${date.getDate()} ${MONTHS[date.getMonth()]}`
      if (as === "date") return `${dm} ${date.getFullYear()}`
      if (as === "time") return hm
      if (as === "datetime") return `${dm}, ${hm}`
      const diff = (t - Date.now()) / 1000
      const abs = Math.abs(diff)
      const [amount, unit] = abs < 60 ? [Math.round(abs), "s"] : abs < 3600 ? [Math.round(abs / 60), "min"] : abs < 86400 ? [Math.round(abs / 3600), "h"] : [Math.round(abs / 86400), "d"]
      if (abs < 5) return "now"
      return diff < 0 ? `${amount} ${unit} ago` : `in ${amount} ${unit}`
    }
    default:
      return String(value ?? "")
  }
}

function directive(obj: Record<string, unknown>, scope: Scope): unknown {
  const read = (v: unknown): unknown => (isPath(v) ? readPath(v, scope) : evaluate(v, scope))

  if ("$literal" in obj) return obj.$literal
  if ("$each" in obj) {
    let items = asArray(read(obj.$each))
    if (obj.$filter !== undefined) items = items.filter((item) => test(obj.$filter, { root: scope.root, current: item }))
    if (Array.isArray(obj.$sort)) {
      const [path, dir] = obj.$sort
      const sign = dir === "desc" ? -1 : 1
      items = [...items].sort((a, b) =>
        sign * compare(isPath(path) ? readPath(path, { root: scope.root, current: a }) : a, isPath(path) ? readPath(path, { root: scope.root, current: b }) : b),
      )
    }
    const limit = toNumber(obj.$limit)
    if (limit !== undefined) items = items.slice(0, Math.max(0, limit))
    return "$map" in obj ? items.map((item) => evaluate(obj.$map, { root: scope.root, current: item })) : items
  }
  if ("$count" in obj) return asArray(read(obj.$count)).length
  if ("$sum" in obj) return numbers(read(obj.$sum)).reduce((a, b) => a + b, 0)
  if ("$avg" in obj) {
    const ns = numbers(read(obj.$avg))
    return ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : 0
  }
  if ("$min" in obj) {
    const ns = numbers(read(obj.$min))
    return ns.length ? ns.reduce((min, value) => Math.min(min, value), Infinity) : undefined
  }
  if ("$max" in obj) {
    const ns = numbers(read(obj.$max))
    return ns.length ? ns.reduce((max, value) => Math.max(max, value), -Infinity) : undefined
  }
  if ("$group" in obj) {
    const items = asArray(read(obj.$group))
    const groups = new Map<string, number[]>()
    for (const item of items) {
      const itemScope = { root: scope.root, current: item }
      const key = String((isPath(obj.$by) ? readPath(obj.$by, itemScope) : obj.$by) ?? "(none)")
      const v = isPath(obj.$value) ? toNumber(readPath(obj.$value, itemScope)) : 1
      const list = groups.get(key) ?? []
      list.push(v ?? 0)
      groups.set(key, list)
    }
    const agg = obj.$agg === "sum" || obj.$agg === "avg" ? obj.$agg : isPath(obj.$value) ? "sum" : "count"
    let out = [...groups.entries()].map(([label, vals]) => ({
      label,
      value: agg === "count" ? vals.length : agg === "sum" ? vals.reduce((a, b) => a + b, 0) : vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length),
    }))
    if (obj.$sort === "asc" || obj.$sort === "desc") {
      const sign = obj.$sort === "desc" ? -1 : 1
      out = out.sort((a, b) => sign * (a.value - b.value))
    }
    const limit = toNumber(obj.$limit)
    return limit !== undefined ? out.slice(0, Math.max(0, limit)) : out
  }
  if ("$keys" in obj) {
    const v = read(obj.$keys)
    return isRecord(v) ? Object.keys(v) : Array.isArray(v) ? v.map((_, i) => i) : []
  }
  if ("$values" in obj) return asArray(read(obj.$values))
  if ("$entries" in obj) {
    const v = read(obj.$entries)
    return isRecord(v) ? Object.entries(v).map(([key, value]) => ({ key, value })) : []
  }
  if ("$first" in obj) return asArray(read(obj.$first))[0]
  if ("$last" in obj) {
    const list = asArray(read(obj.$last))
    return list.length ? list[list.length - 1] : undefined
  }
  if ("$join" in obj) return asArray(read(obj.$join)).map((x) => (typeof x === "object" ? JSON.stringify(x) : String(x ?? ""))).join(typeof obj.sep === "string" ? obj.sep : ", ")
  if ("$text" in obj && typeof obj.$text === "string") {
    return obj.$text.replace(/\{(\$\$?[^}]*)\}/g, (_, path: string) => {
      const v = readPath(path, scope)
      return v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)
    })
  }
  if ("$fmt" in obj) return formatValue(read(obj.$fmt), typeof obj.as === "string" ? obj.as : "number", toNumber(obj.digits))
  if ("$if" in obj) return test(obj.$if, scope) ? evaluate(obj.then, scope) : evaluate(obj.else, scope)
  return undefined
}

/** Evaluates a template against a scope; literals pass through unchanged. */
export function evaluate(template: unknown, scope: Scope): unknown {
  if (isPath(template)) return readPath(template, scope)
  if (Array.isArray(template)) return template.map((t) => evaluate(t, scope))
  if (isRecord(template)) {
    const first = Object.keys(template)[0]
    if (first?.startsWith("$")) return directive(template, scope)
    return Object.fromEntries(Object.entries(template).map(([key, value]) => [key, evaluate(value, scope)]))
  }
  return template
}

/** The widget data for a response: static data (minus source/bind), with the bound fields on top. */
export function bindWidgetData(
  data: Record<string, unknown>,
  bind: unknown,
  response: unknown,
): Record<string, unknown> {
  const { source: _source, bind: _bind, ...rest } = data
  const bound = bind === undefined ? (isRecord(response) ? response : { value: response }) : evaluate(bind, { root: response, current: response })
  if (!isRecord(bound)) return rest
  const { source: _remoteSource, bind: _remoteBinding, callback_id: _remoteCallback, ...fields } = bound
  return { ...rest, ...fields }
}
