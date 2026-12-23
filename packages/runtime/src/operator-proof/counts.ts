/** Per-boot count of `/mcp` requests by caller proof, and the claim classifier. */

import type { IncomingMessage } from "node:http"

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
let resolveClaim: ((req: IncomingMessage) => string | undefined) | undefined

/**
 * The host tells how a claimed id is classified (the existing AIP-46 classes)
 * and how a request's claim is resolved: the daemon's own resolver, so the
 * attested Claude header and Codex thread claims read exactly as the daemon
 * reads them.
 */
export function configureClaimClassifier(
  fn: (claimedSessionId: string) => ClaimClass,
  resolver?: (req: IncomingMessage) => string | undefined,
): void {
  classify = fn
  resolveClaim = resolver
}

/** The request's claim as the daemon resolves it, when the host configured the resolver. */
export function resolveRequestClaim(req: IncomingMessage): { resolved: boolean; claim?: string } {
  if (!resolveClaim) return { resolved: false }
  const claim = resolveClaim(req)
  return claim === undefined ? { resolved: true } : { resolved: true, claim }
}

export function classifyClaim(id: string): ClaimClass {
  try {
    return classify?.(id) ?? "unknown"
  } catch {
    return "unknown"
  }
}
