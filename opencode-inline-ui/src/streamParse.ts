/** One top-level widget of a `ui` block that is still streaming. */
export interface StreamItem {
  /** The widget's `type`, once its string has fully arrived. */
  readonly type: string | undefined
  /** The widget's complete JSON source, once its closing brace has arrived. */
  readonly source: string | undefined
}

export interface StreamShape {
  readonly title: string | undefined
  readonly items: readonly StreamItem[]
  /** The root object or array has closed, so nothing more belongs to it. */
  readonly closed: boolean
}

type Role = "root" | "blocks" | "item" | "other"

interface Frame {
  readonly kind: "obj" | "arr"
  readonly role: Role
  readonly item: number
  key: string | undefined
  expectKey: boolean
}

interface MutableItem {
  readonly start: number
  type: string | undefined
  source: string | undefined
}

function decodeString(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === "string" ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Reads the partial source of a streaming `ui` block (all three payload forms: `{title, blocks}`,
 * `[...]` and a single `{type, data}`) and reports which widgets are coming and which are complete.
 * Returns undefined when the text is not JSON.
 */
export function scanPartialPayload(source: string): StreamShape | undefined {
  const start = source.search(/\S/)
  if (start < 0) return { title: undefined, items: [], closed: false }
  const first = source[start]
  if (first !== "{" && first !== "[") return undefined

  const stack: Frame[] = []
  const items: MutableItem[] = []
  let title: string | undefined
  let rootType: string | undefined
  let rootClosed = false
  let inString = false
  let escaped = false
  let stringStart = 0

  const onString = (value: string): void => {
    const top = stack.at(-1)
    if (!top || top.kind !== "obj") return
    if (top.expectKey) {
      top.key = value
      return
    }
    if (top.role === "item" && top.key === "type") {
      const item = items[top.item]
      if (item && item.type === undefined) item.type = value.trim().toLowerCase()
    } else if (top.role === "root" && top.key === "title") {
      title = value
    } else if (top.role === "root" && top.key === "type") {
      rootType = value.trim().toLowerCase()
    }
  }

  for (let i = start; i < source.length; i++) {
    const ch = source[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === "\\") escaped = true
      else if (ch === '"') {
        inString = false
        const value = decodeString(source.slice(stringStart, i + 1))
        if (value !== undefined) onString(value)
      }
      continue
    }
    switch (ch) {
      case '"':
        inString = true
        stringStart = i
        break
      case "{":
      case "[": {
        const parent = stack.at(-1)
        if (parent?.kind === "obj") parent.expectKey = false
        let role: Role = "other"
        let item = -1
        if (!parent) role = "root"
        else if (ch === "{" && (parent.role === "blocks" || (parent.role === "root" && parent.kind === "arr"))) {
          role = "item"
          item = items.push({ start: i, type: undefined, source: undefined }) - 1
        } else if (ch === "[" && parent.role === "root" && parent.kind === "obj" && parent.key === "blocks") {
          role = "blocks"
        }
        stack.push({ kind: ch === "{" ? "obj" : "arr", role, item, key: undefined, expectKey: ch === "{" })
        break
      }
      case "}":
      case "]": {
        const frame = stack.pop()
        if (frame?.role === "item") {
          const item = items[frame.item]
          if (item) item.source = source.slice(item.start, i + 1)
        }
        if (stack.length === 0) rootClosed = true
        break
      }
      case ":": {
        const top = stack.at(-1)
        if (top?.kind === "obj") top.expectKey = false
        break
      }
      case ",": {
        const top = stack.at(-1)
        if (top?.kind === "obj") {
          top.expectKey = true
          top.key = undefined
        }
        break
      }
      default:
        break
    }
    if (rootClosed) break
  }

  // A single `{type, data}` widget (or flat `{type, blocks}`): the whole root is the one item.
  if (rootType !== undefined) {
    return {
      title: undefined,
      items: [{ type: rootType, source: rootClosed ? source.slice(start).trim() : undefined }],
      closed: rootClosed,
    }
  }
  return { title, items: items.map(({ type, source: src }) => ({ type, source: src })), closed: rootClosed }
}
