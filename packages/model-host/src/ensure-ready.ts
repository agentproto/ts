/**
 * Waits for a target to become ready while keeping it held, and enforces the
 * wait limits. This is where the S1 lessons meet: repeat wake pings, pin min
 * replicas, expose the metric, cancel a queue that waits too long, and report
 * an interrupted start as such.
 */
import { ModelHostError } from "./errors"
import { DEFAULT_LEASE_STRATEGY, planHold, type LeaseBook, type LeaseStrategy } from "./lease"
import { scaleTo, type ServeDriver } from "./service"
import type { Target } from "./target"

export interface Clock {
  nowMs(): number
  sleep(ms: number): Promise<void>
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  sleep: ms => new Promise(r => setTimeout(r, ms)),
}

export interface EnsureReadyOptions {
  driver: ServeDriver
  target: Target
  /** Leases in `book` are keyed on `target.id` (not on the deployment reference). */
  book: LeaseBook
  clock: Clock
  requestId: string
  /** Give up on a host queue after this long (seconds); the pending wake is cancelled. */
  queueTimeoutSeconds: number
  /** Give up on the whole wake after this long (seconds). Default 3 x queue timeout + 1800. */
  totalTimeoutSeconds?: number
  /** True when another rung follows: then `target.hostWaitSeconds` bounds the queue. */
  hasNextRung?: boolean
  pollSeconds?: number
  strategy?: LeaseStrategy
}

export interface EnsureReadyResult {
  waitedSeconds: number
  pings: number
  queuedSeconds: number
}

export async function ensureReady(o: EnsureReadyOptions): Promise<EnsureReadyResult> {
  const strategy = o.strategy ?? DEFAULT_LEASE_STRATEGY
  const poll = (o.pollSeconds ?? 5) * 1000
  const start = o.clock.nowMs()
  const total = (o.totalTimeoutSeconds ?? o.queueTimeoutSeconds * 3 + 1800) * 1000
  let lastPing: number | undefined
  let metricAlive: boolean | undefined
  let pings = 0
  let queuedMs = 0
  let lastLoop = start
  let idleSince: number | undefined
  let startingMs = 0
  const queueLimitSeconds =
    o.hasNextRung && o.target.hostWaitSeconds !== undefined
      ? Math.min(o.target.hostWaitSeconds, o.queueTimeoutSeconds)
      : o.queueTimeoutSeconds

  for (;;) {
    const now = o.clock.nowMs()
    const st = await o.driver.state(o.target)
    if (st.phase === "queued") queuedMs += now - lastLoop
    if (st.phase === "initializing" || st.phase === "starting") startingMs += now - lastLoop
    lastLoop = now

    if (st.phase === "ready") {
      return { waitedSeconds: Math.round((now - start) / 1000), pings, queuedSeconds: Math.round(queuedMs / 1000) }
    }
    if (st.interrupted) {
      await o.driver.cancelPending(o.target)
      throw new ModelHostError("standby_interrupted", { targetId: o.target.id, detail: `after ${Math.round((now - start) / 1000)} s` })
    }
    if (queuedMs > queueLimitSeconds * 1000) {
      await o.driver.cancelPending(o.target)
      throw new ModelHostError("host_queue_timeout", {
        targetId: o.target.id,
        detail: `queued ${Math.round(queuedMs / 1000)} s (limit ${queueLimitSeconds} s)`,
      })
    }
    const startLimit = o.target.startTimeoutSeconds
    if (startLimit !== undefined && startingMs > startLimit * 1000) {
      // a real stop, not a release: a machine stuck while starting keeps billing
      await o.driver.cancelPending(o.target)
      await o.driver.stop(o.target)
      throw new ModelHostError("provider_unavailable", {
        targetId: o.target.id,
        detail: `start timeout: ${Math.round(startingMs / 1000)} s in initializing/starting (limit ${startLimit} s), machine stopped`,
      })
    }
    if (now - start > total) {
      await o.driver.cancelPending(o.target)
      throw new ModelHostError("host_queue_timeout", { targetId: o.target.id, detail: "total wake timeout" })
    }
    if (st.phase === "failed") throw new ModelHostError("provider_unavailable", { targetId: o.target.id, detail: st.detail })

    const actions = planHold(
      o.book,
      o.target.id,
      now,
      { phase: st.phase, minReplicas: st.minReplicas, lastPingAtMs: lastPing, idleSinceMs: idleSince, metricAlive },
      strategy,
    )
    for (const a of actions) {
      if (a.kind === "wake_ping") {
        try {
          await o.driver.wakePing(o.target, { requestId: o.requestId })
        } catch (e) {
          // A sleeping target answering 503 + Retry-After means "I am waking up" (measured: one ping
          // may be ignored). That is not a failure: the ping is repeated at the next due time.
          if (!(e instanceof ModelHostError && e.code === "wake_in_progress")) throw e
        }
        lastPing = now
        pings++
      } else if (a.kind === "set_min_replicas") {
        await scaleTo(o.driver, o.target, a.value)
      } else if (a.kind === "set_lease_metric") {
        await o.driver.setLeaseMetric?.(o.target, a.alive)
        metricAlive = a.alive
      } else if (a.kind === "stop") {
        await o.driver.stop(o.target)
      }
    }
    if (o.book.active(o.target.id, now).length === 0) {
      throw new ModelHostError("invalid_request", { message: "no live lease while waiting for the target", targetId: o.target.id })
    }
    await o.clock.sleep(poll)
  }
}
