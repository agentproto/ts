/**
 * A completion policy with `commit.requireHumanAck: false` commits on a green
 * gate without anyone's answer, so attaching one takes the owner's proof, like
 * answering the acknowledgement it skips.
 */

import { currentCallerProof } from "./context.js"
import { refusalFor, type OperatorProofRequired } from "./decision.js"

/** True when the rule, or one chained on it through `next`, commits without asking. */
function commitsWithoutAck(rule: unknown): boolean {
  for (let r = rule; typeof r === "object" && r !== null; r = (r as { next?: unknown }).next) {
    if ((r as { commit?: { requireHumanAck?: unknown } }).commit?.requireHumanAck === false) return true
  }
  return false
}

/** The refusal attaching `rule` gets, if any. */
export async function unaskedCommitRefusal(rule: unknown): Promise<OperatorProofRequired | undefined> {
  if (!commitsWithoutAck(rule)) return undefined
  const refusal = await refusalFor("approval_card_decision", currentCallerProof(), true)
  return (
    refusal && {
      ...refusal,
      message:
        "Only the owner attaches a policy that commits without acknowledgement. Leave `requireHumanAck` unset " +
        "(the commit then waits for `policy_ack`), or attach it from a paired device, or with " +
        "`agentproto policy attach ... --then commit --no-ack` in a terminal on the machine that runs the daemon.",
    }
  )
}
