/**
 * `approval_decide_delegated`: an agent decides an approval under its own
 * identity, by delegation of the operator (AIP-7).
 *
 * It calls `ApprovalsEngine.decideByDelegate` and does nothing else. The
 * caller is the daemon-derived identity of the calling session (its AIP-9
 * operator ref, set at launch and unchangeable by the session), never an
 * argument. The tool exists only on a surface whose profile asks for it
 * (`?profile=delegate`); every other surface, `full` included, lacks it.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { attestedOperatorOf } from "../sessions/attested-identity.js"
import { countDelegateRefusal } from "./delegate-refusals.js"
import type { ApprovalsEngine } from "./engine.js"
export { configDelegationHolders, configDelegationResolver } from "./delegation-config.js"
import { ApprovalDelegateError, ApprovalError, type DelegateCaller } from "./types.js"

export const DELEGATED_DECIDE_TOOL = "approval_decide_delegated"

export interface RegisterDelegatedDecideOptions {
  engine?: ApprovalsEngine
  /** The calling session, from the trusted `callerSessionId` of this connection. */
  callerSessionId?: string
  /** The session a valid session token on this request was minted for. The
   *  caller is proven only when it equals `callerSessionId` (as `sudo` does). */
  credentialSessionId?: string
  /** The identity the daemon recorded for a session (its operator ref, model). */
  callerOf: (sessionId: string) => DelegateCaller | undefined
}

/**
 * The identity a session record gives: its launch operator ref and its model.
 * Only an identity the daemon attests counts: the operator of a session the
 * daemon spawned. The shared, unverified `claude-desktop` identity, an
 * `external` row (a `cc:<id>` the caller only declares, or one a bridge
 * attests without an `operator`) and an unknown session carry no operator,
 * so a decision from them is `not_delegated`.
 */
export function delegateCallerOfSession(
  id: string,
  desc: { kind?: string | undefined; operator?: string | undefined; operatorProved?: unknown; model?: string | undefined } | undefined,
): DelegateCaller | undefined {
  if (!desc) return undefined
  const operator = attestedOperatorOf(id, desc)
  return { ...(operator ? { operator } : {}), ...(desc.model ? { modelId: desc.model } : {}) }
}

const result = (payload: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload) }],
  ...(isError ? { isError: true as const } : {}),
})

export function registerDelegatedDecideTool(server: McpServer, opts: RegisterDelegatedDecideOptions): void {
  server.tool(
    DELEGATED_DECIDE_TOOL,
    "Decide a pending approval as an agent the operator delegated to (an `approval:decide` grant). " +
      "Accepted only when it is your turn: the request's approver is `agent` or `any`, or you are a member of the joint group now being asked, and your launch operator matches a " +
      "`approval:decide` grant that covers the request's target, and the request is still pending. " +
      "An approve is signed as `agent:<operator>`; the answer is never mistaken for a human decision. " +
      "Your session token must prove who you are, and you can never decide a request your own session, or a session of your own operator, opened. " +
      "Answer `decline` when in doubt: the same request moves to the next responder and stays pending. Only the responder whose turn it is may answer. " +
      "Refusals carry a stable code: `not_delegated`, `human_only`, `not_pending`, `personal_only` (a request for the owner in person).",
    {
      id: z.string().min(1).describe("The approval id."),
      verdict: z.enum(["approve", "deny", "decline"]).describe("`decline` = you do not know: the request is not cancelled, it moves to the next responder."),
      reason: z.string().max(500).optional().describe("Why, recorded with the decision."),
    },
    async input => {
      if (!opts.engine) return result({ error: "approvals engine not available" }, true)
      // AIP-7 admissible identities: the caller must be proven by its own
      // session token. A declared id (or a token minted for another session)
      // decides nothing.
      if (!opts.callerSessionId || opts.credentialSessionId !== opts.callerSessionId) {
        countDelegateRefusal("not_delegated_unproven")
        return result({ error: "not_delegated", message: "the caller is not proven by its own session token" }, true)
      }
      const caller: DelegateCaller = {
        ...(opts.callerSessionId ? { sessionId: opts.callerSessionId, ...opts.callerOf(opts.callerSessionId) } : {}),
      }
      try {
        const record = await opts.engine.decideByDelegate(input.id, caller, input.verdict, input.reason)
        return result({ id: record.id, status: record.status, decision: record.decision })
      } catch (err) {
        if (err instanceof ApprovalDelegateError) countDelegateRefusal(err.code)
        if (err instanceof ApprovalDelegateError) return result({ error: err.code, message: err.message }, true)
        if (err instanceof ApprovalError) return result({ error: err.code, message: err.message }, true)
        return result({ error: err instanceof Error ? err.message : String(err) }, true)
      }
    },
  )
}
