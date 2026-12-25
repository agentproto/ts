/**
 * A workflow's tool step on a built-in tool is judged for the sessions that started the run, as each of them calling the tool itself
 * would be: the same decision `withToolDenyGate` makes (`gateDaemonCall`), so a run never reaches what its sessions cannot.
 *
 * - The explicit refusals a session carried when it started the run are applied for as long as the run lives, even if the session
 *   is gone since.
 * - The written rules are asked for the session while it exists; a session that is gone is an unidentified caller (the rule
 *   that asks the owner applies), never the operator. `listsRefusal`, asked first, already refuses a step whose session is gone, unless the run is a workflow an installed app declares.
 * - A tool declared `approve` asks a person once per step, after every launcher's rules let it through: in the name of the first
 *   launcher (unidentified when it is gone), or with no session for a run nobody started.
 */

import type { RunLauncher } from "@agentproto/run"
import type { SessionsRegistry } from "../sessions/types.js"
import { gateDaemonCall, nativeApprovalAnswer, toolDenyRefusal, type GateAnswer } from "./tool-deny-gate.js"
import { grantsJudgedFor, launchersNow } from "../sessions/launcher-grants.js"
import { toolListsAdmit } from "./tool-subset.js"
import { effectiveToolLists } from "./session-restrictions/restrictions.js"
import { resolveDottedNames, resolveDottedRecord, type ExposingApp } from "./session-restrictions/dotted-names.js"

/** Why the step must not run, or undefined when every launcher may call the tool. Waits when a rule asks a person. */
export async function launcherRefusal(input: {
  tool: string
  args: Record<string, unknown>
  launchers: readonly RunLauncher[] | undefined
  sessions: Pick<SessionsRegistry, "get">
}): Promise<string | undefined> {
  // A run nobody started: only a tool declared `approve` is judged, with no session.
  if ((input.launchers ?? []).length === 0) return nativeRefusal(input.tool, await nativeApprovalAnswer({ name: input.tool, input: input.args, entry: "workflow" }))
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
      // Asked once below for the step, not once per launcher.
      nativeApproval: false,
    })
    if (answer === undefined) continue
    const reason = reasonOf(answer)
    return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId})${reason !== "" ? `: ${reason}` : ""}`
  }
  const first = now.launchers[0]
  const here = first !== undefined && input.sessions.get(first.sessionId) !== undefined
  const native = await nativeApprovalAnswer({
    name: input.tool,
    input: input.args,
    ...(first === undefined ? {} : here ? { sessionId: first.sessionId } : { unidentified: first.sessionId }),
    entry: "workflow",
  })
  return nativeRefusal(input.tool, native)
}

function nativeRefusal(tool: string, answer: GateAnswer): string | undefined {
  if (answer === undefined) return undefined
  const reason = reasonOf(answer)
  return `tool "${tool}" needs an approval on every call${reason !== "" ? `: ${reason}` : ""}`
}

function reasonOf(answer: NonNullable<GateAnswer>): string {
  try { return String((JSON.parse(answer.content[0]?.text ?? "{}") as { reason?: unknown }).reason ?? "") } catch { return "" }
}

/**
 * A workflow tool step (a daemon tool or a tool an app bundles) outside the recorded lists (allowTools, denyTools, profile) of a
 * session that started the run is refused, as the same session calling the tool through `createGuardedToolCall` would be. A tool
 * reachable under several names (`names`) is refused when any of them is denied, and otherwise admitted by the allow list and the
 * profile when one of them is: denying one name is enough to refuse the tool. A session that is gone is refused too; with no starting
 * session at all, nothing is refused.
 *
 * A workflow an installed app declares (`declared`) was not written by the session that launched it: its steps are the path the app
 * sanctions, and an app's own agent is often limited on purpose to launching them. For such a run only the deny list refuses a step;
 * a step outside the allow list or the profile is reported through `note` and runs, and a launcher that is gone does not refuse it
 * for its lists: the deny list it carried at launch (`RunLauncher.denyTools`) still refuses here, and the explicit refusals it
 * carried are still applied by `launcherRefusal`.
 */
export function listsRefusal(input: { tool: string; /** The names the tool is reachable under; defaults to `tool`. */ names?: readonly string[]; launchers: readonly RunLauncher[] | undefined; sessions: Pick<SessionsRegistry, "get">; /** The apps a name written with dots is resolved against, as the gateway resolves a session's lists. */ apps?: () => readonly ExposingApp[]; /** The run's workflow is one an installed app declares; `note` is told of a step it lets through. */ declared?: boolean; note?: (line: string) => void }): string | undefined {
  for (const l of input.launchers ?? []) {
    const row = input.sessions.get(l.sessionId)
    const names = input.names ?? [input.tool]
    // A declared workflow outlives the agent that launched it: the deny list it carried at launch still refuses (the explicit
    // refusals are applied by `launcherRefusal`), the rest of its lists can no longer be read.
    if (row === undefined && input.declared === true) {
      // A name written with dots is resolved against the apps, as for a session still here.
      const carried = l.denyTools === undefined ? undefined : input.apps === undefined ? new Set(l.denyTools) : resolveDottedNames(new Set(l.denyTools), input.apps, "deny")
      const denied = names.find(n => carried?.has(n))
      if (denied !== undefined) return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId}): "${denied}" is in the deny list the session carried when it started the run (denyTools)`
      continue
    }
    // A session that is gone has no recorded lists to apply: refused, as a cron created by it is.
    if (row === undefined) return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId}): the session no longer exists, so its tool lists cannot be read`
    const recorded = row.toolRestrictions
    const lists = effectiveToolLists({}, recorded === undefined || input.apps === undefined ? recorded : resolveDottedRecord(recorded, input.apps))
    // A deny on any of the names refuses the tool: it is the same tool under each of them.
    const denied = names.find(n => lists.denyTools?.has(n))
    if (denied !== undefined) return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId}): "${denied}" is in the deny list recorded for the session (denyTools)`
    if (names.some(n => toolListsAdmit(n, { allowTools: lists.allowTools }))) continue
    // A declared workflow: the allow list and the profile give way to the app's declared steps.
    if (input.declared === true) {
      input.note?.(`tool "${input.tool}" is outside the allow list or profile of the session that started this run (${l.sessionId}); the step runs, because the workflow is one an installed app declares`)
      continue
    }
    return `tool "${input.tool}" is refused to the session that started this run (${l.sessionId}): is outside the tool lists recorded for the session (allowTools/denyTools/profile)`
  }
  return undefined
}
