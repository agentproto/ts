import type { CronRunTrigger } from "./cron-action.js"

/** Emitted by CronScheduler when a job fires (before the action runs). */
export interface CronFiredEvent {
  trigger?: CronRunTrigger
  type: "cron:fired"
  jobId: string
  label?: string
  ts: string
}

/** Emitted by CronScheduler when a job action completes successfully. */
export interface CronSucceededEvent {
  trigger?: CronRunTrigger
  type: "cron:succeeded"
  jobId: string
  label?: string
  summary: string
  ts: string
}

/** Emitted by CronScheduler when a job action fails. */
export interface CronFailedEvent {
  trigger?: CronRunTrigger
  type: "cron:failed"
  jobId: string
  label?: string
  error: string
  ts: string
  declared?: boolean // the run's session declared it and no live session heard: the operator webhook relays it
  unaddressed?: boolean // an `onFailure` job with nobody to tell: the operator webhook relays it
}

/**
 * Emitted by CronScheduler when a job trips its health threshold: `N`
 * consecutive non-productive runs (default 2, per-job
 * `maxConsecutiveFailures`) pause the job (`active:false` + `pausedReason`)
 * instead of letting it keep firing into a wall. `lastOutcome` is the run
 * that tripped it; `consecutiveFailures` is the count at trip time (mirrors
 * the job's own counter and `cron_list`'s `health`). Rides the same bus
 * fan-out as every other cron event, so a global notify URL relays it.
 */
export interface CronUnhealthyEvent {
  type: "cron:unhealthy"
  jobId: string
  label?: string
  /** Consecutive non-productive runs at the moment the job was paused. */
  consecutiveFailures: number
  /** The real outcome of the run that tripped the threshold. */
  lastOutcome: "produced" | "empty" | "errored" | "timeout"
  /** Human-readable pause reason now stored on the job. */
  reason: string
  ts: string
}
