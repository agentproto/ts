/**
 * The public service: three gestures (wake, call, release), and the driver
 * interface a provider implements. A driver translates one provider's API; it
 * takes no decision (placement, fallback and budgets belong to the controller)
 * and receives a Transport, never a key.
 */
import type { ResourceRef } from "./core"
import type { DeploymentPhase } from "./lease"
import type { WakeTraceEntry as WakeTraceLike } from "./fallback"
import type { Target } from "./target"

// ── Service ────────────────────────────────────────────────────────────────

export interface WakeRequest {
  /** Stable alias the caller knows; the registry decides what is behind it. */
  alias: string
  requester: string
  /** How long the caller needs the model, seconds (capped by the lease strategy). */
  leaseSeconds: number
  requestId: string
  /** Required: waking is a creation of spend. */
  idempotencyKey: string
}

export interface WakeResult {
  leaseId: string
  deployment: ResourceRef
  targetId: string
  ready: boolean
  phase: DeploymentPhase
  /** Set when the target is still waking: when to ask again. */
  retryAfterSeconds?: number
  trace: WakeTraceLike[]
}

export interface CallRequest {
  alias: string
  requestId: string
  /** OpenAI-compatible request body (chat completions / completions). */
  body: unknown
  stream?: boolean
}

export interface CallResponse {
  status: number
  headers: Readonly<Record<string, string>>
  body: unknown
}

export interface ReleaseResult {
  released: boolean
  /** True when no lease remains and the hold was dropped. */
  held: boolean
}

export interface ModelHostService {
  /** Brings an alias to ready (or reports it is waking) and grants a lease. */
  wake(req: WakeRequest): Promise<WakeResult>
  /**
   * Calls the model. A target that is not ready answers with a typed
   * `wake_in_progress` error (503 + Retry-After): a caller must not count it as
   * a failure and must not retry in a loop that doubles requests to a sleeping target.
   */
  call(req: CallRequest): Promise<CallResponse>
  /** Drops a lease. The hold ends at once when it was the last one. */
  release(leaseId: string): Promise<ReleaseResult>
}

// ── Driver ─────────────────────────────────────────────────────────────────

export interface DeploymentState {
  phase: DeploymentPhase
  minReplicas: number
  /** Provider queue position while waiting for a host. */
  hostQueue?: { rank: number; total: number }
  /** The platform put the deployment back to standby since the last read (then cleared). */
  interrupted?: boolean
  detail?: string
}

export interface ServeDriver {
  readonly provider: string
  state(target: Target): Promise<DeploymentState>
  /**
   * Idempotent wake ping. One ping may be ignored by the platform (measured):
   * the caller repeats it until the target leaves standby.
   */
  wakePing(target: Target, ctx: { requestId: string }): Promise<void>
  /** Pins the minimum replica count. */
  setMinReplicas(target: Target, n: number): Promise<void>
  /** Optional: exposes the lease gauge for providers that scale on a custom metric. */
  setLeaseMetric?(target: Target, alive: boolean): Promise<void>
  /** Hard stop. The only action that reliably ends spend. */
  stop(target: Target): Promise<void>
  /** Cancels a queued / pending wake so it does not queue and bill in parallel. */
  cancelPending(target: Target): Promise<void>
  invoke(target: Target, req: CallRequest): Promise<CallResponse>
}

