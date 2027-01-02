/**
 * Freshness rules for the per-hosting-provider price panels
 * (`LLMPricing.endpoints[]`).
 *
 * Publishing a panel is only half the job: a published rate that has moved
 * upstream is worse than no rate, because it reads as current. Two checks
 * turn that into something a scheduled job can act on, and both are pure so
 * they are testable without a network:
 *
 *   - DRIFT: the freshly fetched panel against the committed one, flagged
 *     when a host's price moved past a threshold — a factor (`2x`) OR a
 *     relative change (`20 %`), whichever is crossed first. A factor alone
 *     misses a cheap route (+300 % on $0.002 is still cheap to us, and is
 *     still wrong to publish); a percentage alone misses the tail.
 *   - AGE: how long ago the rows were last observed to change, read from the
 *     same `endpointsAsOf` the tool and the CLI print. No date means the age
 *     is UNKNOWN, which is reported as such and never as fresh.
 *
 * Nothing here fetches or writes: `bin.ts`'s `audit-endpoints` command does
 * the I/O and calls these.
 */

/** One host's rate on a route, as the audit compares it. Both prices are USD
 *  per 1M tokens and must exist — an unpriced host is not a rate row. */
export interface EndpointRate {
  /** The host key (routing tag / pin slug). Never the display name: two rows
   *  can share a provider and differ only by tag. */
  tag: string
  inputPer1M: number
  outputPer1M: number
}

/** A price field the audit compares. */
export type EndpointRateField = "inputPer1M" | "outputPer1M"

/**
 * Thresholds, as published by the weekly job's review comment. Defaults are
 * the ones agreed for these routers: a host that has doubled, or moved more
 * than a fifth of its price, is no longer the rate we published.
 */
export const DEFAULT_DRIFT_RATIO_FACTOR = 2
export const DEFAULT_DRIFT_PERCENT_CHANGE = 20
/** Per-host panels move weekly; a month-old one is not worth showing. */
export const DEFAULT_MAX_AGE_DAYS = 30

export interface EndpointDriftOptions {
  /** Flag when the two prices differ by this factor or more (default 2). */
  ratioFactor?: number
  /** Flag when the price moved by this percentage or more (default 20). */
  percentChange?: number
}

/** One flagged move, with everything a reviewer needs to judge it. */
export interface EndpointDrift {
  tag: string
  field: EndpointRateField
  /** The committed (published) price. */
  before: number
  /** The freshly observed price. */
  after: number
  /** `after / before` when `before > 0`, else `null` (a zero-to-paid move has
   *  no ratio — read `appeared`). */
  ratio: number | null
  /** Relative move in percent, `null` when `before` is zero. */
  percentChange: number | null
  /** True for a host that published no price before and bills one now. */
  appeared: boolean
}

function priceDrift(
  tag: string,
  field: EndpointRateField,
  before: number,
  after: number,
  ratioFactor: number,
  percentChange: number,
): EndpointDrift | undefined {
  if (before === after) return undefined
  if (before <= 0) {
    // No ratio exists against a zero price: a host that was free and now bills
    // is always worth flagging, whatever the thresholds.
    return after > 0
      ? { tag, field, before, after, ratio: null, percentChange: null, appeared: true }
      : undefined
  }
  const ratio = after / before
  const relative = Math.abs(ratio - 1) * 100
  const crossed = Math.max(ratio, 1 / ratio) >= ratioFactor || relative >= percentChange
  if (!crossed) return undefined
  return {
    tag,
    field,
    before,
    after,
    ratio: Math.round(ratio * 10_000) / 10_000,
    percentChange: Math.round(relative * 100) / 100,
    appeared: false,
  }
}

/**
 * Compare two panels of the SAME route, keyed by host tag, and return every
 * move past the thresholds.
 *
 * Only hosts present on BOTH sides, under the same tag, are compared: a tag the
 * committed panel does not carry has no previous price to have moved from, and
 * a tag that left is not a price move (the router's own availability flag
 * already carries that). `appeared` therefore means exactly one thing: a host we
 * published at zero and that bills now.
 */
export function endpointDrifts(
  before: readonly EndpointRate[],
  after: readonly EndpointRate[],
  options: EndpointDriftOptions = {},
): EndpointDrift[] {
  const ratioFactor = options.ratioFactor ?? DEFAULT_DRIFT_RATIO_FACTOR
  const percent = options.percentChange ?? DEFAULT_DRIFT_PERCENT_CHANGE
  const previous = new Map(before.map(row => [row.tag, row]))
  const out: EndpointDrift[] = []
  for (const row of after) {
    const committed = previous.get(row.tag)
    if (!committed) continue
    for (const field of ["inputPer1M", "outputPer1M"] as const) {
      const drift = priceDrift(row.tag, field, committed[field], row[field], ratioFactor, percent)
      if (drift) out.push(drift)
    }
  }
  return out
}

/** Days between two `YYYY-MM-DD` dates, or `null` when either is unparseable. */
export function daysBetweenIso(from: string, to: string): number | null {
  const start = Date.parse(`${from}T00:00:00Z`)
  const end = Date.parse(`${to}T00:00:00Z`)
  if (Number.isNaN(start) || Number.isNaN(end)) return null
  return Math.round((end - start) / 86_400_000)
}

/**
 * Verdict on one route's panel age. `unknown` (no date, or a date this code
 * cannot read) is a distinct answer from `fresh`: a consumer filtering on
 * "recent enough" must treat it as not proven, never as passable.
 */
export interface EndpointAgeVerdict {
  state: "fresh" | "stale" | "unknown"
  /** Age in days when the date is known and not in the future. */
  ageDays: number | null
}

export function endpointPanelAge(
  asOf: string | null | undefined,
  today: string,
  maxAgeDays: number = DEFAULT_MAX_AGE_DAYS,
): EndpointAgeVerdict {
  if (!asOf) return { state: "unknown", ageDays: null }
  const ageDays = daysBetweenIso(asOf, today)
  if (ageDays === null) return { state: "unknown", ageDays: null }
  return { state: ageDays > maxAgeDays ? "stale" : "fresh", ageDays }
}
