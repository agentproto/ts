/**
 * Who started a workflow run, kept with the run.
 *
 * A run keeps the distinct sessions that started it and then restarted it (a retry, a resume), each as the daemon knew it at that
 * moment: whether it was proved, and the explicit tool refusals it carried. Every tool step of the run is judged for each of them,
 * so a run never has more rights than the sessions behind it. The list is written with the run and read back after a restart;
 * it is never read from the workflow's inputs or from an environment.
 */

import { currentRunLaunchers } from "./run-launchers-context.js"
import type { RunLauncher, WorkflowRun } from "@agentproto/run"
import { sessionProvedForLaunch } from "../approvals/app-calls/launch.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { inheritedRefusalsOf } from "../sessions/inherited-refusals.js"
import { mergedLauncher } from "../sessions/launcher-grants.js"
import { appSessionOf } from "../apps/session-refusals/lookup.js"
import { encodeAppBoundary } from "../apps/boundary.js"

/** One session as the daemon knows it now. */
export function launcherOf(registry: Pick<SessionsRegistry, "get">, sessionId: string): RunLauncher {
  const row = registry.get(sessionId)
  const grants = row?.toolDenyGrants
  const inherited = inheritedRefusalsOf(sessionId, id => registry.get(id))
  const denyTools = row?.toolRestrictions?.denyTools
  const app = appSessionOf(sessionId)?.boundary
  return {
    sessionId,
    proved: sessionProvedForLaunch(sessionId),
    ...(grants !== undefined && grants.length > 0 ? { denyGrants: grants } : {}),
    ...(inherited.length > 0 ? { inheritedDenyGrants: inherited } : {}),
    ...(denyTools !== undefined && denyTools.length > 0 ? { denyTools: [...denyTools] } : {}),
    ...(app !== undefined ? { appBoundary: encodeAppBoundary(app) } : {}),
  }
}

/**
 * The fields a run record carries for its launchers. `prior` and `priorCaller` are what the run being retried had (a run written
 * before launchers existed has only `priorCaller`); `newCaller` is the session that starts or retries now, if any.
 * `callerSessionId` keeps its meaning: the session to notify.
 */
export function callerFields(
  registry: Pick<SessionsRegistry, "get">,
  prior: readonly RunLauncher[] | undefined,
  priorCaller: string | undefined,
  newCaller: string | undefined,
  callerApp?: WorkflowRun["callerApp"],
): { callerSessionId?: string; launchers?: RunLauncher[]; callerApp?: WorkflowRun["callerApp"] } {
  const list = [...(prior ?? (priorCaller !== undefined ? [launcherOf(registry, priorCaller)] : []))]
  // A session already listed keeps every refusal of both copies (`mergedLauncher`), so a fresher snapshot is never dropped.
  const add = (l: RunLauncher): void => {
    const i = list.findIndex(x => x.sessionId === l.sessionId)
    if (i === -1) list.push(l)
    else list[i] = mergedLauncher(list[i]!, l)
  }
  // A run opened from inside a step of another run acts for every session behind that run too, with all it carried (only the
  // context's `gone` flag is left out: it is a fact of the moment, not of the launcher).
  for (const { gone: _gone, ...l } of currentRunLaunchers() ?? []) add(l)
  if (newCaller !== undefined) add(launcherOf(registry, newCaller))
  const caller = newCaller ?? priorCaller
  return { ...(caller !== undefined ? { callerSessionId: caller } : {}), ...(list.length > 0 ? { launchers: list } : {}), ...(callerApp !== undefined ? { callerApp } : {}) }
}
