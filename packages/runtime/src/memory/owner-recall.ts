/**
 * AIP-72 rules 36 and 37, daemon side: who may write an item whose `recall`
 * is the owner's (`evidence.trust: owner`), which puts it in front of the
 * model at a chosen moment.
 *
 * The role gate of rule 21 does not establish that a claim is the owner's
 * own, so a stricter rule applies to such an item, stored or new: only the
 * operator, calling directly, commits, supersedes or archives it. No session
 * does, a supervisor included, and neither does a daemon-dispatched call
 * (cron, routine, workflow step, app tool call), which carries no caller and
 * would otherwise read as the operator. Anyone may still propose.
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
      `${op}: an item with 'recall' and evidence.trust 'owner' is changed only by the operator, ` +
        "calling directly (not a session, nor a scheduled, workflow or app call). " +
        'Propose the change with memory_write mode "propose" instead.',
    )
    this.name = "OwnerRecallError"
  }
}

const isOwnerRecall = (item: MemoryDocument | undefined): boolean =>
  item?.recall !== undefined && item.evidence?.trust === "owner"

/** Refuse the write when the stored item or the new one is an owner recall item. */
export function assertOwnerRecallWrite(
  op: string,
  caller: MemoryCaller,
  items: readonly (MemoryDocument | undefined)[],
): void {
  if (!items.some(isOwnerRecall)) return
  if (caller.kind !== "operator" || isInProcessDispatch()) throw new OwnerRecallError(op)
}
