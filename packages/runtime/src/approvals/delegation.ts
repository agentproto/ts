/**
 * Who may decide an approval by delegation: an AIP-38 grant, read by the
 * existing grant evaluation (`evaluateGrants`, as `permissions/permissions.ts`
 * does for the session grants).
 *
 * A delegation is an ALLOW grant with
 *   principal  `operator://<operator>`  the AIP-9 operator the calling session
 *                                       was launched with
 *   action     `approval:decide`
 *   scope      a target id or a bounded prefix (`app:crm/send`, `app:crm/*`)
 *   ttl_seconds + granted_at            mandatory: a grant that never expires
 *                                       is not a delegation
 *
 * The principal is ONLY `operator://<SessionDescriptor.operator>`. The default
 * principal AIP-38 derives for a session, `session-label://<operator label>`
 * (`permissions.ts` `policyPrincipals`), does NOT count for this action: an
 * operator label can be set by the tool `agent_set_operator_label`, so a
 * session, or the session that spawned it, could pose the principal a grant
 * names. `SessionDescriptor.operator` is set at launch and no tool the model
 * can call changes it. For the same reason a grant whose principal is `*` is
 * not a delegation.
 *
 * Refused (the request then reads `not_delegated`): no `ttl_seconds`, an
 * unbounded scope (`*` alone, an absent scope, `app:*`), an action pattern
 * other than `approval:decide` itself, a principal other than `operator://`.
 * An explicit deny, a revoked grant and an expired grant are honoured by the
 * evaluation. Issuing a grant by an AIP-82 mandate is a later step; today the
 * operator writes it (see `docs/reference/approvals-aip7.md`). The grants live under `approvals.grants`.
 */

import { createHash } from "node:crypto"
import { evaluateGrants, PolicyGrantError, type Grant } from "@agentproto/policy"

import { canonicalOperatorRef } from "../sessions/operator.js"
import type { DelegationGrant } from "./engine.js"

export const APPROVAL_DECIDE_ACTION = "approval:decide"
const OPERATOR_PRINCIPAL_PREFIX = "operator://"

/**
 * The grant principal of an operator ref. Rule: take the canonical compact ref
 * (`operator:<slug>[@<owner>/<workspace>]`, see `canonicalOperatorRef`, which
 * also rewrites `ws://operators/<slug>`) and replace its `operator:` scheme by
 * the AIP-23 form `operator://`, keeping the rest: `operator:accountant` gives
 * `operator://accountant`, `operator:crm@acme/main` gives
 * `operator://crm@acme/main`. The scheme is never doubled
 * (`operator://operator:accountant` is wrong). A ref that does not canonicalize
 * has no principal.
 */
export function operatorPrincipal(operator: string): string | undefined {
  const canonical = canonicalOperatorRef(operator)
  return canonical === undefined ? undefined : `${OPERATOR_PRINCIPAL_PREFIX}${canonical.slice("operator:".length)}`
}

/** A scope that names something: an exact target, or a prefix with a name before its `*`. */
export function isBoundedScope(scope: string | undefined): scope is string {
  if (scope === undefined || /\s/.test(scope)) return false
  const body = scope.endsWith("*") ? scope.slice(0, -1) : scope
  if (body.includes("*")) return false
  // Drop a leading space prefix (`app:`, `action:`...): what is left must name something.
  const named = body.replace(/^(?:app|action|harness|workflow):/, "")
  return /^[^\s*/]/.test(named)
}

/** The allow grants that qualify as delegations, reduced to their `approval:decide` entries. */
function qualifying(grants: readonly Grant[]): Array<{ grant: Grant; index: number }> {
  const out: Array<{ grant: Grant; index: number }> = []
  grants.forEach((grant, index) => {
    if ((grant.effect ?? "allow") === "deny") {
      // A deny always counts, whatever else it says.
      out.push({ grant, index })
      return
    }
    const principal = grant.principal
    if (typeof principal !== "string" || !principal.startsWith(OPERATOR_PRINCIPAL_PREFIX) || principal.includes("*")) return
    if (!(typeof grant.ttl_seconds === "number" && grant.ttl_seconds > 0)) return
    const actions = (Array.isArray(grant.actions) ? grant.actions : []).filter(
      a => a.action === APPROVAL_DECIDE_ACTION && isBoundedScope(a.scope),
    )
    const [first, ...rest] = actions
    if (first !== undefined) out.push({ grant: { ...grant, actions: [first, ...rest] }, index })
  })
  return out
}

/**
 * The delegation that lets `operator` decide a request about `target`, or
 * `undefined`. Pure: the grants are passed in; `now` is for tests.
 */
export function evaluateDelegation(
  grants: readonly Grant[],
  operator: string,
  target: string,
  now?: number | Date,
): DelegationGrant | undefined {
  const principal = operatorPrincipal(operator)
  if (principal === undefined) return undefined
  const usable = qualifying(grants)
  try {
    const decision = evaluateGrants(
      usable.map(u => u.grant),
      // Only the operator principal: never the session-label default.
      { principals: [principal], action: APPROVAL_DECIDE_ACTION, scope: target, ...(now !== undefined ? { now } : {}) },
    )
    if (decision.decision !== "allow" || decision.via !== "grant" || decision.inputIndex === undefined) return undefined
    const hit = usable[decision.inputIndex]
    return hit === undefined ? undefined : { id: `grants[${hit.index}]` }
  } catch (err) {
    if (err instanceof PolicyGrantError) return undefined
    throw err
  }
}

/**
 * The signer of a delegated decision: `agent:<slug>`. The signature schema
 * allows only lowercase letters, digits and hyphens after `agent:`, so the
 * operator ref cannot be written as is. The slug is the readable part plus a
 * short hash of the FULL canonical ref, so two operators never share a signer
 * (`crm_bot@o/w` and `crm-bot-o/w` read alike and hash apart).
 */
export function delegateSigner(operator: string): string {
  const canonical = canonicalOperatorRef(operator) ?? operator
  const readable = canonical.replace(/^operator:/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 8)
  return `agent:${readable === "" ? "agent" : readable}-${hash}`
}
