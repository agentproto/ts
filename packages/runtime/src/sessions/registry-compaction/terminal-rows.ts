/**
 * Bounds the registry's hot runtime map over a long daemon life.
 *
 * At boot the registry keeps only part of its history hot: per bucket the
 * newest `HISTORY_CAP` ordinary rows plus every row a live session's lineage
 * needs (`selectHistoryRows` / `historyLineageIds`); every other row goes to
 * the descriptor-only `history` tier, readable through `get`, `list({
 * includeCold })` and restored on demand by the mutating paths. Rows a running
 * daemon creates or restores never took the same way back: each finished row
 * kept its whole `SessionRuntime` (emitter, per-turn sets, tool-call maps,
 * final text) until the next restart, ~13 KB a row, and a daemon that ran a
 * few thousand sessions held them all (2 814 rows, 68 MB after 3 h).
 *
 * `compactTerminalRows` re-applies the boot selection to the live map and moves
 * the rows a fresh boot would not have kept hot into `history`, so the hot map
 * converges to what a restart would load. A row only moves when nothing in
 * memory still depends on it: terminal for at least `graceMs`, no live child
 * or PTY, no in-flight resume / reap / steer / rescue, no queued prompt, no
 * subscriber on its emitter, no spawn-only setting a restore cannot rebuild
 * (cost cap, cost budget, permission hold), and nothing the caller still holds
 * it for (`keepHot`: a provider-box row whose kill must still tear its box
 * down). A killed row keeps its closed agent session object; moving the row
 * drops that reference and its out-of-turn subscription, which is what a
 * restored row looks like after a restart (a resume binds a fresh session).
 */

import type { EventEmitter } from "node:events"

import { historyLineageIds, selectHistoryRows } from "../history-snapshot.js"
import { INDEX_TAIL_BYTES, readTranscriptTail } from "../index-store.js"
import type { SessionDescriptor } from "../types.js"

/** How long a row stays hot after it ends: its live read paths (frozen final
 *  text, recently received messages whose transcript append may still be in
 *  flight) keep serving it for at least this long. */
export const TERMINAL_ROW_GRACE_MS = 15 * 60_000
/** Interval of the registry's compaction sweep. */
export const TERMINAL_ROW_SWEEP_MS = 5 * 60_000

/** The runtime fields the eligibility check reads (a structural subset of the
 *  registry's private `SessionRuntime`). */
export interface CompactableRuntime {
  desc: SessionDescriptor
  emitter: EventEmitter
  busy: boolean
  child?: unknown
  pty?: unknown
  agentSession?: unknown
  outOfTurnUnsubscribe?: () => void
  compacting?: boolean
  dispatching?: boolean
  resumePromise?: Promise<void>
  reapedBoxMove?: Promise<string>
  reapTeardown?: Promise<void>
  contextRescue?: Promise<void>
  steerInFlight?: string
  dispatchingTicket?: string
  terminalInjectTimer?: unknown
  autonomousTurn?: unknown
  bgWake?: { settled: readonly unknown[]; timer?: unknown }
  usageRefreshTimer?: unknown
  finalizingUsage?: boolean
  maxCostUsd?: number
  costBudget?: unknown
  permissionHold?: boolean
}

export interface CompactTerminalRowsResult {
  /** Ids moved from the hot map to the history tier this pass. */
  demoted: string[]
  /** Rows left in the hot map. */
  hot: number
  /** Rows in the history tier after the pass. */
  cold: number
}

/** True when a row can leave the hot map without changing what any live
 *  caller observes (see the module comment for each condition). */
export function isDemotableRuntime(rt: CompactableRuntime, nowMs: number, graceMs: number): boolean {
  const desc = rt.desc
  if (desc.status === "running" || desc.status === "starting" || desc.keepAlive) return false
  if (rt.busy || rt.compacting || rt.dispatching || rt.finalizingUsage) return false
  if (rt.child || rt.pty) return false
  if (rt.resumePromise || rt.reapedBoxMove || rt.reapTeardown || rt.contextRescue) return false
  if (rt.steerInFlight || rt.dispatchingTicket || rt.autonomousTurn) return false
  if (rt.terminalInjectTimer || rt.usageRefreshTimer) return false
  if (rt.bgWake && (rt.bgWake.timer || rt.bgWake.settled.length > 0)) return false
  if (rt.maxCostUsd !== undefined || rt.costBudget !== undefined || rt.permissionHold) return false
  if ((desc.promptQueue?.length ?? 0) > 0) return false
  if (rt.emitter.eventNames().length > 0) return false
  const endedMs = Date.parse(desc.endedAt ?? desc.lastSeenAt ?? desc.startedAt)
  return Number.isFinite(endedMs) && nowMs - endedMs >= graceMs
}

/** Move the rows a fresh boot would leave cold (per bucket, same selection as
 *  the boot load) and that pass `isDemotableRuntime` from `sessions` to
 *  `history`, stored as their persisted projection. */
export function compactTerminalRows<T extends CompactableRuntime>(input: {
  sessions: Map<string, T>
  history: Map<string, SessionDescriptor>
  bucketOf: (desc: SessionDescriptor) => string
  /** Rows that must stay hot whatever the selection says. */
  keepHot?: (rt: T) => boolean
  nowMs?: number
  graceMs?: number
}): CompactTerminalRowsResult {
  const { sessions, history, bucketOf } = input
  const nowMs = input.nowMs ?? Date.now()
  const graceMs = input.graceMs ?? TERMINAL_ROW_GRACE_MS
  const hotRows = Array.from(sessions.values(), rt => rt.desc)
  // Lineage over both tiers, like the boot (which sees every bucket's rows).
  const retained = historyLineageIds([hotRows, [...history.values()]])
  const byBucket = new Map<string, SessionDescriptor[]>()
  for (const desc of hotRows) {
    const slug = bucketOf(desc)
    const rows = byBucket.get(slug)
    if (rows) rows.push(desc)
    else byBucket.set(slug, [desc])
  }
  const keep = new Set<string>()
  for (const rows of byBucket.values()) {
    for (const row of selectHistoryRows(rows, retained)) keep.add(row.id)
  }
  const demoted: string[] = []
  for (const [id, rt] of sessions) {
    if (keep.has(id) || input.keepHot?.(rt) || !isDemotableRuntime(rt, nowMs, graceMs)) continue
    try {
      rt.outOfTurnUnsubscribe?.()
    } catch {
      // A failed unsubscribe must not keep the row (or the sweep) alive.
    }
    rt.emitter.removeAllListeners()
    history.set(id, persistedDescriptor(rt.desc))
    sessions.delete(id)
    demoted.push(id)
  }
  return { demoted, hot: sessions.size, cold: history.size }
}

/** A descriptor as it goes to disk. Read-time projections are stripped so a
 *  restored descriptor is never seen with a stale value before the next
 *  list()/get() recomputes it.
 *
 *  The remote parent's relay TOKEN is stripped too (belt and braces: the
 *  descriptor never carries it in the first place - see
 *  `remoteParentFields`), so a secret can never reach `sessions.json`. */
export function persistedDescriptor(desc: SessionDescriptor): SessionDescriptor {
  const {
    processAlive: _processAlive,
    interrupted: _interrupted,
    currentPhase: _currentPhase,
    secondsSinceLastActivity: _secondsSinceLastActivity,
    toolCallsThisTurn: _toolCallsThisTurn,
    eventsPath: _eventsPath,
    availableModes: _availableModes,
    spawnEnforcedPostures: _spawnEnforcedPostures,
    configOptions: _configOptions,
    availableCommands: _availableCommands,
    waitingOn: _waitingOn,
    waitingOnMore: _waitingOnMore,
    waitStateChangedAt: _waitStateChangedAt,
    ...rest
  } = desc
  if (rest.remoteParent) {
    const { token: _token, ...remoteParent } = rest.remoteParent as {
      sessionId: string
      url: string
      token?: string
    }
    rest.remoteParent = remoteParent
  }
  return rest
}

/** Output tail of a terminal row: the text frozen at its terminal transition
 *  when the row still has it, else the transcript's last assistant output.
 *  Used for hot terminal rows and for rows in the history tier alike. */
export function finalOutputTail(text: string | undefined, eventsPath: string, lastN: number): string[] {
  const out = text || readTranscriptTail(eventsPath, INDEX_TAIL_BYTES).lastOutputText
  return out ? out.split(/\r?\n/).slice(-lastN) : []
}
