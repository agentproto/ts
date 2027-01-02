/**
 * Repeat-failure notice for one turn: when the SAME tool reports an error N
 * times in a row with the SAME short error class, the daemon tells the agent
 * once to stop retrying, change approach, or report the failure.
 *
 * Detection only reads `tool-result` events with `isError: true` paired with
 * an earlier `tool-call` for the tool name. A harness that reports failures
 * as stream `error` events without a `tool-result` yields nothing. Success of
 * that tool, a different failure, a new turn, or a cleared session resets the
 * count. Notify only: nothing here kills the session or blocks a tool.
 *
 * The notice text carries ONLY the tool name, the count, and the short error
 * class: never tool output, arguments, or other untrusted result text.
 */

import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import type { ToolFailureNoticeConfig } from "../config/tool-failure-notice-config.js"
import { resolveToolFailureNoticeConfig } from "../config/tool-failure-notice-config.js"
import type { SessionDescriptor } from "./descriptor.js"

export const TOOL_FAILURE_NOTICE_SOURCE = "tool-failure-notice"
export const MAX_TOOL_NAME_CHARS = 80

export type ToolFailureErrorClass =
  | "auth"
  | "not-found"
  | "permission"
  | "rate-limit"
  | "timeout"
  | "network"
  | "unavailable"
  | "validation"
  | "unknown"

export interface SessionToolFailureStreak {
  tool: string
  errorClass: ToolFailureErrorClass
  count: number
  threshold: number
  notified: boolean
  since: string
  updatedAt: string
}

export interface SessionToolFailureStreakEvent {
  type: "session:tool-failure-streak"
  sessionId: string
  tool: string
  errorClass: ToolFailureErrorClass
  count: number
  threshold: number
  label?: string
  ts: string
}

export interface SessionToolFailureStreakClearedEvent {
  type: "session:tool-failure-streak-cleared"
  sessionId: string
  label?: string
  ts: string
}

export type SessionToolFailureEvent =
  | SessionToolFailureStreakEvent
  | SessionToolFailureStreakClearedEvent

export interface ToolFailureNoticeDeps {
  getDescriptor(sessionId: string): SessionDescriptor | undefined
  persist(): void
  emit(event: SessionToolFailureEvent): void
  sendMessage(
    message: SessionMessage,
    opts: { source: string; origin: string },
  ): Promise<unknown>
}

export interface ToolFailureNotice {
  configure(config: ToolFailureNoticeConfig | undefined): void
  noteToolCall(sessionId: string, toolCallId: string | undefined, toolName: string | undefined): void
  observeToolResult(
    sessionId: string,
    event: {
      toolCallId?: string | undefined
      toolName?: string | undefined
      result?: unknown
      isError?: boolean | undefined
    },
  ): Promise<void>
  beginTurn(sessionId: string): void
  forget(sessionId: string): void
  size(): { streaks: number; calls: number }
}

const MAX_CALLS_PER_SESSION = 200
const MAX_SESSIONS = 500

function sanitizeToolName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e]+/g, " ").replace(/\s+/g, " ").trim()
  const capped = Array.from(flat).slice(0, MAX_TOOL_NAME_CHARS).join("")
  return capped || "unknown"
}

function resultText(value: unknown, depth = 0): string {
  if (typeof value === "string") return value
  if (value == null || depth > 3) return ""
  if (Array.isArray(value)) return value.map(item => resultText(item, depth + 1)).join("\n")
  if (typeof value === "object") {
    const record = value as Record<string, unknown>
    for (const key of ["message", "text", "error"]) {
      if (typeof record[key] === "string" && record[key] !== "") return record[key]
    }
    if (Array.isArray(record.content)) {
      const parts = record.content.map(item => resultText(item, depth + 1)).filter(Boolean)
      if (parts.length > 0) return parts.join("\n")
    }
    try {
      return JSON.stringify(value)
    } catch {
      return ""
    }
  }
  return String(value)
}

const RATE_LIMIT_RE = /\b429\b|\brate[\s_-]?limit(?:ed|ing)?\b|\btoo many requests\b|\bthrottl(?:ed|ing)\b|\bquota\b|\bresource[\s_-]exhausted\b/i
const TIMEOUT_RE = /\b408\b|\b504\b|\btimeout\b|\btimed[\s_-]?out\b|\bETIMEDOUT\b|\bdeadline exceeded\b|\brequest took too long\b/i
const NETWORK_RE = /\bECONNREFUSED\b|\bECONNRESET\b|\bECONNABORTED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bEPIPE\b|\bENETUNREACH\b|\bsocket hang up\b|\bfetch failed\b|\bnetwork\b|\bconnection reset\b|\bdns\b/i
const AUTH_RE = /\b401\b|\b403\b|\bunauthori[sz]ed\b|\bforbidden\b|\bauthentication\b|\binvalid[\s_-]?(?:api[\s_-]?key|token|credentials?)\b|\bmissing[\s_-]?(?:api[\s_-]?key|token|credentials?)\b|\blogin required\b/i
const PERMISSION_RE = /\bEACCES\b|\bEPERM\b|\bpermission denied\b|\baccess denied\b|\bnot permitted\b|\boperation not permitted\b/i
const NOT_FOUND_RE = /\b404\b|\bENOENT\b|\bnot found\b|\bno such file\b|\bdoes not exist\b|\bunknown tool\b|\bno such tool\b/i
const UNAVAILABLE_RE = /\b502\b|\b503\b|\bservice unavailable\b|\bbad gateway\b|\boverloaded\b|\btemporarily unavailable\b|\bserver_error\b|\bupstream\b/i
const VALIDATION_RE = /\b400\b|\b422\b|\binvalid[\s_-]?(?:argument|input|parameter|request)\b|\bvalidation\b|\bschema\b|\bmissing required\b|\bbad request\b|\bmalformed\b/i

/** Short, fixed error class derived from the result text. Never returned raw. */
function classifyWithKey(
  result: unknown,
  isError = true,
): { errorClass: ToolFailureErrorClass; matchKey: string } {
  if (!isError) return { errorClass: "unknown", matchKey: "unknown:" }
  const text = resultText(result).slice(0, 16_384)
  let errorClass: ToolFailureErrorClass = "unknown"
  if (RATE_LIMIT_RE.test(text)) errorClass = "rate-limit"
  else if (TIMEOUT_RE.test(text)) errorClass = "timeout"
  else if (PERMISSION_RE.test(text)) errorClass = "permission"
  else if (AUTH_RE.test(text)) errorClass = "auth"
  else if (NOT_FOUND_RE.test(text)) errorClass = "not-found"
  else if (UNAVAILABLE_RE.test(text)) errorClass = "unavailable"
  else if (NETWORK_RE.test(text)) errorClass = "network"
  else if (VALIDATION_RE.test(text)) errorClass = "validation"
  if (errorClass !== "unknown") return { errorClass, matchKey: errorClass }
  // Two unclassified errors with different text are different failures: keep
  // them apart without ever exposing the text in the class, notice, or events.
  let hash = 0x811c9dc5
  const normalized = text.replace(/\s+/g, " ").trim()
  for (let i = 0; i < normalized.length; i++) {
    hash ^= normalized.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return { errorClass, matchKey: `unknown:${hash.toString(16)}:${normalized.length}` }
}

export function classifyToolFailureError(
  result: unknown,
  isError = true,
): ToolFailureErrorClass {
  return classifyWithKey(result, isError).errorClass
}

/** Notice text: tool name, count, short error class — nothing from output/args. */
export function toolFailureNoticeText(
  tool: string,
  count: number,
  errorClass: ToolFailureErrorClass,
): string {
  return (
    `Tool ${JSON.stringify(sanitizeToolName(tool))} failed ${count} times in a row ` +
    `with the same error class (${errorClass}). ` +
    "Stop retrying the same call: change your approach or report the failure."
  )
}

export function createToolFailureNotice(
  config: ToolFailureNoticeConfig | undefined,
  deps: ToolFailureNoticeDeps,
): ToolFailureNotice {
  let resolved = resolveToolFailureNoticeConfig(config)
  type StreakState = SessionToolFailureStreak & { matchKey: string }
  const streaks = new Map<string, StreakState>()
  const calls = new Map<string, Map<string, string>>()

  const bound = <V>(map: Map<string, V>): void => {
    while (map.size > MAX_SESSIONS) map.delete(map.keys().next().value as string)
  }

  const setDescriptor = (sessionId: string, streak: SessionToolFailureStreak | undefined): void => {
    const desc = deps.getDescriptor(sessionId)
    if (!desc) return
    if (streak) desc.toolFailureStreak = streak
    else delete desc.toolFailureStreak
    deps.persist()
  }

  const emitCleared = (sessionId: string): void => {
    const desc = deps.getDescriptor(sessionId)
    deps.emit({
      type: "session:tool-failure-streak-cleared",
      sessionId,
      ...(desc?.label ? { label: desc.label } : {}),
      ts: new Date().toISOString(),
    })
  }

  const clearStreak = (sessionId: string, emit = true): void => {
    const had = streaks.get(sessionId)
    const desc = deps.getDescriptor(sessionId)
    const hadDesc = desc?.toolFailureStreak !== undefined
    if (!had && !hadDesc) return
    streaks.delete(sessionId)
    if (hadDesc) setDescriptor(sessionId, undefined)
    if (emit) emitCleared(sessionId)
  }

  const sendNotice = async (
    sessionId: string,
    streak: SessionToolFailureStreak,
  ): Promise<void> => {
    const msg = createSessionMessage({
      to: sessionId,
      from: { relation: "system" },
      text: toolFailureNoticeText(streak.tool, streak.count, streak.errorClass),
      kind: "notice",
      urgency: "steer",
    })
    try {
      await deps.sendMessage(msg, {
        source: TOOL_FAILURE_NOTICE_SOURCE,
        origin: TOOL_FAILURE_NOTICE_SOURCE,
      })
    } catch (err) {
      console.warn(
        `[tool-failure-notice] ${sessionId}: notice not sent (${err instanceof Error ? err.message : String(err)})`,
      )
    }
  }

  return {
    configure(next) {
      resolved = resolveToolFailureNoticeConfig(next)
      if (!resolved.enabled) {
        for (const id of Array.from(streaks.keys())) clearStreak(id)
      }
    },
    noteToolCall(sessionId, toolCallId, toolName) {
      if (!toolCallId || !toolName) return
      const name = sanitizeToolName(toolName)
      let sessionCalls = calls.get(sessionId)
      if (!sessionCalls) {
        sessionCalls = new Map()
        calls.set(sessionId, sessionCalls)
        bound(calls)
      }
      if (sessionCalls.has(toolCallId)) sessionCalls.delete(toolCallId)
      sessionCalls.set(toolCallId, name)
      while (sessionCalls.size > MAX_CALLS_PER_SESSION) {
        sessionCalls.delete(sessionCalls.keys().next().value as string)
      }
    },
    async observeToolResult(sessionId, event) {
      if (!resolved.enabled) return
      const known = event.toolCallId ? calls.get(sessionId)?.get(event.toolCallId) : undefined
      const tool = sanitizeToolName(event.toolName || known || "unknown")
      const current = streaks.get(sessionId)
      if (event.isError !== true) {
        // Only success of the SAME tool breaks its failure streak.
        if (current && current.tool === tool) clearStreak(sessionId)
        return
      }
      const { errorClass, matchKey } = classifyWithKey(event.result, true)
      const now = new Date().toISOString()
      const same = current && current.tool === tool && current.matchKey === matchKey
      if (current && !same) emitCleared(sessionId)
      const next: StreakState = same
        ? { ...current, count: current.count + 1, updatedAt: now }
        : {
            tool,
            errorClass,
            matchKey,
            count: 1,
            threshold: resolved.threshold,
            notified: false,
            since: now,
            updatedAt: now,
          }
      const shouldNotify = next.count >= resolved.threshold && !next.notified
      if (shouldNotify) next.notified = true
      streaks.set(sessionId, next)
      bound(streaks)
      const publicStreak: SessionToolFailureStreak = {
        tool: next.tool,
        errorClass: next.errorClass,
        count: next.count,
        threshold: next.threshold,
        notified: next.notified,
        since: next.since,
        updatedAt: next.updatedAt,
      }
      setDescriptor(sessionId, publicStreak)
      if (shouldNotify) {
        const desc = deps.getDescriptor(sessionId)
        deps.emit({
          type: "session:tool-failure-streak",
          sessionId,
          tool: publicStreak.tool,
          errorClass: publicStreak.errorClass,
          count: publicStreak.count,
          threshold: publicStreak.threshold,
          ...(desc?.label ? { label: desc.label } : {}),
          ts: now,
        })
        await sendNotice(sessionId, publicStreak)
      }
    },
    beginTurn(sessionId) {
      clearStreak(sessionId)
      calls.delete(sessionId)
    },
    forget(sessionId) {
      clearStreak(sessionId)
      calls.delete(sessionId)
    },
    size: () => ({ streaks: streaks.size, calls: calls.size }),
  }
}
