/**
 * Who a guarded call runs as, and the creation-time check of a job's action. Kept apart from `guarded-call.ts` (which reads the
 * session restrictions and so the tool profiles) so the cron scheduler can import it without closing an import cycle.
 */

import type { GuardedToolCall } from "./guarded-call.js"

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

/** Refuses, at creation, a tool (or agent) action whose creating session may not call the tool (the fire checks again). The operator is never refused. */
export async function assertCreatorMayCall(guard: GuardedToolCall | undefined, action: { kind: string; tool?: string; inputs?: Record<string, unknown> }, creator: Parameters<typeof principalOfCreator>[0]): Promise<void> {
  // A `kind:"agent"` action lowers to `agent_start`, so it is judged as that tool.
  const tool = action.kind === "tool" ? action.tool : action.kind === "agent" ? "agent_start" : undefined
  if (!guard || tool === undefined) return
  const principal = principalOfCreator(creator)
  // The fields of an `agent` action are the arguments of `agent_start`.
  const { kind: _kind, ...fields } = action
  const inputs = action.kind === "agent" ? fields : action.inputs
  // The approval a tool declared `approve` asks for is asked when the job runs, for that run's content: not here.
  const why = await guard.refusal(principal, tool, inputs, { nativeApproval: false })
  if (why !== undefined && principal.kind === "session") throw new ToolCallRefused(tool, principal.sessionId, why)
}
