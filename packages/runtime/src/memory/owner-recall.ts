/**
 * AIP-72 rules 36 and 37, daemon side: who may write an item that carries
 * `recall`, which puts it in front of the model at a chosen moment.
 *
 * The role gate of rule 21 does not establish that a claim is the owner's
 * own, so a stricter rule applies: only the operator, calling directly,
 * changes or retires a stored item with `recall`, or commits a new one with
 * `recall` and `evidence.trust: owner`. That covers accepting a proposal. No
 * session does, a supervisor included, and neither does a daemon-dispatched
 * call (cron, routine, workflow step, app tool call), which carries no caller
 * and would otherwise read as the operator. Anyone may still propose.
 *
 * "Operator" means a call that names no session. That is a write policy, not
 * authentication: a local process can leave its session id out.
 */

import type { MemoryDocument } from "@agentproto/memory"
import { isInProcessDispatch } from "../tools/guarded-call/in-process-tools.js"
import type { MemoryCaller } from "./tools.js"

export class OwnerRecallError extends Error {
  constructor(op: string) {
    super(
      `${op}: an item with 'recall' is changed only by the operator, calling directly ` +
        "(not a session, nor a scheduled, workflow or app call). " +
        'Propose the change with memory_write mode "propose" instead.',
    )
    this.name = "OwnerRecallError"
  }
}

/** Refuse the write when the stored item has `recall`, or the new one is an owner recall item. */
export function assertOwnerRecallWrite(
  op: string,
  caller: MemoryCaller,
  stored: MemoryDocument | undefined,
  next?: MemoryDocument,
): void {
  const owners = next?.recall !== undefined && next.evidence?.trust === "owner"
  if (stored?.recall === undefined && !owners) return
  if (caller.kind !== "operator" || isInProcessDispatch()) throw new OwnerRecallError(op)
}
