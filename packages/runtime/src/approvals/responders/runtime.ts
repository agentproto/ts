/**
 * The clock and the power of the responder sequence: what moves a request to its next responder
 * without anyone answering.
 *
 * - A step's due date (`responderStep.dueAt`) is on the record, on disk. A timer is armed from it at
 *   opening and again at boot (like the expiry timer), so a restart in the middle of a step keeps it. A due
 *   date already past at boot moves the request on, on the next tick; it never approves.
 * - A step whose responders have no valid delegation left (a named operator, a group member, or a
 *   `delegate` step with no holder) moves on at once, without waiting for its delay. The power is read
 *   when the step starts, at the earliest end date among the grants that carry it, and at every answer.
 * - No responder left: the request stays `pending` for the owner until `expiresAt`. Never approved.
 *
 * Every transition is one synchronous re-read and write (`advance`), so a delay that elapses while an
 * answer is being resolved is settled by whichever reaches that step first, never both.
 */

import { targetOfKind } from "../../permissions/target-id.js"
import type { DelegationGrant } from "../engine.js"
import { isRequesterOperator } from "../record-identity.js"
import type { ApprovalRecord, ResponderStepRecord } from "../types.js"
import {
  advancedRecord,
  currentIndexOf,
  currentStepOf,
  firstUsableStep,
  isGroupStep,
  placeOnStep,
  currentSingleIdentity,
  frozenMembers,
  type StepContext,
} from "./steps.js"

const MAX_TIMER_MS = 2_147_483_647

/** The operator members of the current group step as written when it began (consented or still to consent). */
const operatorMembersOf = (record: ApprovalRecord): string[] => {
  const { done, pending } = frozenMembers(record)
  return [...new Set([...done, ...pending])].filter(i => i !== "owner")
}

export interface RespondersDeps {
  liveGet: (id: string) => ApprovalRecord | undefined
  /** Write the record to disk, then to memory. */
  commit: (record: ApprovalRecord) => void
  /** Tell the router the current responder changed: only that one is announced. */
  announce: (record: ApprovalRecord) => void
  contextOf: (record: ApprovalRecord) => StepContext
  /** The human channels a request carries so the owner can answer at any stage. */
  defaultChannels: () => readonly string[]
  /** Absent: nobody is delegated. */
  resolveDelegation?: ((operator: string, target: string) => DelegationGrant | undefined | Promise<DelegationGrant | undefined>) | undefined
  /** Absent: no delegate step has a holder. */
  delegationHolders?: ((targets: readonly string[]) => Promise<Array<{ operator: string; until?: number }>>) | undefined
  isDisposed: () => boolean
}

export interface Responders {
  /** The record placed on its first usable step (a request that opens with responders). */
  seed(record: ApprovalRecord, responders: readonly ResponderStepRecord[]): ApprovalRecord
  /** Arm the timers of a pending record and check its power. */
  watch(record: ApprovalRecord): void
  clear(id: string): void
  clearAll(): void
  /** The delegation of `operator` over the target AND every subject of the record: the shortest end wins. */
  coverAll(record: ApprovalRecord, operator: string): Promise<DelegationGrant | undefined>
  /** Operators holding a valid delegation over the target and every subject. */
  holders(record: ApprovalRecord): Promise<Array<{ operator: string; until?: number }>>
  /** Move to the next responder if the request is still on step `fromIndex`. Synchronous. */
  advance(id: string, fromIndex: number): ApprovalRecord | undefined
  /** Commit a record a plan moved on (or not), then watch and announce it. */
  settle(record: ApprovalRecord, moved: boolean): void
}

export function targetsOfRecord(record: ApprovalRecord): string[] {
  const target = record.target ?? targetOfKind(record.kind)
  return target === undefined ? [] : [...new Set([target, ...(record.subjects ?? [])])]
}

export function createResponders(deps: RespondersDeps): Responders {
  const dueTimers = new Map<string, NodeJS.Timeout>()
  const powerTimers = new Map<string, NodeJS.Timeout>()

  const stop = (timers: Map<string, NodeJS.Timeout>, id: string): void => {
    const timer = timers.get(id)
    if (timer) clearTimeout(timer)
    timers.delete(id)
  }
  const clear = (id: string): void => {
    stop(dueTimers, id)
    stop(powerTimers, id)
  }
  const timerAt = (timers: Map<string, NodeJS.Timeout>, id: string, atMs: number, run: () => void): void => {
    stop(timers, id)
    const timer = setTimeout(() => {
      timers.delete(id)
      // A delay longer than a timer can hold fires early: arm again, like the expiry timer.
      if (Date.now() < atMs) return timerAt(timers, id, atMs, run)
      try {
        run()
      } catch {
        // A store that went away must not crash the daemon.
      }
    }, Math.min(MAX_TIMER_MS, Math.max(0, atMs - Date.now())))
    timer.unref?.()
    timers.set(id, timer)
  }

  const coverAll = async (record: ApprovalRecord, operator: string): Promise<DelegationGrant | undefined> => {
    const targets = targetsOfRecord(record)
    if (targets.length === 0 || deps.resolveDelegation === undefined) return undefined
    const found = await Promise.all(targets.map(t => deps.resolveDelegation!(operator, t)))
    const [first] = found
    if (first === undefined || found.some(g => g === undefined)) return undefined
    const ends = found.map(g => g?.until).filter((u): u is number => u !== undefined)
    return { id: first.id, ...(ends.length > 0 ? { until: Math.min(...ends) } : {}) }
  }

  const holders = async (record: ApprovalRecord): Promise<Array<{ operator: string; until?: number }>> => {
    const targets = targetsOfRecord(record)
    if (targets.length === 0 || deps.delegationHolders === undefined) return []
    return deps.delegationHolders(targets)
  }

  const settle = (record: ApprovalRecord, moved: boolean): void => {
    deps.commit(record)
    if (record.status !== "pending") {
      clear(record.id)
      return
    }
    if (moved) {
      watch(record)
      deps.announce(record)
    }
  }

  const advance = (id: string, fromIndex: number): ApprovalRecord | undefined => {
    const record = deps.liveGet(id)
    if (!record || record.status !== "pending" || record.responders === undefined || currentIndexOf(record) !== fromIndex) return undefined
    const next = advancedRecord(record, Date.now(), deps.contextOf(record), deps.defaultChannels())
    settle(next, true)
    return next
  }

  /** Is the current step still able to answer? Otherwise it moves on now. */
  const RETRY_MS = 30_000
  const MAX_RETRY_MS = 5 * 60_000

  const verifyPower = (id: string, index: number, attempt = 0): Promise<void> =>
    verifyPowerNow(id, index, attempt).catch(() => {
      // A store that went away, or a listener that threw, must not crash the daemon (as the expiry timer).
    })

  const verifyPowerNow = async (id: string, index: number, attempt: number): Promise<void> => {
    const record = deps.liveGet(id)
    if (!record || record.status !== "pending" || currentIndexOf(record) !== index) return
    const step = currentStepOf(record)
    if (step === undefined || (!isGroupStep(step) && step.who === "owner")) return
    // After every await: the request must still be on this very step, and the engine alive, before a timer is armed.
    const stillHere = (): boolean => {
      const now = deps.liveGet(id)
      return !deps.isDisposed() && now !== undefined && now.status === "pending" && currentIndexOf(now) === index
    }
    let ends: number[] = []
    let lost = false
    try {
      if (!isGroupStep(step) && step.who === "delegate") {
        const held = (await holders(record)).filter(h => !isRequesterOperator(record, h.operator))
        lost = held.length === 0
        // The step keeps its power until the last holder's ends.
        const untils = held.map(h => h.until)
        ends = untils.every(u => u !== undefined) ? [Math.max(...(untils as number[]))] : []
      } else {
        // The identities written when the step began, never resolved again.
        const single = isGroupStep(step) ? undefined : currentSingleIdentity(record, step)
        const operators = isGroupStep(step) ? operatorMembersOf(record) : single === undefined || single === "owner" ? [] : [single]

        const grants = await Promise.all(operators.map(o => coverAll(record, o)))
        // A single operator step whose identity is not on the record cannot be answered by anyone.
        lost = grants.some(g => g === undefined) || (!isGroupStep(step) && single === undefined)
        ends = grants.map(g => g?.until).filter((u): u is number => u !== undefined)
      }
    } catch {
      // A resolver that fails is doubt, not an answer: try again later (bounded), the due date still moves the request.
      if (!stillHere()) return
      timerAt(powerTimers, id, Date.now() + Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** attempt), () => {
        void verifyPower(id, index, attempt + 1)
      })
      return
    }
    if (!stillHere()) return
    if (lost) {
      advance(id, index)
      return
    }
    if (ends.length > 0) {
      const end = Math.min(...ends)
      timerAt(powerTimers, id, end, () => {
        void verifyPower(id, index)
      })
    }
  }

  const watch = (record: ApprovalRecord): void => {
    clear(record.id)
    if (deps.isDisposed() || record.status !== "pending" || record.responders === undefined) return
    const index = currentIndexOf(record)
    const due = record.responderStep?.dueAt === undefined ? undefined : Date.parse(record.responderStep.dueAt)
    if (due !== undefined && Number.isFinite(due)) {
      timerAt(dueTimers, record.id, due, () => {
        advance(record.id, index)
      })
    }
    void verifyPower(record.id, index)
  }

  const seed = (record: ApprovalRecord, responders: readonly ResponderStepRecord[]): ApprovalRecord => {
    const base: ApprovalRecord = { ...record, responders: [...responders] }
    const ctx = deps.contextOf(base)
    return placeOnStep(base, firstUsableStep(base, responders, 0, ctx), Date.now(), ctx, deps.defaultChannels())
  }

  const clearAll = (): void => {
    for (const id of [...dueTimers.keys(), ...powerTimers.keys()]) clear(id)
  }

  return { seed, watch, clear, clearAll, coverAll, holders, advance, settle }
}
