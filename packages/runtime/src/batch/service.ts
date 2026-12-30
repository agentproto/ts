/**
 * The daemon's batch job service: one durable registry, one poller, no agent
 * polling. A caller submits a group of Messages-shaped requests on an
 * API-key auth profile; the service submits them to the provider's batch
 * driver, persists the job and results under `<agentprotoHome>/batches/`,
 * keeps polling through the provider window (and one expiry resubmit), and
 * closes the job with counts and a results path. Wake-up delivery is a
 * separate slice; this service records the `onComplete` sink on the job.
 *
 * All failures are explicit results, never thrown: callers (the tools) map
 * the error code and message straight to an MCP error result.
 */

import { createHash } from "node:crypto"
import { readFile, realpath, stat } from "node:fs/promises"
import { resolve, sep } from "node:path"
import { KeychainStore, getAuthProfile, type AuthProfile, profileSlot } from "@agentproto/auth"
import {
  BatchUnsupportedError,
  BatchValidationError,
  batchRequestSchema,
  expiredCustomIds,
  normalizeBatchStatus,
  validateBatchRequests,
  type AnthropicMessage,
  type BatchCounts,
  type BatchDriver,
  type BatchHandle,
  type BatchRequest,
  type BatchResult,
  type BatchStore,
  type MessagesBody,
} from "@agentproto/batch"
import { profileAllowsModelId } from "../accounts/profile-model-allowlist.js"
import { SLOT_REF_PREFIX } from "../accounts/slot-ref.js"
import { AccountSlotError, AccountSlotExhaustedError, resolveProfileRef } from "../accounts/slots.js"
import { appendBatchUsageJournal, type BatchUsageJournalInput } from "../accounts/usage-journal.js"
import { agentprotoHome } from "../agentproto-home.js"
import { createBatchDriver, nativeDriverForEndpoint, type ResumableBatchDriver } from "./driver-factory.js"
import { actualBatchCost, guardBatchCost } from "./estimate.js"
import { BatchJobRegistry } from "./job-registry.js"
import { BatchPoller, DEFAULT_BATCH_POLL_INTERVAL_MS } from "./poller.js"
import {
  SUPPORTED_SINK_KINDS,
  batchJobRecordSchema,
  batchSubmitInputSchema,
  type BatchCancelResult,
  type BatchDriverResolutionResult,
  type BatchJobRecord,
  type BatchJobResult,
  type BatchJobSummary,
  type BatchListJobsResult,
  type BatchResubmitRefusal,
  type BatchResultsResult,
  type BatchServiceFailure,
  type BatchServiceErrorCode,
  type BatchStatusResult,
  type BatchSubmitResult,
} from "./types.js"
import { refuseSecretRead } from "../access/protected-files.js"

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_RESULT_PAGE_LIMIT = 50
const MAX_RESULT_PAGE_LIMIT = 200
const DEFAULT_MAX_REQUESTS_FILE_BYTES = 20_000_000
const DEFAULT_MAX_REQUESTS_FILE_LINES = 100_000

/** The driver factory seam tests use to supply a simulated driver without
 *  reading any credential. */
export type BatchDriverFactory = (
  profile: AuthProfile,
  ctx: { allowEmulation: boolean; store: BatchStore },
) => BatchDriverResolutionResult | Promise<BatchDriverResolutionResult>

export interface BatchServiceOptions {
  /** Directory that holds `batches/` (default `<agentprotoHome>`). */
  readonly stateDir?: string
  readonly getProfile?: (ref: string) => Promise<AuthProfile | undefined>
  readonly resolveRef?: (ref: string, model: string) => Promise<{ profileRef: string; slot?: string }>
  readonly resolveCredential?: (ref: string) => Promise<string | undefined>
  readonly createDriver?: BatchDriverFactory
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly pollIntervalMs?: number
  /** Test seam for the local-queue emulation's completion function. */
  readonly emulationComplete?: (body: MessagesBody) => Promise<AnthropicMessage>
  /** When set, `requestsFile` must resolve inside one of these directories. */
  readonly requestsFileRoots?: readonly string[]
  readonly maxRequestsFileBytes?: number
  readonly maxRequestsFileLines?: number
  /** Where finished jobs' real usage is journaled (default the usage journal). */
  readonly appendUsage?: (input: BatchUsageJournalInput) => void
}

export interface BatchResultsOptions {
  readonly limit?: number
  readonly offset?: number
  readonly customId?: string
}

export interface BatchListOptions {
  readonly state?: BatchJobRecord["state"]
  readonly limit?: number
  readonly offset?: number
}

async function keychainSecret(ref: string): Promise<string | undefined> {
  try {
    const stored = await new KeychainStore().read(profileSlot(ref))
    return stored && stored.value !== "" ? stored.value : undefined
  } catch {
    return undefined
  }
}

function failure(
  error: BatchServiceErrorCode,
  message: string,
  extra: Partial<Pick<BatchServiceFailure, "estimatedCostUsd" | "maxCostUsd" | "models">> = {},
): BatchServiceFailure {
  return { ok: false, error, message, ...extra }
}

function zeroCounts(total: number): BatchCounts {
  return { processing: total, succeeded: 0, errored: 0, canceled: 0, expired: 0 }
}

function cloneJob(job: BatchJobRecord): BatchJobRecord {
  return structuredClone(job)
}

function isOpen(job: BatchJobRecord): boolean {
  return job.state === "in_progress"
}

function shuttingDownSubmission(): BatchServiceFailure {
  return failure("upstream_error", "The batch service is shutting down; no batch was submitted.")
}

function submitFingerprint(requests: readonly BatchRequest[], onComplete: unknown): string {
  return createHash("sha256").update(JSON.stringify({ requests, onComplete })).digest("hex")
}

export class BatchService {
  readonly registry: BatchJobRegistry
  private readonly deps: BatchServiceOptions
  private readonly now: () => number
  private readonly poller: BatchPoller
  private readonly drivers = new Map<string, BatchDriver>()
  private readonly jobLocks = new Map<string, Promise<void>>()
  private idempotencyTail: Promise<void> = Promise.resolve()
  private readonly resumedBatches = new Set<string>()
  private tickInFlight: Promise<void> | undefined
  private pollerEpoch = 0
  private started = false
  private stopped = false
  /** Caller mutations admitted before a `stop()`, which waits for them. */
  private readonly mutations = new Set<Promise<unknown>>()

  constructor(opts: BatchServiceOptions = {}) {
    this.deps = opts
    this.registry = new BatchJobRegistry(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {})
    this.now = opts.now ?? Date.now
    this.poller = new BatchPoller(
      () => this.pollOnce(),
      opts.pollIntervalMs ?? DEFAULT_BATCH_POLL_INTERVAL_MS,
    )
  }

  /** Re-attach to open jobs on disk at daemon boot. The poller only runs if
   *  an open job exists. `start()` after `stop()` re-arms it. */
  async start(): Promise<void> {
    if (this.started) return
    this.started = true
    this.stopped = false
    await this.updatePoller()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.started = false
    // Invalidate every updatePoller() still pending: an open-jobs read that
    // started before this must not re-arm the poller afterwards.
    this.pollerEpoch += 1
    // Drain what was admitted before this call — the poll tick and the caller
    // mutations (submit, cancel). A submit already past its entry guard may
    // still reach the provider; it notices the stop on its next check and
    // compensates, so nothing it started outlives this call.
    await Promise.all([this.drainMutations(), this.tickInFlight?.catch(() => undefined)])
    // Only now: a trailing updatePoller() from the tick drained above cannot
    // arm the poller behind this.
    this.poller.stop()
    // Background emulation runs belong to this service: abort them and wait for
    // their in-flight completions before stop resolves, so nothing appends to a
    // results file (or bills a provider) once the daemon is gone. The batches
    // stay unfinished, so the next daemon resumes them.
    await this.abortAllRuns()
  }

  /** Run one caller mutation under the shutdown barrier. */
  private async withMutation<T>(fn: () => Promise<T>): Promise<T> {
    const run = fn()
    this.mutations.add(run)
    try {
      return await run
    } finally {
      this.mutations.delete(run)
    }
  }

  private async drainMutations(): Promise<void> {
    while (this.mutations.size > 0) {
      const pending = Array.from(this.mutations)
      await Promise.all(pending.map(run => run.catch(() => undefined)))
    }
  }

  private async abortAllRuns(): Promise<void> {
    this.resumedBatches.clear()
    const drivers = Array.from(this.drivers.values())
    this.drivers.clear()
    await Promise.all(
      drivers.map(async driver => {
        const resumable = driver as ResumableBatchDriver
        if (typeof resumable.abortAll !== "function") return
        await Promise.resolve(resumable.abortAll()).catch(() => undefined)
      }),
    )
  }

  /** Stop one batch's background work and wait for it, without recording a
   *  result for the items it had not finished. */
  private async abortRun(driver: BatchDriver, handle: BatchHandle): Promise<void> {
    const resumable = driver as ResumableBatchDriver
    if (typeof resumable.abort !== "function") return
    await Promise.resolve(resumable.abort(handle)).catch(() => undefined)
  }

  get polling(): boolean {
    return this.poller.active
  }

  private iso(): string {
    return new Date(this.now()).toISOString()
  }

  /** Serialize mutations of one job (poll tick, cancel). The lock is taken
   *  before the fresh record is loaded, so no caller acts on a stale state. */
  private async withJobLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.jobLocks.get(jobId) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.jobLocks.set(jobId, tail)
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.jobLocks.get(jobId) === tail) this.jobLocks.delete(jobId)
    }
  }

  /** Serialize idempotent submits from their synchronous entry: the tail is
   *  installed before the first await, so two concurrent calls cannot both
   *  pass the stored-job check. */
  private async withIdempotencyLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.idempotencyTail
    let release!: () => void
    const current = new Promise<void>(resolve => {
      release = resolve
    })
    const tail = previous.then(() => current)
    this.idempotencyTail = tail
    await previous.catch(() => undefined)
    try {
      return await fn()
    } finally {
      release()
      if (this.idempotencyTail === tail) this.idempotencyTail = Promise.resolve()
    }
  }

  private async updatePoller(): Promise<void> {
    const epoch = ++this.pollerEpoch
    if (this.stopped) {
      this.poller.stop()
      return
    }
    const open = await this.registry.open()
    // Stopped while the read was pending: the poller stays off whatever this
    // snapshot says, and a stop() has already bumped the epoch too.
    if (this.stopped) {
      this.poller.stop()
      return
    }
    // A concurrent submit may have saved an open job after this read started;
    // a newer updatePoller() call owns the answer, so a stale snapshot must
    // not stop the poller again.
    if (epoch !== this.pollerEpoch) return
    this.poller.setActive(open.length > 0)
  }

  private async readRequests(
    input: ReturnType<typeof batchSubmitInputSchema.parse>,
  ): Promise<{ ok: true; requests: BatchRequest[] } | BatchServiceFailure> {
    const hasInline = input.requests !== undefined
    const hasFile = input.requestsFile !== undefined
    if (hasInline === hasFile) {
      return failure("invalid_input", "Pass exactly one of `requests` or `requestsFile`.")
    }
    let parsed: BatchRequest[]
    if (hasFile) {
      const rawPath = input.requestsFile!
      let filePath: string
      let raw: string
      try {
        filePath = resolve(rawPath)
        const roots = this.deps.requestsFileRoots
        if (roots !== undefined && roots.length > 0) {
          const realFile = await realpath(filePath)
          let allowed = false
          for (const root of roots) {
            try {
              const realRoot = await realpath(resolve(root))
              if (realFile === realRoot || realFile.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`)) {
                allowed = true
                break
              }
            } catch {
              // A root that does not exist cannot admit the file.
            }
          }
          if (!allowed) {
            return failure("invalid_input", `requestsFile "${rawPath}" is outside the allowed directories.`)
          }
          filePath = realFile
        }
        refuseSecretRead(filePath)
        const info = await stat(filePath)
        if (!info.isFile()) return failure("invalid_input", `requestsFile "${rawPath}" is not a regular file.`)
        const maxBytes = this.deps.maxRequestsFileBytes ?? DEFAULT_MAX_REQUESTS_FILE_BYTES
        if (info.size > maxBytes) {
          return failure("invalid_input", `requestsFile "${rawPath}" exceeds the ${maxBytes}-byte limit.`)
        }
        raw = await readFile(filePath, "utf8")
        if (Buffer.byteLength(raw, "utf8") > maxBytes) {
          return failure("invalid_input", `requestsFile "${rawPath}" exceeds the ${maxBytes}-byte limit.`)
        }
      } catch (err) {
        return failure(
          "invalid_input",
          `Could not read requestsFile "${rawPath}": ${err instanceof Error ? err.message : String(err)}.`,
        )
      }
      const lines = raw.split("\n")
      const maxLines = this.deps.maxRequestsFileLines ?? DEFAULT_MAX_REQUESTS_FILE_LINES
      if (lines.length > maxLines) {
        return failure("invalid_input", `requestsFile "${rawPath}" exceeds the ${maxLines}-line limit.`)
      }
      parsed = []
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!.trim()
        if (line === "") continue
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          return failure("invalid_input", `requestsFile line ${i + 1} is not valid JSON.`)
        }
        const result = batchRequestSchema.safeParse(value)
        if (!result.success) {
          const issue = result.error.issues[0]
          return failure(
            "invalid_input",
            `requestsFile line ${i + 1} is not a BatchRequest` +
              (issue ? ` (${issue.path.join(".") || "body"}: ${issue.message}).` : "."),
          )
        }
        parsed.push(result.data)
      }
      if (parsed.length === 0) return failure("invalid_input", "requestsFile contains no requests.")
    } else {
      parsed = input.requests ?? []
      if (parsed.length === 0) return failure("invalid_input", "requests must contain at least one request.")
    }
    try {
      validateBatchRequests(parsed)
    } catch (err) {
      if (err instanceof BatchValidationError) return failure("invalid_input", err.message)
      throw err
    }
    return { ok: true, requests: parsed }
  }

  private async resolveProfile(
    rawRef: string,
    model: string,
  ): Promise<{ ok: true; profile: AuthProfile } | BatchServiceFailure> {
    let profileRef = rawRef
    if (profileRef.startsWith(SLOT_REF_PREFIX)) {
      try {
        const resolved = await (this.deps.resolveRef
          ? this.deps.resolveRef(profileRef, model)
          : resolveProfileRef(profileRef, { model }))
        profileRef = resolved.profileRef
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (err instanceof AccountSlotError) {
          if (err instanceof AccountSlotExhaustedError) return failure("slot_exhausted", message)
          if (err.code === "account_slot_profile_ineligible") return failure("model_not_allowed", message)
          if (err.code === "account_slot_invalid") return failure("invalid_input", message)
          if (err.code === "account_slot_profile_disabled") return failure("profile_disabled", message)
        }
        return failure("profile_not_found", message)
      }
    }
    const profile = await (this.deps.getProfile ?? getAuthProfile)(profileRef)
    if (!profile) {
      return failure("profile_not_found", `No auth profile with id "${profileRef}" (see auth_profile_list).`)
    }
    if (profile.disabled) {
      return failure("profile_disabled", `Auth profile "${profileRef}" is disabled.`)
    }
    if (profile.method !== "api-key" || !profile.credentialRef) {
      return failure(
        "unsupported_for_batch",
        `Profile "${profileRef}" (endpoint "${profile.endpoint}", method "${profile.method}") cannot serve batch calls; ` +
          `a batch needs an API-key profile (subscription tokens are bound to their harness).`,
      )
    }
    if (profile.subaccount !== undefined) {
      return failure(
        "unsupported_for_batch",
        `Profile "${profileRef}" is pinned to a sub-account; batch calls do not apply the pin yet.`,
      )
    }
    return { ok: true, profile }
  }

  private async loadDriver(
    profile: AuthProfile,
    allowEmulation: boolean,
  ): Promise<BatchDriverResolutionResult> {
    if (this.deps.createDriver) {
      return this.deps.createDriver(profile, { allowEmulation, store: this.registry.store })
    }
    const secret = profile.credentialRef
      ? await (this.deps.resolveCredential ?? keychainSecret)(profile.credentialRef)
      : undefined
    return createBatchDriver({
      profile,
      ...(secret !== undefined ? { apiKey: secret } : {}),
      allowEmulation,
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
      store: this.registry.store,
      ...(this.deps.emulationComplete ? { emulationComplete: this.deps.emulationComplete } : {}),
    })
  }

  private async driverForJob(job: BatchJobRecord): Promise<BatchDriverResolutionResult> {
    const cached = this.drivers.get(job.id)
    if (cached) return { ok: true, driver: cached }
    const profile = await (this.deps.getProfile ?? getAuthProfile)(job.profileRef)
    if (!profile) {
      return failure("profile_not_found", `No auth profile with id "${job.profileRef}".`)
    }
    return this.loadDriver(profile, job.allowEmulation)
  }

  async submit(rawInput: unknown): Promise<BatchSubmitResult> {
    return this.withMutation(async () => {
      // A stopped service starts nothing: a submit that arrives during shutdown
      // would begin provider calls or an emulation run that nobody can abort.
      if (this.stopped) return shuttingDownSubmission()
      try {
        const parsed = batchSubmitInputSchema.safeParse(rawInput)
        if (!parsed.success) {
          const issue = parsed.error.issues[0]
          return failure(
            "invalid_input",
            `Invalid input${issue ? ` (${issue.path.join(".") || "body"}: ${issue.message})` : ""}.`,
          )
        }
        const input = parsed.data
        if (input.idempotencyKey !== undefined) {
          return await this.withIdempotencyLock(() => this.submitEntry(input))
        }
        return await this.submitEntry(input)
      } catch (err) {
        if (err instanceof BatchValidationError) return failure("invalid_input", err.message)
        return failure(
          "upstream_error",
          `Batch submission failed: ${err instanceof Error ? err.message : String(err)}.`,
        )
      }
    })
  }

  private async submitEntry(input: ReturnType<typeof batchSubmitInputSchema.parse>): Promise<BatchSubmitResult> {
    const requestsResult = await this.readRequests(input)
    if (!requestsResult.ok) return requestsResult
    const requests = requestsResult.requests

    if (!SUPPORTED_SINK_KINDS.includes(input.onComplete.kind)) {
      return failure(
        "invalid_input",
        `onComplete kind "${input.onComplete.kind}" is not supported yet; use an inbox or task sink.`,
      )
    }

    const profileResult = await this.resolveProfile(input.profileRef, requests[0]!.body.model)
    if (!profileResult.ok) return profileResult
    const { profile } = profileResult
    const fingerprint = submitFingerprint(requests, input.onComplete)

    // Idempotency is scoped to the resolved profile and to the request/sink
    // fingerprint: a reused key with another profile or different inputs is
    // refused rather than returning someone else's job. The caller holds the
    // idempotency lock from before its first await, so a concurrent replay sees
    // the stored job written by the first call.
    if (input.idempotencyKey !== undefined) {
      const existing = await this.registry.findByIdempotencyKey(input.idempotencyKey, profile.id)
      if (existing) {
        if (existing.requestFingerprint !== fingerprint) {
          return failure(
            "invalid_input",
            `idempotencyKey "${input.idempotencyKey}" was already used on profile "${profile.id}" with different requests.`,
          )
        }
        return this.existingSubmitResult(existing, false)
      }
    }
    return this.submitNew(input, requests, profile, fingerprint)
  }

  private existingSubmitResult(job: BatchJobRecord, created: boolean): BatchSubmitResult {
    return {
      ok: true,
      jobId: job.id,
      requestCount: job.requestCount,
      ...(job.estimatedCostUsd !== undefined ? { estimatedCostUsd: job.estimatedCostUsd } : {}),
      ...(job.maxCostUsd !== undefined ? { maxCostUsd: job.maxCostUsd } : {}),
      createdAt: job.createdAt,
      deadlineAt: job.deadlineAt,
      state: job.state,
      ...(job.label !== undefined ? { label: job.label } : {}),
      created,
    }
  }

  private async submitNew(
    input: ReturnType<typeof batchSubmitInputSchema.parse>,
    requests: BatchRequest[],
    profile: AuthProfile,
    fingerprint: string,
  ): Promise<BatchSubmitResult> {
    const models = Array.from(new Set(requests.map(request => request.body.model)))
    for (const model of models) {
      if (!profileAllowsModelId(profile, model)) {
        return failure(
          "model_not_allowed",
          `Profile "${profile.id}" does not allow model "${model}".`,
        )
      }
    }

    const allowEmulation = input.allowEmulation === true
    if (nativeDriverForEndpoint(profile.endpoint) === undefined && !allowEmulation) {
      return failure(
        "unsupported_for_batch",
        `Endpoint "${profile.endpoint}" has no native batch driver. Use an auth profile on anthropic, openrouter, ` +
          `openai, google or mistral, or set allowEmulation: true to run through the local queue at full price.`,
      )
    }

    // Cost guard: runs before any credential read, job write or provider call.
    const guard = guardBatchCost({
      requests,
      maxCostUsd: input.maxCostUsd,
      ...(input.allowUnpriced !== undefined ? { allowUnpriced: input.allowUnpriced } : {}),
    })
    if (!guard.ok) {
      return failure(guard.error, guard.message, {
        ...(guard.estimatedCostUsd !== undefined ? { estimatedCostUsd: guard.estimatedCostUsd } : {}),
        maxCostUsd: input.maxCostUsd,
        ...(guard.models !== undefined ? { models: guard.models } : {}),
      })
    }

    const driverResult = await this.loadDriver(profile, allowEmulation)
    if (!driverResult.ok) return driverResult
    // A stop() may have landed while the profile/credential was read.
    if (this.stopped) return shuttingDownSubmission()
    const driver = driverResult.driver

    const resubmitExpired = input.resubmitExpired ?? 1
    const windowMs = driver.capabilities?.windowMs ?? DAY_MS
    const createdAtMs = this.now()
    const createdAt = new Date(createdAtMs).toISOString()
    const deadlineAt = new Date(createdAtMs + windowMs * (1 + resubmitExpired)).toISOString()

    let handle: BatchHandle
    try {
      handle = await driver.submit(requests)
    } catch (err) {
      if (err instanceof BatchValidationError) return failure("invalid_input", err.message)
      return failure(
        "upstream_error",
        `Could not submit the batch: ${err instanceof Error ? err.message : String(err)}.`,
      )
    }

    // The provider may have accepted the batch while a stop() landed: the
    // caller will never learn the job id, so cancel it (and stop an emulation
    // run it already started) instead of persisting a job nobody was told about.
    if (this.stopped) return this.discardBatch(driver, handle, shuttingDownSubmission())

    // Persist the exact requests and read-back manifest before the caller
    // learns the job id; the job record lands next, then the id is returned.
    const customIds = requests.map(request => request.customId)
    const record: BatchJobRecord = {
      id: handle.id,
      createdAt,
      updatedAt: createdAt,
      profileRef: profile.id,
      driverId: driver.id,
      ...(input.label !== undefined ? { label: input.label } : {}),
      ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
      requestFingerprint: fingerprint,
      requestCount: requests.length,
      customIds,
      models,
      estimatedCostUsd: guard.estimatedCostUsd,
      maxCostUsd: input.maxCostUsd,
      allowEmulation,
      ...(input.allowUnpriced !== undefined ? { allowUnpriced: input.allowUnpriced } : {}),
      onComplete: input.onComplete,
      state: "in_progress",
      deadlineAt,
      ...(handle.expiresAt !== undefined ? { expiresAt: handle.expiresAt } : {}),
      resubmitExpired,
      resubmitsUsed: 0,
      batches: [
        {
          handle,
          role: "primary",
          customIds,
          submittedAt: createdAt,
          ended: false,
        },
      ],
      counts: zeroCounts(requests.length),
      resultsPath: this.registry.resultsPath(handle.id),
    }
    try {
      await this.registry.store.create(handle, requests)
      await this.registry.save(record)
      this.drivers.set(record.id, driver)
    } catch (err) {
      // The provider accepted the batch but persistence failed: stop the
      // background work, try to cancel it and remove any partial record instead
      // of leaving an orphan that keeps writing under a record nobody can see.
      return this.discardBatch(
        driver,
        handle,
        failure(
          "upstream_error",
          `Batch ${handle.id} was submitted but its record could not be saved (` +
            `${err instanceof Error ? err.message : String(err)}); cancellation was attempted.`,
        ),
      )
    }

    // Stopped while the record was being written: the job is durable but the
    // caller is being told it failed, so treat it like an abandoned batch
    // rather than leaving work the next daemon would run for nobody.
    if (this.stopped) {
      this.drivers.delete(record.id)
      return this.discardBatch(driver, handle, shuttingDownSubmission())
    }

    // The job just saved is open, so arm the poller from that fact: a registry
    // read here could fail transiently and leave the poller off with nothing to
    // wake it before another submit or a restart.
    this.armPoller()

    return this.existingSubmitResult(record, true)
  }

  /** Arm the poller for a job known to be open, without reading the registry —
   *  and invalidate every open-jobs read still pending, so a snapshot taken
   *  before this job was saved cannot disarm it again. */
  private armPoller(): void {
    this.pollerEpoch += 1
    this.poller.setActive(true)
  }

  /** Give an abandoned batch back: stop its background work, cancel it at the
   *  provider, drop what the store wrote for it, and answer with `outcome`. */
  private async discardBatch(
    driver: BatchDriver,
    handle: BatchHandle,
    outcome: BatchServiceFailure,
  ): Promise<BatchServiceFailure> {
    await this.abortRun(driver, handle)
    await Promise.resolve(driver.cancel(handle)).catch(() => undefined)
    await this.registry.remove(handle.id).catch(() => undefined)
    return outcome
  }

  /** Run one poll tick over every open job. Overlapping calls share the tick
   *  already in flight. A provider network error leaves a job unchanged and
   *  is retried on the next tick. A tick requested after `stop()` does nothing:
   *  a stopped service starts no provider call and no emulation run. */
  pollOnce(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    if (this.tickInFlight) return this.tickInFlight
    const run = this.doPollOnce().finally(() => {
      if (this.tickInFlight === run) this.tickInFlight = undefined
    })
    this.tickInFlight = run
    return run
  }

  private async doPollOnce(): Promise<void> {
    const jobs = await this.registry.open()
    for (const listed of jobs) {
      await this.withJobLock(listed.id, async () => {
        // Re-read under the lock: a cancel may have closed the job while this
        // tick was waiting for it.
        const fresh = await this.registry.load(listed.id)
        if (!fresh || !isOpen(fresh)) return
        try {
          await this.pollJob(fresh)
        } catch {
          // A transient driver/network error: retry on the next tick, state unchanged.
        }
      })
    }
    await this.updatePoller()
  }

  private async pollJob(original: BatchJobRecord): Promise<void> {
    if (!isOpen(original)) return
    const job = cloneJob(original)
    const nowMs = this.now()
    const deadlinePassed = nowMs >= Date.parse(job.deadlineAt)

    const driverResult = await this.driverForJob(job)
    if (!driverResult.ok) {
      if (deadlinePassed) {
        const results = await this.resultsOf(job.id)
        await this.closeJob(job, "failed", "deadline", this.missingIds(job, results))
      }
      return
    }
    const driver = driverResult.driver
    this.drivers.set(job.id, driver)

    // A resumable driver (local-queue emulation) continues interrupted work
    // in the background; pollOnce never waits for it. The run is started
    // synchronously here, so it is registered before this tick can reach a
    // terminal close and abort it. The key is released when the run settles, so
    // an aborted run (shutdown, then a restart on the same service) is picked
    // up again on the next tick.
    const resumable = driver as ResumableBatchDriver
    if (typeof resumable.resume === "function") {
      for (const batch of job.batches) {
        if (batch.ended) continue
        const key = `${job.id}:${batch.handle.id}`
        if (this.resumedBatches.has(key)) continue
        this.resumedBatches.add(key)
        let running: Promise<void>
        try {
          running = Promise.resolve(resumable.resume(batch.handle))
        } catch {
          this.resumedBatches.delete(key)
          continue
        }
        void running
          .catch(() => undefined)
          .finally(() => this.resumedBatches.delete(key))
      }
    }

    let upstreamFailed = false
    let changed = false
    let pollHadError = false
    for (const batch of job.batches) {
      if (batch.ended) continue
      let status
      try {
        status = normalizeBatchStatus(await driver.status(batch.handle))
      } catch {
        // Retried on the next tick without changing the job.
        pollHadError = true
        continue
      }
      if (status.providerStatus !== undefined && status.providerStatus !== batch.providerStatus) {
        batch.providerStatus = status.providerStatus
        changed = true
      }
      if (status.status === "pending") {
        continue
      }
      // Ended or failed: collect whatever results the provider returns.
      const results: BatchResult[] = []
      try {
        for await (const result of driver.results(batch.handle)) results.push(result)
      } catch {
        // Results endpoint can lag status; try again next tick.
        pollHadError = true
        continue
      }
      if (results.length > 0) {
        await this.registry.store.appendResults(job.id, results)
        changed = true
      }
      batch.ended = true
      batch.settledAt = this.iso()
      batch.providerStatus = status.providerStatus
      changed = true
      if (status.status === "failed") upstreamFailed = true
    }

    let results = await this.resultsOf(job.id)
    const hasOpenBatch = job.batches.some(batch => !batch.ended)
    if (hasOpenBatch) {
      // A transient poll error at the deadline leaves the job open: retry the
      // poll on the next tick instead of discarding results that may have
      // settled before the deadline.
      if (deadlinePassed && !pollHadError) {
        await this.closeJob(job, "failed", "deadline", this.missingIds(job, results))
        return
      }
      job.counts = this.computeCounts(job, results)
      job.updatedAt = this.iso()
      await this.registry.save(job)
      return
    }

    // Every batch of this job has ended.
    const missingResults = job.customIds.filter(id => !results.some(result => result.customId === id))
    if (missingResults.length > 0) {
      const synthetic = missingResults.map(customId => ({
        customId,
        outcome: "errored" as const,
        error: { type: "missing_result", message: "Provider batch ended without a result for this item." },
      }))
      await this.registry.store.appendResults(job.id, synthetic)
      results = await this.resultsOf(job.id)
      changed = true
    }

    if (upstreamFailed) {
      await this.closeJob(job, "failed", "upstream", this.missingIds(job, results))
      return
    }

    // The deadline is applied only after this final poll/drain: a batch that
    // settled at the deadline closes with its results, and only items still
    // unsettled close as failed/deadline.
    if (deadlinePassed) {
      const missing = this.missingIds(job, results)
      if (missing.length > 0) {
        await this.closeJob(job, "failed", "deadline", missing)
        return
      }
      await this.closeJob(job, "completed", undefined, undefined)
      return
    }

    const expired = expiredCustomIds(results)
    if (expired.length > 0 && job.resubmitsUsed < job.resubmitExpired) {
      const storeRecord = await this.registry.store.load(job.id)
      const original = storeRecord?.requests ?? []
      const expiredRequests = original.filter(request => expired.includes(request.customId))
      if (expiredRequests.length === 0) {
        await this.closeJob(job, "completed", undefined, undefined)
        return
      }
      // The resubmission goes back through the cost guard with what is left
      // of the ceiling: actual spend so far, not the original estimate.
      const spent = actualBatchCost(results, original).costUsd
      const remainingUsd = Math.max(0, (job.maxCostUsd ?? 0) - spent)
      const resubmitGuard = guardBatchCost({
        requests: expiredRequests,
        maxCostUsd: remainingUsd,
        ...(job.allowUnpriced !== undefined ? { allowUnpriced: job.allowUnpriced } : {}),
      })
      if (!resubmitGuard.ok) {
        // The remaining budget is always a finite, non-negative amount, so the
        // guard can only refuse here with one of these two codes — its
        // `invalid_input` is unreachable on this path, and must never be
        // reported as a ceiling.
        const refusalCode: "cost_ceiling" | "unpriced_route" =
          resubmitGuard.error === "unpriced_route" ? "unpriced_route" : "cost_ceiling"
        job.resubmitRefusal = {
          code: refusalCode,
          message: resubmitGuard.message,
          estimatedCostUsd: resubmitGuard.estimatedCostUsd ?? 0,
          remainingUsd,
        }
        await this.closeJob(job, "completed", undefined, expired)
        return
      }
      // Save the ended primary batch before attempting the child submit, so a
      // network failure retries only the child on the next tick.
      job.counts = this.computeCounts(job, results)
      job.updatedAt = this.iso()
      await this.registry.save(job)

      let childHandle: BatchHandle
      try {
        childHandle = await driver.submit(expiredRequests)
      } catch {
        // Retried on the next tick; the primary batch is already marked ended.
        return
      }
      try {
        await this.registry.store.create(childHandle, expiredRequests)
        job.batches.push({
          handle: childHandle,
          role: "resubmit",
          customIds: expiredRequests.map(request => request.customId),
          submittedAt: this.iso(),
          ended: false,
        })
        job.resubmitsUsed += 1
        job.updatedAt = this.iso()
        await this.registry.save(job)
      } catch {
        // The provider accepted the child but its record could not be saved:
        // stop its background work, cancel it and drop the partial record; the
        // next tick retries.
        await this.abortRun(driver, childHandle)
        await Promise.resolve(driver.cancel(childHandle)).catch(() => undefined)
        await this.registry.remove(childHandle.id).catch(() => undefined)
        job.counts = this.computeCounts(job, results)
        job.updatedAt = this.iso()
        await this.registry.save(job).catch(() => undefined)
      }
      return
    }

    if (expired.length > 0) {
      await this.closeJob(job, "completed", undefined, expired)
      return
    }
    if (!changed) {
      // Still persist the counts/deadline-derived state on a quiet tick.
      job.counts = this.computeCounts(job, results)
    }
    await this.closeJob(job, "completed", undefined, undefined)
  }

  private async resultsOf(id: string): Promise<BatchResult[]> {
    const record = await this.registry.store.load(id)
    return [...(record?.results ?? [])]
  }

  private computeCounts(job: BatchJobRecord, results: readonly BatchResult[], countActiveResubmits = true): BatchCounts {
    const byId = new Map(results.map(result => [result.customId, result]))
    const activeResubmitIds = new Set(
      countActiveResubmits
        ? job.batches
            .filter(batch => batch.role === "resubmit" && batch.ended !== true)
            .flatMap(batch => batch.customIds)
        : [],
    )
    const counts: BatchCounts = { processing: 0, succeeded: 0, errored: 0, canceled: 0, expired: 0 }
    for (const customId of job.customIds) {
      const result = byId.get(customId)
      if (!result) {
        counts.processing += 1
        continue
      }
      if (result.outcome === "expired" && activeResubmitIds.has(customId)) {
        counts.processing += 1
        continue
      }
      counts[result.outcome] += 1
    }
    return counts
  }

  private missingIds(job: BatchJobRecord, results: readonly BatchResult[]): string[] {
    const byId = new Map(results.map(result => [result.customId, result]))
    return job.customIds.filter(customId => {
      const result = byId.get(customId)
      return result === undefined || result.outcome === "expired"
    })
  }

  private async closeJob(
    job: BatchJobRecord,
    state: "completed" | "failed" | "canceled",
    failureReason: "deadline" | "upstream" | "canceled" | undefined,
    missingCustomIds: string[] | undefined,
  ): Promise<void> {
    // A terminal job gets no late result: stop the job's background emulation
    // and wait for its in-flight completions before the counts and the cost are
    // computed from what landed. Every batch is aborted, including one a cancel
    // just marked ended — its workers may still be inside a provider call.
    const driver = this.drivers.get(job.id)
    if (driver) {
      for (const batch of job.batches) await this.abortRun(driver, batch.handle)
    }
    const results = await this.resultsOf(job.id)
    job.counts = this.computeCounts(job, results, false)
    job.state = state
    if (failureReason !== undefined) job.failureReason = failureReason
    else delete job.failureReason
    if (missingCustomIds !== undefined) job.missingCustomIds = missingCustomIds
    else delete job.missingCustomIds
    job.completedAt = this.iso()
    job.updatedAt = job.completedAt
    await this.accountUsage(job, results)
    await this.registry.save(job)
    this.drivers.delete(job.id)
    await this.updatePoller()
  }

  /** Compute the real cost from returned usage at the batch tariff and append
   *  the job's usage line.
   *
   *  The append is AT-LEAST-ONCE, on purpose: it happens before the record that
   *  carries `usageJournaled` is saved, so a process death between the two makes
   *  the retry append the same line again. Journal readers dedupe by `eventId`
   *  (last write wins in `readUsageJournalSessions`), so the spend is never
   *  counted twice — the file can just hold two identical lines. Writing the
   *  flag first instead would silently lose the line, which is worse. */
  private async accountUsage(job: BatchJobRecord, results: readonly BatchResult[]): Promise<void> {
    const record = await this.registry.store.load(job.id)
    const requests = record?.requests ?? []
    const usage = actualBatchCost(results, requests)
    job.actualCostUsd = usage.costUsd
    if (job.usageJournaled === true || usage.resultCount === 0) return
    const append = this.deps.appendUsage ?? appendBatchUsageJournal
    // A batch spanning several models has no single model: naming one, or
    // joining them, would land a bogus key in the rollup's per-model grouping.
    const onlyModel = usage.models.length === 1 ? usage.models[0] : undefined
    append({
      jobId: job.id,
      ts: job.completedAt ?? this.iso(),
      ...(job.profileRef !== undefined ? { profileRef: job.profileRef } : {}),
      ...(onlyModel !== undefined ? { model: onlyModel } : {}),
      usage: {
        costUsd: usage.costUsd,
        tokensIn: usage.inputTokens,
        tokensOut: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
        cacheWriteTokens: usage.cacheWriteTokens,
      },
    })
    job.usageJournaled = true
  }

  private summary(job: BatchJobRecord): BatchJobSummary {
    return {
      jobId: job.id,
      state: job.state,
      ...(job.failureReason !== undefined ? { failureReason: job.failureReason } : {}),
      ...(job.label !== undefined ? { label: job.label } : {}),
      profileRef: job.profileRef,
      driverId: job.driverId,
      requestCount: job.requestCount,
      models: job.models,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      deadlineAt: job.deadlineAt,
      ...(job.completedAt !== undefined ? { completedAt: job.completedAt } : {}),
      ...(job.expiresAt !== undefined ? { expiresAt: job.expiresAt } : {}),
      ...(job.estimatedCostUsd !== undefined ? { estimatedCostUsd: job.estimatedCostUsd } : {}),
      ...(job.maxCostUsd !== undefined ? { maxCostUsd: job.maxCostUsd } : {}),
      ...(job.actualCostUsd !== undefined ? { actualCostUsd: job.actualCostUsd } : {}),
      counts: job.counts,
      ...(job.missingCustomIds !== undefined ? { missingCustomIds: job.missingCustomIds } : {}),
      ...(job.resubmitRefusal !== undefined ? { resubmitRefusal: job.resubmitRefusal } : {}),
      ...(job.idempotencyKey !== undefined ? { idempotencyKey: job.idempotencyKey } : {}),
      resultsPath: job.resultsPath,
      resubmitExpired: job.resubmitExpired,
      resubmitsUsed: job.resubmitsUsed,
      onComplete: job.onComplete,
    }
  }

  async status(jobId: string): Promise<BatchStatusResult> {
    const job = await this.registry.load(jobId)
    if (!job) return failure("job_not_found", `No batch job "${jobId}".`)
    return { ok: true, job: this.summary(job) }
  }

  async results(jobId: string, opts: BatchResultsOptions = {}): Promise<BatchResultsResult> {
    const job = await this.registry.load(jobId)
    if (!job) return failure("job_not_found", `No batch job "${jobId}".`)
    const stored = await this.resultsOf(jobId)
    const byId = new Map(stored.map(result => [result.customId, result]))
    let all: BatchResult[]
    if (opts.customId !== undefined) {
      const one = byId.get(opts.customId)
      all = one ? [one] : []
    } else {
      const ordered: BatchResult[] = []
      const seen = new Set<string>()
      for (const customId of job.customIds) {
        const result = byId.get(customId)
        if (result) {
          ordered.push(result)
          seen.add(customId)
        }
      }
      for (const result of stored) {
        if (!seen.has(result.customId)) ordered.push(result)
      }
      all = ordered
    }
    const limit = Math.max(1, Math.min(MAX_RESULT_PAGE_LIMIT, Math.trunc(opts.limit ?? DEFAULT_RESULT_PAGE_LIMIT)))
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0))
    const page = all.slice(offset, offset + limit)
    const next = offset + page.length
    return {
      ok: true,
      jobId: job.id,
      state: job.state,
      counts: job.counts,
      resultsPath: job.resultsPath,
      total: all.length,
      offset,
      limit,
      ...(next < all.length ? { nextOffset: next } : {}),
      results: page,
    }
  }

  async listJobs(opts: BatchListOptions = {}): Promise<BatchListJobsResult> {
    const all = await this.registry.list()
    const filtered = opts.state === undefined ? all : all.filter(job => job.state === opts.state)
    filtered.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    const offset = Math.max(0, Math.trunc(opts.offset ?? 0))
    const limit = opts.limit === undefined
      ? filtered.length
      : Math.max(1, Math.min(MAX_RESULT_PAGE_LIMIT, Math.trunc(opts.limit)))
    return { ok: true, jobs: filtered.slice(offset, offset + limit).map(job => this.summary(job)) }
  }

  async cancel(jobId: string): Promise<BatchCancelResult> {
    return this.withMutation(async () => {
      // Like a submit, a cancel runs under the shutdown barrier: stop() waits
      // for it, and a cancel that arrives after stop() would touch a job the
      // next daemon now owns.
      if (this.stopped) {
        return failure("upstream_error", "The batch service is shutting down; the job was not canceled.")
      }
      return this.withJobLock(jobId, async () => {
        // Loaded under the job lock: a poll tick in flight has either finished
        // before us or will see the canceled record when it next runs.
        const original = await this.registry.load(jobId)
        if (!original) return failure("job_not_found", `No batch job "${jobId}".`)
        if (original.state !== "in_progress") {
          return { ok: true, jobId, state: original.state, cancelled: false, counts: original.counts }
        }
        const job = cloneJob(original)
        const driverResult = await this.driverForJob(job)
        if (!driverResult.ok) return driverResult
        const driver = driverResult.driver
        // Cached so closeJob() can reach the same driver and stop its runs.
        this.drivers.set(job.id, driver)

        for (const batch of job.batches) {
          if (batch.ended) continue
          try {
            await driver.cancel(batch.handle)
          } catch (err) {
            if (err instanceof BatchUnsupportedError) {
              return failure("unsupported", `Driver "${driver.id}" does not support cancellation (${err.message}).`)
            }
            return failure(
              "upstream_error",
              `Could not cancel the batch: ${err instanceof Error ? err.message : String(err)}.`,
            )
          }
        }
        for (const batch of job.batches) {
          if (batch.ended) continue
          try {
            const collected: BatchResult[] = []
            for await (const result of driver.results(batch.handle)) collected.push(result)
            if (collected.length > 0) await this.registry.store.appendResults(job.id, collected)
          } catch {
            // A driver whose results endpoint lags after cancel still ends the job;
            // items without a result are recorded as canceled below.
          }
          batch.ended = true
          batch.settledAt = this.iso()
        }
        const results = await this.resultsOf(job.id)
        const byId = new Map(results.map(result => [result.customId, result]))
        const canceled: BatchResult[] = job.customIds
          .filter(customId => {
            const result = byId.get(customId)
            return result === undefined || result.outcome === "expired"
          })
          .map(customId => ({ customId, outcome: "canceled" as const }))
        if (canceled.length > 0) await this.registry.store.appendResults(job.id, canceled)

        await this.closeJob(job, "canceled", "canceled", undefined)
        return { ok: true, jobId, state: "canceled", cancelled: true, counts: job.counts }
      })
    })
  }
}

export function createBatchService(opts?: BatchServiceOptions): BatchService {
  return new BatchService(opts)
}

/** Build the gateway's batch service and re-attach to the jobs left open on
 *  disk. A failed re-attach must not keep the daemon down, but it must not be
 *  silent either: the jobs stay under `<agentprotoHome>/batches/` and the next
 *  start picks them up. */
export async function openGatewayBatchService(workspace: string): Promise<BatchService> {
  const service = new BatchService({ requestsFileRoots: [workspace, agentprotoHome()] })
  try {
    await service.start()
  } catch (err) {
    console.warn(
      `[batch] could not re-attach to open batch jobs: ${err instanceof Error ? err.message : String(err)}; ` +
        `they stay on disk for the next start`,
    )
  }
  return service
}

/** Stop the service without letting a failure skip the rest of a daemon
 *  teardown: the poller is already stopped, and the next start resumes the
 *  batches this one held. */
export function stopGatewayBatchService(service: BatchService): Promise<void> {
  return service.stop().catch(err => {
    console.warn(`[batch] stopping the batch service failed: ${err instanceof Error ? err.message : String(err)}`)
  })
}

/** Re-exported for tests that build a minimal record by hand. */
export { batchJobRecordSchema }
