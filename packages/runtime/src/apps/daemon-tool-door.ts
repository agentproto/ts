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
import { grantsOfCaller, type InheritedNow } from "../tools/inherit-deny.js"
import { recheckBeforeRunning, type RecheckBeforeRun } from "./call-seams.js"

/** The `readOnlyHint` a daemon tool was registered with, read from the same place `/mcp` reads it. Handed beside `dispatchTool` wherever that is (the MCP verb and the HTTP route alike); without it the hint is unknown, as for a tool registered with none. */
export type DaemonToolHint = (tool: string) => Promise<boolean | undefined>

/** The refusal to hand back as the call's answer, or undefined when the call may go on. */
export async function daemonToolRefusalFor(
  caller: { sessionId?: string | undefined; denyGrants?: readonly Grant[] | undefined; inherited?: InheritedNow | undefined } | undefined,
  tool: string,
  args: Record<string, unknown>,
  readOnlyHint?: boolean | undefined,
  onYes?: () => void,
): Promise<string | undefined> {
  if (caller?.sessionId === undefined) return undefined
  const answer = await gateDaemonCall({ name: tool, input: args, grants: grantsOfCaller(caller, tool, caller.sessionId), sessionId: caller.sessionId, actionGate: installedActionGate(), readOnlyHint, onYes })
  return answer === undefined ? undefined : String(answer.content[0]?.text ?? "tool_denied")
}

/**
 * Runs a daemon tool an app lists, for the session that called it: judged first as if the session had called the tool itself, then
 * dispatched with the same payload. A refusal is thrown with the answer the session would have got.
 */
export async function dispatchDaemonToolFor(
  caller: { sessionId?: string | undefined; denyGrants?: readonly Grant[] | undefined; inherited?: InheritedNow | undefined } | undefined,
  dispatch: (tool: string, args: Record<string, unknown>) => Promise<unknown>,
  tool: string,
  args: Record<string, unknown>,
  hintOf?: DaemonToolHint,
  again?: { recheck?: RecheckBeforeRun | undefined; signal?: AbortSignal | undefined },
): Promise<unknown> {
  // the hint is only read for a session's call
  const hint = caller?.sessionId === undefined ? undefined : await hintOf?.(tool)
  let yes = false
  const refusal = await daemonToolRefusalFor(caller, tool, args, hint, () => { yes = true })
  if (refusal !== undefined) throw new Error(refusal)
  if (yes) await recheckBeforeRunning(again?.recheck, again?.signal)
  return dispatch(tool, args)
}
