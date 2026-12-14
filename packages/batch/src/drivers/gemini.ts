import { z } from "zod"
import {
  BatchValidationError,
  type BatchDriver,
  type BatchHandle,
  type BatchResult,
  type BatchState,
} from "../types.js"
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
  textRequest,
  type NativeDriverOptions,
} from "./native.js"

const MAX_INLINE_BYTES = 20_000_000
const MAX_FILE_BYTES = 2_000_000_000
const count = z.union([z.number(), z.string().regex(/^\d+$/)])
  .transform(Number).pipe(z.number().int().nonnegative())

const inlineRows = z.union([
  z.array(z.unknown()),
  z.object({ inlinedResponses: z.array(z.unknown()) }).transform(value => value.inlinedResponses),
])
const outputSchema = z.object({
  responsesFile: z.string().optional(),
  inlinedResponses: inlineRows.optional(),
})

const metadataSchema = z.object({
  state: z.string().optional(),
  createTime: z.iso.datetime({ offset: true }).optional(),
  expireTime: z.iso.datetime({ offset: true }).optional(),
  batchStats: z.object({
    requestCount: count.optional(),
    successfulRequestCount: count.optional(),
    failedRequestCount: count.optional(),
  }).optional(),
  output: outputSchema.optional(),
})

const operationSchema = z.object({
  name: z.string(),
  done: z.boolean().optional(),
  error: z.unknown().optional(),
  metadata: metadataSchema.optional(),
  response: outputSchema.optional(),
}).extend(metadataSchema.shape)

const rowSchema = z.object({
  key: z.string().optional(),
  metadata: z.object({ key: z.string().optional() }).optional(),
  response: z.unknown().optional(),
  error: z.object({ code: z.union([z.number(), z.string()]).optional(), message: z.string().optional() }).nullish(),
  status: z.object({ code: z.union([z.number(), z.string()]).optional(), message: z.string().optional() }).nullish(),
})

const responseSchema = z.object({
  responseId: z.string().optional(),
  modelVersion: z.string().optional(),
  promptFeedback: z.object({ blockReason: z.string().optional() }).optional(),
  candidates: z.array(z.object({
    content: z.object({ parts: z.array(z.object({ text: z.string().optional(), thought: z.boolean().optional() })) }).optional(),
    finishReason: z.string().optional(),
  })).optional(),
  usageMetadata: z.object({
    promptTokenCount: count.optional(),
    candidatesTokenCount: count.optional(),
    thoughtsTokenCount: count.optional(),
    cachedContentTokenCount: count.optional(),
  }).optional(),
})

type Operation = z.infer<typeof operationSchema>

function getState(batch: Operation): { raw: string; state: BatchState; missing: "errored" | "canceled" | "expired" } {
  const raw = batch.metadata?.state ?? batch.state ?? (batch.done ? (batch.error ? "FAILED" : "SUCCEEDED") : "PENDING")
  switch (raw.replace(/^(?:JOB|BATCH)_STATE_/, "")) {
    case "PENDING":
    case "QUEUED":
      return { raw, state: "queued", missing: "errored" }
    case "RUNNING":
    case "PAUSED":
    case "UPDATING":
      return { raw, state: "in_progress", missing: "errored" }
    case "CANCELLING":
    case "CANCELING":
      return { raw, state: "canceling", missing: "errored" }
    case "SUCCEEDED":
    case "PARTIALLY_SUCCEEDED":
      return { raw, state: "ended", missing: "errored" }
    case "CANCELLED":
    case "CANCELED":
      return { raw, state: "ended", missing: "canceled" }
    case "EXPIRED":
      return { raw, state: "ended", missing: "expired" }
    case "FAILED":
      return { raw, state: "failed", missing: "errored" }
    default:
      throw new Error(`Unknown Gemini batch state "${raw}"`)
  }
}

function resource(name: string, collection: "batches" | "files"): string {
  const [prefix, id, ...extra] = name.split("/")
  if (prefix !== collection || !id || !/^[\w-]+$/.test(id) || extra.length) {
    throw new BatchValidationError(`Invalid Gemini ${collection} resource name`)
  }
  return `${prefix}/${id}`
}

function parseRow(row: z.infer<typeof rowSchema>, model: string, orderedId?: string, raw?: unknown): BatchResult {
  const customId = row.key ?? row.metadata?.key ?? orderedId
  if (customId === undefined) throw new Error("Gemini result does not identify its request")
  const error = row.error ?? row.status
  if (error) return { customId, outcome: "errored", error: {
    type: `gemini_${error.code ?? "error"}`,
    message: error.message ?? "Gemini returned an item error",
  } }

  const parsed = responseSchema.safeParse(row.response ?? raw)
  const candidate = parsed.success ? parsed.data.candidates?.[0] : undefined
  if (!parsed.success || (!candidate && !parsed.data.promptFeedback?.blockReason)) {
    return { customId, outcome: "errored", error: { type: "invalid_response", message: "Invalid Gemini completion" } }
  }

  const usage = parsed.data.usageMetadata
  const cached = usage?.cachedContentTokenCount ?? 0
  const blocked = parsed.data.promptFeedback?.blockReason || candidate?.finishReason === "SAFETY"
  return {
    customId,
    outcome: "succeeded",
    message: {
      id: parsed.data.responseId,
      type: "message",
      role: "assistant",
      model: parsed.data.modelVersion ?? model,
      content: (candidate?.content?.parts ?? []).flatMap(part =>
        part.thought || part.text === undefined ? [] : [{ type: "text", text: part.text }]),
      stop_reason: blocked ? "refusal" : candidate?.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn",
      usage: {
        input_tokens: Math.max(0, (usage?.promptTokenCount ?? 0) - cached),
        output_tokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
        cache_read_input_tokens: cached,
      },
    },
  }
}

export interface GeminiBatchDriverOptions extends NativeDriverOptions {
  /** Auto uses inline for requests below the provider's 20 MB inline limit. */
  readonly inputMode?: "auto" | "inline" | "file"
}

export function geminiBatchDriver(opts: GeminiBatchDriverOptions): BatchDriver {
  const base = opts.baseUrl ?? "https://generativelanguage.googleapis.com"
  const fetcher = opts.fetch ?? fetch
  const request = requestApi("gemini", base, { "x-goog-api-key": opts.apiKey }, fetcher)

  function path(handle: BatchHandle): string {
    return `/v1beta/${resource(providerBatchId(handle, "gemini"), "batches")}`
  }

  async function get(handle: BatchHandle): Promise<Operation> {
    return operationSchema.parse(await (await request(path(handle))).json())
  }

  async function upload(payload: Blob): Promise<string> {
    const bytes = payload.size
    const started = await request("/upload/v1beta/files", {
      ...jsonPost({ file: { display_name: "batch.jsonl" } }),
      headers: {
        "content-type": "application/json",
        "x-goog-upload-protocol": "resumable",
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-length": String(bytes),
        "x-goog-upload-header-content-type": "application/jsonl",
      },
    })
    const location = started.headers.get("x-goog-upload-url")
    if (!location || new URL(location).origin !== new URL(base).origin) {
      throw new Error("Gemini returned an invalid upload URL")
    }
    const uploaded = await fetcher(location, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/jsonl",
        "content-length": String(bytes),
        "x-goog-upload-offset": "0",
        "x-goog-upload-command": "upload, finalize",
      },
      body: payload,
    })
    if (!uploaded.ok) throw new Error(`Gemini upload returned HTTP ${uploaded.status}`)
    const body = z.object({ file: z.object({ name: z.string() }) }).parse(await uploaded.json())
    return resource(body.file.name, "files")
  }

  async function* rows(batch: Operation, handle: BatchHandle) {
    const output = batch.response ?? batch.metadata?.output ?? batch.output
    const model = handle.models[0] ?? "gemini"
    if (output?.responsesFile) {
      const file = resource(output.responsesFile, "files")
      const response = await request(`/download/v1beta/${file}:download?alt=media`)
      for await (const row of readJsonLines(response)) yield parseRow(rowSchema.parse(row), model, undefined, row)
    }
    const inline = (output?.inlinedResponses ?? []).map(row => rowSchema.parse(row))
    // Gemini documents inline order. Require a complete list before using it
    // for rows whose provider response omits the original metadata.
    const ids = handle.customIds
    const orderedIds = ids !== undefined && ids.length === inline.length && inline.every((row, index) => {
      const key = row.key ?? row.metadata?.key
      return key === undefined || key === ids[index]
    }) ? ids : undefined
    for (const [index, row] of inline.entries()) yield parseRow(row, model, orderedIds?.[index])
  }

  return {
    id: "gemini",
    capabilities: {
      native: true,
      discountMultiplier: 0.5,
      windowMs: DAY_MS,
      maxBytes: MAX_FILE_BYTES,
      modelPerBatch: true,
      cancellation: "supported",
      list: false,
      webhook: false,
      structuredOutput: true,
      acceptedEndpoints: ["generateContent"],
    },
    async submit(requests, submitOptions) {
      const { label, metadata } = prepareNativeBatch("gemini", requests, submitOptions)
      const model = batchModel(requests).replace(/^models\//, "")
      if (!/^[\w.-]+$/.test(model)) throw new BatchValidationError("Invalid Gemini model name")
      if (metadata && Object.keys(metadata).length > 0) throw new BatchValidationError("Gemini batch does not accept job metadata")
      const items = requests.map(item => {
        const { messages, system, schema, topP, stop, temperature } = textRequest(item)
        return {
          key: item.customId,
          request: {
            contents: messages.map(message => ({
              role: message.role === "assistant" ? "model" : "user",
              parts: [{ text: message.content }],
            })),
            systemInstruction: system === undefined ? undefined : { parts: [{ text: system }] },
            generationConfig: {
              maxOutputTokens: item.body.max_tokens,
              stopSequences: stop,
              topP,
              temperature,
              ...(schema === undefined ? {} : { responseMimeType: "application/json", responseJsonSchema: schema }),
            },
          },
        }
      })
      const display_name = label ?? "batch"
      const inline = opts.inputMode === "file" ? undefined : jsonPost({ batch: { display_name, input_config: { requests: {
        requests: items.map(item => ({ request: item.request, metadata: { key: item.key } })),
      } } } })
      let post = inline && Buffer.byteLength(String(inline.body)) < MAX_INLINE_BYTES ? inline : undefined
      if (opts.inputMode === "inline" && !post) throw new BatchValidationError("Gemini inline batch must be under 20 MB")
      if (!post) {
        const file_name = await upload(jsonlFile(items, MAX_FILE_BYTES))
        post = jsonPost({ batch: { display_name, input_config: { file_name } } })
      }
      const batch = operationSchema.parse(await (await request(`/v1beta/models/${model}:batchGenerateContent`, post)).json())
      const created = batch.metadata?.createTime ?? batch.createTime
      const expires = batch.metadata?.expireTime ?? batch.expireTime
      const createdAt = created === undefined ? Date.now() : Date.parse(created)
      return createNativeHandle("gemini", resource(batch.name, "batches"), requests, createdAt,
        expires === undefined ? createdAt + 2 * DAY_MS : Date.parse(expires))
    },
    async status(handle) {
      const batch = await get(handle)
      const { raw, state, missing } = getState(batch)
      const counts = batch.metadata?.batchStats ?? batch.batchStats
      return nativeStatus(raw, state, Math.max(handle.requestCount, counts?.requestCount ?? 0),
        counts?.successfulRequestCount ?? 0, counts?.failedRequestCount ?? 0, missing)
    },
    async *results(handle) {
      const batch = await get(handle)
      const { state, missing } = getState(batch)
      if (state !== "ended" && state !== "failed") return
      yield* completeResults(handle, rows(batch, handle), missing)
    },
    async cancel(handle) {
      await request(`${path(handle)}:cancel`, jsonPost({}))
    },
  }
}
