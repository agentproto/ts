/**
 * The log of the calls a native approval saw since the daemon started: in observation mode, every call
 * that would have waited for a person; in enforcement, what each asked call became. Read at
 * `GET /identity` (`nativeApprovals`), next to the other observation counters. Arguments are never
 * kept, only a digest of them, so the log can be shown to anyone who may read `/identity`.
 */

import { canonicalPayloadFor, sha256Hex } from "../canonical.js"
import { nativeApprovalMode, type NativeApprovalMode } from "./mode.js"

/** The entry a call came through, when the site knows it. */
export type NativeApprovalEntry = "mcp" | "rest" | "guarded" | "workflow"

/** `would_ask`: observation mode, the call ran. `approved` / `refused`: enforcement, what the asked call became. */
export type NativeApprovalOutcome = "would_ask" | "approved" | "refused"

export interface NativeApprovalObservation {
  at: string
  tool: string
  outcome: NativeApprovalOutcome
  entry?: NativeApprovalEntry
  /** `session:<id>`, `unidentified:<id>` (a session that is gone) or `none` (no session). */
  caller: string
  /** sha256 of the canonical `{ tool, args }` the approval binds, first 16 hex digits. */
  argsDigest: string
}

const RECENT_MAX = 100
const startedAt = new Date().toISOString()
const recent: NativeApprovalObservation[] = []
const byTool = new Map<string, Record<NativeApprovalOutcome, number> & { last: string }>()

/** The payload an approval of `tool` pins: the same object on every entry, so a digest names one content. */
export function nativePayloadOf(tool: string, args: Record<string, unknown> | undefined): { tool: string; args: Record<string, unknown> | null } {
  return { tool, args: args ?? null }
}

export function argsDigestOf(tool: string, args: Record<string, unknown> | undefined): string {
  return sha256Hex(canonicalPayloadFor(nativePayloadOf(tool, args))).slice(0, 16)
}

export function recordNativeApproval(input: {
  tool: string
  args: Record<string, unknown> | undefined
  outcome: NativeApprovalOutcome
  sessionId?: string | undefined
  unidentified?: string | undefined
  entry?: NativeApprovalEntry | undefined
}): void {
  const at = new Date().toISOString()
  const caller = input.sessionId !== undefined ? `session:${input.sessionId}` : input.unidentified !== undefined ? `unidentified:${input.unidentified}` : "none"
  const entry: NativeApprovalObservation = { at, tool: input.tool, outcome: input.outcome, ...(input.entry !== undefined ? { entry: input.entry } : {}), caller, argsDigest: argsDigestOf(input.tool, input.args) }
  recent.push(entry)
  if (recent.length > RECENT_MAX) recent.splice(0, recent.length - RECENT_MAX)
  const counts = byTool.get(input.tool) ?? { would_ask: 0, approved: 0, refused: 0, last: at }
  counts[input.outcome] += 1
  counts.last = at
  byTool.set(input.tool, counts)
  if (input.outcome === "would_ask") console.warn(`[native-approval] observe tool=${input.tool} caller=${caller}${input.entry !== undefined ? ` entry=${input.entry}` : ""} args=${entry.argsDigest}: would ask a person (not enforced)`)
}

export interface NativeApprovalsReport {
  mode: NativeApprovalMode
  /** How enforcement is switched on, said where the log is read. */
  switch: string
  since: string
  byTool: Record<string, Record<NativeApprovalOutcome, number> & { last: string }>
  /** The most recent calls, oldest first (at most 100). */
  recent: NativeApprovalObservation[]
}

/** For `GET /identity`. */
export function nativeApprovalsReport(): NativeApprovalsReport {
  return {
    mode: nativeApprovalMode(),
    switch: "start the daemon with AGENTPROTO_NATIVE_APPROVALS=enforce; read this log first",
    since: startedAt,
    byTool: Object.fromEntries([...byTool].map(([k, v]) => [k, { ...v }])),
    recent: recent.map(r => ({ ...r })),
  }
}

/** Tests only. */
export function resetNativeApprovalObservations(): void {
  recent.length = 0
  byTool.clear()
}
