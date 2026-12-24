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
import { gateDaemonCall } from "../tools/tool-deny-gate.js"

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
