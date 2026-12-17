import { createSignal } from "solid-js"

// Set by the Web bundle's mobile layout; Desktop never turns it on.
const [mobileLayout, setMobileLayoutSignal] = createSignal(false)
const [sheetCallId, setSheetCallId] = createSignal<string | undefined>()

/** True on phone-sized touch screens, where tool details open in a bottom sheet instead of in place. */
export const isMobileLayout = mobileLayout

export function setMobileLayout(on: boolean): void {
  setMobileLayoutSignal(on)
  if (!on) setSheetCallId(undefined)
}

/** The tool call shown in the bottom sheet, if one is open. */
export const toolSheetCallId = sheetCallId

export function openToolSheet(callId: string): void {
  setSheetCallId(callId)
}

export function closeToolSheet(): void {
  setSheetCallId(undefined)
}
