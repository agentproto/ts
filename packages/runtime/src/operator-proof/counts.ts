/** Per-boot count of `/mcp` requests by caller proof. */

import type { CallerProofKind } from "./caller.js"

export const callerProofs: Partial<Record<CallerProofKind, number>> = {}
export const startedAt = new Date().toISOString()

export function countCallerProof(kind: CallerProofKind): void {
  callerProofs[kind] = (callerProofs[kind] ?? 0) + 1
}

export function resetCallerProofs(): void {
  for (const k of Object.keys(callerProofs)) delete callerProofs[k as CallerProofKind]
}
