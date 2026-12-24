import type { ApprovalRecord } from "../types.js"

/** Who decided a decided request, as far as the record proves it. */
export interface DecidedBy {
  kind: "owner" | "delegate" | "unknown"
  operator?: string
  channel?: string
}

/**
 * The one place that says who decided. A delegate is named by the record's `by`; the owner only when the host
 * recognises them on that channel; anything else (a person on a channel that proves no owner, a decision made
 * by the daemon) is `unknown`. Never a rule: an allow by rule leaves no record to read.
 */
export function decidedByOf(record: Pick<ApprovalRecord, "decision">, isOwner: ((channel: string, actorId: string | undefined) => boolean) | undefined): DecidedBy | undefined {
  const d = record.decision
  if (d === undefined) return undefined
  const channel = typeof d.channel === "string" && d.channel !== "" ? d.channel : undefined
  const at = channel !== undefined ? { channel } : {}
  if (typeof d.by === "string" && d.by.startsWith("delegated:") && d.by.length > "delegated:".length) {
    return { kind: "delegate", operator: d.by.slice("delegated:".length), ...at }
  }
  if (channel !== undefined && d.by === undefined && isOwner?.(channel, d.actorId) === true) return { kind: "owner", ...at }
  return { kind: "unknown", ...at }
}
