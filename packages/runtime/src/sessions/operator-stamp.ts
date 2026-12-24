/**
 * Writing the operator of a session row, and the proof that goes with it. The flag is an argument tied to the value it is
 * set with: changing or clearing `operator` without passing the flag resets it, so a proof can never outlive the operator
 * it was given for. Only the daemon calls this (restart, resume and continue-fresh copy the three fields from the row they
 * replace; a launch records them from the spawn core).
 */

import type { SessionDescriptor } from "./descriptor.js"

export function stampOperator(desc: SessionDescriptor, operator: string | undefined, operatorDigest?: string, operatorProved?: boolean): void {
  if (operator === undefined || operator === "") {
    delete desc.operator
    delete desc.operatorDigest
    delete desc.operatorProved
    return
  }
  desc.operator = operator
  if (operatorDigest) desc.operatorDigest = operatorDigest
  else delete desc.operatorDigest
  // Written as it is told (`false` is "launched without proof"); a row that never had the flag keeps none ("predates the proof").
  if (typeof operatorProved === "boolean") desc.operatorProved = operatorProved
  else delete desc.operatorProved
}
