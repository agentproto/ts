/**
 * The counts of the calls a native approval saw since the daemon started: in observation mode, every call that would
 * have waited for a person; in enforcement, what each asked call became. Read at `GET /identity` (`nativeApprovals`),
 * next to the other observation counters. That endpoint is open, so it carries counts only (per tool, per entry, per
 * outcome): never a session id, never the arguments nor anything derived from them. The daemon's own log line names
 * the caller, for the operator reading it on the machine.
 */

import { nativeApprovalMode, type NativeApprovalMode } from "./mode.js"

/** The entry a call came through, when the site knows it. */
export type NativeApprovalEntry = "mcp" | "rest" | "guarded" | "workflow"

/** `would_ask`: observation mode, the call ran. `approved` / `refused`: enforcement, what the asked call became. */
export type NativeApprovalOutcome = "would_ask" | "approved" | "refused"

/** `unknown`: a site that did not say which entry it is. */
type EntryKey = NativeApprovalEntry | "unknown"

export type NativeApprovalCounts = Record<NativeApprovalOutcome, number> & { byEntry: Partial<Record<EntryKey, Record<NativeApprovalOutcome, number>>> }

const startedAt = new Date().toISOString()
const byTool = new Map<string, NativeApprovalCounts>()

const zero = (): Record<NativeApprovalOutcome, number> => ({ would_ask: 0, approved: 0, refused: 0 })

/** The payload an approval of `tool` pins: the same object on every entry, so one approval binds one content. */
export function nativePayloadOf(tool: string, args: Record<string, unknown> | undefined): { tool: string; args: Record<string, unknown> | null } {
  return { tool, args: args ?? null }
}

export function recordNativeApproval(input: {
  tool: string
  outcome: NativeApprovalOutcome
  sessionId?: string | undefined
  unidentified?: string | undefined
  entry?: NativeApprovalEntry | undefined
}): void {
  const counts = byTool.get(input.tool) ?? { ...zero(), byEntry: {} }
  counts[input.outcome] += 1
  const key: EntryKey = input.entry ?? "unknown"
  const perEntry = counts.byEntry[key] ?? zero()
  perEntry[input.outcome] += 1
  counts.byEntry[key] = perEntry
  byTool.set(input.tool, counts)
  if (input.outcome === "would_ask") {
    const caller = input.sessionId !== undefined ? `session:${input.sessionId}` : input.unidentified !== undefined ? `unidentified:${input.unidentified}` : "none"
    console.warn(`[native-approval] observe tool=${input.tool} caller=${caller} entry=${key}: would ask a person (not enforced)`)
  }
}

export interface NativeApprovalsReport {
  mode: NativeApprovalMode
  /** How enforcement is switched on, said where the counts are read. */
  switch: string
  since: string
  byTool: Record<string, NativeApprovalCounts>
}

/** For `GET /identity`: counts only. */
export function nativeApprovalsReport(): NativeApprovalsReport {
  return {
    mode: nativeApprovalMode(),
    switch: "start the daemon with AGENTPROTO_NATIVE_APPROVALS=enforce; read these counts first",
    since: startedAt,
    byTool: Object.fromEntries([...byTool].map(([k, v]) => [k, { ...v, byEntry: Object.fromEntries(Object.entries(v.byEntry).map(([e, c]) => [e, { ...c }])) }])),
  }
}

/** Tests only. */
export function resetNativeApprovalObservations(): void {
  byTool.clear()
}
