/**
 * The owner changes a refusal (AIP-7, "Reopening"): an `approval.reopened` audit line, then the record
 * carries `reopened` and the refusal no longer binds. The record keeps its decision.
 *
 * The line is written first: if the audit write fails nothing is reopened. The record is then
 * re-read and written with no `await`, so two reopenings never both write.
 */

import { recordAuditEvent } from "@agentproto/governance-engine"

import { resolveApprovalsGovernanceConfig } from "../governance.js"
import { payloadRelativePath } from "../store.js"
import { ApprovalError, UNDELIVERED_CHANNEL, type ApprovalChannel, type ApprovalRecord } from "../types.js"

export interface ReopenEvidence {
  actorId?: string
}

export interface ReopenDeps {
  homeDir: string
  liveGet: (id: string) => ApprovalRecord | undefined
  /** Write the record to disk, then to memory. */
  commit: (record: ApprovalRecord) => void
  /** The human channels the host enabled. */
  enabledChannels: readonly ApprovalChannel[]
  /** The host's proof that a decision on this channel is the owner's. Absent: nobody is. */
  isOwner: ((channel: ApprovalChannel, actorId: string | undefined) => boolean) | undefined
}

function reopenable(existing: ApprovalRecord | undefined, id: string): ApprovalRecord {
  if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
  if (existing.status !== "denied" || existing.decision?.channel === UNDELIVERED_CHANNEL) {
    throw new ApprovalError("reopen_invalid", `approval ${id} holds no refusal to reopen`)
  }
  return existing
}

export function createReopen(deps: ReopenDeps): (id: string, channel: ApprovalChannel, evidence: ReopenEvidence) => Promise<ApprovalRecord> {
  const inFlight = new Set<string>()
  return async (id, channel, evidence) => {
    const first = reopenable(deps.liveGet(id), id)
    // Any request, a delegate's included, can be reopened: the channel is the owner's, not the request's.
    if (!deps.enabledChannels.includes(channel) || deps.isOwner?.(channel, evidence.actorId) !== true) {
      throw new ApprovalError("not_owner", `only the owner on an enabled human channel reopens approval ${id}`)
    }
    if (first.reopened) return first
    if (inFlight.has(id)) throw new ApprovalError("reopen_invalid", `approval ${id} is already being reopened`)
    inFlight.add(id)
    try {
      await recordAuditEvent(resolveApprovalsGovernanceConfig(deps.homeDir), {
        actorKind: "user",
        actorId: evidence.actorId ?? channel,
        entityType: "approval",
        entityId: payloadRelativePath(id),
        // The spec's `approval:reopened`, in the audit grammar `<entity>.<verb>`.
        action: "approval.reopened",
        payload: { approvalId: id, channel },
      })
      const existing = reopenable(deps.liveGet(id), id)
      if (existing.reopened) return existing
      const record: ApprovalRecord = {
        ...existing,
        reopened: { at: new Date().toISOString(), channel, ...(evidence.actorId ? { actorId: evidence.actorId } : {}) },
      }
      deps.commit(record)
      return record
    } finally {
      inFlight.delete(id)
    }
  }
}
