/**
 * Durable batch jobs in the daemon: shared types and persisted record shape.
 *
 * A batch job is a group of Messages-shaped requests submitted through a
 * provider batch API on behalf of one auth profile. The job outlives the
 * daemon process: its record, requests and results live under
 * `<agentprotoHome>/batches/` through `BatchStore.registry()`.
 */

import { z } from "zod"
import {
  batchCountsSchema,
  batchHandleSchema,
  batchRequestSchema,
  type BatchCounts,
  type BatchDriver,
  type BatchResult,
} from "@agentproto/batch"

export const BATCH_SUBMIT_ERROR_CODES = [
  "invalid_input",
  "profile_not_found",
  "profile_disabled",
  "model_not_allowed",
  "slot_exhausted",
  "unsupported_for_batch",
  "credential_missing",
  "cost_ceiling",
  "unpriced_route",
  "job_not_found",
  "unsupported",
  "upstream_error",
] as const

export type BatchServiceErrorCode = (typeof BATCH_SUBMIT_ERROR_CODES)[number]

/** Job lifecycle as a caller sees it. `failed` carries a reason; a cancel
 *  requested by the caller closes as `canceled`. */
export const batchJobStateSchema = z.enum(["in_progress", "completed", "failed", "canceled"])
export type BatchJobState = z.infer<typeof batchJobStateSchema>

/** Why a job closed `failed`. `deadline` means the provider window plus one
 *  resubmission elapsed before every item settled. */
export const batchJobFailureReasonSchema = z.enum(["deadline", "upstream", "canceled"])
export type BatchJobFailureReason = z.infer<typeof batchJobFailureReasonSchema>

/** Completion sinks are recorded now; delivery lands in the wake-up slice.
 *  Only the kinds that slic will deliver are accepted at submit. */
export const completionSinkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("inbox"), sessionId: z.string().min(1) }),
  z.object({ kind: z.literal("workflow"), runId: z.string().min(1), stepId: z.string().min(1) }),
  z.object({ kind: z.literal("task"), taskId: z.string().min(1) }),
  z.object({ kind: z.literal("webhook"), url: z.string().min(1) }),
  z.object({ kind: z.literal("agent"), prompt: z.string().min(1) }),
]) satisfies z.ZodType<import("@agentproto/batch").CompletionSink>

/** Sink kinds accepted by `submit` today. The other three are refused rather
 *  than stored without a delivery path. */
export const SUPPORTED_SINK_KINDS: readonly string[] = ["inbox", "task"]

/** Request shape shared by the service and the tools. `maxCostUsd` becomes
 *  mandatory with the cost guard; the service currently records it when
 *  given. */
export const batchSubmitInputSchema = z.object({
  requests: z.array(batchRequestSchema).optional(),
  requestsFile: z.string().min(1).optional(),
  profileRef: z.string().min(1),
  onComplete: completionSinkSchema,
  maxCostUsd: z.number().finite().nonnegative().optional(),
  label: z.string().optional(),
  idempotencyKey: z.string().min(1).optional(),
  resubmitExpired: z.number().int().min(0).max(1).optional(),
  allowEmulation: z.boolean().optional(),
  allowUnpriced: z.boolean().optional(),
})

export type BatchSubmitInput = z.infer<typeof batchSubmitInputSchema>

/** One provider batch belonging to a job (the primary submit, or the child
 *  that resubmits expired items once). */
export const batchJobBatchSchema = z.object({
  handle: batchHandleSchema,
  role: z.enum(["primary", "resubmit"]),
  customIds: z.array(z.string()),
  submittedAt: z.string(),
  ended: z.boolean().optional(),
  settledAt: z.string().optional(),
  providerStatus: z.string().optional(),
})

export type BatchJobBatch = z.infer<typeof batchJobBatchSchema>

/** A refusal to resubmit expired items, recorded on the job so the caller
 *  can see why the expired items were not retried. */
export const batchResubmitRefusalSchema = z.object({
  code: z.enum(["cost_ceiling", "unpriced_route"]),
  message: z.string(),
  estimatedCostUsd: z.number().nonnegative(),
  remainingUsd: z.number(),
})

export type BatchResubmitRefusal = z.infer<typeof batchResubmitRefusalSchema>

/** The durable job record stored at `<agentprotoHome>/batches/<jobId>.json`.
 *  The same `jobId` is the primary batch handle id, so the item manifest and
 *  `results.jsonl` live at `<agentprotoHome>/batches/<jobId>/`. */
export const batchJobRecordSchema = z.object({
  id: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  profileRef: z.string(),
  driverId: z.string(),
  label: z.string().optional(),
  idempotencyKey: z.string().optional(),
  /** Hash of the submitted requests + sink, checked when an idempotencyKey is replayed. */
  requestFingerprint: z.string().optional(),
  requestCount: z.number().int().nonnegative(),
  customIds: z.array(z.string()),
  models: z.array(z.string()),
  estimatedCostUsd: z.number().nonnegative().optional(),
  maxCostUsd: z.number().nonnegative().optional(),
  actualCostUsd: z.number().nonnegative().optional(),
  allowEmulation: z.boolean(),
  allowUnpriced: z.boolean().optional(),
  onComplete: completionSinkSchema,
  state: batchJobStateSchema,
  failureReason: batchJobFailureReasonSchema.optional(),
  deadlineAt: z.string(),
  expiresAt: z.string().optional(),
  resubmitExpired: z.number().int().nonnegative(),
  resubmitsUsed: z.number().int().nonnegative(),
  batches: z.array(batchJobBatchSchema),
  counts: batchCountsSchema,
  missingCustomIds: z.array(z.string()).optional(),
  resubmitRefusal: batchResubmitRefusalSchema.optional(),
  resultsPath: z.string(),
  completedAt: z.string().optional(),
  usageJournaled: z.boolean().optional(),
})

export type BatchJobRecord = z.infer<typeof batchJobRecordSchema>

/** Counts of a job as returned by status/results. */
export type BatchJobCounts = BatchCounts

/** The normalized job view returned by `batch_status` and `batch_list`. */
export interface BatchJobSummary {
  jobId: string
  state: BatchJobState
  failureReason?: BatchJobFailureReason
  label?: string
  profileRef: string
  driverId: string
  requestCount: number
  models: string[]
  createdAt: string
  updatedAt: string
  deadlineAt: string
  completedAt?: string
  expiresAt?: string
  estimatedCostUsd?: number
  maxCostUsd?: number
  actualCostUsd?: number
  counts: BatchJobCounts
  missingCustomIds?: string[]
  resubmitRefusal?: BatchResubmitRefusal
  idempotencyKey?: string
  resultsPath: string
  resubmitExpired: number
  resubmitsUsed: number
  onComplete: BatchJobRecord["onComplete"]
}

export interface BatchSubmitSuccess {
  ok: true
  jobId: string
  requestCount: number
  estimatedCostUsd?: number
  maxCostUsd?: number
  createdAt: string
  deadlineAt: string
  state: BatchJobState
  label?: string
  /** False when an existing job was returned by `idempotencyKey`. */
  created: boolean
}

export interface BatchServiceFailure {
  ok: false
  error: BatchServiceErrorCode
  message: string
  estimatedCostUsd?: number
  maxCostUsd?: number
  models?: string[]
}

export type BatchSubmitResult = BatchSubmitSuccess | BatchServiceFailure

export interface BatchJobResult {
  ok: true
  job: BatchJobSummary
}

export type BatchStatusResult = BatchJobResult | BatchServiceFailure

export interface BatchListResult {
  ok: true
  jobs: BatchJobSummary[]
}

export type BatchListJobsResult = BatchListResult | BatchServiceFailure

export interface BatchResultsPageResult {
  ok: true
  jobId: string
  state: BatchJobState
  counts: BatchJobCounts
  resultsPath: string
  total: number
  offset: number
  limit: number
  nextOffset?: number
  results: BatchResult[]
}

export type BatchResultsResult = BatchResultsPageResult | BatchServiceFailure

export type BatchCancelResult =
  | { ok: true; jobId: string; state: BatchJobState; cancelled: boolean; counts?: BatchJobCounts }
  | BatchServiceFailure

/** What the service needs from one driver lookup. The default factory turns a
 *  profile endpoint into a native driver; tests inject a simulated driver. */
export interface BatchDriverResolution {
  ok: true
  driver: BatchDriver
}

export type BatchDriverResolutionResult = BatchDriverResolution | BatchServiceFailure
