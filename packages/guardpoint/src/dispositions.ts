/**
 * Dispositions a guard can take, and the subset a seam can actually carry out.
 * A seam declares what it supports; a wanted disposition is degraded to the
 * closest supported one, never silently dropped.
 */

export type Disposition = "pass" | "annotate" | "rewrite" | "hold" | "redirect" | "block"

/** What a rule does when the decision abstains for a technical reason. */
export type AbstainPolicy = "pass-counted" | "escalate" | "hold"

export interface SeamCapabilities {
  canRewrite: boolean
  canHold: boolean
  canAnnotate: boolean
  budgetMs: number
}

/**
 * Downgrade `wanted` to what `seam` supports. `pass`, `redirect` and `block`
 * need no capability. Degradation is one-way: rewrite or hold fall back to
 * annotate, and annotate falls back to pass when the seam cannot annotate
 * either.
 */
export function allowedDisposition(
  wanted: Disposition,
  seam: SeamCapabilities,
): { disposition: Disposition; degraded: boolean } {
  if (wanted === "rewrite") {
    if (seam.canRewrite) return { disposition: wanted, degraded: false }
    return seam.canAnnotate
      ? { disposition: "annotate", degraded: true }
      : { disposition: "pass", degraded: true }
  }
  if (wanted === "hold") {
    if (seam.canHold) return { disposition: wanted, degraded: false }
    return seam.canAnnotate
      ? { disposition: "annotate", degraded: true }
      : { disposition: "pass", degraded: true }
  }
  if (wanted === "annotate" && !seam.canAnnotate) {
    return { disposition: "pass", degraded: true }
  }
  return { disposition: wanted, degraded: false }
}
