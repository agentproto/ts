/**
 * What a cron job made by the session of an app may do. A job fires from the daemon's own timer, outside the app's boundary and
 * after the session may be gone, so it is limited to actions that keep the boundary: see each kind below. The app is recorded on
 * the job when it is made: the session's own record can be erased while the job lives on.
 */

import { boundaryFromMeta, type AppBoundary } from "../boundary.js"
import { appSessionOf } from "./lookup.js"
import { agentStartRefusal } from "./refusal.js"

type Creator = { kind: string; sessionId?: string } | undefined
interface Action { kind: string; tool?: string; inputs?: Record<string, unknown>; sessionId?: string; agent?: string }
interface Rows { get?(id: string): { readonly meta?: Readonly<Record<string, string>> | undefined } | undefined }

/** The boundary of the app whose session made the job; `null` when it was no app's; undefined when that cannot be told any more. */
export type JobApp = AppBoundary | null | undefined
interface Job { createdBy?: Creator; creatorApp?: AppBoundary | null }

/**
 * The tools whose call from a job is confined without a caller: the agents of the app's own run get the app's boundary,
 * `agent_start` the creator's. Not a workflow: its tool steps are judged for the session that started it, and a job has none.
 */
const JOB_TOOLS: ReadonlySet<string> = new Set(["agent_start", "app_run"])

/** What `creator` is now, to record on a job. */
export function appOfCreator(creator: Creator, rows: Rows): JobApp {
  if (creator?.kind !== "session" || creator.sessionId === undefined) return null
  const row = rows.get?.(creator.sessionId)
  const boundary = boundaryFromMeta(row?.meta) ?? appSessionOf(creator.sessionId)?.boundary
  return boundary ?? (row === undefined ? undefined : null)
}

/** What a job recorded, else (a job made before it was recorded) what its creator is now. */
export function appOfJob(job: Job, rows: Rows): JobApp {
  return job.creatorApp !== undefined ? job.creatorApp : appOfCreator(job.createdBy, rows)
}

/** The same rule as for an agent the session starts itself; a job outlives the session, so it is judged for the app the job recorded. */
function startRefusal(app: AppBoundary, who: string, fields: Record<string, unknown>): string | undefined {
  const why = agentStartRefusal(app, fields)
  return why === undefined ? undefined : `${who} cannot start this agent: ${why}`
}

/** Why this action is refused in a job of `app`, or undefined. Asked when the job is written and again each time it fires. */
export function appCronRefusal(app: JobApp, action: Action): string | undefined {
  if (!app) return undefined
  const who = `a cron job made by a session of app '${app.appId}'`
  switch (action.kind) {
    case "agent":
      return startRefusal(app, who, { ...action })
    case "tool":
      if (action.tool === undefined || !JOB_TOOLS.has(action.tool)) return `${who} can only call ${[...JOB_TOOLS].join(", ")}`
      if (action.tool === "agent_start") return startRefusal(app, who, action.inputs ?? {})
      return action.tool === "app_run" && action.inputs?.appId !== app.appId ? `${who} can only run that app` : undefined
    case "prompt-session":
      return action.sessionId !== undefined && appSessionOf(action.sessionId)?.boundary.appId === app.appId
        ? undefined
        : `${who} can only prompt a session of that app, named by its id`
    default:
      return `${who} cannot run a command`
  }
}

/** Throws when this action may not be in a job of `app`. */
export function assertAppJob(app: JobApp, action: Action): void {
  const why = appCronRefusal(app, action)
  if (why !== undefined) throw new Error(why)
}

/** Judges a job about to fire, and gives the boundary the agent it starts must have. Throws when it may not run. */
export function admitFire(job: Job & { action: Action }, rows: Rows): AppBoundary | undefined {
  const app = appOfJob(job, rows)
  if (app === undefined) {
    throw new Error(`the session that made this job (${job.createdBy?.sessionId ?? "unknown"}) no longer exists, so whether it belonged to an app cannot be told: create the job again`)
  }
  assertAppJob(app, job.action)
  return app ?? undefined
}

/** The jobs the caller may see: the session of an app sees its app's. */
export function jobsForCaller<J extends Job>(callerSessionId: string | undefined, jobs: J[], rows: Rows): J[] {
  const app = appSessionOf(callerSessionId)?.boundary.appId
  return app === undefined ? jobs : jobs.filter(job => appOfJob(job, rows)?.appId === app)
}

/** The same for the fire history, which outlives a job: the session of an app names one of its app's jobs that still exists. */
export function appJobRunsRefusal(callerSessionId: string | undefined, job: Job | undefined, rows: Rows): string | undefined {
  const app = appSessionOf(callerSessionId)?.boundary.appId
  if (app === undefined || (job !== undefined && appOfJob(job, rows)?.appId === app)) return undefined
  return `a session of app '${app}' reads the runs of one job at a time: give the \`jobId\` of a job of that app`
}

/** Why the calling session may not read, change, delete or fire this job, or undefined. The session of an app only reaches its app's jobs. */
export function appJobRefusal(callerSessionId: string | undefined, jobOf: () => Job | undefined, rows: Rows): string | undefined {
  const app = appSessionOf(callerSessionId)?.boundary.appId
  if (app === undefined) return undefined
  const job = jobOf()
  // An unknown job: the scheduler's own error says so.
  if (job === undefined) return undefined
  return appOfJob(job, rows)?.appId === app ? undefined : `a session of app '${app}' can only act on the cron jobs of that app`
}
