/**
 * Ingress ownership as the push providers see it (AIP-60, feeds; AIP-73,
 * tunnels).
 *
 * The daemon owns the proof that its designated public address reaches THIS
 * daemon and nobody else (an in-band probe, plus the tunnel provider's
 * `connectors()` when it has one). This module is only the narrow view a
 * provider needs: who this instance is, whether the address is proven, and
 * whether a foreign address is still served. Like `sentinel-public-url.ts`,
 * the daemon injects it, which keeps the provider free of tunnel wiring and
 * trivially testable. With no view injected (tests, embedders) providers keep
 * their previous behaviour: no proof required, no owner recorded.
 */

/** `proven`: the address reaches this daemon only. `unproven`: not checked yet,
 *  or the probes failed (nothing says the address is shared). `conflict`: another
 *  daemon answers on the address. `unready`: no designated address, or several
 *  candidates (ambiguity is not readiness). */
export type IngressState = "proven" | "unproven" | "conflict" | "unready"

export interface IngressStatus {
  state: IngressState
  /** The designated address (origin) the state is about. */
  origin?: string
  /** Why the state is not `proven`. */
  reason?: string
}

/** Whether an address that is not ours still has a live ingress behind it. */
export type OriginLiveness = "alive" | "dead" | "unknown"

export interface IngressView {
  /** Persistent identity of this daemon instance (owner of the hooks it makes). */
  readonly instanceId: string
  status(): IngressStatus
  /** Probe a foreign origin. Absent = nothing is known, treated as `unknown`. */
  liveness?(origin: string): Promise<OriginLiveness>
}

let configured: (() => IngressView | undefined) | undefined

/** Daemon boot wires the ingress guard here. */
export function setSentinelIngress(source: (() => IngressView | undefined) | undefined): void {
  configured = source
}

export function getSentinelIngress(): IngressView | undefined {
  return configured?.()
}
