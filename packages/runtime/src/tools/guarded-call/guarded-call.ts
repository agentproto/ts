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

export type ToolPrincipal = { kind: "operator" } | { kind: "session"; sessionId: string }

/** Thrown for a call the principal may not make. `code` is stable; `message` says why. */
export class ToolCallRefused extends Error {
  readonly code = "tool_refused_for_principal"
  constructor(readonly tool: string, readonly sessionId: string, reason: string) {
    super(`tool_refused_for_principal: tool "${tool}" is refused to session ${sessionId}: ${reason}`)
  }
}

/** The principal a job runs as: its creating session, else the operator (an operator, system or external creator runs as today). */
export function principalOfCreator(creator: { kind: string; sessionId?: string } | undefined): ToolPrincipal {
  return creator?.kind === "session" && creator.sessionId !== undefined ? { kind: "session", sessionId: creator.sessionId } : { kind: "operator" }
}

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

/** Refuses, at creation, a tool (or agent) action whose creating session may not call the tool (the fire checks again). The operator is never refused. */
export async function assertCreatorMayCall(guard: GuardedToolCall | undefined, action: { kind: string; tool?: string; inputs?: Record<string, unknown> }, creator: Parameters<typeof principalOfCreator>[0]): Promise<void> {
  // A `kind:"agent"` action lowers to `agent_start`, so it is judged as that tool.
  const tool = action.kind === "tool" ? action.tool : action.kind === "agent" ? "agent_start" : undefined
  if (!guard || tool === undefined) return
  const principal = principalOfCreator(creator)
  const why = await guard.refusal(principal, tool, action.inputs)
  if (why !== undefined && principal.kind === "session") throw new ToolCallRefused(tool, principal.sessionId, why)
}
