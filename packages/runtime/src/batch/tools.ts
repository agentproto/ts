/**
 * MCP tools for the daemon batch service: `batch_submit`, `batch_status`,
 * `batch_results`, `batch_cancel`, `batch_list`. The lot is a separate tool
 * family from `model_complete`: no existing tool gains an argument or changes
 * behaviour.
 *
 * `batch_submit` answers in seconds with a job id and a hint to stop polling
 * and end the turn; `batch_status` and `batch_results` read the job later.
 * Inline requests are capped (200 items or 1 MB) — bigger groups are passed as
 * a JSONL `requestsFile`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { batchRequestSchema } from "@agentproto/batch"
import type { BatchService } from "./service.js"
import { batchJobStateSchema, completionSinkSchema, type BatchServiceFailure } from "./types.js"

export const MAX_INLINE_BATCH_REQUESTS = 200
export const MAX_INLINE_BATCH_BYTES = 1_000_000

export const BATCH_SUBMIT_HINT =
  "Do not poll: the batch runs on the provider. Finish your turn; read it later with batch_status or batch_results."

export interface BatchToolsDeps {
  readonly service: BatchService
  /** The trusted caller of this request; used for the default inbox sink. */
  readonly callerSessionId?: string
}

const jobIdSchema = z.string().min(1).describe("Batch job id returned by batch_submit.")

const jobIdInput = { jobId: jobIdSchema }

function text(value: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    ...(isError ? { isError: true as const } : {}),
  }
}

function errorText(result: BatchServiceFailure) {
  const { ok: _ok, ...rest } = result
  return text(rest, true)
}

export function registerBatchTools(server: McpServer, deps: BatchToolsDeps): void {
  const { service, callerSessionId } = deps

  server.tool(
    "batch_submit",
    "Submit a batch of Messages-shaped text requests to a provider batch API on an API-key auth profile. " +
      "Returns a job id immediately; the batch runs asynchronously and the job survives daemon restarts. " +
      "Pass inline `requests` (at most 200 items / 1 MB) or `requestsFile` (JSONL of BatchRequest). " +
      "`maxCostUsd` is mandatory: the submission is refused when its high estimate passes the ceiling or " +
      "when the model has no published batch rate. End your turn after submitting; do not poll.",
    {
      requests: z.array(batchRequestSchema).optional().describe("Inline BatchRequest items (max 200 / 1 MB; use requestsFile above that)."),
      requestsFile: z.string().min(1).optional().describe("Path to a JSONL file of BatchRequest, one per line."),
      profileRef: z.string().min(1).describe("API-key auth profile id (or slot:<name>); subscription profiles are refused."),
      maxCostUsd: z.number().finite().nonnegative().describe("Spending ceiling in USD; mandatory."),
      onComplete: completionSinkSchema.optional().describe("Completion destination; defaults to this caller session's inbox. Only inbox and task are accepted today."),
      label: z.string().optional().describe("Short label kept on the job."),
      idempotencyKey: z.string().min(1).optional().describe("Same key replayed returns the existing job without resubmitting."),
      resubmitExpired: z.number().int().min(0).max(1).optional().describe("Resubmit expired items once (1, default) or never (0)."),
      allowEmulation: z.boolean().optional().describe("Allow the full-price local queue for endpoints with no native batch driver (default false)."),
      allowUnpriced: z.boolean().optional().describe("Allow models without a published batch price (default false)."),
    },
    async (input) => {
      if (input.requests !== undefined) {
        if (input.requests.length > MAX_INLINE_BATCH_REQUESTS) {
          return text(
            {
              error: "invalid_input",
              message: `Inline requests are capped at ${MAX_INLINE_BATCH_REQUESTS} items; write a JSONL file and pass requestsFile instead.`,
            },
            true,
          )
        }
        const bytes = Buffer.byteLength(JSON.stringify(input.requests), "utf8")
        if (bytes > MAX_INLINE_BATCH_BYTES) {
          return text(
            {
              error: "invalid_input",
              message: `Inline requests exceed ${MAX_INLINE_BATCH_BYTES} bytes; write a JSONL file and pass requestsFile instead.`,
            },
            true,
          )
        }
      }
      const onComplete =
        input.onComplete ??
        (callerSessionId !== undefined ? { kind: "inbox" as const, sessionId: callerSessionId } : undefined)
      if (onComplete === undefined) {
        return text(
          { error: "invalid_input", message: "Pass onComplete when the call has no caller session." },
          true,
        )
      }
      const result = await service.submit({ ...input, onComplete })
      if (!result.ok) return errorText(result)
      return text({
        jobId: result.jobId,
        requestCount: result.requestCount,
        estimatedCostUsd: result.estimatedCostUsd,
        deadlineAt: result.deadlineAt,
        hint: BATCH_SUBMIT_HINT,
      })
    },
  )

  server.tool(
    "batch_status",
    "Read one batch job: normalized state (`in_progress`, `completed`, `failed`, `canceled`), counters " +
      "(`processing`, `succeeded`, `errored`, `canceled`, `expired`), estimated and actual cost, deadline and " +
      "`resultsPath`. Read results with batch_results; do not poll in a loop.",
    jobIdInput,
    async ({ jobId }) => {
      const result = await service.status(jobId)
      if (!result.ok) return errorText(result)
      return text(result.job)
    },
  )

  server.tool(
    "batch_results",
    "Read a batch job's results: a summary (state, counters, results JSONL path) and one page of results keyed " +
      "by `customId`. Pass `customId` to read one item, or `limit`/`offset` to paginate. Large result sets stay " +
      "in the JSONL file at `resultsPath`.",
    {
      ...jobIdInput,
      limit: z.number().int().min(1).max(200).optional().describe("Page size (default 50, max 200)."),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset into the filtered results."),
      customId: z.string().min(1).optional().describe("Read only the result with this customId."),
    },
    async (input) => {
      const result = await service.results(input.jobId, {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.customId !== undefined ? { customId: input.customId } : {}),
      })
      if (!result.ok) return errorText(result)
      return text(result)
    },
  )

  server.tool(
    "batch_cancel",
    "Cancel an open batch job. Providers that do not support cancellation answer `unsupported` and the job " +
      "is left unchanged. A successful cancel closes the job `canceled`.",
    jobIdInput,
    async ({ jobId }) => {
      const result = await service.cancel(jobId)
      if (!result.ok) return errorText(result)
      return text(result)
    },
  )

  server.tool(
    "batch_list",
    "List batch jobs, newest first: id, state, label, counters, deadline and results path. Filter by state and " +
      "page with limit/offset.",
    {
      state: batchJobStateSchema.optional().describe("Only jobs in this state."),
      limit: z.number().int().min(1).max(200).optional().describe("Page size (max 200)."),
      offset: z.number().int().nonnegative().optional().describe("Zero-based offset."),
    },
    async (input) => {
      const result = await service.listJobs({
        ...(input.state !== undefined ? { state: input.state } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
      })
      if (!result.ok) return errorText(result)
      return text(result)
    },
  )
}
