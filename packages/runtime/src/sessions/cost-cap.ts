/**
 * The hard per-session cost cap (`agent_start.maxCostUsd`).
 *
 * The cap lives on the descriptor, so it survives a daemon restart and rides
 * along when a session is restarted under a new id.
 *
 * A resumed conversation usually reports its cumulative cost, old spend
 * included. After a cost-cap stop, an explicit restart therefore grants the
 * same cap again, counted from the cost at the restart: without that baseline
 * the session would be stopped again at its first turn-end. Every other resume
 * (daemon restart, crash, automated prompt) keeps counting from where it was.
 *
 * Limit: the cap can only count what the adapter reports. An adapter whose meter
 * starts again from zero in the resumed process counts from zero there too.
 */

export interface CostCapFields {
  /** Hard spend ceiling in USD: the session is stopped at the first turn-end
   *  where `costUsd - costCapBaseUsd` exceeds it. */
  maxCostUsd?: number
  /** `costUsd` from which the cap counts; absent means from zero. Set when a
   *  session stopped by its cap is explicitly restarted. */
  costCapBaseUsd?: number
}

type CappedRow = CostCapFields & { costUsd?: number; endedReason?: string }

/** The cap a resumed `prev` runs under. `explicit`: someone asked for this
 *  restart, as opposed to a schedule or another automated path. */
export function costCapOnResume(prev: CappedRow, explicit: boolean): CostCapFields {
  if (prev.maxCostUsd === undefined) return {}
  const renewed = explicit && prev.endedReason === "cost-cap-exceeded"
  const base = renewed ? (prev.costUsd ?? prev.costCapBaseUsd) : prev.costCapBaseUsd
  return { maxCostUsd: prev.maxCostUsd, ...(base !== undefined ? { costCapBaseUsd: base } : {}) }
}

/** Same-id revival: renew the cap in place and drop the spent end reason. */
export function resumeCostCapInPlace(desc: CappedRow, explicit: boolean): void {
  Object.assign(desc, costCapOnResume(desc, explicit))
  if (desc.endedReason === "cost-cap-exceeded") delete desc.endedReason
}

/** The stop notice when `desc` is over its cap, else undefined. A cost below
 *  the baseline means the adapter's meter restarted from zero: the baseline is
 *  dropped, so the cap never silently grows by the old spend. */
export function costCapBreach(desc: CappedRow): string | undefined {
  if (desc.maxCostUsd === undefined || desc.costUsd === undefined) return undefined
  if (desc.costCapBaseUsd !== undefined && desc.costUsd < desc.costCapBaseUsd) delete desc.costCapBaseUsd
  const base = desc.costCapBaseUsd
  if (desc.costUsd - (base ?? 0) <= desc.maxCostUsd) return undefined
  const since = base === undefined ? "" : ` ($${desc.costUsd - base} since the restart at $${base})`
  return `[cost-cap] cost $${desc.costUsd}${since} exceeds max $${desc.maxCostUsd} — killing session`
}
