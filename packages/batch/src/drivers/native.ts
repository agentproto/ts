import { z } from "zod"
import { newBatchId } from "../id.js"
import {
  BatchUnsupportedError,
  BatchValidationError,
  batchSubmitOptionsSchema,
  normalizeBatchStatus,
  validateBatchRequests,
  type BatchCounts,
  type BatchHandle,
  type BatchOutcome,
  type BatchRequest,
  type BatchResult,
  type BatchState,
  type BatchSubmitOptions,
} from "../types.js"

export const DAY_MS = 24 * 60 * 60 * 1000

export interface NativeDriverOptions {
  readonly apiKey: string
  readonly baseUrl?: string
  readonly fetch?: typeof fetch
}

const outputFormat = z.object({
  format: z.object({ type: z.literal("json_schema"), schema: z.record(z.string(), z.unknown()) }),
})
const textOptions = z.object({
  stop_sequences: z.array(z.string()).optional(),
  top_p: z.number().min(0).max(1).optional(),
  output_config: outputFormat.optional(),
})

function text(content: BatchRequest["body"]["system"], id: string): string | undefined {
  if (typeof content === "string" || content === undefined) return content
  return content.map(block => {
    if (block.type !== "text" || block.text === undefined) {
      throw new BatchValidationError(`Batch item "${id}" supports only text content for this driver`)
    }
    return block.text
  }).join("\n")
}

/** Translate the common text surface explicitly so unsupported inputs fail before upload. */
export function textRequest({ customId, body }: BatchRequest) {
  if (!body.model.trim() || !Number.isSafeInteger(body.max_tokens)) {
    throw new BatchValidationError(`Batch item "${customId}" requires a model and an integer max_tokens`)
  }
  if (body.tools?.length || body.tool_choice !== undefined) {
    throw new BatchValidationError(`Batch item "${customId}" uses tools, which this driver does not support`)
  }
  // These options change output or execution semantics and cannot be forwarded
  // verbatim to the native batch surfaces.
  for (const field of ["thinking", "reasoning_effort", "top_k", "mcp_servers", "service_tier"]) {
    if (body[field] !== undefined) {
      throw new BatchValidationError(`Batch item "${customId}" cannot use "${field}" with this driver`)
    }
  }
  const opts = textOptions.safeParse(body)
  if (!opts.success) throw new BatchValidationError(`Invalid text options in batch item "${customId}"`)
  const messages = body.messages.map(message => {
    if (message.role !== "user" && message.role !== "assistant") {
      throw new BatchValidationError(`Batch item "${customId}" has unsupported role "${message.role}"`)
    }
    return { role: message.role, content: text(message.content, customId) ?? "" }
  })
  return {
    messages,
    system: text(body.system, customId),
    schema: opts.data.output_config?.format.schema,
    stop: opts.data.stop_sequences,
    topP: opts.data.top_p,
    temperature: body.temperature,
  }
}

export function prepareNativeBatch(
  provider: string,
  requests: readonly BatchRequest[],
  opts?: BatchSubmitOptions,
): BatchSubmitOptions {
  if (!requests.length) throw new BatchValidationError("Batch must contain at least one request")
  validateBatchRequests(requests)
  const parsed = batchSubmitOptionsSchema.parse(opts ?? {})
  if (parsed.webhookUrl !== undefined) throw new BatchUnsupportedError("webhook", provider)
  return parsed
}

export function batchModel(requests: readonly BatchRequest[]): string {
  const model = requests[0]?.body.model
  if (!model || requests.some(request => request.body.model !== model)) {
    throw new BatchValidationError("All requests must use the same model for this driver")
  }
  return model
}

export function requestApi(
  provider: string,
  baseUrl: string,
  headers: Record<string, string>,
  fetcher: typeof fetch,
) {
  const base = baseUrl.replace(/\/+$/, "")
  return async (path: string, init?: RequestInit): Promise<Response> => {
    const merged = new Headers(headers)
    new Headers(init?.headers).forEach((value, key) => merged.set(key, value))
    const response = await fetcher(`${base}${path}`, { ...init, headers: merged, redirect: "error" })
    if (!response.ok) throw new Error(`${provider} batch ${init?.method ?? "GET"} ${path}: HTTP ${response.status}`)
    return response
  }
}

export function jsonPost(value: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) }
}

export function jsonlFile(items: readonly unknown[], maxBytes?: number): Blob {
  const lines: string[] = []
  let bytes = 0
  for (const item of items) {
    const line = `${JSON.stringify(item)}\n`
    bytes += Buffer.byteLength(line)
    if (maxBytes !== undefined && bytes > maxBytes) {
      throw new BatchValidationError(`Batch file exceeds ${maxBytes} bytes`)
    }
    lines.push(line)
  }
  return new Blob(lines, { type: "application/jsonl" })
}

export function uploadForm(file: Blob): FormData {
  const form = new FormData()
  form.set("purpose", "batch")
  form.set("file", file, "batch.jsonl")
  return form
}

export async function* readJsonLines(response: Response): AsyncIterable<unknown> {
  const reader = response.body?.getReader()
  if (!reader) return
  const decoder = new TextDecoder()
  let buffered = ""
  try {
    for (;;) {
      const { done, value } = await reader.read()
      buffered += decoder.decode(value, { stream: !done })
      const lines = buffered.split("\n")
      buffered = lines.pop() ?? ""
      for (const line of lines) {
        if (line.trim()) yield JSON.parse(line) as unknown
      }
      if (done) break
    }
    if (buffered.trim()) yield JSON.parse(buffered) as unknown
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export function createNativeHandle(
  driver: string,
  upstreamId: string,
  requests: readonly BatchRequest[],
  createdAtMs: number,
  expiresAtMs: number,
): BatchHandle {
  return {
    version: 1,
    id: newBatchId(),
    driver,
    provider: { batchIds: [upstreamId] },
    createdAt: new Date(createdAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    requestCount: requests.length,
    customIds: requests.map(request => request.customId),
    models: [...new Set(requests.map(request => request.body.model))],
  }
}

export function providerBatchId(handle: BatchHandle, driver: string): string {
  const id = handle.provider.batchIds[0]
  if (handle.driver !== driver || !id || handle.provider.batchIds.length !== 1) {
    throw new BatchValidationError(`Invalid ${driver} batch handle "${handle.id}"`)
  }
  return id
}

type MissingOutcome = Exclude<BatchOutcome, "succeeded">

export function nativeStatus(
  providerStatus: string,
  state: BatchState,
  total: number,
  succeeded: number,
  errored: number,
  missing: MissingOutcome = "errored",
) {
  const remaining = Math.max(0, total - succeeded - errored)
  const counts: BatchCounts = { processing: 0, succeeded, errored, canceled: 0, expired: 0 }
  if (state === "ended" || state === "failed") counts[missing] += remaining
  else counts.processing = remaining
  return normalizeBatchStatus({ providerStatus, state, counts })
}

export async function* completeResults(
  handle: BatchHandle,
  results: AsyncIterable<BatchResult>,
  missing: MissingOutcome,
): AsyncIterable<BatchResult> {
  const ids = handle.customIds === undefined ? undefined : new Set(handle.customIds)
  const seen = new Set<string>()
  for await (const result of results) {
    if (ids && !ids.has(result.customId)) {
      throw new Error(`Unexpected result id "${result.customId}" in batch "${handle.id}"`)
    }
    if (!seen.has(result.customId)) {
      seen.add(result.customId)
      yield result
    }
  }
  for (const customId of ids ?? []) {
    if (!seen.has(customId)) {
      yield {
        customId,
        outcome: missing,
        ...(missing === "errored" ? { error: { type: "missing_result", message: "No result was returned for this item" } } : {}),
      }
    }
  }
}
