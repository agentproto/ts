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

/**
 * The yes of an ordinary request the harness holds answers its own prompt and no other call. It is sent to that prompt and used up there;
 * a repeat of the call opens its own request. An open one is still found (a prompt waiting behind an identical one depends on it); a
 * voluntary request, a personal one and an exception carry no control `harness` of this kind and are found as before.
 */
export const isHarnessYes = (r: Pick<ApprovalRecord, "control" | "status" | "voluntary" | "personal" | "reason">): boolean =>
  r.control === "harness" && r.status === "approved" && requestClassOf(r) === "ordinary"

export function targetOfRecord(r: Pick<ApprovalRecord, "target" | "kind">): string | undefined {
  return r.target ?? targetOfKind(r.kind)
}

/** An `expiresAt` that has passed, or does not parse: the request or approval is no longer one a repeat may use. */
export function hasLapsed(r: Pick<ApprovalRecord, "expiresAt">, now = Date.now()): boolean {
  if (r.expiresAt === undefined) return false
  const at = Date.parse(r.expiresAt)
  return !Number.isFinite(at) || at <= now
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
    if (!statuses.includes(r.status) || r.consumedAt !== undefined || r.reservedFor !== undefined || hasLapsed(r) || isHarnessYes(r)) continue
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

/** When a no, a yes or a reopening happened, as a time. An unreadable one counts as the earliest. */
const timeOf = (iso: string | undefined): number => {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

/** Is the refusal lifted: the owner reopened it, or a later yes or a later reopening on the same content
 *  and the same requester group came after it. A later no binds again, because it is a refusal of its own. */
function isLifted(refused: ApprovalRecord, records: Iterable<ApprovalRecord>): boolean {
  const at = timeOf(refused.decision?.decidedAt)
  if (refused.reopened !== undefined) return true
  const group = demandeurOfRecord(refused)
  const target = targetOfRecord(refused)
  for (const r of records) {
    if (r === refused || r.payloadHash !== refused.payloadHash || targetOfRecord(r) !== target) continue
    if (!sharesRefusalGroup(demandeurOfRecord(r), group)) continue
    if (r.decision?.decision === "approved" && timeOf(r.decision.decidedAt) >= at) return true
    if (r.reopened !== undefined && timeOf(r.reopened.at) >= at) return true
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

export interface ApprovalForCallQuery {
  demandeur: Demandeur
  target: string | undefined
  payloadHash: string
  subjects: readonly string[]
}

/** An approval not yet consumed that the real call that follows may use: same requester, target and content,
 *  every subject of the call recorded. Any class is found, and the class is returned; whether a `deny`
 *  admits it is the caller's to decide. The latest is returned. */
export function findApprovalForCall(
  records: Iterable<ApprovalRecord>,
  q: ApprovalForCallQuery,
): { record: ApprovalRecord; class: RequestClass } | undefined {
  if (!canBeRecognised(q.demandeur)) return undefined
  let best: ApprovalRecord | undefined
  for (const r of records) {
    if (r.status !== "approved" || r.consumedAt !== undefined || r.reservedFor !== undefined || hasLapsed(r) || isHarnessYes(r)) continue
    if (r.payloadHash !== q.payloadHash || targetOfRecord(r) !== q.target) continue
    if (!subjectsCovered(r.subjects, q.subjects)) continue
    if (!isSameDemandeur(demandeurOfRecord(r), q.demandeur)) continue
    if (best === undefined || r.requestedAt > best.requestedAt) best = r
  }
  return best ? { record: best, class: requestClassOf(best) } : undefined
}
