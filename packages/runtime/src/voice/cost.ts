/**
 * What a voice operation cost, in the shape every voice tool answers with.
 *
 * `amount` is `null` with `status: "unknown"` whenever the vendor does not
 * report a price — never `0`. A zero is reserved for a run that genuinely
 * costs nothing (on-device synthesis); `measured` means the vendor told us,
 * `estimated` means we derived it.
 */

export type VoiceCostStatus = "measured" | "estimated" | "unknown"

export interface VoiceCost {
  amount: number | null
  currency: "USD"
  status: VoiceCostStatus
}

/** A vendor-reported cost in US dollars; unknown when it reported none. */
export function costFromResult(costUsd: unknown): VoiceCost {
  if (typeof costUsd === "number" && Number.isFinite(costUsd) && costUsd >= 0) {
    return { amount: costUsd, currency: "USD", status: "measured" }
  }
  return { amount: null, currency: "USD", status: "unknown" }
}
