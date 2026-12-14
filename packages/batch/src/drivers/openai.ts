import { z } from "zod"
import {
  BatchValidationError,
  type BatchDriver,
  type BatchHandle,
  type BatchState,
} from "../types.js"
import { chatBody, parseChatBatchRow, requestCountSchema, uploadedFileSchema } from "./chat-batch.js"
import {
  DAY_MS,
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
const MAX_REQUESTS = 50_000
const MAX_BYTES = 200_000_000
const STATES = {
  validating: "queued",
  in_progress: "in_progress",
  finalizing: "in_progress",
  cancelling: "canceling",
  completed: "ended",
  expired: "ended",
  cancelled: "ended",
  failed: "failed",
} satisfies Record<string, BatchState>

const openAiBatchSchema = z.object({
  id: z.string(),
  status: z.enum(["validating", "in_progress", "finalizing", "cancelling", "completed", "expired", "cancelled", "failed"]),
  created_at: z.number().optional(),
  expires_at: z.number().nullish(),
  output_file_id: z.string().nullish(),
  error_file_id: z.string().nullish(),
  request_counts: z.object({ total: requestCountSchema, completed: requestCountSchema, failed: requestCountSchema }).nullish(),
})

export interface OpenAIBatchDriverOptions extends NativeDriverOptions {
  /** Retention after the provider creates an output or error file, from one hour to 30 days. */
  readonly outputExpiresAfterSeconds?: number
}

function missingOutcome(status: z.infer<typeof openAiBatchSchema>["status"]) {
  if (status === "expired") return "expired"
  if (status === "cancelled") return "canceled"
  return "errored"
}

export function openaiBatchDriver(opts: OpenAIBatchDriverOptions): BatchDriver {
  const request = requestApi("openai", opts.baseUrl ?? "https://api.openai.com", {
    authorization: `Bearer ${opts.apiKey}`,
  }, opts.fetch ?? fetch)

  function path(handle: BatchHandle): string {
    return `/v1/batches/${encodeURIComponent(providerBatchId(handle, "openai"))}`
  }

  async function get(handle: BatchHandle) {
    return openAiBatchSchema.parse(await (await request(path(handle))).json())
  }

  async function* fileResults(files: readonly (string | null | undefined)[]) {
    for (const file of new Set(files)) {
      if (!file) continue
      const response = await request(`/v1/files/${encodeURIComponent(file)}/content`)
      for await (const row of readJsonLines(response)) yield parseChatBatchRow(row)
    }
  }

  return {
    id: "openai",
    capabilities: {
      native: true,
      discountMultiplier: 0.5,
      windowMs: DAY_MS,
      maxRequests: MAX_REQUESTS,
      maxBytes: MAX_BYTES,
      modelPerBatch: false,
      cancellation: "supported",
      list: false,
      webhook: false,
      structuredOutput: true,
      acceptedEndpoints: [ENDPOINT],
    },
    async submit(requests, submitOptions) {
      const { label, metadata } = prepareNativeBatch("openai", requests, submitOptions)
      if (requests.length > MAX_REQUESTS) throw new BatchValidationError("OpenAI batch exceeds 50,000 requests")
      const seconds = opts.outputExpiresAfterSeconds
      if (seconds !== undefined && (!Number.isInteger(seconds) || seconds < 3600 || seconds > 2_592_000)) {
        throw new BatchValidationError("OpenAI output retention must be an integer from 3600 to 2592000 seconds")
      }
      const payload = jsonlFile(requests.map(item => ({
        custom_id: item.customId,
        method: "POST",
        url: ENDPOINT,
        body: { model: item.body.model, ...chatBody(item, "max_completion_tokens") },
      })), MAX_BYTES)
      const file = uploadedFileSchema.parse(await (await request("/v1/files", { method: "POST", body: uploadForm(payload) })).json())
      const batch = openAiBatchSchema.parse(await (await request("/v1/batches", jsonPost({
        input_file_id: file.id,
        endpoint: ENDPOINT,
        completion_window: "24h",
        metadata: label === undefined ? metadata : { label, ...metadata },
        output_expires_after: seconds === undefined ? undefined : { anchor: "created_at", seconds },
      }))).json())
      const createdAt = batch.created_at == null ? Date.now() : batch.created_at * 1000
      return createNativeHandle("openai", batch.id, requests, createdAt, batch.expires_at == null
        ? createdAt + DAY_MS
        : batch.expires_at * 1000)
    },
    async status(handle) {
      const batch = await get(handle)
      const counts = batch.request_counts
      return nativeStatus(batch.status, STATES[batch.status], Math.max(handle.requestCount, counts?.total ?? 0),
        counts?.completed ?? 0, counts?.failed ?? 0, missingOutcome(batch.status))
    },
    async *results(handle) {
      const batch = await get(handle)
      const state = STATES[batch.status]
      if (state !== "ended" && state !== "failed") return
      yield* completeResults(handle, fileResults([batch.output_file_id, batch.error_file_id]), missingOutcome(batch.status))
    },
    async cancel(handle) {
      await request(`${path(handle)}/cancel`, { method: "POST" })
    },
  }
}
