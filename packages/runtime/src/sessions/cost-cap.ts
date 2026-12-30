/**
 * The hard per-session cost cap (`agent_start.maxCostUsd`).
 *
 * The cap covers the whole chain: a session, its restarts and its fresh
 * continuations (context limit, handoff). It lives on the descriptor, with what
 * is needed to count the chain, so no hop loses it or starts it over.
 *
 * Chain total = `costCarriedUsd` + `costUsd`. `costUsd` is what the adapter
 * reports for the current conversation, so spend it does not report is carried:
 * earlier conversations of the chain, and the old spend when a resumed adapter's
 * meter starts again from zero (seen as a total below `costResumedAtUsd`).
 *
 * Limit: an adapter does not say whether the meter of a resumed conversation went
 * on or started again. If it started again and its first reading is already above
 * the old one, the two look the same and the old conversation's spend is missed,
 * once. A conversation known to be new is always carried exactly.
 *
 * After a cost-cap stop there are two ways on:
 *   - a plain restart or fresh continuation asked for by a person or the parent grants the same amount
 *     again, counted from there (`costCapBaseUsd`);
 *   - a restart with a new `maxCostUsd` sets the ceiling for the chain total.
 *
 * Nothing else renews the amount: a daemon restart, a schedule, a follow, a
 * restart after a crash or a prompt keeps the spend already made. Callers opt in
 * with `renewCostCap`, so a new restart path is safe by default.
 */
import type { SessionDescriptor } from "./types.js"

export interface CostCapFields {
  /** Hard spend ceiling in USD, checked at each turn-end. */
  maxCostUsd?: number
  /** Chain total from which the cap counts; absent means from zero. */
  costCapBaseUsd?: number
  /** Spend of the chain that `costUsd` does not include. */
  costCarriedUsd?: number
  /** Chain total when this conversation was last resumed. */
  costResumedAtUsd?: number
}

type CappedRow = CostCapFields & { costUsd?: number; endedReason?: string }

const usd = (n: number): string => `$${n.toFixed(2)}`

/** What the chain has spent so far. */
export function chainCostUsd(row: CappedRow): number {
  return (row.costCarriedUsd ?? 0) + (row.costUsd ?? 0)
}

/** Only the cap fields of `row`, for the spawn paths that hand them over. */
export function costCapFields(row: CostCapFields): CostCapFields {
  return {
    ...(row.maxCostUsd !== undefined ? { maxCostUsd: row.maxCostUsd } : {}),
    ...(row.costCapBaseUsd !== undefined ? { costCapBaseUsd: row.costCapBaseUsd } : {}),
    ...(row.costCarriedUsd !== undefined ? { costCarriedUsd: row.costCarriedUsd } : {}),
    ...(row.costResumedAtUsd !== undefined ? { costResumedAtUsd: row.costResumedAtUsd } : {}),
  }
}

/** Why `maxCostUsd` cannot be the new ceiling of `prev`'s chain, or undefined. */
export function costCapRaiseProblem(prev: CappedRow, maxCostUsd: number | undefined): string | undefined {
  if (maxCostUsd === undefined) return undefined
  if (typeof maxCostUsd !== "number" || !Number.isFinite(maxCostUsd) || maxCostUsd <= 0) return "maxCostUsd must be a positive number of dollars"
  const spent = chainCostUsd(prev)
  if (maxCostUsd > spent) return undefined
  return `maxCostUsd is the ceiling for everything this session has spent, ${usd(spent)} so far: give an amount above it`
}

/** The ceiling and where it counts from, on the next hop of the chain. */
function nextCeiling(prev: CappedRow, renew: boolean, raisedTo?: number): CostCapFields {
  if (raisedTo !== undefined) return { maxCostUsd: raisedTo }
  const base = renew && prev.endedReason === "cost-cap-exceeded" ? chainCostUsd(prev) : prev.costCapBaseUsd
  return costCapFields({ maxCostUsd: prev.maxCostUsd, costCapBaseUsd: base })
}

/** Whether a restart called by session `callerId` may grant the amount again:
 *  the operator (no calling session) or the parent. */
export function mayRenewCostCap(callerId: string | undefined, prev: { parentSessionId?: string }): boolean {
  return callerId === undefined || callerId === prev.parentSessionId
}

/** The cap when `prev`'s conversation is resumed. `renew`: grant the amount again
 *  after a cost-cap stop. `raisedTo`: the new ceiling given with the restart.
 *  `blank`: the conversation could not be loaded and a new one starts. */
export function costCapOnResume(prev: CappedRow, renew: boolean, raisedTo?: number, blank = false): CostCapFields {
  const next = nextCeiling(prev, renew, raisedTo)
  if (next.maxCostUsd === undefined) return {}
  const spent = chainCostUsd(prev)
  if (blank) return { ...next, ...(spent > 0 ? { costCarriedUsd: spent } : {}) }
  return {
    ...next,
    ...(prev.costCarriedUsd !== undefined ? { costCarriedUsd: prev.costCarriedUsd } : {}),
    ...(spent > 0 ? { costResumedAtUsd: spent } : {}),
  }
}

/** The cap when `prev` goes on in a new conversation, whose meter starts at zero.
 *  `requested`: the ceiling of the original spawn, for a row that predates the
 *  descriptor field. */
export function costCapOnContinue(prev: CappedRow, requested: number | undefined, renew: boolean): CostCapFields {
  return costCapOnResume({ ...prev, maxCostUsd: prev.maxCostUsd ?? requested }, renew, undefined, true)
}

/** Same-id revival: set the cap in place and drop the spent end reason. */
export function resumeCostCapInPlace(desc: CappedRow, renew: boolean): void {
  Object.assign(desc, costCapOnResume(desc, renew))
  if (desc.endedReason === "cost-cap-exceeded") delete desc.endedReason
}

/** The stop notice when `desc` is over its cap, else undefined. */
export function costCapBreach(desc: CappedRow & { id?: string }): string | undefined {
  if (desc.maxCostUsd === undefined || desc.costUsd === undefined) return undefined
  if (desc.costResumedAtUsd !== undefined && chainCostUsd(desc) < desc.costResumedAtUsd) {
    desc.costCarriedUsd = desc.costResumedAtUsd
  }
  if (chainCostUsd(desc) - (desc.costCapBaseUsd ?? 0) <= desc.maxCostUsd) return undefined
  return `[cost-cap] ${describeCostCap(desc)}; stopping the session`
}

function describeCostCap(desc: CappedRow): string {
  const total = `spent ${usd(chainCostUsd(desc))} in total${desc.costCarriedUsd ? ", earlier sessions of the chain included" : ""}`
  const base = desc.costCapBaseUsd ? `, counted from ${usd(desc.costCapBaseUsd)}` : ""
  return `${total}, over its cap of ${usd(desc.maxCostUsd ?? 0)}${base}`
}

/** The message a parent gets when its child is stopped by the cap. */
export function formatCostCapNotice(child: SessionDescriptor): string {
  const named = child.label ? `${child.label} (session ${child.id})` : `session ${child.id}`
  return (
    `[child-cost-cap] Your child ${named} was stopped at its cost cap: it ${describeCostCap(child)}. ` +
    `Its conversation is kept. To raise the cap and let it go on with its context, call ` +
    `session_restart with { sessionId: "${child.id}", maxCostUsd: <new ceiling for the total, above ${usd(chainCostUsd(child))}> }. ` +
    `Without maxCostUsd, session_restart grants another ${usd(child.maxCostUsd ?? 0)} from here.`
  )
}
