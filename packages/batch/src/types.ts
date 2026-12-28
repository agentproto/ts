/**
 * The batch contract: one Messages-shaped request body, submitted N at a
 * time, tracked by a driver-agnostic handle, and collected as results keyed
 * by `customId` (never by position). Batch is a delivery mode wrapped around
 * the same Anthropic Messages body — not a separate model surface.
 */

import { z } from "zod"

// ── the per-item body ───────────────────────────────────────────────────────
//
// Provider payloads cross a trust boundary, so every shape here is validated
// with zod rather than asserted — same ethos as the other raw-fetch ports in
// this repo. `.loose()` keeps fields this contract doesn't need to know about
// (the Messages API is large and still evolving).

const anthropicContentBlockSchema = z
  .object({
    type: z.string(),
    // Declared explicitly (rather than left to `.loose()`'s passthrough) so
    // callers can read a text block's `text` without an `unknown` cast — the
    // one content-block field every caller of this package needs.
    text: z.string().optional(),
  })
  .loose()

const anthropicMessageInputSchema = z
  .object({
    role: z.string(),
    content: z.union([z.string(), z.array(anthropicContentBlockSchema)]),
  })
  .loose()

const anthropicToolSchema = z
  .object({
    name: z.string(),
  })
  .loose()

const anthropicToolChoiceSchema = z
  .object({
    type: z.string(),
  })
  .loose()

/** The Anthropic Messages request body — the same shape whether it's sent
 *  synchronously or wrapped in a batch envelope. */
export const messagesBodySchema = z
  .object({
    model: z.string(),
    messages: z.array(anthropicMessageInputSchema).min(1),
    max_tokens: z.number().int(),
    system: z.union([z.string(), z.array(anthropicContentBlockSchema)]).optional(),
    tools: z.array(anthropicToolSchema).optional(),
    tool_choice: anthropicToolChoiceSchema.optional(),
    temperature: z.number().optional(),
    stream: z.boolean().optional(),
    speed: z.string().optional(),
    fallbacks: z.array(z.string()).optional(),
  })
  .loose()

export type MessagesBody = z.infer<typeof messagesBodySchema>

// ── the response message ────────────────────────────────────────────────────

const anthropicUsageSchema = z
  .object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cache_read_input_tokens: z.number().optional(),
    cache_creation_input_tokens: z.number().optional(),
  })
  .loose()

/** A completed Anthropic Messages response, as returned inside a batch result. */
export const anthropicMessageSchema = z
  .object({
    content: z.array(anthropicContentBlockSchema),
    model: z.string(),
    stop_reason: z.string().nullable().optional(),
    usage: anthropicUsageSchema,
  })
  .loose()

export type AnthropicMessage = z.infer<typeof anthropicMessageSchema>

const batchResultErrorSchema = z
  .object({
    type: z.string(),
    message: z.string(),
  })
  .loose()

export type BatchResultError = z.infer<typeof batchResultErrorSchema>

// ── the envelope ─────────────────────────────────────────────────────────────
//
// These are OUR shapes (not provider payloads) — zod-first per the contract,
// but strict rather than `.loose()`: nothing external ever flows into them
// directly, so there's no unknown-field drift to absorb.

/** One item to submit: the customer-supplied id plus the Messages body. */
export const batchRequestSchema = z.object({
  customId: z.string(),
  body: messagesBodySchema,
})

export type BatchRequest = z.infer<typeof batchRequestSchema>

export const batchSubmitOptionsSchema = z.object({
  label: z.string().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
  webhookUrl: z.url({ protocol: /^https?$/ }).optional(),
})

export type BatchSubmitOptions = z.infer<typeof batchSubmitOptionsSchema>

/** A driver-agnostic reference to a submitted batch. `id` is ours (`b_<ulid>`,
 *  see `newBatchId`), stable across process restarts; `provider.batchIds` are
 *  whatever the underlying API assigned (one driver may fan out to several). */
export const batchHandleSchema = z.object({
  version: z.literal(1).optional(),
  id: z.string(),
  driver: z.string(),
  provider: z.object({
    batchIds: z.array(z.string()),
    /** Per-provider-batch customId groups for drivers whose results need them after a restart. */
    groups: z.array(z.object({ batchId: z.string(), customIds: z.array(z.string()) })).optional(),
  }),
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  requestCount: z.number().int().nonnegative(),
  /** Item identities for drivers that need to recover missing terminal results. */
  customIds: z.array(z.string()).optional(),
  models: z.array(z.string()),
})

export type BatchHandle = z.infer<typeof batchHandleSchema>

export const batchReferenceSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  provider: z.string(),
})

/** Portable identity for a handle kept in the registry. */
export type BatchReference = z.infer<typeof batchReferenceSchema>

export function toBatchReference(handle: BatchHandle): BatchReference {
  return { version: handle.version ?? 1, id: handle.id, provider: handle.driver }
}

export interface BatchCapabilities {
  readonly native: boolean
  /** Price relative to synchronous delivery. Omit for model-dependent rates. */
  readonly discountMultiplier?: number
  /** Typical or configured completion window. Omit when there is no provider window. */
  readonly windowMs?: number
  readonly maxRequests?: number
  readonly maxBytes?: number
  readonly modelPerBatch: boolean
  readonly cancellation: "supported" | "unsupported" | "conditional"
  readonly list: boolean
  readonly webhook: boolean
  readonly structuredOutput: boolean
  readonly retentionMs?: number
  readonly acceptedEndpoints?: readonly string[]
}

export type CompletionSink =
  | { kind: "inbox"; sessionId: string }
  | { kind: "workflow"; runId: string; stepId: string }
  | { kind: "task"; taskId: string }
  | { kind: "webhook"; url: string }
  | { kind: "agent"; prompt: string }

export interface BatchJob {
  id: string
  handle: BatchHandle
  driverId: string
  requestCount: number
  estimatedCostUsd?: number
  onComplete: CompletionSink
  createdAt: string
  expiresAt?: string
}

export const batchStateSchema = z.enum(["queued", "in_progress", "canceling", "ended", "failed"])

export type BatchState = z.infer<typeof batchStateSchema>

export const batchCountsSchema = z.object({
  processing: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  errored: z.number().int().nonnegative(),
  canceled: z.number().int().nonnegative(),
  expired: z.number().int().nonnegative(),
})

export type BatchCounts = z.infer<typeof batchCountsSchema>

export const normalizedBatchStateSchema = z.enum(["pending", "completed", "failed"])
export type NormalizedBatchState = z.infer<typeof normalizedBatchStateSchema>

const countSchema = z.number().int().nonnegative()
export const batchRequestCountsSchema = z.object({
  total: countSchema,
  pending: countSchema,
  completed: countSchema,
  failed: countSchema,
  canceled: countSchema,
  expired: countSchema,
})
export type BatchRequestCounts = z.infer<typeof batchRequestCountsSchema>

export const batchStatusSchema = z.object({
  /** @deprecated Read status for the normalized lifecycle. */
  state: batchStateSchema,
  /** @deprecated Read requestCounts for the normalized lifecycle. */
  counts: batchCountsSchema,
  status: normalizedBatchStateSchema.optional(),
  requestCounts: batchRequestCountsSchema.optional(),
  providerStatus: z.string().optional(),
})

export type BatchStatus = z.infer<typeof batchStatusSchema>

/** Also accepts statuses from drivers written before the normalized fields. */
export function normalizeBatchStatus(
  batch: BatchStatus,
): BatchStatus & { status: NormalizedBatchState; requestCounts: BatchRequestCounts } {
  const { state, counts } = batch
  const states: Record<BatchState, NormalizedBatchState> = {
    queued: "pending",
    in_progress: "pending",
    canceling: "pending",
    ended: "completed",
    failed: "failed",
  }
  return {
    ...batch,
    status: batch.status ?? states[state],
    requestCounts: batch.requestCounts ?? {
      total: counts.processing + counts.succeeded + counts.errored + counts.canceled + counts.expired,
      pending: counts.processing,
      completed: counts.succeeded,
      failed: counts.errored,
      canceled: counts.canceled,
      expired: counts.expired,
    },
  }
}

export const batchOutcomeSchema = z.enum(["succeeded", "errored", "canceled", "expired"])

export type BatchOutcome = z.infer<typeof batchOutcomeSchema>

/** One result, keyed by `customId` — never by position; batch APIs return
 *  results in arbitrary order. */
export const batchResultSchema = z.object({
  customId: z.string(),
  outcome: batchOutcomeSchema,
  message: anthropicMessageSchema.optional(),
  error: batchResultErrorSchema.optional(),
  output: z.unknown().optional(),
  outputError: batchResultErrorSchema.optional(),
})

export type BatchResult = z.infer<typeof batchResultSchema>

/** Parse a successful item's response with the output schema shared by its batch. */
export function parseBatchOutput(result: BatchResult, schema: z.ZodType): BatchResult {
  if (result.outcome !== "succeeded") return result
  const { output: _output, outputError: _outputError, ...raw } = result
  try {
    const text = result.message?.content
      .filter(block => block.type === "text")
      .map(block => block.text ?? "")
      .join("")
    const output = schema.parse(JSON.parse(text ?? ""))
    return { ...raw, output }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ...raw, outputError: { type: "invalid_structured_output", message } }
  }
}

export interface BatchDriver {
  readonly id: string
  readonly capabilities?: BatchCapabilities
  submit(requests: readonly BatchRequest[], opts?: BatchSubmitOptions): Promise<BatchHandle>
  status(handle: BatchHandle): Promise<BatchStatus>
  results(handle: BatchHandle): AsyncIterable<BatchResult>
  cancel(handle: BatchHandle): Promise<void>
  list?(): Promise<BatchHandle[]>
}

/** Thrown by `cancel()` when a driver's provider doesn't document/support it
 *  (e.g. OpenRouter Batch) — an explicit typed failure, never a silent no-op. */
export class BatchUnsupportedError extends Error {
  constructor(
    public readonly operation: string,
    public readonly driver: string,
  ) {
    super(`${driver} does not support "${operation}"`)
    this.name = "BatchUnsupportedError"
  }
}

export class BatchValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BatchValidationError"
  }
}

// ── contract-layer rules (driver-agnostic, enforced before any submit) ──────

/** Rejects request bodies that a batch envelope cannot carry: `stream`,
 *  `speed`, `fallbacks`, `max_tokens < 1`, and a forced `tool_choice` of
 *  `any`/`tool` (400s on submit per the ground-truth doc). Errors name the
 *  offending `customId` so a caller can trace it back to its source. */
export function validateForBatch(request: BatchRequest): void {
  const { customId, body } = request
  const problems: string[] = []

  if (body.stream) problems.push('"stream" is not supported in batch requests')
  if (body.speed !== undefined) problems.push('"speed" is not supported in batch requests')
  if (body.fallbacks !== undefined) {
    problems.push('"fallbacks" is not supported in batch requests')
  }
  if (body.max_tokens < 1) problems.push("max_tokens must be >= 1")
  const toolChoiceType = body.tool_choice?.type
  if (toolChoiceType === "any" || toolChoiceType === "tool") {
    problems.push(`tool_choice.type "${toolChoiceType}" is not supported in batch requests`)
  }

  if (problems.length > 0) {
    throw new BatchValidationError(`invalid batch request "${customId}": ${problems.join("; ")}`)
  }
}

/** Rejects a submit batch containing duplicate `customId`s — results are
 *  keyed by `customId`, so a duplicate would make results ambiguous. */
export function assertUniqueCustomIds(requests: readonly BatchRequest[]): void {
  const seen = new Set<string>()
  for (const request of requests) {
    if (seen.has(request.customId)) {
      throw new BatchValidationError(`duplicate customId "${request.customId}" in batch submit`)
    }
    seen.add(request.customId)
  }
}

/** Full pre-submit validation a driver runs before talking to a provider:
 *  uniqueness across the batch, then per-request batch-compatibility. */
export function validateBatchRequests(requests: readonly BatchRequest[]): void {
  assertUniqueCustomIds(requests)
  for (const request of requests) validateForBatch(request)
}

/** `expired` is not a failure — the item never ran and should be resubmitted
 *  by the caller, not treated as an error. */
export function expiredCustomIds(results: Iterable<BatchResult>): string[] {
  const ids: string[] = []
  for (const result of results) {
    if (result.outcome === "expired") ids.push(result.customId)
  }
  return ids
}
