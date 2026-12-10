/**
 * Leases and the hold strategy.
 *
 * A lease says "I need this deployment until time T". Measured on a managed
 * container platform (S1):
 *   - HTTP requests alone do not hold a target: it returned to standby ~5 min
 *     after the last request even with a 120 s cool-down setting;
 *   - a target that is slow to start, with no requests, was put back to standby
 *     3 min 48 s after the last request, BEFORE it listened (the start is lost);
 *   - a single wake request did not wake a sleeping target: repeated requests
 *     did (~25 s on a tiny target);
 *   - a custom "lease alive" metric kept a target up ~4 min 14 s past expiry,
 *     with no traffic;
 *   - pinning min replicas to 1 held it with no traffic and no metric;
 *   - a state called "running" does not mean "ready".
 * So the strategy is layered: the controller pins min replicas while a lease is
 * alive, repeats wake pings while the target is not ready, exposes the metric
 * as a safety net, and always keeps a hard stop (no resource without an
 * automatic stop at the provider).
 */

export interface LeaseStrategy {
  /** Pin this many replicas while at least one lease is alive. */
  holdMinReplicas: number
  /** Repeat a wake ping this often while the target is not ready. Must stay well under the ~228 s measured interruption. */
  wakePingSeconds: number
  /** Expose a `lease_alive` gauge from the container as a safety net. */
  metric: { enabled: boolean; name: string }
  /** Provider cool-down / stabilization window requested at creation. */
  cooldownSeconds: number
  /** After the last lease ends, set min replicas back to 0 immediately, and hard-stop after this many seconds idle. */
  hardStopAfterIdleSeconds: number
  /** No lease may exceed this duration, whatever the client asks. */
  maxLeaseSeconds: number
  /** Measured facts the numbers above come from (documentation, also asserted in tests). */
  measured: {
    interruptedDuringStartSeconds: number
    httpOnlyStandbyAfterLastRequestSeconds: number
    metricStandbyAfterExpirySeconds: number
    minReplicasToZeroStandbySeconds: number
  }
}

export const DEFAULT_LEASE_STRATEGY: LeaseStrategy = {
  holdMinReplicas: 1,
  wakePingSeconds: 10,
  metric: { enabled: true, name: "lease_alive" },
  cooldownSeconds: 600,
  hardStopAfterIdleSeconds: 900,
  maxLeaseSeconds: 4 * 3600,
  measured: {
    interruptedDuringStartSeconds: 228,
    httpOnlyStandbyAfterLastRequestSeconds: 297,
    metricStandbyAfterExpirySeconds: 254,
    minReplicasToZeroStandbySeconds: 556,
  },
}

export interface Lease {
  id: string
  deploymentId: string
  holder: string
  grantedAtMs: number
  expiresAtMs: number
}

export class LeaseBook {
  private readonly leases = new Map<string, Lease>()
  constructor(private readonly strategy: LeaseStrategy = DEFAULT_LEASE_STRATEGY) {}

  grant(args: { id: string; deploymentId: string; holder: string; ttlSeconds: number; nowMs: number }): Lease {
    if (args.ttlSeconds <= 0) throw new RangeError("lease ttl must be > 0")
    const ttl = Math.min(args.ttlSeconds, this.strategy.maxLeaseSeconds)
    const lease: Lease = {
      id: args.id,
      deploymentId: args.deploymentId,
      holder: args.holder,
      grantedAtMs: args.nowMs,
      expiresAtMs: args.nowMs + ttl * 1000,
    }
    this.leases.set(lease.id, lease)
    return lease
  }

  /** Extends a lease; the total age never exceeds maxLeaseSeconds. */
  renew(id: string, ttlSeconds: number, nowMs: number): Lease | undefined {
    const l = this.leases.get(id)
    if (!l || l.expiresAtMs <= nowMs) return undefined
    const cap = l.grantedAtMs + this.strategy.maxLeaseSeconds * 1000
    const renewed = { ...l, expiresAtMs: Math.min(nowMs + ttlSeconds * 1000, cap) }
    this.leases.set(id, renewed)
    return renewed
  }

  release(id: string): boolean {
    return this.leases.delete(id)
  }

  active(deploymentId: string, nowMs: number): Lease[] {
    return [...this.leases.values()].filter(l => l.deploymentId === deploymentId && l.expiresAtMs > nowMs)
  }

  /** Drops expired leases and returns them. */
  sweep(nowMs: number): Lease[] {
    const gone = [...this.leases.values()].filter(l => l.expiresAtMs <= nowMs)
    for (const l of gone) this.leases.delete(l.id)
    return gone
  }

  /** Latest expiry among active leases, or undefined. */
  holdUntilMs(deploymentId: string, nowMs: number): number | undefined {
    const a = this.active(deploymentId, nowMs)
    return a.length ? Math.max(...a.map(l => l.expiresAtMs)) : undefined
  }
}

export type DeploymentPhase = "absent" | "standby" | "queued" | "initializing" | "starting" | "ready" | "stopped" | "failed"

export interface ObservedDeployment {
  phase: DeploymentPhase
  minReplicas: number
  /** ms of the last wake ping we sent. */
  lastPingAtMs?: number
  /** ms since which no lease has been alive (idle). */
  idleSinceMs?: number
  /** Last value of the lease gauge we exposed. */
  metricAlive?: boolean
}

export type HoldAction =
  | { kind: "set_min_replicas"; value: number }
  | { kind: "wake_ping" }
  | { kind: "set_lease_metric"; alive: boolean }
  | { kind: "stop"; reason: string }

/**
 * Pure: given leases and what we observe, which actions keep the target up
 * exactly as long as a lease is alive and no longer.
 */
export function planHold(
  book: LeaseBook,
  deploymentId: string,
  nowMs: number,
  obs: ObservedDeployment,
  strategy: LeaseStrategy = DEFAULT_LEASE_STRATEGY,
): HoldAction[] {
  const alive = book.active(deploymentId, nowMs).length > 0
  const out: HoldAction[] = []

  if (alive) {
    if (obs.minReplicas !== strategy.holdMinReplicas) out.push({ kind: "set_min_replicas", value: strategy.holdMinReplicas })
    if (strategy.metric.enabled && obs.metricAlive !== true) out.push({ kind: "set_lease_metric", alive: true })
    const waking = obs.phase === "standby" || obs.phase === "stopped" || obs.phase === "queued" || obs.phase === "initializing" || obs.phase === "starting"
    if (waking) {
      const due = obs.lastPingAtMs === undefined || nowMs - obs.lastPingAtMs >= strategy.wakePingSeconds * 1000
      if (due) out.push({ kind: "wake_ping" })
    }
    return out
  }

  // No live lease: release the hold at once; stop for good after the idle grace.
  if (obs.minReplicas !== 0) out.push({ kind: "set_min_replicas", value: 0 })
  if (strategy.metric.enabled && obs.metricAlive !== false) out.push({ kind: "set_lease_metric", alive: false })
  const idleFor = obs.idleSinceMs === undefined ? 0 : nowMs - obs.idleSinceMs
  if (obs.phase !== "stopped" && obs.phase !== "absent" && idleFor >= strategy.hardStopAfterIdleSeconds * 1000) {
    out.push({ kind: "stop", reason: `no lease for ${Math.round(idleFor / 1000)} s` })
  }
  return out
}

/** Prometheus text exposed by the container at /metrics (one gauge). */
export function leaseMetricText(alive: boolean, name = DEFAULT_LEASE_STRATEGY.metric.name): string {
  return `# TYPE ${name} gauge\n${name} ${alive ? 1 : 0}\n`
}
