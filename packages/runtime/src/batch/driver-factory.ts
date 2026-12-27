/**
 * Driver selection for the daemon batch service.
 *
 * Profile endpoint -> native batch driver:
 *   anthropic -> anthropicBatchDriver
 *   openrouter -> openrouterBatchDriver
 *   openai -> openaiBatchDriver
 *   google -> geminiBatchDriver
 *   mistral -> mistralBatchDriver
 *
 * An endpoint without a native driver only runs through the local queue when
 * `allowEmulation` is true; the local queue is billed at full price, so it is
 * never a silent fallback. The emulation accepts only the text subset it can
 * carry faithfully, rejects a missing credential at submit, runs in the
 * background (submit returns a handle at once), and exposes `resume()` so the
 * service can continue an interrupted emulated batch after a restart.
 */

import {
  BatchUnsupportedError,
  BatchValidationError,
  RetryableCompletionError,
  anthropicBatchDriver,
  batchSubmitOptionsSchema,
  geminiBatchDriver,
  mistralBatchDriver,
  newBatchId,
  normalizeBatchStatus,
  openaiBatchDriver,
  openrouterBatchDriver,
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
import type { AuthProfile } from "@agentproto/auth"
import { completeModel } from "../accounts/model-complete.js"
import type { BatchDriverResolutionResult } from "./types.js"

export interface NativeDriverEndpoint {
  readonly kind: "anthropic" | "openrouter" | "openai" | "gemini" | "mistral"
}

/** Auth-profile endpoint -> driver kind. `google` is the catalog provider name
 *  for Gemini; `gemini` is accepted when a profile spells it that way. */
export function nativeDriverForEndpoint(endpoint: string): NativeDriverEndpoint | undefined {
  switch (endpoint) {
    case "anthropic":
      return { kind: "anthropic" }
    case "openrouter":
      return { kind: "openrouter" }
    case "openai":
      return { kind: "openai" }
    case "google":
    case "gemini":
      return { kind: "gemini" }
    case "mistral":
      return { kind: "mistral" }
    default:
      return undefined
  }
}

export interface CreateBatchDriverOptions {
  readonly profile: AuthProfile
  /** Resolved API key for the profile (native drivers and emulation both use it). */
  readonly apiKey?: string
  readonly allowEmulation?: boolean
  readonly fetch?: typeof fetch
  readonly store?: BatchStore
  /** Test seam for the local-queue emulation's completion function. */
  readonly emulationComplete?: (body: MessagesBody) => Promise<AnthropicMessage>
}

const EMULATION_BODY_FIELDS = new Set(["model", "max_tokens", "messages", "system", "temperature"])

function assertTextContent(customId: string, role: string, content: unknown): void {
  if (typeof content === "string") return
  if (!Array.isArray(content)) {
    throw new BatchValidationError(`Batch item "${customId}" has unsupported ${role} content for the local-queue emulation`)
  }
  for (const block of content) {
    if (
      typeof block !== "object" ||
      block === null ||
      (block as { type?: unknown }).type !== "text" ||
      typeof (block as { text?: unknown }).text !== "string"
    ) {
      throw new BatchValidationError(
        `Batch item "${customId}" carries a non-text ${role} content block, which the local-queue emulation cannot carry`,
      )
    }
  }
}

/** The local-queue emulation only carries plain text Messages: reject tools,
 *  non-text content blocks and output-altering options instead of silently
 *  dropping them. */
export function validateEmulationRequest(request: BatchRequest): void {
  const { customId, body } = request
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined) continue
    if (!EMULATION_BODY_FIELDS.has(key)) {
      throw new BatchValidationError(
        `Batch item "${customId}" cannot use "${key}" with the local-queue emulation`,
      )
    }
  }
  if (body.system !== undefined) {
    if (typeof body.system === "string") {
      // plain system string
    } else {
      assertTextContent(customId, "system", body.system)
    }
  }
  for (const message of body.messages) {
    if (message.role !== "user" && message.role !== "assistant") {
      throw new BatchValidationError(
        `Batch item "${customId}" has unsupported role "${message.role}" for the local-queue emulation`,
      )
    }
    assertTextContent(customId, `message (${message.role})`, message.content)
  }
}

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content
    .map(block => (typeof block === "object" && block !== null && (block as { type?: unknown }).type === "text"
      ? String((block as { text?: unknown }).text ?? "")
      : ""))
    .filter(Boolean)
    .join("\n")
}

/** Convert a validated Messages body to the chat-style messages completeModel takes. */
export function bodyToMessages(body: MessagesBody): { role: "system" | "user" | "assistant"; content: string }[] {
  const system = body.system === undefined ? undefined : textOfContent(body.system)
  return [
    ...(system !== undefined && system !== "" ? [{ role: "system" as const, content: system }] : []),
    ...body.messages.map(message => ({
      role: (message.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: textOfContent(message.content),
    })),
  ]
}

function emulationCompleteFor(opts: CreateBatchDriverOptions): (body: MessagesBody) => Promise<AnthropicMessage> {
  if (opts.emulationComplete) return opts.emulationComplete
  const { profile, apiKey } = opts
  return async (body: MessagesBody): Promise<AnthropicMessage> => {
    const result = await completeModel(
      {
        profileRef: profile.id,
        model: body.model,
        messages: bodyToMessages(body),
        maxTokens: body.max_tokens,
        ...(body.temperature !== undefined ? { temperature: body.temperature } : {}),
      },
      {
        getProfile: async () => profile,
        resolveCredential: async () => apiKey,
        ...(opts.fetch ? { fetchImpl: opts.fetch } : {}),
      },
    )
    if (!result.ok) throw new Error(`${result.error}: ${result.message}`)
    return {
      content: [{ type: "text", text: result.text }],
      model: result.model,
      usage: {
        input_tokens: result.usage.inputTokens ?? 0,
        output_tokens: result.usage.outputTokens ?? 0,
      },
    }
  }
}

export interface ResumableBatchDriver extends BatchDriver {
  /** Continue a previously submitted batch whose work was interrupted. */
  resume?(handle: BatchHandle): Promise<void>
}

interface EmulationRun {
  cancelled: boolean
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function resultError(err: unknown): { type: string; message: string } {
  if (err instanceof Error) return { type: err.name, message: err.message }
  return { type: "Error", message: String(err) }
}

function createEmulationDriver(opts: CreateBatchDriverOptions & { store: BatchStore }): ResumableBatchDriver {
  const complete = emulationCompleteFor(opts)
  const active = new Map<string, EmulationRun>()

  async function completeOne(request: BatchRequest, run: EmulationRun): Promise<BatchResult | undefined> {
    for (let attempt = 0; ; attempt += 1) {
      if (run.cancelled) return undefined
      try {
        const message = await complete(request.body)
        if (run.cancelled) return undefined
        return { customId: request.customId, outcome: "succeeded", message }
      } catch (err) {
        if (run.cancelled) return undefined
        if (err instanceof RetryableCompletionError && attempt < 3) {
          await sleep(1_000 * (attempt + 1))
          continue
        }
        return { customId: request.customId, outcome: "errored", error: resultError(err) }
      }
    }
  }

  async function runPending(handle: BatchHandle, run: EmulationRun): Promise<void> {
    const record = await opts.store.load(handle.id)
    const requests = record?.requests ?? []
    const done = new Set((record?.results ?? []).map(result => result.customId))
    const pending = requests.filter(request => !done.has(request.customId))
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (run.cancelled) return
        const index = cursor
        cursor += 1
        const request = pending[index]
        if (!request) return
        const result = await completeOne(request, run)
        if (!result || run.cancelled) return
        await opts.store.appendResults(handle.id, [result])
      }
    }
    const workers = Math.max(1, Math.min(4, pending.length))
    await Promise.all(Array.from({ length: workers }, () => worker()))
  }

  async function resume(handle: BatchHandle): Promise<void> {
    if (active.has(handle.id)) return
    const run: EmulationRun = { cancelled: false }
    active.set(handle.id, run)
    try {
      await runPending(handle, run)
    } finally {
      if (active.get(handle.id) === run) active.delete(handle.id)
    }
  }

  return {
    id: "local-queue",
    capabilities: {
      native: false,
      discountMultiplier: 1,
      modelPerBatch: false,
      cancellation: "supported",
      list: true,
      webhook: false,
      structuredOutput: false,
    },
    async submit(requests: readonly BatchRequest[], submitOpts): Promise<BatchHandle> {
      validateBatchRequests(requests)
      for (const request of requests) validateEmulationRequest(request)
      const parsedOpts = batchSubmitOptionsSchema.parse(submitOpts ?? {})
      if (parsedOpts.webhookUrl !== undefined) {
        throw new BatchUnsupportedError("webhook", "local-queue")
      }
      const handle: BatchHandle = {
        version: 1,
        id: newBatchId(),
        driver: "local-queue",
        provider: { batchIds: [] },
        createdAt: new Date().toISOString(),
        requestCount: requests.length,
        customIds: requests.map(request => request.customId),
        models: Array.from(new Set(requests.map(request => request.body.model))),
      }
      await opts.store.create(handle, requests, parsedOpts)
      const run: EmulationRun = { cancelled: false }
      active.set(handle.id, run)
      // Run in the background: submit returns the handle at once.
      void runPending(handle, run)
        .catch(() => undefined)
        .finally(() => {
          if (active.get(handle.id) === run) active.delete(handle.id)
        })
      return handle
    },
    async status(handle: BatchHandle) {
      const record = await opts.store.load(handle.id)
      const results = record?.results ?? []
      const counts: BatchCounts = {
        processing: Math.max(0, handle.requestCount - results.length),
        succeeded: results.filter(result => result.outcome === "succeeded").length,
        errored: results.filter(result => result.outcome === "errored").length,
        canceled: results.filter(result => result.outcome === "canceled").length,
        expired: results.filter(result => result.outcome === "expired").length,
      }
      return normalizeBatchStatus({ state: counts.processing > 0 ? "in_progress" : "ended", counts })
    },
    async *results(handle: BatchHandle): AsyncIterable<BatchResult> {
      const record = await opts.store.load(handle.id)
      for (const result of record?.results ?? []) yield result
    },
    async cancel(handle: BatchHandle): Promise<void> {
      const record = await opts.store.load(handle.id)
      if (!record) throw new BatchUnsupportedError("cancel", "local-queue")
      const run = active.get(handle.id)
      if (run) run.cancelled = true
      const done = new Set(record.results.map(result => result.customId))
      const canceled: BatchResult[] = record.requests
        .filter(request => !done.has(request.customId))
        .map(request => ({ customId: request.customId, outcome: "canceled" as const }))
      await opts.store.appendResults(handle.id, canceled)
    },
    async list(): Promise<BatchHandle[]> {
      return (await opts.store.list()).filter(handle => handle.driver === "local-queue")
    },
    resume,
  }
}

export function createBatchDriver(opts: CreateBatchDriverOptions): BatchDriverResolutionResult {
  if (!opts.apiKey) {
    return {
      ok: false,
      error: "credential_missing",
      message: `No stored credential for profile "${opts.profile.id}".`,
    }
  }
  const endpoint = nativeDriverForEndpoint(opts.profile.endpoint)
  if (endpoint !== undefined) {
    const apiOpts = { apiKey: opts.apiKey, ...(opts.fetch ? { fetch: opts.fetch } : {}) }
    switch (endpoint.kind) {
      case "anthropic":
        return { ok: true, driver: anthropicBatchDriver(apiOpts) }
      case "openrouter":
        return { ok: true, driver: openrouterBatchDriver(apiOpts) }
      case "openai":
        return { ok: true, driver: openaiBatchDriver(apiOpts) }
      case "gemini":
        return { ok: true, driver: geminiBatchDriver(apiOpts) }
      case "mistral":
        return { ok: true, driver: mistralBatchDriver(apiOpts) }
    }
  }
  if (!opts.allowEmulation) {
    return {
      ok: false,
      error: "unsupported_for_batch",
      message:
        `Endpoint "${opts.profile.endpoint}" has no native batch driver. ` +
        `Use an auth profile on anthropic, openrouter, openai, google or mistral, or set allowEmulation: true ` +
        `to run through the local queue at full price.`,
    }
  }
  if (!opts.store) {
    return {
      ok: false,
      error: "unsupported_for_batch",
      message: "Local-queue emulation needs the batch store; none was provided.",
    }
  }
  return { ok: true, driver: createEmulationDriver({ ...opts, store: opts.store }) }
}
