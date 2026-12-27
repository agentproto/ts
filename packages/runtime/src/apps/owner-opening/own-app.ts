/**
 * Reads open only for the run or the session of the route's OWN app. The run or session named must belong to that app by the host's own
 * record (the run record, the session record), never by what the page says. An id that is unknown, of another app or of no app at all gets
 * the same answer: closed.
 */

import { isSameApp } from "@agentproto/apps"

import { appSessionOf, sourceWith } from "../session-refusals/lookup.js"

type RecordKind = "run" | "appRun" | "session"

/** The reads that name one run or one session, the argument that names it, and the host record that says which app it belongs to. */
export const OWN_APP_READS: Readonly<{ [tool: string]: { readonly field: string; readonly record: RecordKind } }> = {
  app_status: { field: "appRunId", record: "appRun" },
  workflow_status: { field: "runId", record: "run" },
  workflow_artifact_get: { field: "runId", record: "run" },
  agent_output: { field: "sessionId", record: "session" },
  app_session_events: { field: "sessionId", record: "session" },
  session_artifact_list: { field: "sessionId", record: "session" },
}

/** Why this call does not reach the route's own app (a fixed word), or undefined when the run or session belongs to it. */
export function ownAppProblem(tool: string, args: Record<string, unknown>, appId: string): string | undefined {
  const spec = OWN_APP_READS[tool]
  if (spec === undefined) return undefined
  const id = args[spec.field]
  if (typeof id !== "string" || id === "") return "own_app_id_missing"
  let owner: string | undefined
  if (spec.record === "session") owner = appSessionOf(id)?.boundary.appId
  else {
    const source = sourceWith(appId)
    owner = spec.record === "run" ? source?.appOfRun(id) : source?.appOfAppRun(id)
  }
  return owner !== undefined && isSameApp(owner, appId) ? undefined : "not_own_app"
}
