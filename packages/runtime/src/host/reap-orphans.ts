/**
 * The safe path to relieve a host of ORPHANS: agentproto-owned processes whose
 * session is gone (a dead session's adapter-config dir or worktree in their
 * argv, or an `AGENTPROTO_SESSION_ID` marker in their environment) that now
 * hang off pid 1 and belong to no live session (`host/process-stats.ts`'s
 * `orphans` bucket).
 *
 * `host stop-process` deliberately refuses these: its rule is "a descendant of
 * a LIVE session", so an orphan (ppid 1) is `not-in-session` and nothing can
 * stop it. This is the complementary, deliberately narrow right:
 *
 *   - it only ever acts on a process the daemon's own orphan attribution
 *     currently reports — never a blind pid, never a pattern match;
 *   - the caller must name the exact roots it saw (a whitelist): a dry run
 *     returns the plan, and `apply` without `roots` does nothing;
 *   - every requested root is RE-CHECKED against a FRESH attribution right
 *     before anything is signalled, so a process that has since been claimed
 *     by a live session (or recycled into a non-orphan) is refused, not
 *     killed;
 *   - the same-uid / not-daemon / not-a-live-session-tree guarantees come from
 *     the attribution itself (those processes are simply not orphans);
 *   - SIGTERM to the whole orphan group first, SIGKILL after the grace only to
 *     the pids still alive, and every attempt is logged with who asked and why.
 *
 * The decision and the plan are pure over the report; the runner takes every
 * effect (signals, sleeping, logging) as an injectable dep so it is unit-tested
 * without touching a real process.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { join } from "node:path"
import type { OrphanGroup, ProcessDetail } from "./process-stats.js"
import { DEFAULT_STOP_GRACE_MS, MAX_STOP_GRACE_MS, MAX_STOP_REASON_CHARS } from "./stop-process.js"

/** Default log of every orphan-reap attempt. */
export function defaultReapOrphansLogPath(): string {
  return join(agentprotoHome(), "host-reap-orphans.log")
}

/** One orphan group the operator may whitelist, flattened for display. */
export interface OrphanCandidate {
  rootPid: number
  /** Every pid in the group (the root plus its subtree). */
  pids: number[]
  command: string
  elapsedSec: number
  cpuPercent: number
  rssBytes: number
  /** Why the daemon attributed this tree to a gone session. */
  reason: string
  sessionHint?: string
}

export interface OrphanReapRequest {
  /** false → dry run: return the plan and signal nothing. */
  apply: boolean
  /** The exact roots to stop — required when `apply` is true (the whitelist). */
  roots?: readonly number[]
  reason: string
  /** Who asked: the attested caller session id, else `operator`. */
  by: string
  graceMs?: number
}

export interface OrphanReapOutcome {
  rootPid: number
  pids: number[]
  signal: "SIGTERM" | "SIGKILL"
  exited: boolean
}

export type OrphanReapRefusal = "invalid-reason" | "no-roots" | "not-found" | "signal-failed"

export interface OrphanReapResult {
  ok: boolean
  applied: boolean
  /** The fresh plan (always present). */
  candidates: OrphanCandidate[]
  /** Per-requested-root result when `apply` ran. */
  outcomes?: OrphanReapOutcome[]
  refusals?: Array<{ rootPid: number; code: OrphanReapRefusal; message: string }>
  message: string
}

export interface OrphanReapDeps {
  /** The daemon's orphan attribution. `fresh` must bypass any cache so the
   *  pre-kill re-check is a real re-read, not a stale plan. */
  orphans: (fresh: boolean) => Promise<readonly OrphanGroup[]>
  kill: (pid: number, signal: "SIGTERM" | "SIGKILL") => void
  /** True while `pid` still exists. */
  alive: (pid: number) => boolean
  /** True when `pid` has exited but is not reaped yet (it still answers alive). */
  isZombie?: (pid: number) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  log: (record: Record<string, unknown>) => Promise<void>
  now?: () => Date
}

function pidsOf(group: OrphanGroup): number[] {
  const details: readonly ProcessDetail[] = group.processes ?? []
  const pids = details.map(p => p.pid).filter(pid => Number.isInteger(pid) && pid > 1)
  return pids.length > 0 ? [...new Set(pids)].sort((a, b) => a - b) : [group.pid]
}

/** Pure: turn a report's orphan bucket into the whitelistable plan. */
export function planOrphanReap(groups: readonly OrphanGroup[]): OrphanCandidate[] {
  return groups
    .map(group => ({
      rootPid: group.pid,
      pids: pidsOf(group),
      command: group.command,
      elapsedSec: group.elapsedSec,
      cpuPercent: group.cpuPercent,
      rssBytes: group.rssBytes,
      reason: group.reason,
      ...(group.sessionHint ? { sessionHint: group.sessionHint } : {}),
    }))
    .sort((a, b) => b.rssBytes - a.rssBytes)
}

/** Authorize (by whitelist + fresh re-attribution), stop, log. Never throws for
 *  a refusal: the result says what happened and the log has the same record. */
export async function reapOrphans(
  req: OrphanReapRequest,
  deps: OrphanReapDeps,
): Promise<OrphanReapResult> {
  const now = deps.now ?? (() => new Date())
  const reason = req.reason.trim()
  const graceMs = Math.min(Math.max(0, Math.floor(req.graceMs ?? DEFAULT_STOP_GRACE_MS)), MAX_STOP_GRACE_MS)

  const plan = planOrphanReap(await deps.orphans(false))
  if (!req.apply) {
    return {
      ok: true,
      applied: false,
      candidates: plan,
      message:
        plan.length === 0
          ? "no agentproto orphan is running"
          : `${plan.length} agentproto orphan(s) reported; dry run, nothing signalled (pass apply with their roots to stop them)`,
    }
  }
  const record = async (result: OrphanReapResult): Promise<OrphanReapResult> => {
    try {
      await deps.log({
        at: now().toISOString(),
        by: req.by,
        reason,
        ok: result.ok,
        applied: result.applied,
        message: result.message,
        ...(result.outcomes ? { outcomes: result.outcomes } : {}),
        ...(result.refusals ? { refusals: result.refusals } : {}),
      })
    } catch {
      // Evidence, not a precondition.
    }
    return result
  }
  if (!reason || reason.length > MAX_STOP_REASON_CHARS) {
    return record({
      ok: false,
      applied: false,
      candidates: plan,
      refusals: [],
      message: `a reason of 1 to ${MAX_STOP_REASON_CHARS} characters is required`,
    })
  }
  const roots = [...new Set((req.roots ?? []).filter(pid => Number.isInteger(pid) && pid > 1))]
  if (roots.length === 0) {
    return record({
      ok: false,
      applied: false,
      candidates: plan,
      message: "apply needs at least one root pid from the dry-run plan (the whitelist)",
    })
  }

  // Re-attribute FRESH: a process that got claimed by a live session (or was
  // recycled) between the dry run and now must not be killed.
  const fresh = planOrphanReap(await deps.orphans(true))
  const groupByPid = new Map<number, OrphanCandidate>()
  for (const group of fresh) for (const pid of group.pids) groupByPid.set(pid, group)

  const outcomes: OrphanReapOutcome[] = []
  const refusals: Array<{ rootPid: number; code: OrphanReapRefusal; message: string }> = []
  const doneGroups = new Set<number>()
  for (const rootPid of roots) {
    const group = groupByPid.get(rootPid)
    if (!group) {
      refusals.push({
        rootPid,
        code: "not-found",
        message: `pid ${rootPid} is not an agentproto orphan right now (it may be gone, or claimed by a live session)`,
      })
      continue
    }
    if (doneGroups.has(group.rootPid)) continue
    doneGroups.add(group.rootPid)

    let signalled: "SIGTERM" | "SIGKILL" = "SIGTERM"
    let signalFailed = false
    for (const pid of group.pids) {
      try {
        deps.kill(pid, "SIGTERM")
      } catch {
        // It may already be gone; the aliveness check below settles it.
      }
    }
    const step = 100
    for (let waited = 0; waited < graceMs && group.pids.some(pid => deps.alive(pid)); waited += step) {
      await deps.sleep(step)
    }
    if (group.pids.some(pid => deps.alive(pid))) {
      signalled = "SIGKILL"
      for (const pid of group.pids) {
        if (!deps.alive(pid)) continue
        try {
          deps.kill(pid, "SIGKILL")
        } catch {
          // Gone between the check and the signal.
        }
      }
      await deps.sleep(step)
    }
    const stillAlive = async (pid: number): Promise<boolean> => {
      if (!deps.alive(pid)) return false
      if (!deps.isZombie) return true
      return !(await deps.isZombie(pid))
    }
    const survivors: number[] = []
    for (const pid of group.pids) if (await stillAlive(pid)) survivors.push(pid)
    if (survivors.length === group.pids.length) signalFailed = true
    outcomes.push({ rootPid: group.rootPid, pids: group.pids, signal: signalled, exited: survivors.length === 0 })
    if (signalFailed) {
      refusals.push({
        rootPid: group.rootPid,
        code: "signal-failed",
        message: `none of pid(s) ${group.pids.join(", ")} could be stopped`,
      })
    }
  }

  const stopped = outcomes.filter(o => o.exited).length
  const ok = refusals.length === 0
  return record({
    ok,
    applied: true,
    candidates: plan,
    outcomes,
    refusals,
    message:
      `reaped ${stopped}/${outcomes.length} orphan group(s)` +
      (refusals.length > 0 ? `; ${refusals.length} refused` : ""),
  })
}
