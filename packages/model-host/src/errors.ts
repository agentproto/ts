/**
 * Closed list of errors. Seven families from the plan (capacity, quota,
 * budget, rule, credentials, provider down, invalid request) plus one
 * non-failure family (`wake`): a target that is still waking up.
 *
 * Only `capacity`, `quota` and `provider_down` move a wake to the next rung of
 * the fallback ladder, and only for a wake, never in the middle of a stream.
 */

export type ErrorFamily =
  | "capacity"
  | "quota"
  | "budget"
  | "rule"
  | "credentials"
  | "provider_down"
  | "invalid_request"
  | "wake"

export interface ErrorSpec {
  family: ErrorFamily
  /** Suggested HTTP status when the door has to answer a client. */
  httpStatus: number
  /** Moves a wake to the next rung of the ladder. */
  advancesFallback: boolean
  /** The same target may be retried (after a delay). */
  retrySameTarget: boolean
  description: string
}

export const ERROR_SPECS = {
  /** No host free. Measured: waits of 57 min (L40S), 78 min (H100) in one night. */
  capacity_unavailable: spec("capacity", 503, true, false, "No host is available for the requested flavor."),
  /** The wait for a host exceeded the rule's limit; the pending request MUST be cancelled. */
  host_queue_timeout: spec("capacity", 504, true, false, "Waited for a host longer than the rule allows."),
  /** Hard refusal at creation / wake (`402 quota exceeded`). Interrupted jobs keep their GPU reserved. */
  quota_exceeded: spec("quota", 402, true, false, "The provider quota is full."),
  budget_exceeded: spec("budget", 429, false, false, "The budget envelope does not allow this spend."),
  policy_violation: spec("rule", 403, false, false, "A hard placement constraint refuses every target."),
  unqualified_target: spec("rule", 409, false, false, "The (base, quantization, image, target) is not qualified."),
  data_class_forbidden: spec("rule", 403, false, false, "The data class may not be sent to this provider."),
  credentials_invalid: spec("credentials", 502, false, false, "The provider refused the identity used by the transport."),
  provider_unavailable: spec("provider_down", 502, true, false, "The provider API is down or returned a server error."),
  network_error: spec("provider_down", 502, true, false, "The provider could not be reached."),
  /** The platform put the target back to standby (measured: ~3 min 48 s after the last request during a long start). */
  standby_interrupted: spec("provider_down", 503, false, true, "The platform returned the target to standby while we needed it."),
  /** `503 + Retry-After` while the target wakes. Not a failure; the router must not count it as one. */
  wake_in_progress: spec("wake", 503, false, true, "The target is waking up; retry after the indicated delay."),
  invalid_request: spec("invalid_request", 400, false, false, "The request is malformed."),
} as const satisfies Record<string, ErrorSpec>

function spec(
  family: ErrorFamily,
  httpStatus: number,
  advancesFallback: boolean,
  retrySameTarget: boolean,
  description: string,
): ErrorSpec {
  return { family, httpStatus, advancesFallback, retrySameTarget, description }
}

export type ErrorCode = keyof typeof ERROR_SPECS

export const ERROR_CODES = Object.keys(ERROR_SPECS) as ErrorCode[]

export function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(ERROR_SPECS, v)
}

export class ModelHostError extends Error {
  readonly code: ErrorCode
  readonly retryAfterSeconds?: number
  readonly targetId?: string
  readonly detail?: string
  /** Wake attempts made before failing, set by the fallback loop. */
  trace?: import("./fallback").WakeTraceEntry[]

  constructor(
    code: ErrorCode,
    opts: { message?: string; retryAfterSeconds?: number; targetId?: string; detail?: string; cause?: unknown } = {},
  ) {
    super(opts.message ?? ERROR_SPECS[code].description, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = "ModelHostError"
    this.code = code
    this.retryAfterSeconds = opts.retryAfterSeconds
    this.targetId = opts.targetId
    this.detail = opts.detail
  }

  get spec(): ErrorSpec {
    return ERROR_SPECS[this.code]
  }
}

export function isModelHostError(e: unknown): e is ModelHostError {
  return e instanceof ModelHostError
}

/** True when the error moves a wake to the next rung. */
export function advancesFallback(code: ErrorCode): boolean {
  return ERROR_SPECS[code].advancesFallback
}

/** A raw provider signal, as a driver sees it. */
export interface ProviderSignal {
  status?: number
  /** Provider message or info text. */
  message?: string
  /** Provider machine code, e.g. a platform state reason. */
  code?: string
  retryAfterSeconds?: number
  /** The driver knows the target is mid-wake (state queued/initializing/starting). */
  waking?: boolean
}

/**
 * Maps a raw provider signal to a typed error. Drivers call this so that every
 * provider's quirks end in the same closed list. Measured shapes (S1):
 *   - `402` + "quota exceeded"                         -> quota_exceeded
 *   - "still looking for an available host"            -> capacity_unavailable
 *   - `503` + Retry-After from a sleeping target       -> wake_in_progress
 *   - `502` while the target is mid-wake (`waking`)      -> wake_in_progress
 *   - code "..._INTERRUPTED_BY_PLATFORM"               -> standby_interrupted
 */
export function classifyProviderSignal(sig: ProviderSignal, targetId?: string): ModelHostError {
  const msg = sig.message ?? ""
  const code = sig.code ?? ""
  const base = { targetId, detail: msg || code || undefined }
  if (/interrupted[_ ]by[_ ]platform/i.test(code) || /interrupted[_ ]by[_ ]platform/i.test(msg)) {
    return new ModelHostError("standby_interrupted", base)
  }
  if (sig.status === 402 || /quota exceeded/i.test(msg)) return new ModelHostError("quota_exceeded", base)
  if (/looking for an available host/i.test(msg)) return new ModelHostError("capacity_unavailable", base)
  if (sig.status === 401 || sig.status === 403) return new ModelHostError("credentials_invalid", base)
  if (sig.status === 400 || sig.status === 422) return new ModelHostError("invalid_request", base)
  if (sig.status === 503 && sig.retryAfterSeconds !== undefined) {
    return new ModelHostError("wake_in_progress", { ...base, retryAfterSeconds: sig.retryAfterSeconds })
  }
  if (sig.status === 502 && sig.waking) {
    return new ModelHostError("wake_in_progress", { ...base, retryAfterSeconds: sig.retryAfterSeconds ?? 10 })
  }
  return new ModelHostError("provider_unavailable", base)
}
