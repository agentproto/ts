/**
 * The notices a cron job sends about its own health: an auto-pause, and a
 * failed `tool` run (`notify: "onFailure"`). Who is told is the job's
 * `notifyTo`, else its owner, else a session creator, else the session a
 * `prompt-session` action targets.
 */

import { createSessionMessage } from "../messaging/session-message.js"
import type { SessionsRegistry } from "../sessions/contract.js"
import type { CronJob } from "./cron-scheduler.js"
import { isLiveSession } from "../orchestration/lineage-handover.js"

/** `notifyTo`: a session id, or `label:<label>` (resolved at send time to the
 *  live session carrying that label). */
export const CRON_NOTIFY_LABEL_PREFIX = "label:"

export function normalizeCronNotifyTo(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== "string" || value.trim() === "" || value.trim() === CRON_NOTIFY_LABEL_PREFIX)
    throw new Error('cron notifyTo must be a session id or "label:<label>"')
  return value.trim()
}

export interface CronNoticeDeps {
  registry: SessionsRegistry
  /** The session a `prompt-session` action targets, if any. */
  promptTargetSessionId: (job: CronJob) => string | undefined
  /** The live session carrying a label, if any. */
  liveSessionIdForLabel: (label: string) => string | undefined
  /** True when a job's output belongs to an isolated app and must not be quoted. */
  keepOutput?: (jobId: string) => boolean
}

export function createCronNotices(deps: CronNoticeDeps): {
  notifyAutoPause: (job: CronJob, reason: string) => void
  notifyRunFailure: (job: CronJob, error: string) => boolean
} {
  /** `notifyTo` resolved now: an id as is, `label:<l>` to the live session. */
  const notifyToSession = (job: CronJob): string | undefined => {
    if (!job.notifyTo) return undefined
    return job.notifyTo.startsWith(CRON_NOTIFY_LABEL_PREFIX)
      ? deps.liveSessionIdForLabel(job.notifyTo.slice(CRON_NOTIFY_LABEL_PREFIX.length).trim())
      : job.notifyTo
  }

  /** The session told about a job's health. A job with none has nobody to tell. */
  const jobAddressee = (job: CronJob): string | undefined =>
    // An explicit `notifyTo` wins even when it resolves to nobody (a dead label): nothing is sent.
    job.notifyTo
      ? notifyToSession(job)
      : (job.ownedBy ??
        (job.createdBy?.kind === "session" ? job.createdBy.sessionId : undefined) ??
        deps.promptTargetSessionId(job))

  /** `fyi` urgency: lands in the inbox without waking anything. Best effort, a
   *  delivery failure never affects the run ledger. */
  const sendJobNotice = (
    job: CronJob,
    correlationId: string,
    text: string,
    data: Record<string, unknown>,
  ): boolean => {
    const to = jobAddressee(job)
    if (!to) return false
    try {
      const msg = createSessionMessage({
        to,
        from: { relation: "system" },
        kind: "notice",
        urgency: "fyi",
        correlationId,
        text,
        data: { jobId: job.id, ...(job.label ? { label: job.label } : {}), ...data },
      })
      void deps.registry.sendMessage(msg, { source: "cron", origin: job.id }).catch(() => {})
    } catch {
      /* oversized data / bad message: best effort */
    }
    // Sent either way (a resumed session still finds it), but only a live
    // addressee counts as having heard it.
    const desc = deps.registry.get(to)
    return desc !== undefined && isLiveSession(desc)
  }

  return {
    /** Tell the job's own session that it was auto-paused, once per pause. */
    notifyAutoPause: (job, reason) =>
      sendJobNotice(
        job,
        `cron-paused:${job.id}`,
        `Cron job ${job.label ?? job.id} was auto-paused and will not fire again until resumed (cron_update active:true): ${reason}`,
        { pausedReason: reason },
      ),
    /**
     * `prompt-session` jobs, and `notify: "onFailure"` on a `tool` or `command` job: tell the owner or
     * creator that a run failed (called once per run, so after the last retry).
     * Without it a failing job is only visible in `cron_list` and the
     * `cron:failed` event. Returns `false` when the job asked to be told and
     * nobody live could be (no `notifyTo`, owner or creator session, or an ended one), so the caller
     * can hand the failure to the operator channel; `true` otherwise.
     */
    notifyRunFailure: (job, error) => {
      // A `prompt-session` that fails is a reminder nobody received: always told.
      const reminder = job.action.kind === "prompt-session"
      if (!reminder && (job.notify !== "onFailure" || (job.action.kind !== "tool" && job.action.kind !== "command"))) return true
      // The target of a reminder that failed is no one to tell: the operator is.
      if (reminder && !job.notifyTo && !job.ownedBy && job.createdBy?.kind !== "session") return false
      // A job whose output belongs to an isolated app: say that it failed, not what the tool said.
      const kept = deps.keepOutput?.(job.id) === true
      return sendJobNotice(
        job,
        `cron-failed:${job.id}`,
        `Cron job ${job.label ?? job.id} failed${kept ? "; the text is kept with the app" : `: ${error}`}`,
        kept ? {} : { error },
      )
    },
  }
}
