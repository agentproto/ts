import { z } from "zod"
import type { BatchRequest, BatchResult } from "../types.js"
import { textRequest } from "./native.js"

export const uploadedFileSchema = z.object({ id: z.string() })
export const requestCountSchema = z.number().int().nonnegative()

export function chatBody(request: BatchRequest, tokenField: "max_tokens" | "max_completion_tokens") {
  const { system, messages, schema, topP, stop, temperature } = textRequest(request)
  return {
    [tokenField]: request.body.max_tokens,
    messages: system === undefined ? messages : [{ role: "system", content: system }, ...messages],
    temperature,
    top_p: topP,
    stop,
    ...(schema === undefined ? {} : {
      response_format: { type: "json_schema", json_schema: { name: "batch_output", strict: true, schema } },
    }),
  }
}

const rowSchema = z.object({
  custom_id: z.string(),
  response: z.object({ status_code: z.number(), body: z.unknown().optional() }).nullish(),
  error: z.unknown().optional(),
})

const chatErrorSchema = z.object({
  message: z.string().optional(),
  type: z.string().optional(),
  code: z.union([z.string(), z.number()]).nullish(),
})

const chatResponseSchema = z.object({
  id: z.string().optional(),
  model: z.string(),
  choices: z.array(z.object({
    finish_reason: z.string().nullish(),
    message: z.object({
      refusal: z.string().nullish(),
      content: z.union([z.string(), z.array(z.object({
        type: z.string(),
        text: z.string().optional(),
      }))]).nullish(),
    }),
  })).min(1),
  usage: z.object({
    prompt_tokens: requestCountSchema,
    completion_tokens: requestCountSchema,
    prompt_tokens_details: z.object({ cached_tokens: requestCountSchema.optional() }).nullish(),
    prompt_token_details: z.object({ cached_tokens: requestCountSchema.optional() }).nullish(),
  }),
})

export function parseChatBatchRow(raw: unknown): BatchResult {
  const row = rowSchema.parse(raw)
  const customId = row.custom_id
  if (!row.response || row.response.status_code >= 300 || row.error != null) {
    const payload = row.response?.body
    const responseError = z.object({ error: z.unknown() }).safeParse(payload)
    const error = chatErrorSchema.safeParse(row.error ?? (responseError.success ? responseError.data.error : undefined))
    const details = error.success ? error.data : undefined
    const code = String(details?.code ?? details?.type ?? "upstream_error")
    const outcome = code === "batch_expired" ? "expired" :
      code === "batch_cancelled" || code === "batch_canceled" ? "canceled" : "errored"
    return { customId, outcome, error: {
      type: code,
      message: details?.message ?? `Provider returned no completion (HTTP ${row.response?.status_code ?? "unknown"})`,
    } }
  }

  const completion = chatResponseSchema.safeParse(row.response.body)
  const choice = completion.success ? completion.data.choices[0] : undefined
  if (!completion.success || !choice) {
    return { customId, outcome: "errored", error: { type: "invalid_response", message: "Invalid chat completion" } }
  }

  const { content, refusal } = choice.message
  const blocks = typeof content === "string" ? [{ type: "text", text: content }] :
    (content ?? []).filter(block => block.type === "text" && block.text !== undefined)
  if (refusal) blocks.push({ type: "text", text: refusal })
  const { usage } = completion.data
  const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_token_details?.cached_tokens ?? 0

  return {
    customId,
    outcome: "succeeded",
    message: {
      id: completion.data.id,
      type: "message",
      role: "assistant",
      model: completion.data.model,
      content: blocks,
      stop_reason: refusal || choice.finish_reason === "content_filter" ? "refusal" :
        choice.finish_reason === "length" ? "max_tokens" : "end_turn",
      usage: {
        input_tokens: Math.max(0, usage.prompt_tokens - cached),
        output_tokens: usage.completion_tokens,
        cache_read_input_tokens: cached,
      },
    },
  }
}
