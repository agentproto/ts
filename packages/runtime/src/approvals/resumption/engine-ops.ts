/**
 * The engine's writes to a pending record's wake targets, kept out of the engine file: arming and disarming
 * the requester's wake, and adding, re-pointing and removing the late targets. Each rewrites a record the
 * engine owns, so the engine hands over its map, its expiry-aware read and its persistence.
 */

import { openWakeFor } from "./open-wake.js"
import type { ApprovalLateWakeTarget, ApprovalRecord } from "../types.js"

export function createResumptionOps(deps: {
  approvals: Map<string, ApprovalRecord>
  /** The record, expired if it is overdue. */
  liveGet: (id: string) => ApprovalRecord | undefined
  /** Write the record to disk; throws when it cannot. */
  persist: (record: ApprovalRecord) => void
}): {
  addLateWake(id: string, target: ApprovalLateWakeTarget): boolean
  armWake(id: string, sessionId: string): boolean
  disarmWake(id: string, sessionId: string): boolean
  moveLateWake(id: string, jobId: string, sessionId: string): boolean
  removeLateWake(id: string, jobId: string): boolean
} {
  const { approvals, liveGet, persist } = deps
  return {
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
    armWake(id, sessionId) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending" || existing.wake !== undefined) return false
      if (!("sessionId" in existing.requestedBy) || existing.requestedBy.sessionId !== sessionId || openWakeFor(existing.requestedBy, undefined) === undefined) return false
      const record: ApprovalRecord = { ...existing, wake: { sessionId, armedByWait: true } }
      approvals.set(id, record)
      persist(record)
      return true
    },
    disarmWake(id, sessionId) {
      const existing = liveGet(id)
      if (!existing || existing.status !== "pending" || !existing.wake?.armedByWait || existing.wake.sessionId !== sessionId) return false
      const { wake: _armed, ...record } = existing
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
    // Reads the map, not `liveGet`: a target is removed from a record in any state.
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
  }
}
