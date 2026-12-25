/**
 * What a cron job made by the session of an app may do. A job fires from the daemon's own timer, outside the app's boundary and
 * after the session may be gone, so it is limited to actions that keep the boundary: see each kind below.
 */

import type { AppBoundary } from "../boundary.js"
import { appSessionOf } from "./lookup.js"

type Creator = { kind: string; sessionId?: string } | undefined
interface Action { kind: string; tool?: string; sessionId?: string; agent?: string }

/** The tools whose call from a job is confined without a caller: an app's run gets the app's own boundary, `agent_start` the creator's. */
const JOB_TOOLS: ReadonlySet<string> = new Set(["agent_start", "app_run", "workflow_run_file"])

const creatorSession = (creator: Creator): string | undefined => (creator?.kind === "session" ? creator.sessionId : undefined)

/** Why this action is refused in a job `creator` made, or undefined. Asked when the job is written and again each time it fires. */
export function appCronRefusal(creator: Creator, action: Action): string | undefined {
  const app = appSessionOf(creatorSession(creator))?.boundary.appId
  if (app === undefined) return undefined
  const who = `a cron job made by a session of app '${app}'`
  switch (action.kind) {
    case "agent":
      return undefined
    case "tool":
      return action.tool !== undefined && JOB_TOOLS.has(action.tool) ? undefined : `${who} can only call ${[...JOB_TOOLS].join(", ")}`
    case "prompt-session":
      return action.sessionId !== undefined && appSessionOf(action.sessionId)?.boundary.appId === app
        ? undefined
        : `${who} can only prompt a session of that app, named by its id`
    default:
      return `${who} cannot run a command`
  }
}

/** Why the calling session may not change, delete or fire this job, or undefined. The session of an app only reaches its app's jobs. */
export function appJobRefusal(callerSessionId: string | undefined, jobOf: () => { createdBy?: Creator } | undefined): string | undefined {
  const app = appSessionOf(callerSessionId)?.boundary.appId
  if (app === undefined) return undefined
  const job = jobOf()
  // An unknown job: the scheduler's own error says so.
  if (job === undefined) return undefined
  return appSessionOf(creatorSession(job.createdBy))?.boundary.appId === app ? undefined : `a session of app '${app}' can only act on the cron jobs of that app`
}

/** The boundary an agent started by this job gets, when the session of an app made the job. */
export function boundaryOfJob(job: { createdBy?: Creator }): AppBoundary | undefined {
  return appSessionOf(creatorSession(job.createdBy))?.boundary
}
