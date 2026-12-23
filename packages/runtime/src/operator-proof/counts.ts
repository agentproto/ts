/** Per-boot count of `/mcp` requests by caller proof, and the claim classifier. */

import type { CallerProofKind } from "./caller.js"

export const callerProofs: Partial<Record<CallerProofKind, number>> = {}
export const startedAt = new Date().toISOString()

export function countCallerProof(kind: CallerProofKind): void {
  callerProofs[kind] = (callerProofs[kind] ?? 0) + 1
}

export function resetCallerProofs(): void {
  for (const k of Object.keys(callerProofs)) delete callerProofs[k as CallerProofKind]
}

export type ClaimClass = "external" | "delivered" | "undelivered" | "unknown"

let classify: ((claimedSessionId: string) => ClaimClass) | undefined

/** The host tells how a claimed id is classified (the existing AIP-46 classes). */
export function configureClaimClassifier(fn: (claimedSessionId: string) => ClaimClass): void {
  classify = fn
}

export function classifyClaim(id: string): ClaimClass {
  try {
    return classify?.(id) ?? "unknown"
  } catch {
    return "unknown"
  }
}
