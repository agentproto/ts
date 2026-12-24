/**
 * A daemon tool listed in an app's `ui.tools`, reached through the app tool route for a session.
 *
 * The route hands the call to the daemon's internal server, which knows no session, so neither the session's explicit refusals nor
 * the rules written for it would be read. Here the call is judged as if the session had called the tool itself (`gateDaemonCall`:
 * its refusals, the action gate, then the written rules, asked and held when a rule says ask). A call with no session behind it
 * (a panel the operator opened, a link, a device) is not judged here and is unchanged.
 */

import type { Grant } from "@agentproto/policy"
import { installedActionGate } from "../permissions/action-gate.js"
import { gateDaemonCall, toolDenyRefusal } from "../tools/tool-deny-gate.js"
import { exposedNamesOf } from "./reachable-names.js"

/** The refusal to hand back as the call's answer, or undefined when the call may go on. */
export async function daemonToolRefusalFor(
  caller: { sessionId?: string | undefined; denyGrants?: readonly Grant[] | undefined } | undefined,
  tool: string,
  args: Record<string, unknown>,
): Promise<string | undefined> {
  if (caller?.sessionId === undefined) return undefined
  const answer = await gateDaemonCall({ name: tool, input: args, grants: caller.denyGrants, sessionId: caller.sessionId, actionGate: installedActionGate() })
  return answer === undefined ? undefined : String(answer.content[0]?.text ?? "tool_denied")
}

/**
 * Runs a daemon tool an app lists, for the session that called it: judged first as if the session had called the tool itself, then
 * dispatched with the same payload. A refusal is thrown with the answer the session would have got.
 */
export async function dispatchDaemonToolFor(
  caller: { sessionId?: string | undefined; denyGrants?: readonly Grant[] | undefined } | undefined,
  dispatch: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const refusal = await daemonToolRefusalFor(caller, tool, args)
  if (refusal !== undefined) throw new Error(refusal)
  return dispatch(tool, args)
}

/**
 * An imported tool an app exposes by name (`<prefix>_<name>`) and also lists in `ui.tools`: a session refused that name is refused
 * here too, before the import guard, which only judges `<alias>/<tool>`. A tool the app exposes under no name, a call with no
 * session and a session with no refusal are not judged here.
 */
export function exposedImportRefusalFor(
  caller: { sessionId?: string | undefined; denyGrants?: readonly Grant[] | undefined } | undefined,
  installed: Parameters<typeof exposedNamesOf>[0],
  tool: string,
): string | undefined {
  if (caller?.sessionId === undefined || !tool.startsWith("imported:") || !caller.denyGrants?.length) return undefined
  for (const name of exposedNamesOf(installed, tool)) {
    const refusal = toolDenyRefusal(caller.denyGrants, name, caller.sessionId)
    if (refusal) return `${refusal.reason}; tool was not executed`
  }
  return undefined
}
