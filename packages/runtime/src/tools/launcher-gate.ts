/**
 * A workflow's tool step on a built-in tool is judged for the sessions that started the run, as each of them calling the tool itself
 * would be: the same decision `withToolDenyGate` makes (`gateDaemonCall`), so a run never reaches what its sessions cannot.
 *
 * - The explicit refusals a session carried when it started the run are applied for as long as the run lives, even if the session
 *   is gone since.
 * - The written rules are asked for the session while it exists; a session that is gone is an unidentified caller (the rule
 *   that asks the owner applies), never the operator.
 */

import type { RunLauncher } from "@agentproto/run"
import type { SessionsRegistry } from "../sessions/types.js"
import { gateDaemonCall, toolDenyRefusal } from "./tool-deny-gate.js"
import { grantsJudgedFor, launchersNow } from "../sessions/launcher-grants.js"
import { toolListsAdmit } from "./tool-subset.js"
import { resolveDottedRecord, type ExposingApp } from "./session-restrictions/dotted-names.js"

/** Why the step must not run, or undefined when every launcher may call the tool. Waits when a rule asks a person. */
export async function launcherRefusal(input: {
  tool: string
  args: Record<string, unknown>
  launchers: readonly RunLauncher[] | undefined
  sessions: Pick<SessionsRegistry, "get">
}): Promise<string | undefined> {
  // The launchers as they are now and the setting, read once for the call.
  const now = await launchersNow(input.launchers, input.sessions)
  // The explicit refusals of every session come first: a question to a person is asked only for a step none of them refuses.
  for (const l of now.launchers) {
    const refused = toolDenyRefusal(grantsJudgedFor(l, input.tool, now.mode), input.tool, l.sessionId)
    if (refused) return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId}): ${refused.reason}`
  }
  for (const l of now.launchers) {
    const here = input.sessions.get(l.sessionId) !== undefined
    const answer = await gateDaemonCall({
      name: input.tool,
      input: input.args,
      grants: grantsJudgedFor(l, input.tool, now.mode),
      sessionId: here ? l.sessionId : undefined,
      grantsSessionId: l.sessionId,
    })
    if (answer === undefined) continue
    let reason = ""
    try { reason = String((JSON.parse(answer.content[0]?.text ?? "{}") as { reason?: unknown }).reason ?? "") } catch { /* the refusal still stands */ }
    return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId})${reason !== "" ? `: ${reason}` : ""}`
  }
  return undefined
}

/**
 * A session may be limited on purpose to start a workflow whose steps use other tools, so a tool outside its surface lists
 * (`allowTools`, `denyTools`, a profile) does not refuse the step; the step is only reported. Returns the line to report, if any.
 */
export function surfaceNote(input: { tool: string; /** The names the tool is reachable under; the step is reported only when none of them is admitted. */ names?: readonly string[]; launchers: readonly RunLauncher[] | undefined; sessions: Pick<SessionsRegistry, "get">; /** The apps a name written with dots is resolved against, as the gateway resolves a session's lists. */ apps?: () => readonly ExposingApp[] }): string | undefined {
  for (const l of input.launchers ?? []) {
    const recorded = input.sessions.get(l.sessionId)?.toolRestrictions
    if (recorded === undefined) continue
    const r = input.apps === undefined ? recorded : resolveDottedRecord(recorded, input.apps)
    const lists = { ...(r.allowTools ? { allowTools: new Set(r.allowTools) } : {}), ...(r.denyTools ? { denyTools: new Set(r.denyTools) } : {}) }
    if (!(input.names ?? [input.tool]).some(n => toolListsAdmit(n, lists))) return `tool "${input.tool}" is outside the tool lists of the session that started this run (${l.sessionId}); the step runs, because only explicit refusals refuse a step`
  }
  return undefined
}
