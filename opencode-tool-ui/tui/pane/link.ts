// What OpenCode and the details pane tell each other: lines of JSON over a socket. OpenCode sends the step to
// show and its colours; the pane asks for another step, or to open or copy something. Either side ending ends
// the pane.

import type { Socket } from "node:net"
import type { Plugin } from "@opencode/plugin/tui"
import { RGBA, SyntaxStyle, type StyleDefinition } from "@opentui/core"
import type { ToolRecord } from "../../gui/classify.ts"
import type { TuiPalette } from "../../../opencode-inline-ui/tui/theme.ts"

type Mode = Plugin.Context["themeMode"]
type Ints = readonly [number, number, number, number]
type Style = Omit<StyleDefinition, "fg" | "bg"> & { readonly fg?: Ints; readonly bg?: Ints }
interface PackedLook {
  readonly themeMode: Mode
  readonly palette: Readonly<Record<string, Ints | readonly Ints[]>>
  readonly styles: Readonly<Record<string, Style>>
}
export type ToPane = ({ readonly k: "look" } & PackedLook) | { readonly k: "step"; readonly rec: ToolRecord }
export type FromPane =
  | { readonly k: "move"; readonly by: number }
  | { readonly k: "open"; readonly target: string }
  | { readonly k: "copy"; readonly text: string; readonly label: string }
  /** It closes while it has the keyboard. */
  | { readonly k: "leave" }

export const send = (to: Socket, message: ToPane | FromPane): boolean => to.write(`${JSON.stringify(message)}\n`)

/** Only what comes from the other side of `send`, so its shape is known. */
export function receive<Message extends ToPane | FromPane>(from: Socket, take: (message: Message) => void): void {
  let rest = ""
  from.setEncoding("utf8")
  from.on("data", (data) => {
    const lines = (rest + String(data)).split("\n")
    rest = lines.pop() ?? ""
    for (const line of lines) take(JSON.parse(line) as Message)
  })
}

const pack = (color: RGBA): Ints => color.toInts()
const unpack = ([r, g, b, a]: Ints): RGBA => RGBA.fromInts(r, g, b, a)

export function packLook(palette: TuiPalette, style: SyntaxStyle | undefined, themeMode: Mode): PackedLook {
  return {
    themeMode,
    palette: Object.fromEntries(Object.entries(palette).map(([name, color]: [string, RGBA | readonly RGBA[]]) => [name, color instanceof RGBA ? pack(color) : color.map(pack)])),
    styles: Object.fromEntries([...(style?.getAllStyles() ?? [])].map(([name, { fg, bg, ...more }]) => [name, { ...more, ...(fg && { fg: pack(fg) }), ...(bg && { bg: pack(bg) }) }])),
  }
}

export function unpackLook({ palette, styles, themeMode }: PackedLook, owner: Parameters<typeof SyntaxStyle.fromStyles>[1]): { readonly palette: TuiPalette; readonly syntaxStyle: SyntaxStyle; readonly themeMode: Mode } {
  const isOne = (value: Ints | readonly Ints[]): value is Ints => typeof value[0] === "number"
  const colors = Object.fromEntries(Object.entries(palette).map(([name, value]) => [name, isOne(value) ? unpack(value) : value.map(unpack)]))
  const defined = Object.fromEntries(Object.entries(styles).map(([name, { fg, bg, ...more }]) => [name, { ...more, ...(fg && { fg: unpack(fg) }), ...(bg && { bg: unpack(bg) }) }]))
  return { themeMode, palette: colors as unknown as TuiPalette, syntaxStyle: SyntaxStyle.fromStyles(defined, owner) }
}
