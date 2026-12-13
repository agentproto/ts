/**
 * The public service: three gestures (wake, call, release), and the driver
 * interface a provider implements. A driver translates one provider's API; it
 * takes no decision (placement, fallback and budgets belong to the controller)
 * and receives a Transport, never a key.
 */
import type { ArtifactFormat, ModelRef, ResourceRef } from "./core"
import type { DeploymentPhase } from "./lease"
import type { WakeTraceEntry as WakeTraceLike } from "./fallback"
import type { Availability } from "./placement"
import type { Jurisdiction } from "./core"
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

// ── Machine offers ─────────────────────────────────────────────────────────

/** One machine a provider can rent, with its price and what is known of its availability. */
export interface MachineOffer {
  /** Provider that sells the machine (the driver's `provider`). */
  provider: string
  /** Underlying cloud vendor, when the provider resells another one. */
  cloudVendor?: string
  region?: string
  geo?: string
  jurisdiction: Jurisdiction
  /** Provider flavor / instance name. */
  flavor: string
  accelerator: string
  acceleratorCount: number
  gpuMemoryGb?: number
  vcpus?: number
  memoryGb?: number
  /** Price per hour, excl. tax, in the currency stated (no implicit currency). */
  price: { amount: number; currency: string }
  availability: Availability
  /** Accelerator quota; ABSENT when unknown (never 0/0 as a placeholder). */
  quota?: { max: number; used: number }
  /** Where the offer comes from. */
  source: "read" | "declared"
  fetchedAt: string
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

/** A model variant to put on a lane (publish) and check (verify). */
export interface PublishVariant {
  model: ModelRef
  format: ArtifactFormat
  /** Exact adapter, when the variant is an adapter. */
  adapterSha256?: string
  /** Name the variant is served under. */
  name?: string
}

export interface VerifyResult {
  ok: boolean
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
  /** Pins the minimum replica count. Kept for compatibility: a special case of `scale`. */
  setMinReplicas(target: Target, n: number): Promise<void>
  /** Sets the replica count to `n` (0 = off). Optional: use `scaleTo`, which falls back to `setMinReplicas`. */
  scale?(target: Target, n: number): Promise<void>
  /** Optional: makes a variant available on the lane; returns the created resource. */
  publish?(target: Target, variant: PublishVariant): Promise<ResourceRef>
  /** Optional: removes what `publish` created. */
  unpublish?(target: Target, ref: ResourceRef): Promise<void>
  /** Optional: checks a published variant answers on the lane. */
  verify?(target: Target, variant: PublishVariant): Promise<VerifyResult>
  /** Optional: exposes the lease gauge for providers that scale on a custom metric. */
  setLeaseMetric?(target: Target, alive: boolean): Promise<void>
  /** Optional: capacity signal for the target. Nothing in this package calls it: the caller passes the result as `PlacementContext.availability`. */
  availability?(target: Target): Promise<Availability>
  /** Hard stop. The only action that reliably ends spend. */
  stop(target: Target): Promise<void>
  /** Optional: lists the machines the provider can rent, with prices and availability. */
  listOffers?(): Promise<MachineOffer[]>
  /**
   * Optional: destroys what the driver created for this target. Distinct from
   * `stop` (which keeps it, state `stopped`): after `remove` the state is `absent`.
   * Only an administrative gesture calls it; never a wake, a fallback or a watchdog.
   */
  remove?(target: Target): Promise<void>
  /** Cancels a queued / pending wake so it does not queue and bill in parallel. */
  cancelPending(target: Target): Promise<void>
  invoke(target: Target, req: CallRequest): Promise<CallResponse>
}


/** Scales through `scale` when the driver has it, else through `setMinReplicas`. */
export function scaleTo(driver: ServeDriver, target: Target, n: number): Promise<void> {
  if (!Number.isInteger(n) || n < 0) throw new RangeError("replica count must be a non-negative integer")
  return driver.scale ? driver.scale(target, n) : driver.setMinReplicas(target, n)
}
