/**
 * Pure lookups over the request table: the repeat of a call (an open request
 * or an approval not yet consumed) and the refusal of a content. The table is
 * read from disk at boot, so both survive a restart.
 */

import { targetOfKind } from "../../permissions/target-id.js"
import { UNDELIVERED_CHANNEL, type ApprovalRecord } from "../types.js"
import { canBeRecognised, demandeurOfRecord, isSameDemandeur, sharesRefusalGroup, type Demandeur } from "./demandeur.js"
import { subjectsCovered } from "./subjects.js"

/** An ordinary request never finds a voluntary, personal or exception one; each of those finds its own kind only. */
export type RequestClass = "ordinary" | "voluntary" | "personal" | "exception"

export function requestClassOf(r: Pick<ApprovalRecord, "voluntary" | "personal" | "reason">): RequestClass {
  if (r.personal) return "personal"
  if (r.reason === "exception") return "exception"
  return r.voluntary ? "voluntary" : "ordinary"
}

export function targetOfRecord(r: Pick<ApprovalRecord, "target" | "kind">): string | undefined {
  return r.target ?? targetOfKind(r.kind)
}

export interface ReuseQuery {
  demandeur: Demandeur
  target: string | undefined
  payloadHash: string
  subjects: readonly string[]
  class: RequestClass
  reopens?: string
  /** Which states may be found. Default: the open request or the approval not yet consumed. */
  statuses?: readonly ("pending" | "approved")[]
}

/** The open request or unconsumed approval of the same requester, target, content and class.
 *  An approval is preferred to a request still open; then the latest. */
export function findReusable(records: Iterable<ApprovalRecord>, q: ReuseQuery): ApprovalRecord | undefined {
  if (!canBeRecognised(q.demandeur)) return undefined
  const statuses = q.statuses ?? ["pending", "approved"]
  let best: ApprovalRecord | undefined
  for (const r of records) {
    if (r.status !== "pending" && r.status !== "approved") continue
    if (!statuses.includes(r.status) || r.consumedAt !== undefined) continue
    if (r.payloadHash !== q.payloadHash || targetOfRecord(r) !== q.target) continue
    if (requestClassOf(r) !== q.class || r.reopens !== q.reopens) continue
    if (!subjectsCovered(r.subjects, q.subjects)) continue
    if (!isSameDemandeur(demandeurOfRecord(r), q.demandeur)) continue
    if (best === undefined || rank(r) > rank(best)) best = r
  }
  return best
}

const rank = (r: ApprovalRecord): string => `${r.status === "approved" ? "1" : "0"}${r.requestedAt}`

export interface RefusalQuery {
  demandeur: Demandeur
  target: string | undefined
  payloadHash: string
}

/** Is the refusal still binding: not reopened by the owner, not lifted by a yes on a request that reopens it. */
function isLifted(refused: ApprovalRecord, records: Iterable<ApprovalRecord>): boolean {
  if (refused.reopened !== undefined) return true
  for (const r of records) {
    if (r.reopens === refused.id && (r.status === "approved" || r.status === "consumed")) return true
  }
  return false
}

/** Does this record hold a no that still binds this content for this requester's group? */
export function refusalBinds(r: ApprovalRecord, all: readonly ApprovalRecord[], q: RefusalQuery): boolean {
  if (r.status !== "denied" || r.decision?.decision !== "denied" || r.decision.channel === UNDELIVERED_CHANNEL) return false
  if (r.payloadHash !== q.payloadHash || targetOfRecord(r) !== q.target) return false
  if (!sharesRefusalGroup(demandeurOfRecord(r), q.demandeur)) return false
  return !isLifted(r, all)
}

/** The no that still binds this content for this requester's group, whatever the identifier of the call. */
export function findRefusal(records: Iterable<ApprovalRecord>, q: RefusalQuery): ApprovalRecord | undefined {
  const all = Array.from(records)
  return all.find(r => refusalBinds(r, all, q))
}
