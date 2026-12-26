// Minimal ambient Desktop host types so ../gui/store.ts compiles cleanly in TUI without Desktop globals.
interface ServerEvent {
  readonly type?: string
  readonly data?: unknown
  readonly properties?: unknown
}

interface ServerService {
  EncodeUri(value: string): string
  RequestAsync<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ readonly ok: boolean; readonly status: number; readonly json?: T; readonly text?: string }>
}

declare const task: {
  spawn(fn: () => void | Promise<void>): unknown
  wait(seconds: number): Promise<void>
}
