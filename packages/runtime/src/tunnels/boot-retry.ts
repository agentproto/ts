/**
 * Boot autostart retry policy for tunnels.
 *
 * A stable tunnel restored at daemon boot can fail transiently (the
 * provisioning service rate-limits a burst with 429, an edge API answers 5xx,
 * the network is briefly down). Those failures are retried with an
 * exponential, bounded, jittered delay (or the server's `Retry-After` when it
 * gives one). Permanent failures — a bad configuration, another 4xx — are not
 * retried. Kept out of `registry.ts` so the registry stays under its line cap.
 */

import type { TunnelDescriptor } from "./registry.js"

export interface BootRetryOptions {
  /** Number of fast exponential retries before switching to the slow pace. Default 5. */
  maxRetries?: number
  /** First exponential delay before jitter. Default 1000ms. */
  baseDelayMs?: number
  /** Upper bound for one fast-phase retry delay. Default 60000ms. */
  maxDelayMs?: number
  /** Slow-phase retry interval (jittered, never above this). Default 300000ms (5 min). */
  slowDelayMs?: number
  /** Upper bound applied to a server-provided `Retry-After`. Default 300000ms. */
  maxRetryAfterMs?: number
  /** Jitter source, 0..1. Default `Math.random` (injectable for tests). */
  random?: () => number
  /** Minimum gap between two `cloudflare-provisioned` boot starts. Default 500ms. */
  provisionedSpacingMs?: number
}

export interface ResolvedBootRetryOptions {
  maxRetries: number
  baseDelayMs: number
  maxDelayMs: number
  slowDelayMs: number
  maxRetryAfterMs: number
  random: () => number
  provisionedSpacingMs: number
}

export const DEFAULT_BOOT_RETRY: ResolvedBootRetryOptions = {
  maxRetries: 5,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  slowDelayMs: 300_000,
  maxRetryAfterMs: 300_000,
  random: () => Math.random(),
  provisionedSpacingMs: 500,
}

export function resolveBootRetryOptions(opts?: BootRetryOptions): ResolvedBootRetryOptions {
  return {
    maxRetries: opts?.maxRetries ?? DEFAULT_BOOT_RETRY.maxRetries,
    baseDelayMs: opts?.baseDelayMs ?? DEFAULT_BOOT_RETRY.baseDelayMs,
    maxDelayMs: opts?.maxDelayMs ?? DEFAULT_BOOT_RETRY.maxDelayMs,
    slowDelayMs: opts?.slowDelayMs ?? DEFAULT_BOOT_RETRY.slowDelayMs,
    maxRetryAfterMs: opts?.maxRetryAfterMs ?? DEFAULT_BOOT_RETRY.maxRetryAfterMs,
    random: opts?.random ?? DEFAULT_BOOT_RETRY.random,
    provisionedSpacingMs: opts?.provisionedSpacingMs ?? DEFAULT_BOOT_RETRY.provisionedSpacingMs,
  }
}

/**
 * Parse an HTTP `Retry-After` value: delay-seconds or an HTTP-date. Returns
 * milliseconds, or `undefined` when the header is absent or unparseable.
 */
export function parseRetryAfterMs(value: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed)
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined
  }
  const at = Date.parse(trimmed)
  if (Number.isNaN(at)) return undefined
  return Math.max(0, at - nowMs)
}

export interface BootRetryClassification {
  transient: boolean
  retryAfterMs?: number
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "EADDRNOTAVAIL",
])

const NETWORK_MESSAGE =
  /\b(?:fetch failed|network error|network is unreachable|socket hang up|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+)\b/i

function errorChain(err: unknown): unknown[] {
  const out: unknown[] = []
  const seen = new Set<unknown>()
  const visit = (e: unknown, depth: number): void => {
    if (e === null || e === undefined || seen.has(e) || depth > 8) return
    seen.add(e)
    out.push(e)
    if (typeof e !== "object") return
    visit((e as { cause?: unknown }).cause, depth + 1)
    const nested = (e as { errors?: unknown }).errors
    if (Array.isArray(nested)) for (const child of nested) visit(child, depth + 1)
  }
  visit(err, 0)
  return out
}

function statusOf(e: unknown): number | undefined {
  if (typeof e !== "object" || e === null) return undefined
  const rec = e as { status?: unknown; statusCode?: unknown; response?: { status?: unknown } }
  for (const v of [rec.status, rec.statusCode, rec.response?.status]) {
    if (typeof v === "number" && Number.isFinite(v)) return v
  }
  return undefined
}

function retryAfterOf(e: unknown): number | undefined {
  if (typeof e !== "object" || e === null) return undefined
  const rec = e as {
    retryAfterMs?: unknown
    retryAfter?: unknown
    headers?: { get?: (name: string) => string | null | undefined } | Record<string, unknown>
  }
  if (typeof rec.retryAfterMs === "number" && Number.isFinite(rec.retryAfterMs) && rec.retryAfterMs >= 0) {
    return rec.retryAfterMs
  }
  if (typeof rec.retryAfter === "number" && Number.isFinite(rec.retryAfter) && rec.retryAfter >= 0) {
    return Math.round(rec.retryAfter * 1000)
  }
  if (typeof rec.retryAfter === "string") {
    const parsed = parseRetryAfterMs(rec.retryAfter)
    if (parsed !== undefined) return parsed
  }
  const headers = rec.headers
  if (headers) {
    let raw: string | null | undefined
    if (typeof (headers as { get?: unknown }).get === "function") {
      const get = (headers as { get: (name: string) => string | null | undefined }).get
      raw = get.call(headers, "retry-after") ?? get.call(headers, "Retry-After")
    } else {
      const obj = headers as Record<string, unknown>
      const value = obj["retry-after"] ?? obj["Retry-After"]
      if (typeof value === "string") raw = value
    }
    const parsed = parseRetryAfterMs(raw)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

function isNetworkError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false
  const rec = e as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
  const code = typeof rec.code === "string" ? rec.code : undefined
  if (code && (NETWORK_CODES.has(code) || code.startsWith("UND_ERR_"))) return true
  if (rec.name === "TypeError" && typeof rec.message === "string" && /fetch failed/i.test(rec.message)) {
    return true
  }
  if (rec.name === "TimeoutError") return true
  if (typeof rec.message === "string" && NETWORK_MESSAGE.test(rec.message)) return true
  return false
}

/**
 * Classify an error raised while starting a tunnel at boot.
 *
 * Transient: 429, 408, 5xx, and network/timeout failures. Permanent: other
 * 4xx (401/402/403/404/409/...), bad configuration, OIDC login errors, and
 * anything unrecognised. A server's `Retry-After` is surfaced when present.
 */
export function classifyBootStartError(err: unknown): BootRetryClassification {
  const chain = errorChain(err)
  let retryAfterMs: number | undefined
  for (const e of chain) {
    if (retryAfterMs === undefined) retryAfterMs = retryAfterOf(e)
  }
  const withRetryAfter = (transient: boolean): BootRetryClassification =>
    retryAfterMs !== undefined ? { transient, retryAfterMs } : { transient }
  for (const e of chain) {
    if (typeof e !== "object" || e === null) continue
    const rec = e as { name?: unknown; code?: unknown; message?: unknown }
    if (rec.name === "TunnelStartAbortedError") return { transient: false }
    if (rec.name === "OidcError") return withRetryAfter(false)
    const status = statusOf(e)
    if (status !== undefined) {
      const transient = status === 408 || status === 429 || (status >= 500 && status <= 599)
      return withRetryAfter(transient)
    }
    if (isNetworkError(e)) return withRetryAfter(true)
    if (typeof rec.message === "string") {
      if (/\b429\b|\btoo many requests\b/i.test(rec.message)) return withRetryAfter(true)
      if (/\b5\d\d\b/.test(rec.message)) return withRetryAfter(true)
    }
  }
  return { transient: false }
}

/**
 * Delay before the next boot retry. `attempt` is the number of failures so
 * far (1 for the first retry). `Retry-After` wins when present (bounded by
 * `maxRetryAfterMs`). Otherwise the first `maxRetries` retries grow
 * exponentially up to `maxDelayMs`; after that retries continue indefinitely
 * at `slowDelayMs` (the cap) while the failure stays transient. In both
 * phases the delay is jittered between 50% and 100% of its nominal value.
 */
export function bootRetryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  cfg: ResolvedBootRetryOptions,
): number {
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(cfg.maxRetryAfterMs, Math.max(0, Math.round(retryAfterMs)))
  }
  const nominal =
    attempt <= cfg.maxRetries
      ? Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** Math.max(0, attempt - 1))
      : cfg.slowDelayMs
  const rawJitter = cfg.random()
  const jitter = Number.isFinite(rawJitter) ? Math.min(1, Math.max(0, rawJitter)) : 0.5
  return Math.max(1, Math.round(nominal * (0.5 + 0.5 * jitter)))
}

/** Error thrown by a failed tunnel start that preserves its retry classification. */
export class TunnelStartFailure extends Error {
  readonly transient: boolean
  readonly retryAfterMs?: number
  constructor(message: string, info: BootRetryClassification) {
    super(message)
    this.name = "TunnelStartFailure"
    this.transient = info.transient
    if (info.retryAfterMs !== undefined) this.retryAfterMs = info.retryAfterMs
  }
}

export interface BootRetryEntry {
  desc: TunnelDescriptor
  bootRetry?: { timer: ReturnType<typeof setTimeout>; token: number }
  bootRetryToken?: number
}

export interface BootRetryManagerDeps<E extends BootRetryEntry> {
  config: ResolvedBootRetryOptions
  onLog?: (line: string) => void
  onChange: () => void
  run: (entry: E, attempt: number, token: number) => Promise<void>
}

/** Owns per-entry boot retry timers/tokens and their status bookkeeping. */
export class BootRetryManager<E extends BootRetryEntry> {
  private seq = 0

  constructor(private readonly deps: BootRetryManagerDeps<E>) {}

  get config(): ResolvedBootRetryOptions {
    return this.deps.config
  }

  /** Start a guarded initial boot attempt for `entry` and return its token. */
  beginAttempt(entry: E): number {
    const token = ++this.seq
    entry.bootRetryToken = token
    return token
  }

  schedule(
    entry: E,
    failedAttempt: number,
    retryAfterMs: number | undefined,
    message: string,
  ): void {
    if (entry.bootRetry) clearTimeout(entry.bootRetry.timer)
    const delay = bootRetryDelayMs(failedAttempt, retryAfterMs, this.deps.config)
    const token = ++this.seq
    entry.bootRetryToken = token
    const desc = entry.desc
    desc.status = "error"
    desc.retryAt = new Date(Date.now() + delay).toISOString()
    desc.retryAttempt = failedAttempt
    const timer = setTimeout(() => {
      void this.fire(entry, failedAttempt + 1, token)
    }, delay)
    if (timer.unref) timer.unref()
    entry.bootRetry = { timer, token }
    if (failedAttempt <= this.deps.config.maxRetries) {
      this.deps.onLog?.(
        `[tunnel] autostart retry scheduled for ${desc.name ?? desc.id} in ${delay}ms ` +
          `(attempt ${failedAttempt}/${this.deps.config.maxRetries}): ${message}`,
      )
    } else if (failedAttempt === this.deps.config.maxRetries + 1) {
      this.deps.onLog?.(
        `[tunnel] autostart fast retries exhausted for ${desc.name ?? desc.id}; ` +
          `retrying about every ${this.deps.config.slowDelayMs}ms (jittered) while the failure is transient: ${message}`,
      )
    }
    this.deps.onChange()
  }

  private async fire(entry: E, attempt: number, token: number): Promise<void> {
    if (entry.bootRetryToken !== token) return
    entry.bootRetry = undefined
    try {
      await this.deps.run(entry, attempt, token)
    } finally {
      if (entry.bootRetryToken === token) {
        entry.bootRetryToken = undefined
        entry.bootRetry = undefined
      }
    }
  }

  /** Cancel a pending/in-flight retry and clear the descriptor's retry status. */
  cancel(entry: E, persist = true): void {
    if (entry.bootRetry) clearTimeout(entry.bootRetry.timer)
    const had =
      entry.bootRetry !== undefined ||
      entry.bootRetryToken !== undefined ||
      entry.desc.retryAt !== undefined ||
      entry.desc.retryAttempt !== undefined
    entry.bootRetry = undefined
    entry.bootRetryToken = undefined
    delete entry.desc.retryAt
    delete entry.desc.retryAttempt
    if (had && persist) this.deps.onChange()
  }

  /** Clear retry metadata on a successful/permanent boot outcome. */
  clear(entry: E, persist = true): void {
    const had = entry.desc.retryAt !== undefined || entry.desc.retryAttempt !== undefined
    delete entry.desc.retryAt
    delete entry.desc.retryAttempt
    if (persist && had) this.deps.onChange()
  }
}

/**
 * Serializes provisioned starts so they never fire in one burst: each start
 * waits until at least `spacingMs` has elapsed since the previous one began.
 */
export class ProvisionedStartSpacer {
  private tail: Promise<void> = Promise.resolve()
  private lastStartAt = 0

  constructor(private readonly spacingMs: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail
    let release!: () => void
    this.tail = new Promise<void>(resolve => {
      release = resolve
    })
    await prev
    try {
      if (this.spacingMs > 0 && this.lastStartAt > 0) {
        const wait = this.spacingMs - (Date.now() - this.lastStartAt)
        if (wait > 0) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, wait)
            if (timer.unref) timer.unref()
          })
        }
      }
      this.lastStartAt = Date.now()
      return await fn()
    } finally {
      release()
    }
  }
}
