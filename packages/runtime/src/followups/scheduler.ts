/**
 * The ledger's clock: fires a follow-up's due instant and a wait's subject
 * expiry, durably.
 *
 * State lives in the ledger, not in this process: every pending moment is
 * derived from the records (`ledger.pendingTimerEvents()`), and a moment
 * already delivered carries `firedAt`. So a restart re-derives the same
 * timers from disk, fires nothing twice, and loses nothing.
 *
 * After downtime the moments that were missed are NOT fired one by one:
 * everything due for an owner goes into ONE notice (flagged late with the
 * delay), and owners are launched through a bounded queue (a cap on
 * concurrent resolver starts, plus a stagger with jitter).
 *
 * Waking the agent is the host's job (`host.ts`, inert by default).
 */

import { inertFollowupHost, isPermanentDeliveryError, type DueNotice, type DueNoticeItem, type DueReason, type FollowupHost } from "./host.js"
import type { FollowupLedger, TimerEvent } from "./ledger.js"
import type { FollowUp } from "./types.js"

export interface FollowupSchedulerOptions {
  ledger: FollowupLedger
  host?: FollowupHost
  /** Make a subject re-evaluate itself (an approval engine expires lazily,
   *  so reading it flips an elapsed one). Called at the subject's expiry
   *  instant: the ledger never relies on the engine noticing. */
  touchSubject?: (subject: NonNullable<FollowUp["subject"]>) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  random?: () => number
  /** Concurrent resolver starts. */
  maxConcurrentLaunches?: number
  /** Spacing between consecutive launches in one burst. */
  launchGapMs?: number
  /** Extra random spacing, up to this. */
  jitterMs?: number
  /** A moment older than this when processed is `late`. */
  lateGraceMs?: number
  /** Wait before retrying a failed delivery, times the attempt number. */
  retryDelayMs?: number
  maxDeliveryAttempts?: number
}

export interface FollowupScheduler {
  /** Re-derive the timers from the ledger and process whatever is already
   *  due. Call once at boot, after the subject projection reconciled. */
  start(): Promise<void>
  /** Process everything due now; resolves when its notices went through the
   *  host. */
  tick(): Promise<void>
  stop(): void
}

/** `setTimeout` caps at 2^31-1 ms; farther moments re-arm in hops. */
const MAX_TIMER_MS = 2_147_000_000

export function createFollowupScheduler(opts: FollowupSchedulerOptions): FollowupScheduler {
  const { ledger } = opts
  const host = opts.host ?? inertFollowupHost
  const now = opts.now ?? Date.now
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = opts.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>))
  const random = opts.random ?? Math.random
  const maxLaunches = Math.max(1, opts.maxConcurrentLaunches ?? 2)
  const launchGapMs = opts.launchGapMs ?? 1000
  const jitterMs = opts.jitterMs ?? 500
  const lateGraceMs = opts.lateGraceMs ?? 2 * 60_000
  const retryDelayMs = opts.retryDelayMs ?? 60_000
  const maxAttempts = opts.maxDeliveryAttempts ?? 5

  let handle: unknown
  let stopped = false
  let running: Promise<void> | undefined
  let rerun = false
  /** Moments a subject check left unresolved: not re-processed before. */
  const retryAfter = new Map<string, number>()
  const offChange = ledger.onChange(() => arm())

  const sleep = (ms: number): Promise<void> =>
    ms <= 0 ? Promise.resolve() : new Promise<void>(resolve => void setTimer(resolve, ms))

  function arm(): void {
    if (stopped) return
    if (handle !== undefined) clearTimer(handle)
    handle = undefined
    const events = ledger.pendingTimerEvents()
    if (events.length === 0) return
    let next = Number.POSITIVE_INFINITY
    for (const e of events) next = Math.min(next, Math.max(e.at, retryAfter.get(e.id) ?? 0))
    const delay = Math.min(Math.max(next - now(), 0), MAX_TIMER_MS)
    handle = setTimer(() => {
      handle = undefined
      void tick()
    }, delay)
    ;(handle as { unref?: () => void } | undefined)?.unref?.()
  }

  const reasonOf = (f: FollowUp, e: TimerEvent): DueReason => {
    if (e.kind === "subject-expired") return "subject-expired"
    if (e.kind === "answer") return f.outcome === "answered" ? "answered" : "declined"
    if (f.due && "on" in f.due) return f.dueResolvedAt ? "event" : "deadline"
    return "due"
  }

  const deliver = async (owner: string | undefined, items: DueNoticeItem[]): Promise<void> => {
    const late = items.some(i => i.lateByMs > lateGraceMs)
    const notice: DueNotice = {
      ...(owner ? { owner } : {}),
      late,
      generatedAt: new Date(now()).toISOString(),
      items,
    }
    const ids = items.map(i => i.followup.id)
    try {
      let target: Awaited<ReturnType<FollowupHost["ensureAgentSession"]>>
      if (owner) {
        target = await host.ensureAgentSession(owner)
        if (!target && !host.inert) for (const id of ids) ledger.addFlag(id, "orphaned")
      }
      await host.deliverDueNotice(notice, target)
      ledger.markFired(ids, { delivered: target !== undefined || (!owner && !host.inert), late })
      for (const id of ids) retryAfter.delete(id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const permanent = isPermanentDeliveryError(err)
      for (const id of ids) {
        const attempts = ledger.recordDeliveryFailure(id, message)
        if (permanent) ledger.addFlag(id, "orphaned")
        if (permanent || attempts >= maxAttempts) {
          ledger.markFired([id], { delivered: false, late, undelivered: true })
        } else {
          retryAfter.set(id, now() + retryDelayMs * attempts)
        }
      }
    }
  }

  async function processOnce(): Promise<void> {
    // 1. Subjects whose expiry instant arrived: make them re-evaluate, so the
    //    projection records "unanswered" even if the engine never looked.
    if (opts.touchSubject) {
      for (const e of ledger.pendingTimerEvents()) {
        if (e.kind !== "subject-check" || e.at > now()) continue
        const f = ledger.get(e.id)
        if (f?.subject) {
          try {
            opts.touchSubject(f.subject)
          } catch {
            // a failing subject read never stops the clock
          }
        }
      }
    }
    // 2. Everything due now, grouped by owner: one notice each.
    const t = now()
    const byOwner = new Map<string, DueNoticeItem[]>()
    for (const e of ledger.pendingTimerEvents()) {
      if (e.kind === "subject-check") {
        // Past its instant yet still unresolved (no subject hook, or the
        // subject disagrees about the time): retry later, never fire.
        if (e.at <= t) retryAfter.set(e.id, t + retryDelayMs)
        continue
      }
      if (e.at > t || (retryAfter.get(e.id) ?? 0) > t) continue
      const f = ledger.get(e.id)
      if (!f) continue
      const item: DueNoticeItem = {
        followup: f,
        reason: reasonOf(f, e),
        dueAt: new Date(e.at).toISOString(),
        lateByMs: Math.max(0, t - e.at),
      }
      const key = e.owner ?? ""
      byOwner.set(key, [...(byOwner.get(key) ?? []), item])
    }
    if (byOwner.size === 0) return
    // 3. Launch through a bounded queue, staggered with jitter.
    const queue = [...byOwner.entries()].map(([owner, items], index) => ({ owner: owner || undefined, items, index }))
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        const job = queue[cursor++]
        if (!job) return
        await sleep(job.index * launchGapMs + Math.floor(random() * jitterMs))
        if (stopped) return
        await deliver(job.owner, job.items)
      }
    }
    await Promise.all(Array.from({ length: Math.min(maxLaunches, queue.length) }, () => worker()))
  }

  async function tick(): Promise<void> {
    if (stopped) return
    if (running) {
      rerun = true
      return running
    }
    running = (async () => {
      try {
        do {
          rerun = false
          await processOnce()
        } while (rerun && !stopped)
      } finally {
        running = undefined
        arm()
      }
    })()
    return running
  }

  return {
    start: async () => {
      stopped = false
      arm()
      await tick()
    },
    tick,
    stop: () => {
      stopped = true
      offChange()
      if (handle !== undefined) clearTimer(handle)
      handle = undefined
    },
  }
}
