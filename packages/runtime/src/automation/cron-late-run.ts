import type { Cron } from "croner"
import { planMissedFire } from "../cron/missed-fire.js"
import type { CronJob } from "./cron-scheduler.js"

/** The next scheduled fire time from a croner instance, or undefined when none. */
export function nextFireDate(cron: Cron): Date | undefined {
  return cron.nextRun() ?? undefined
}

/**
 * Capture the scheduled slot for a run before the schedule is advanced.
 * Manual runs are not tied to a slot, so the previous scheduled slot stays on record.
 */
export function markRunStart(
  job: Pick<CronJob, "nextRunAt" | "lastScheduledAt" | "lastRunAt" | "lastTrigger">,
  trigger: "schedule" | "manual",
  startedAt: string,
): string | undefined {
  const scheduledAt = trigger === "schedule" ? job.nextRunAt : undefined
  if (trigger === "schedule") job.lastScheduledAt = scheduledAt
  job.lastRunAt = startedAt
  job.lastTrigger = trigger
  return scheduledAt
}

/**
 * Apply missed-fire catch-up policy when a job is loaded after downtime.
 * Returns the cron instance to keep (or undefined when the job was retired).
 */
export function applyMissedFireOnLoad(
  job: CronJob,
  inst: Cron,
  loadedAt: Date,
): Cron | undefined {
  const storedNext = job.nextRunAt ? new Date(job.nextRunAt) : null
  if (storedNext && storedNext <= loadedAt) {
    const plan = planMissedFire(job, storedNext, loadedAt)
    if (plan.action === "fire") {
      // Keep the overdue slot: the first tick fires it once, then the run
      // advances nextRunAt (recurring) or retires the job (one-shot).
      return inst
    }
    if (plan.action === "advance") {
      job.nextRunAt = nextFireDate(inst)?.toISOString()
      return inst
    }
    job.active = false
    job.finished = true
    job.pausedReason = plan.reason
    job.nextRunAt = undefined
    inst.stop()
    return undefined
  }
  if (!storedNext) {
    job.nextRunAt = nextFireDate(inst)?.toISOString()
  }
  return inst
}
