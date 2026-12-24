import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
} from "@ai-sdk/provider"
import { parseJsonObject, stripPrefixes } from "./normalize.js"

const ACP_PROVIDER_ID = "antigravity-acp"
const MAX_OUTPUT_CHARS = 32_768
const MAX_REASONING_CHARS = 24_576
const MAX_INPUT_STR_CHARS = 24_576
const FENCE_LANG = "tool-cards"

const WRAPPED_MODELS = new WeakSet<object>()

const SHELL_NAMES = new Set([
  "shell",
  "bash",
  "run_command",
  "acp_run_command",
  "execute_command",
  "exec_command",
  "bash_code_execution",
  "terminal",
  "acp_shell",
  "acp_bash",
  "acp_execute_command",
  "acp_exec_command",
  "acp_terminal",
])

function isShellName(name: string): boolean {
  return SHELL_NAMES.has(stripPrefixes(name))
}

/**
 * Serializes a single NDJSON event line safely inside a fenced markdown block.
 * Escaping triple backticks as `\u0060\u0060\u0060` keeps 100% valid JSON while
 * making it impossible for any tool output to break out of the outer fence.
 */
function encodeCardLine(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj).replace(/```/g, "\\u0060\\u0060\\u0060")}\n`
}

function truncateStr(s: string, max: number): string {
  if (s.length <= max) return s
  return `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]`
}

function compactValue(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined) return val
  if (typeof val === "string") return truncateStr(val, MAX_INPUT_STR_CHARS)
  if (typeof val === "number" || typeof val === "boolean") return val
  if (depth >= 5) return "[nested]"
  if (Array.isArray(val)) {
    return val.slice(0, 80).map((item) => compactValue(item, depth + 1))
  }
  if (typeof val === "object") {
    const out: Record<string, unknown> = {}
    const entries = Object.entries(val as Record<string, unknown>).slice(0, 60)
    for (const [k, v] of entries) {
      out[k] = compactValue(v, depth + 1)
    }
    return out
  }
  return String(val)
}

function unwrapJsonString(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === "string") return parsed
    } catch {
      // Plain text
    }
  }
  return raw
}

function extractResultInfo(
  toolName: string,
  rawResult: unknown,
  rawIsError: boolean,
): { readonly out: string; readonly isError: boolean; readonly exitCode?: number; readonly toolCalls?: readonly unknown[] } {
  let isError = rawIsError
  let exitCode: number | undefined
  let toolCalls: readonly unknown[] | undefined
  let out = ""

  const fromObj = (obj: Record<string, unknown>) => {
    const metadata = obj.metadata as Record<string, unknown> | undefined
    const calls = obj.toolCalls ?? metadata?.toolCalls
    if (Array.isArray(calls)) toolCalls = calls
    const ec = obj.exit_code ?? obj.exitCode ?? obj.exit
    if (typeof ec === "number" && Number.isFinite(ec)) exitCode = ec
    if (typeof obj.output === "string") {
      out = obj.output
    } else if (typeof obj.stdout === "string" || typeof obj.stderr === "string") {
      out = [obj.stdout, obj.stderr].filter((x): x is string => typeof x === "string" && x.length > 0).join("\n")
    } else if (typeof obj.content === "string") {
      out = obj.content
    } else if (typeof obj.text === "string") {
      out = obj.text
    } else if ((obj.type === "text" || obj.type === "error" || obj.type === "json") && "value" in obj) {
      const nested = extractResultInfo(toolName, obj.value, isError || obj.type === "error")
      out = nested.out
      isError = nested.isError
      if (exitCode === undefined) exitCode = nested.exitCode
      toolCalls ??= nested.toolCalls
    } else {
      out = JSON.stringify(obj)
    }
  }

  if (rawResult === null || rawResult === undefined) {
    out = ""
  } else if (typeof rawResult === "string") {
    const unwrapped = unwrapJsonString(rawResult)
    const trimmed = unwrapped.trim()
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          fromObj(parsed as Record<string, unknown>)
        } else {
          out = unwrapped
        }
      } catch {
        out = unwrapped
      }
    } else {
      out = unwrapped
    }
  } else if (Array.isArray(rawResult)) {
    const texts: string[] = []
    for (const item of rawResult) {
      if (typeof item === "string") texts.push(item)
      else if (item && typeof item === "object") {
        const o = item as Record<string, unknown>
        if (typeof o.text === "string") texts.push(o.text)
        else if (o.content && typeof (o.content as Record<string, unknown>).text === "string") {
          texts.push(String((o.content as Record<string, unknown>).text))
        }
      }
    }
    out = texts.length > 0 ? texts.join("\n") : JSON.stringify(rawResult)
  } else if (typeof rawResult === "object") {
    fromObj(rawResult as Record<string, unknown>)
  } else {
    out = String(rawResult)
  }

  if (isShellName(toolName)) {
    const boiler = /^(?:Duration:\s*[^\n]+\n)?Command exited with code (\d+)\./i.exec(out)
    if (boiler && exitCode === undefined) {
      exitCode = Number.parseInt(boiler[1], 10)
    }
    if (exitCode !== undefined && exitCode !== 0) {
      isError = true
    }
  }

  return {
    out: truncateStr(out, MAX_OUTPUT_CHARS),
    isError,
    exitCode,
    toolCalls,
  }
}

interface PendingToolInput {
  readonly id: string
  readonly toolName: string
  readonly startMeta?: unknown
  readonly deltas: string[]
  ended: boolean
  endMeta?: unknown
}

interface ActiveTool {
  readonly id: string
  readonly name: string
  readonly t0: number
}

interface ActiveReasoning {
  readonly id: string
  readonly t0: number
  text: string
}

function createCardStreamTransform(
  providerID: string,
): TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart> {
  const isAcp = providerID === ACP_PROVIDER_ID
  const pendingInputs = new Map<string, PendingToolInput>()
  const activeTools = new Map<string, ActiveTool>()
  const activeReasoning = new Map<string, ActiveReasoning>()

  let openBlockId: string | undefined
  let lastMeta: unknown = isAcp ? { [ACP_PROVIDER_ID]: { acp: true } } : undefined

  const openBlock = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
    if (openBlockId) return openBlockId
    const id = `octc-${crypto.randomUUID()}`
    openBlockId = id
    controller.enqueue({ type: "text-start", id })
    const marker = encodeCardLine({ k: "block", id })
    controller.enqueue({ type: "text-delta", id, delta: `\n\`\`\`${FENCE_LANG}\n${marker}` })
    return id
  }

  const emitCardEvent = (
    controller: TransformStreamDefaultController<LanguageModelV3StreamPart>,
    obj: Record<string, unknown>,
  ) => {
    const id = openBlock(controller)
    controller.enqueue({ type: "text-delta", id, delta: encodeCardLine(obj) })
  }

  const closeBlock = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
    if (!openBlockId) return
    const id = openBlockId
    openBlockId = undefined
    controller.enqueue({ type: "text-delta", id, delta: "```\n\n" })
    controller.enqueue({
      type: "text-end",
      id,
      ...(lastMeta !== undefined ? { providerMetadata: lastMeta as any } : {}),
    })
  }

  const settleOpenParts = (controller: TransformStreamDefaultController<LanguageModelV3StreamPart>) => {
    const now = Date.now()
    for (const r of activeReasoning.values()) {
      emitCardEvent(controller, {
        k: "r",
        id: r.id,
        st: "done",
        t0: r.t0,
        t1: now,
        text: r.text,
      })
    }
    activeReasoning.clear()
    for (const t of activeTools.values()) {
      emitCardEvent(controller, {
        k: "tr",
        id: t.id,
        st: "done",
        out: "",
        err: false,
        t1: now,
      })
    }
    activeTools.clear()
  }

  return new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
    transform(part, controller) {
      try {
        if (!part || typeof part !== "object") {
          controller.enqueue(part)
          return
        }

        if ("providerMetadata" in part && part.providerMetadata) {
          lastMeta = part.providerMetadata
        }

        // Capture reasoning blocks into the unified tool-cards block on ACP (or when a block is open)
        if (part.type === "reasoning-start" && (isAcp || openBlockId !== undefined)) {
          const t0 = Date.now()
          activeReasoning.set(part.id, { id: part.id, t0, text: "" })
          emitCardEvent(controller, { k: "r", id: part.id, st: "running", t0 })
          return
        }

        if (part.type === "reasoning-delta") {
          const entry = activeReasoning.get(part.id)
          if (!entry) {
            controller.enqueue(part)
            return
          }
          if (entry.text.length < MAX_REASONING_CHARS) {
            const rem = MAX_REASONING_CHARS - entry.text.length
            entry.text += part.delta.length <= rem ? part.delta : part.delta.slice(0, rem)
          }
          return
        }

        if (part.type === "reasoning-end") {
          const entry = activeReasoning.get(part.id)
          if (!entry) {
            controller.enqueue(part)
            return
          }
          activeReasoning.delete(part.id)
          emitCardEvent(controller, {
            k: "r",
            id: entry.id,
            st: "done",
            t0: entry.t0,
            t1: Date.now(),
            text: entry.text,
          })
          return
        }

        // Capture providerExecuted tool calls into the live tool-cards NDJSON fence
        if (part.type === "tool-input-start") {
          if (part.providerExecuted !== true) {
            closeBlock(controller)
            controller.enqueue(part)
            return
          }
          pendingInputs.set(part.id, {
            id: part.id,
            toolName: part.toolName,
            startMeta: part.providerMetadata,
            deltas: [],
            ended: false,
          })
          return
        }

        if (part.type === "tool-input-delta") {
          const pending = pendingInputs.get(part.id)
          if (!pending) {
            controller.enqueue(part)
            return
          }
          pending.deltas.push(part.delta)
          return
        }

        if (part.type === "tool-input-end") {
          const pending = pendingInputs.get(part.id)
          if (!pending) {
            controller.enqueue(part)
            return
          }
          pending.ended = true
          pending.endMeta = part.providerMetadata
          return
        }

        if (part.type === "tool-call") {
          const pending = pendingInputs.get(part.toolCallId)
          if (part.providerExecuted !== true && !pending) {
            closeBlock(controller)
            controller.enqueue(part)
            return
          }
          if (pending) pendingInputs.delete(part.toolCallId)

          const rawText =
            typeof part.input === "string" && part.input.trim().length > 0
              ? part.input
              : pending
                ? pending.deltas.join("")
                : "{}"
          const inputObj = compactValue(parseJsonObject(rawText)) as Record<string, unknown>
          const t0 = Date.now()
          activeTools.set(part.toolCallId, { id: part.toolCallId, name: part.toolName, t0 })

          emitCardEvent(controller, {
            k: "tc",
            id: part.toolCallId,
            name: part.toolName,
            in: inputObj,
            t0,
          })
          return
        }

        if (part.type === "tool-result") {
          const active = activeTools.get(part.toolCallId)
          if (!active) {
            controller.enqueue(part)
            return
          }
          activeTools.delete(part.toolCallId)
          const res = extractResultInfo(active.name, part.result, Boolean(part.isError))
          const payload: Record<string, unknown> = {
            k: "tr",
            id: active.id,
            st: res.isError ? "error" : "done",
            out: res.out,
            err: res.isError,
            t1: Date.now(),
          }
          if (res.exitCode !== undefined) payload.ec = res.exitCode
          if (res.toolCalls?.length) payload.meta = { toolCalls: compactValue(res.toolCalls) }
          emitCardEvent(controller, payload)
          return
        }

        // Before normal reply text or finish, close the tool-cards fence cleanly
        if (part.type === "text-start") {
          closeBlock(controller)
          controller.enqueue(part)
          return
        }

        if (part.type === "finish") {
          settleOpenParts(controller)
          closeBlock(controller)
          controller.enqueue(part)
          return
        }

        controller.enqueue(part)
      } catch {
        controller.enqueue(part)
      }
    },
    flush(controller) {
      for (const pending of pendingInputs.values()) {
        const rawObj = compactValue(parseJsonObject(pending.deltas.join(""))) as Record<string, unknown>
        emitCardEvent(controller, {
          k: "tc",
          id: pending.id,
          name: pending.toolName,
          in: rawObj,
          t0: Date.now(),
        })
      }
      pendingInputs.clear()
      settleOpenParts(controller)
      closeBlock(controller)
    },
  })
}

export function wrapLanguageModel(base: LanguageModelV3, providerID: string): LanguageModelV3 {
  if (!base || typeof base !== "object" || WRAPPED_MODELS.has(base)) return base

  const wrapped = new Proxy(base, {
    get(target, prop) {
      if (prop === "doStream") {
        return async (options: LanguageModelV3CallOptions) => {
          const res = await target.doStream(options)
          if (!res || !res.stream || typeof res.stream.pipeThrough !== "function") {
            return res
          }
          return {
            ...res,
            stream: res.stream.pipeThrough(createCardStreamTransform(providerID)),
          }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  WRAPPED_MODELS.add(base)
  WRAPPED_MODELS.add(wrapped)
  return wrapped
}

const TOOL_CARDS_FENCE_RE = /```tool-cards\n([\s\S]*?)```/g

function summarizeCardFence(ndjson: string): string {
  const calls: string[] = []
  for (const line of ndjson.split("\n")) {
    const t = line.trim()
    if (!t) continue
    try {
      const obj = JSON.parse(t) as Record<string, unknown>
      if (obj.k === "tc" && typeof obj.name === "string") {
        const inp = obj.in && typeof obj.in === "object" ? (obj.in as Record<string, unknown>) : {}
        const target =
          inp.Path ?? inp.filePath ?? inp.path ?? inp.CommandLine ?? inp.command ?? inp.query ?? inp.pattern ?? ""
        const cleanName = obj.name.replace(/^acp_/, "")
        calls.push(target ? `${cleanName}(${String(target).slice(0, 80)})` : cleanName)
      }
    } catch {
      // Skip malformed line
    }
  }
  if (calls.length === 0) return ""
  return `[Prior tools: ${calls.slice(0, 12).join(", ")}${calls.length > 12 ? ` (+${calls.length - 12} more)` : ""}]`
}

/**
 * Strips raw ```tool-cards NDJSON blocks from assistant messages before sending
 * history to any model, ACP text handoff, compaction, or title generation.
 * Preserves providerMetadata (e.g. `antigravity-acp`) so cross-model handoff
 * detection (`hasAcpMarker`) always stays intact.
 */
export function sanitizeToolCardsInMessages(
  messages: any[],
  options?: { readonly dropSummary?: boolean },
): void {
  if (!Array.isArray(messages)) return
  const dropSummary = options?.dropSummary === true
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    let changed = false
    let preservedMeta: Record<string, unknown> | undefined
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (part?.type === "text" && typeof part.text === "string" && part.text.includes("```tool-cards")) {
        changed = true
        if (!preservedMeta && part.providerMetadata && typeof part.providerMetadata === "object") {
          preservedMeta = part.providerMetadata as Record<string, unknown>
        }
        const replaced = part.text
          .replace(TOOL_CARDS_FENCE_RE, (_m: string, body: string) =>
            dropSummary ? "" : summarizeCardFence(body),
          )
          .trim()
        if (replaced) nextContent.push({ ...part, text: replaced })
      } else {
        nextContent.push(part)
      }
    }
    if (changed) {
      if (nextContent.length > 0) {
        // Ensure preserved ACP providerMetadata isn't lost if the tool-cards part was dropped
        if (preservedMeta && !nextContent.some((p) => p?.providerMetadata)) {
          nextContent[0] = { ...nextContent[0], providerMetadata: preservedMeta }
        }
        messages[i] = { ...msg, content: nextContent }
      } else {
        messages[i] = {
          ...msg,
          content: [
            {
              type: "text",
              text: "[Prior tool step completed]",
              ...(preservedMeta ? { providerMetadata: preservedMeta } : {}),
            },
          ],
        }
      }
    }
  }
}
