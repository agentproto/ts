/**
 * The engine's writes to a pending record's wake targets (arm, disarm, the late targets) and to its
 * `resumption`, kept out of the engine file. They rewrite a record the engine owns, so
 * the engine hands them its map, its expiry-aware read and its persistence.
 */

import { openWakeFor, resumeContractFor } from "./open-wake.js"
import type { ApprovalLateWakeTarget, ApprovalRecord, ApprovalResumption } from "../types.js"

const ORDER = { decided: 0, delivered: 1, resumed: 2 } as const

export function createResumptionOps(deps: {
  approvals: Map<string, ApprovalRecord>
  /** The record, expired if it is overdue. */
  liveGet: (id: string) => ApprovalRecord | undefined
  /** Write the record to disk; throws when it cannot. */
  persist: (record: ApprovalRecord) => void
}): {
  armWake(id: string, sessionId: string): boolean
  /** Undo `armWake` (its wake and its resume contract) when a retried in-process wait takes the request over. */
  disarmWake(id: string, sessionId: string): boolean
  recordResumption(id: string, next: ApprovalResumption): boolean
  /** What became of an approved answer for a harness: it reached the harness, or it did not and why. Written once, on an approved record not yet used. */
  recordApplied(id: string, applied: "transmitted" | "not_applied", reason?: string): boolean
  /** Hold an approved, unused, unexpired, unreserved record for one session's call, if `accepts` agrees. Checked and written in one synchronous step; written to disk before it returns. */
  reserveGranted(id: string, sessionId: string, accepts: (record: ApprovalRecord) => boolean): boolean
  /** Give the hold back (the call never started). Only the session that took it, only while the record is unused. */
  releaseReserved(id: string, sessionId: string): boolean
  /** The late wake targets of a pending record (see `ApprovalLateWakeTarget`): add, re-point, remove. */
  addLateWake(id: string, target: ApprovalLateWakeTarget): boolean
  moveLateWake(id: string, jobId: string, sessionId: string): boolean
  removeLateWake(id: string, jobId: string): boolean
} {
  const { approvals, liveGet, persist } = deps
  return {
    reserveGranted(id, sessionId, accepts) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "approved" || existing.consumedAt !== undefined || existing.reservedFor !== undefined || !accepts(existing)) return false
      const record: ApprovalRecord = { ...existing, reservedFor: { sessionId, at: new Date().toISOString() } }
      approvals.set(id, record)
      try { persist(record) } catch { approvals.set(id, existing); return false }
      return true
    },
    releaseReserved(id, sessionId) {
      const existing = approvals.get(id)
      if (!existing || existing.reservedFor?.sessionId !== sessionId || existing.consumedAt !== undefined) return false
      const { reservedFor: _held, ...record } = existing
      approvals.set(id, record)
      try { persist(record) } catch { approvals.set(id, existing); return false }
      return true
    },
    armWake(id, sessionId) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending" || existing.wake !== undefined) return false
      if (!("sessionId" in existing.requestedBy) || existing.requestedBy.sessionId !== sessionId || openWakeFor(existing.requestedBy, undefined) === undefined) return false
      const contract = resumeContractFor(existing.requestedBy, { sessionId }, id, new Date().toISOString())
      const record: ApprovalRecord = { ...existing, wake: { sessionId, armedByWait: true }, ...(contract ? { resume: contract } : {}) }
      approvals.set(id, record)
      persist(record)
      return true
    },
    disarmWake(id, sessionId) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending" || !existing.wake?.armedByWait || existing.wake.sessionId !== sessionId) return false
      const { wake: _wake, resume: _resume, ...record } = existing
      approvals.set(id, record)
      persist(record)
      return true
    },
    addLateWake(id, target) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending") return false
      const record: ApprovalRecord = {
        ...existing,
        lateWake: [...(existing.lateWake ?? []).filter(t => t.sessionId !== target.sessionId), { ...target }],
      }
      approvals.set(id, record)
      persist(record)
      return true
    },
    moveLateWake(id, jobId, sessionId) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending") return false
      const current = existing.lateWake?.find(t => t.jobId === jobId)
      if (!current) return false
      const record: ApprovalRecord = {
        ...existing,
        lateWake: [...(existing.lateWake ?? []).filter(t => t.jobId !== jobId && t.sessionId !== sessionId), { ...current, sessionId }],
      }
      approvals.set(id, record)
      persist(record)
      return true
    },
    removeLateWake(id, jobId) {
      const existing = approvals.get(id)
      if (!existing || !existing.lateWake?.some(t => t.jobId === jobId)) return false
      const rest = existing.lateWake.filter(t => t.jobId !== jobId)
      const { lateWake: _dropped, ...without } = existing
      const record: ApprovalRecord = rest.length > 0 ? { ...existing, lateWake: rest } : without
      approvals.set(id, record)
      persist(record)
      return true
    },
    recordApplied(id, applied, reason) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "approved" || existing.applied !== undefined) return false
      const record: ApprovalRecord = { ...existing, applied, ...(reason ? { appliedReason: reason.slice(0, 120) } : {}) }
      approvals.set(id, record)
      persist(record)
      return true
    },
    recordResumption(id, next) {
      const existing = liveGet(id)
      if (!existing || existing.status === "pending" || !existing.resume) return false
      const cur = existing.resumption
      const forward = cur === undefined || ORDER[next.state] > ORDER[cur.state]
      const becomesManual = next.manual === true && next.state === "decided" && cur?.manual !== true && (cur === undefined || cur.state === "decided")
      if (!forward && !becomesManual) return false
      const record: ApprovalRecord = {
        ...existing,
        resumption: {
          state: next.state,
          ...(next.manual ? { manual: true } : {}),
          ...(next.reason ? { reason: next.reason } : {}),
          deliveryId: next.deliveryId ?? existing.resume.deliveryId,
        },
      }
      approvals.set(id, record)
      persist(record)
      return true
    },
  }
}
