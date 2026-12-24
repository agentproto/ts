/**
 * Whom a scheduled job acts for. A routine an installed app declares fires with no request behind it; for an app served on its own
 * origin the job then acts as that app. Only the job the registrar made for that routine, with exactly the action the routine's
 * definition builds now (`RoutineRegistrar.actingApp`), has that identity: a job edited through `cron_update` or `PATCH /cron/:id`, or
 * renamed, has none. A fire a request asks for (`cron_run`) is the request's, and an app that is not isolated is left as it always was.
 */
import { anyIsolated, inRequest, isIsolatedApp } from "../apps/isolated/reach.js"
import type { CronJob } from "../automation/cron-scheduler.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"
import type { SessionEvent, SessionEventBus } from "../sessions/event-bus.js"
import { isolatedAppRefusal } from "../apps/isolated/reach.js"
import { withRunApp } from "../orchestration/run-launchers-context.js"

export interface RoutineJobDeps {
  /** `RoutineRegistrar.actingApp`. */
  actingApp: (job: CronJob) => string | undefined
}

export function runRoutineJob<T>(job: CronJob, fn: () => Promise<T>, deps: RoutineJobDeps): Promise<T> {
  if (inRequest() || job.createdBy?.kind !== "system") return fn()
  const app = deps.actingApp(job)
  return app !== undefined && isIsolatedApp(app) ? withRunApp(app, fn) : fn()
}

export interface OutputDeps {
  appOfJob: (jobId: string) => string | undefined
  /** `RoutineRegistrar.settled`. */
  settled: () => boolean
}

/**
 * Whose output a job's records hold: `{ app }` for a job made for an app's routine, `"unknown"` for a job that may be one but whose
 * app is not known yet (the history is read back from disk before the registrar's first pass), `undefined` for any other job.
 * `job` is undefined for a run whose job is gone.
 */
export function outputOwner(jobId: string, job: CronJob | undefined, deps: OutputDeps): { app: string } | "unknown" | undefined {
  const app = deps.appOfJob(jobId)
  if (app !== undefined) return isIsolatedApp(app) ? { app } : undefined
  if (deps.settled() || !anyIsolated()) return undefined
  return job === undefined || (job.createdBy?.kind === "system" && job.label?.startsWith("routine:")) ? "unknown" : undefined
}

const KEPT = "output kept with the app"

/** The event as it is announced: for a job whose output is an isolated app's, the text is replaced and the outcome stays. */
export function announcedEvent(ev: SessionEvent, owner: (jobId: string) => ReturnType<typeof outputOwner>): SessionEvent {
  if (ev.type === "cron:succeeded") return owner(ev.jobId) === undefined ? ev : { ...ev, summary: KEPT }
  if (ev.type === "cron:failed") return owner(ev.jobId) === undefined ? ev : { ...ev, error: KEPT }
  return ev
}

/** What the scheduler and its readers need from the registrar, as one set: whom a job acts for, what is announced, what is read back. */
export function routineJobGuards(registrar: () => RoutineRegistrar | undefined, jobOf: (jobId: string) => CronJob | undefined) {
  const ownerOf = (jobId: string) => outputOwner(jobId, jobOf(jobId), { appOfJob: id => registrar()?.appOfJob(id), settled: () => registrar()?.settled() === true })
  return {
    runForJob: <T>(job: CronJob, fn: () => Promise<T>): Promise<T> => runRoutineJob(job, fn, { actingApp: j => registrar()?.actingApp(j) }),
    announceOn: (bus: SessionEventBus): SessionEventBus => ({ ...bus, emit: ev => bus.emit(announcedEvent(ev, ownerOf)) }),
    /** For a caller of the scheduler's readers: true when the job's returned text is not for this caller. */
    hidden: (jobId: string): boolean => { const o = ownerOf(jobId); return o === "unknown" || (o !== undefined && isolatedAppRefusal(o.app) !== undefined) },
  }
}
