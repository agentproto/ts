/**
 * One decision for the counter and the refusal: does this call, as this
 * caller, count as "would be refused" / get refused?
 *
 * A call is refused when its act is in `defaults.identity.anonymousOperator`
 * and the caller is none of: a proven operator, a proven session, a verified
 * scope, a session of an app that came through its own access (kind `app`: that
 * access has its own closed list of tools), or a claim from a live session that
 * could not be given a token (rule 8: those are never refused whatever the
 * count says). A session that ended, was killed or lost its token is not one of
 * those.
 */

import { wouldBeRefused, type CallerProof } from "./caller.js"
import type { ReservedAct } from "./acts.js"
import { classifyClaim, type ClaimClass } from "./counts.js"
import { refusedActs } from "./policy.js"

export interface CallVerdict {
  /** A host that closed this act would refuse this call. */
  refuse: boolean
  /** The claim class, when the call is a claim. */
  claimClass?: ClaimClass
}

/** Shared by the counter and the refusal. */
export function callVerdict(proof: CallerProof): CallVerdict {
  if (proof.kind === "claim") {
    const claimClass = classifyClaim(proof.claimedSessionId)
    return { refuse: claimClass !== "undelivered", claimClass }
  }
  return { refuse: wouldBeRefused(proof) }
}

/** Stable body of a refusal: a code, the act, a useful sentence. No secret, id or value. */
export interface OperatorProofRequired {
  error: "operator_proof_required"
  act: ReservedAct
  message: string
}

export function operatorProofRequired(act: ReservedAct): OperatorProofRequired {
  return {
    error: "operator_proof_required",
    act,
    message:
      `This daemon requires operator proof for "${act}". Use an up-to-date agentproto CLI or MCP bridge ` +
      "(they present it automatically); `agentproto operator-credential status` says whether this machine has one.",
  }
}

const refusals = new Map<ReservedAct, { total: number; byProof: Record<string, number> }>()

/** Real refusals so far in this daemon run, per act. */
export function refusalCounts(): Record<string, { total: number; byProof: Record<string, number> }> {
  const out: Record<string, { total: number; byProof: Record<string, number> }> = {}
  for (const [act, c] of refusals) out[act] = { total: c.total, byProof: { ...c.byProof } }
  return out
}

export function resetRefusalCounts(): void {
  refusals.clear()
}

/**
 * The refusal this call gets, if any. `proof` is evaluated by the caller (for
 * an HTTP request, once the body was read). Counts the refusal.
 */
export async function refusalFor(act: ReservedAct, proof: CallerProof | undefined): Promise<OperatorProofRequired | undefined> {
  if (!proof) return undefined
  if (!(await refusedActs()).has(act)) return undefined
  return refuseIf(act, proof)
}

/** Same, when the set of refused acts is already known. */
export function refuseIf(act: ReservedAct, proof: CallerProof): OperatorProofRequired | undefined {
  if (proof.kind === "session" || proof.kind === "scope" || proof.kind === "operator" || proof.kind === "paired" || proof.kind === "app") return undefined
  if (!callVerdict(proof).refuse) return undefined
  const c = refusals.get(act) ?? { total: 0, byProof: {} }
  c.total++
  c.byProof[proof.kind] = (c.byProof[proof.kind] ?? 0) + 1
  refusals.set(act, c)
  return operatorProofRequired(act)
}
