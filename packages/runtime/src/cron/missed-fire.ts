/**
 * What loading a job whose stored `nextRunAt` already passed must do. Split out
 * of `cron-scheduler.ts` (whose size is capped by the runtime freeze) but kept
 * re-exported there, so `planMissedFire` stays part of that module's surface.
 */

import type { CronJob } from "../automation/cron-scheduler.js"

/** A missed recurring slot older than this is not caught up (14 days — the
 *  23/11 → 04/12 outage was ~11.7 days). */
export const DEFAULT_CATCH_UP_WINDOW_MS = 14 * 24 * 60 * 60 * 1000

/** Should a recurring job whose stored `nextRunAt` already passed (daemon
 *  down) fire once at load instead of skipping to its next slot? */
export function shouldCatchUpMissedFire(job: CronJob, storedNext: Date, now: Date): boolean {
  if (!job.recurring || job.catchUp === false) return false
  const defaultOn = job.action.kind === "command" || job.action.kind === "tool"
  if (!(job.catchUp === true || defaultOn)) return false
  const lateness = now.getTime() - storedNext.getTime()
  return lateness >= 0 && lateness <= (job.catchUpWindowMs ?? DEFAULT_CATCH_UP_WINDOW_MS)
}

/** What loading a job whose stored `nextRunAt` already passed must do. */
export type MissedFirePlan =
  /** Keep the overdue slot: the first tick fires it once. */
  | { action: "fire" }
  /** Recompute the next slot from the cron expression (a missed recurring slot). */
  | { action: "advance" }
  /** Deactivate it as missed — never re-arm it to a future slot. */
  | { action: "missed"; reason: string }

/**
 * Decide what a job whose stored `nextRunAt` already passed should do at load.
 *
 * A ONE-SHOT reminder is the trap this exists for: its cron expression names a
 * single date with no year (`0 10 24 12 *`), so recomputing "the next
 * occurrence" after that date has passed yields the SAME date one year later.
 * The job would sit active with a `nextRunAt` a year out and never fire while
 * the daemon was merely down at the scheduled instant. So a one-shot is never
 * re-armed: if its slot is recent enough it keeps the overdue slot and fires
 * once on the first tick (a late reminder beats a silent one); if it is older
 * than the catch-up window (or opted out with `catchUp: false`) it is retired
 * as missed. Recurring jobs keep their existing catch-up behaviour.
 */
export function planMissedFire(job: CronJob, storedNext: Date, now: Date): MissedFirePlan {
  if (job.recurring) {
    return shouldCatchUpMissedFire(job, storedNext, now) ? { action: "fire" } : { action: "advance" }
  }
  const lateness = now.getTime() - storedNext.getTime()
  const window = job.catchUpWindowMs ?? DEFAULT_CATCH_UP_WINDOW_MS
  if (job.catchUp === false || lateness > window) {
    return { action: "missed", reason: `missed one-shot scheduled for ${storedNext.toISOString()}` }
  }
  return { action: "fire" }
}
