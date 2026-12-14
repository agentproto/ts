import { z } from "zod"
import { BatchValidationError, type BatchDriver, type BatchHandle, type BatchState } from "../types.js"
import { chatBody, parseChatBatchRow, requestCountSchema, uploadedFileSchema } from "./chat-batch.js"
import {
  DAY_MS,
  batchModel,
  completeResults,
  createNativeHandle,
  jsonlFile,
  jsonPost,
  nativeStatus,
  prepareNativeBatch,
  providerBatchId,
  readJsonLines,
  requestApi,
  uploadForm,
  type NativeDriverOptions,
} from "./native.js"

const ENDPOINT = "/v1/chat/completions"
const MAX_REQUESTS = 1_000_000
const MAX_INLINE_BYTES = 2_621_440
const STATES = {
  QUEUED: "queued",
  RUNNING: "in_progress",
  CANCELLATION_REQUESTED: "canceling",
  CANCELLED: "ended",
  SUCCESS: "ended",
  FAILED: "failed",
  TIMEOUT_EXCEEDED: "ended",
} satisfies Record<string, BatchState>

const mistralBatchSchema = z.object({
  id: z.string(),
  status: z.enum(["QUEUED", "RUNNING", "CANCELLATION_REQUESTED", "CANCELLED", "SUCCESS", "FAILED", "TIMEOUT_EXCEEDED"]),
  created_at: z.number().optional(),
  total_requests: requestCountSchema.optional(),
  succeeded_requests: requestCountSchema.optional(),
  failed_requests: requestCountSchema.optional(),
  output_file: z.string().nullish(),
  error_file: z.string().nullish(),
  outputs: z.array(z.unknown()).nullish(),
})

export interface MistralBatchDriverOptions extends NativeDriverOptions {
  /** Completion window in whole hours. Mistral defaults to 24 and allows 1 through 168. */
  readonly timeoutHours?: number
  /** Auto uses inline within the provider's request and payload limits. */
  readonly inputMode?: "auto" | "inline" | "file"
}

function missingOutcome(status: z.infer<typeof mistralBatchSchema>["status"]) {
  if (status === "CANCELLED") return "canceled"
  if (status === "TIMEOUT_EXCEEDED") return "expired"
  return "errored"
}

export function mistralBatchDriver(opts: MistralBatchDriverOptions): BatchDriver {
  const request = requestApi("mistral", opts.baseUrl ?? "https://api.mistral.ai", {
    authorization: `Bearer ${opts.apiKey}`,
  }, opts.fetch ?? fetch)
  const timeoutHours = opts.timeoutHours ?? 24
  if (!Number.isInteger(timeoutHours) || timeoutHours < 1 || timeoutHours > 168) {
    throw new BatchValidationError("Mistral batch timeout must be a whole number from 1 to 168 hours")
  }
  const windowMs = (timeoutHours / 24) * DAY_MS

  function path(handle: BatchHandle): string {
    return `/v1/batch/jobs/${encodeURIComponent(providerBatchId(handle, "mistral"))}`
  }

  async function get(handle: BatchHandle, inline = false) {
    return mistralBatchSchema.parse(await (await request(path(handle) + (inline ? "?inline=true" : ""))).json())
  }

  async function* rows(batch: z.infer<typeof mistralBatchSchema>) {
    for (const row of batch.outputs ?? []) yield parseChatBatchRow(row)
    for (const file of new Set([batch.output_file, batch.error_file])) {
      if (!file) continue
      const response = await request(`/v1/files/${encodeURIComponent(file)}/content`)
      for await (const row of readJsonLines(response)) yield parseChatBatchRow(row)
    }
  }

  return {
    id: "mistral",
    capabilities: {
      native: true,
      discountMultiplier: 0.5,
      windowMs,
      maxRequests: MAX_REQUESTS,
      modelPerBatch: true,
      cancellation: "supported",
      list: false,
      webhook: false,
      structuredOutput: true,
      acceptedEndpoints: [ENDPOINT],
    },
    async submit(requests, submitOptions) {
      const { label, metadata } = prepareNativeBatch("mistral", requests, submitOptions)
      if (requests.length > MAX_REQUESTS) throw new BatchValidationError("Mistral batch exceeds 1,000,000 requests")
      const common = {
        model: batchModel(requests),
        endpoint: ENDPOINT,
        timeout_hours: timeoutHours,
        metadata: label === undefined ? metadata : { label, ...metadata },
      }
      const items = requests.map(item => ({
        custom_id: item.customId,
        body: chatBody(item, "max_tokens"),
      }))
      const inline = opts.inputMode !== "file" && requests.length < 10_000
        ? jsonPost({ ...common, requests: items })
        : undefined
      let post = inline && Buffer.byteLength(String(inline.body)) <= MAX_INLINE_BYTES ? inline : undefined
      if (opts.inputMode === "inline" && !post) {
        throw new BatchValidationError("Mistral inline batch exceeds the request or payload limit")
      }
      if (!post) {
        const file = uploadedFileSchema.parse(await (await request("/v1/files", {
          method: "POST",
          body: uploadForm(jsonlFile(items)),
        })).json())
        post = jsonPost({ ...common, input_files: [file.id] })
      }
      const batch = mistralBatchSchema.parse(await (await request("/v1/batch/jobs", post)).json())
      const createdAt = batch.created_at == null ? Date.now() : batch.created_at * 1000
      return createNativeHandle("mistral", batch.id, requests, createdAt, createdAt + windowMs)
    },
    async status(handle) {
      const batch = await get(handle)
      return nativeStatus(batch.status, STATES[batch.status], Math.max(handle.requestCount, batch.total_requests ?? 0),
        batch.succeeded_requests ?? 0, batch.failed_requests ?? 0, missingOutcome(batch.status))
    },
    async *results(handle) {
      let batch = await get(handle)
      const state = STATES[batch.status]
      if (state !== "ended" && state !== "failed") return
      if (batch.outputs == null && !batch.output_file && !batch.error_file && batch.status === "SUCCESS") {
        batch = await get(handle, true)
      }
      yield* completeResults(handle, rows(batch), missingOutcome(batch.status))
    },
    async cancel(handle) {
      await request(`${path(handle)}/cancel`, { method: "POST" })
    },
  }
}
