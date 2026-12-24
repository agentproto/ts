/**
 * Calls a daemon tool in-process for a principal, the way `/mcp` would call it for that session: the restrictions recorded on
 * the session (deny/allow lists, profile), then its explicit refusals and the one call gate (`gateDaemonCall`). The operator is
 * not restricted, as before. No second policy engine: this only composes what `/mcp` applies.
 */

import type { ActionGate } from "../../permissions/action-gate.js"
import type { SessionsRegistry } from "../../sessions/types.js"
import { effectiveToolLists } from "../session-restrictions/restrictions.js"
import { callerRefusalsNow, grantsOfCaller } from "../inherit-deny.js"
import { gateDaemonCall } from "../tool-deny-gate.js"
import { toolListsAdmit } from "../tool-subset.js"
import type { InProcessTools } from "./in-process-tools.js"
import { ToolCallRefused, type ToolPrincipal } from "./principal.js"

export { ToolCallRefused, assertCreatorMayCall, principalOfCreator, type ToolPrincipal } from "./principal.js"

export interface GuardedToolCall {
  /** Why `principal` may not call `tool` now, or undefined. Waits when a rule asks a person. */
  refusal(principal: ToolPrincipal, tool: string, inputs?: Record<string, unknown>): Promise<string | undefined>
  /** Calls the tool as `principal`; throws {@link ToolCallRefused} instead of running a refused call. */
  call(principal: ToolPrincipal, tool: string, inputs: Record<string, unknown>): Promise<unknown>
}

export function createGuardedToolCall(deps: {
  tools: Pick<InProcessTools, "call" | "hint">
  sessions: Pick<SessionsRegistry, "get">
  actionGate?: () => ActionGate | undefined
}): GuardedToolCall {
  const refusal: GuardedToolCall["refusal"] = async (principal, tool, inputs) => {
    if (principal.kind === "operator") return undefined
    const row = deps.sessions.get(principal.sessionId)
    // A session that is gone has no recorded restrictions to apply: refused rather than run as if nobody was calling.
    if (row === undefined) return "the session no longer exists, so its restrictions cannot be read"
    const lists = effectiveToolLists({}, row.toolRestrictions)
    if (!toolListsAdmit(tool, lists)) return "is outside the tool lists recorded for the session (allowTools/denyTools/profile)"
    const caller = await callerRefusalsNow(row.toolDenyGrants, deps.sessions, principal.sessionId)
    const answer = await gateDaemonCall({
      name: tool,
      input: inputs,
      grants: grantsOfCaller(caller, tool, principal.sessionId),
      sessionId: principal.sessionId,
      actionGate: deps.actionGate?.(),
      readOnlyHint: await deps.tools.hint(tool),
    })
    if (answer === undefined) return undefined
    try { return String((JSON.parse(answer.content[0]?.text ?? "{}") as { reason?: unknown }).reason ?? "denied") } catch { return "denied" }
  }
  return {
    refusal,
    async call(principal, tool, inputs) {
      const why = await refusal(principal, tool, inputs)
      if (why !== undefined && principal.kind === "session") throw new ToolCallRefused(tool, principal.sessionId, why)
      return deps.tools.call(tool, inputs)
    },
  }
}
