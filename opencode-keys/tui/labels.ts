// OpenCode reads most shortcuts it shows from the keybinds, but a few are fixed text that stays the same
// whatever cli.json says, such as "esc interrupt" below the message box. This puts the real ones there.

import { TextNodeRenderable, TextRenderable } from "@opentui/core"

/** Texts with a fixed key in them: the whole text, the key, and the command it is for. */
const FIXED: readonly { readonly text: RegExp; readonly key: string; readonly id: string }[] = [
  { text: /^esc (again to )?interrupt$/, key: "esc", id: "session.interrupt" },
  { text: /with \/find or <leader>f$/, key: "<leader>f", id: "session.find" },
]

interface Label {
  readonly node: TextNodeRenderable
  /** What is before and after the key. */
  readonly around: readonly [string, string]
  readonly id: string
  written: string
}
const known = new WeakMap<TextRenderable, Label>()

/** The piece of a text that has the key. */
function pieceWith(node: TextNodeRenderable, key: string): readonly [TextNodeRenderable, string] | undefined {
  for (const child of node.children) {
    if (typeof child !== "string") {
      const found = pieceWith(child, key)
      if (found) return found
    } else if (child.includes(key)) return [node, child]
  }
  return undefined
}

/** Shows the key the command has now; true if that changed the text. */
export function relabel(text: TextRenderable, shortcut: (id: string) => string | undefined): boolean {
  let label = known.get(text)
  // OpenCode may have written another text there since
  if (label && !label.node.children.includes(label.written)) label = undefined
  if (!label) {
    const fixed = FIXED.find((entry) => entry.text.test(text.plainText))
    const piece = fixed && pieceWith(text.textNode, fixed.key)
    if (!fixed || !piece) return false
    const [node, written] = piece
    const at = written.indexOf(fixed.key)
    label = { node, around: [written.slice(0, at), written.slice(at + fixed.key.length)], id: fixed.id, written }
    known.set(text, label)
  }
  const key = shortcut(label.id)
  const fresh = key === undefined ? label.written : label.around.join(key)
  if (fresh === label.written) return false
  const old = label.written
  label.node.children = label.node.children.map((child) => (child === old ? fresh : child))
  label.written = fresh
  return true
}
