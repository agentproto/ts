/**
 * One-shot model completion through the daemon (`model_complete` MCP tool and
 * `POST /model/complete`).
 *
 * Text in, text out: no session, no harness process, no tools, no workspace.
 * The daemon resolves the credential from the named auth profile (or an
 * account slot) and returns the text. It makes at most two bounded upstream
 * requests: the second one, without `temperature`, only when the upstream
 * refuses that parameter for a reason the model takes through
 * `reasoning_effort` (see `isTemperatureControlledRefusal`).
 *
 * v1 scope: a single leg, API-key profiles on an OpenAI-compatible endpoint
 * or on Anthropic. Subscription (`oauth-bearer`) profiles are bound to their
 * harness and answer `unsupported_for_oneshot`, so a caller can fall back to
 * a session. Errors are explicit results, never thrown.
 */

import { z } from "zod"
import { KeychainStore, getAuthProfile, type AuthProfile, profileSlot } from "@agentproto/auth"
import { createAccountHealthStore, isPerAddressCapMessage, type AccountHealthStore } from "./health.js"
import { profileAllowsModelId } from "./profile-model-allowlist.js"
import { SLOT_REF_PREFIX } from "./slot-ref.js"
import { AccountSlotError, AccountSlotExhaustedError, resolveProfileRef } from "./slots.js"

export const MODEL_COMPLETE_DEFAULT_TIMEOUT_MS = 15_000
export const MODEL_COMPLETE_MAX_TIMEOUT_MS = 120_000
export const MODEL_COMPLETE_DEFAULT_MAX_TOKENS = 256

/** Chat-completions base URL per billing endpoint (OpenAI-compatible wire). */
const OPENAI_COMPATIBLE_BASE_URLS: Readonly<Record<string, string>> = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  opencode: "https://opencode.ai/zen/v1",
  "opencode-go": "https://opencode.ai/zen/go/v1",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  moonshot: "https://api.moonshot.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  zai: "https://api.z.ai/api/paas/v4",
}
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages"

/** Input shape shared by the MCP tool, the HTTP route and the core. */
export const modelCompleteInputSchema = z.object({
  /** Auth-profile id, or `slot:<name>`. */
  profileRef: z.string().min(1),
  model: z.string().min(1),
  /** Either `messages`, or `prompt` (+ optional `system`). */
  messages: z.array(z.object({ role: z.enum(["system", "user", "assistant"]), content: z.string() })).optional(),
  prompt: z.string().optional(),
  system: z.string().optional(),
  maxTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
  /** Hard deadline for the whole call in ms; the upstream request is aborted. */
  timeoutMs: z.number().int().positive().optional(),
})

export type ModelCompleteInput = z.infer<typeof modelCompleteInputSchema>
export type ModelCompleteMessage = NonNullable<ModelCompleteInput["messages"]>[number]

export type ModelCompleteErrorCode =
  | "invalid_input"
  | "profile_not_found"
  | "profile_disabled"
  | "model_not_allowed"
  | "unsupported_for_oneshot"
  | "credential_missing"
  | "credential_rejected"
  | "rate_limit"
  | "usage_limit"
  | "slot_exhausted"
  | "upstream_5xx"
  | "upstream_error"
  | "timeout"

export type ModelCompleteResult =
  | {
      ok: true
      text: string
      model: string
      profileRef: string
      slot?: string
      usage: { inputTokens?: number; outputTokens?: number }
      ms: number
    }
  | { ok: false; error: ModelCompleteErrorCode; message: string; profileRef?: string; retryAfter?: string; ms: number }

export interface ModelCompleteDeps {
  getProfile?: (ref: string) => Promise<AuthProfile | undefined>
  resolveCredential?: (ref: string) => Promise<string | undefined>
  /** Resolve a `slot:<name>` ref to a real profile id. */
  resolveRef?: (ref: string, model: string) => Promise<{ profileRef: string; slot?: string }>
  fetchImpl?: typeof fetch
  now?: () => number
  accountHealth?: Pick<AccountHealthStore, "mark" | "clear">
}

async function keychainSecret(ref: string): Promise<string | undefined> {
  try {
    const stored = await new KeychainStore().read(profileSlot(ref))
    return stored && stored.value !== "" ? stored.value : undefined
  } catch {
    return undefined
  }
}

function normalizeMessages(input: ModelCompleteInput): ModelCompleteMessage[] | undefined {
  if (input.messages && input.messages.length > 0) return input.messages
  if (typeof input.prompt === "string" && input.prompt !== "") {
    return [
      ...(input.system ? [{ role: "system" as const, content: input.system }] : []),
      { role: "user" as const, content: input.prompt },
    ]
  }
  return undefined
}

function numberOrUndefined(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined
}

/**
 * The text of one `choices[].message.content`, which OpenAI-compatible
 * providers send in either of two shapes: a plain string, or an array of
 * typed parts (`[{ "type": "thinking", … }, { "type": "text", "text": "…" }]`,
 * the shape reasoning models use). Only `text` parts are the answer; a
 * `thinking` part is the model's private scratchpad and is never returned as
 * the completion, so a response that carries thinking and no text part stays
 * a "no text" failure rather than leaking it.
 *
 * An empty answer is not that failure: a `content` string that is empty is
 * already returned as `""` (and the Anthropic branch does the same for a
 * `join` of its blocks), so a `text` part that is empty joins to `""` too.
 * Only the absence of any `text` part means "no text".
 */
function messageContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  const texts = content
    .filter((part): part is { type?: unknown; text?: unknown } => typeof part === "object" && part !== null)
    .filter(part => part.type === "text" && typeof part.text === "string")
    .map(part => part.text as string)
  return texts.length === 0 ? undefined : texts.join("")
}

/**
 * A refusal that only says the temperature is not ours to choose: reasoning
 * models (Mistral 5 and siblings) take it through `reasoning_effort` and
 * reject any other value with HTTP 400 ("temperature is controlled by
 * reasoning_effort for this model; omit it or use 1.0"). The call is retried
 * once without a temperature; no other 400 is retried.
 */
function isTemperatureControlledRefusal(status: number, body: string): boolean {
  return status === 400 && /reasoning_effort/iu.test(body) && /temperature/iu.test(body)
}

/** Map an upstream HTTP failure to the error taxonomy. */
function classifyHttpFailure(status: number, body: string): { code: ModelCompleteErrorCode; message: string } {
  const snippet = body.replace(/\s+/g, " ").slice(0, 200)
  const lower = body.toLowerCase()
  if (status === 401 || status === 403) {
    return { code: "credential_rejected", message: `Upstream rejected the credential (HTTP ${status}).` }
  }
  if (status === 402 || (status === 429 && /quota|usage limit|insufficient|billing|credit/.test(lower))) {
    return { code: "usage_limit", message: `Upstream usage limit reached (HTTP ${status}): ${snippet}` }
  }
  if (status === 429) return { code: "rate_limit", message: `Upstream rate limit (HTTP 429): ${snippet}` }
  if (status >= 500) return { code: "upstream_5xx", message: `Upstream error (HTTP ${status}): ${snippet}` }
  return { code: "upstream_error", message: `Upstream refused the request (HTTP ${status}): ${snippet}` }
}

/**
 * Core of `model_complete`, transport-free. Never throws.
 */
export async function completeModel(
  rawInput: unknown,
  deps: ModelCompleteDeps = {},
): Promise<ModelCompleteResult> {
  const now = deps.now ?? Date.now
  const startedAt = now()
  const fail = (
    error: ModelCompleteErrorCode,
    message: string,
    profileRef?: string,
    retryAfter?: string,
  ): ModelCompleteResult => ({
    ok: false,
    error,
    message,
    ...(profileRef ? { profileRef } : {}),
    ...(retryAfter ? { retryAfter } : {}),
    ms: now() - startedAt,
  })

  const parsed = modelCompleteInputSchema.safeParse(rawInput)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return fail("invalid_input", `Invalid input${issue ? ` (${issue.path.join(".") || "body"}: ${issue.message})` : ""}.`)
  }
  const input = parsed.data
  const messages = normalizeMessages(input)
  if (!messages) return fail("invalid_input", "Either messages or a non-empty prompt is required.")
  const timeoutMs = Math.min(input.timeoutMs ?? MODEL_COMPLETE_DEFAULT_TIMEOUT_MS, MODEL_COMPLETE_MAX_TIMEOUT_MS)

  let profileRef = input.profileRef
  let slot: string | undefined
  if (profileRef.startsWith(SLOT_REF_PREFIX)) {
    try {
      const resolved = await (deps.resolveRef
        ? deps.resolveRef(profileRef, input.model)
        : resolveProfileRef(profileRef, { model: input.model }))
      profileRef = resolved.profileRef
      slot = resolved.slot
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof AccountSlotError) {
        if (err instanceof AccountSlotExhaustedError) {
          return fail("slot_exhausted", message, input.profileRef, err.retryAfter)
        }
        if (err.code === "account_slot_profile_ineligible") return fail("model_not_allowed", message, input.profileRef)
        if (err.code === "account_slot_invalid") return fail("invalid_input", message, input.profileRef)
        if (err.code === "account_slot_profile_disabled") return fail("profile_disabled", message, input.profileRef)
      }
      return fail("profile_not_found", message, input.profileRef)
    }
  }

  const profile = await (deps.getProfile ?? getAuthProfile)(profileRef)
  if (!profile) return fail("profile_not_found", `No auth profile with id "${profileRef}" (see auth_profile_list).`, profileRef)
  if (profile.disabled) return fail("profile_disabled", `Auth profile "${profileRef}" is disabled.`, profileRef)
  if (!profileAllowsModelId(profile, input.model)) {
    return fail("model_not_allowed", `Profile "${profileRef}" does not allow model "${input.model}".`, profileRef)
  }

  if (profile.subaccount !== undefined) {
    return fail(
      "unsupported_for_oneshot",
      `Profile "${profileRef}" is pinned to a sub-account; one-shot calls do not apply the pin yet. Use a session.`,
      profileRef,
    )
  }
  const isAnthropic = profile.endpoint === "anthropic"
  const baseUrl = OPENAI_COMPATIBLE_BASE_URLS[profile.endpoint]
  if (profile.method !== "api-key" || !profile.credentialRef || (!isAnthropic && !baseUrl)) {
    return fail(
      "unsupported_for_oneshot",
      `Profile "${profileRef}" (endpoint "${profile.endpoint}", method "${profile.method}") cannot serve a one-shot call; use a session instead.`,
      profileRef,
    )
  }
  const secret = await (deps.resolveCredential ?? keychainSecret)(profile.credentialRef)
  if (!secret) return fail("credential_missing", `No stored credential for profile "${profileRef}".`, profileRef)

  const fetchImpl = deps.fetchImpl ?? fetch
  const maxTokens = numberOrUndefined(input.maxTokens) ?? MODEL_COMPLETE_DEFAULT_MAX_TOKENS
  const temperature = numberOrUndefined(input.temperature)
  let url: string
  let headers: Record<string, string>
  let body: Record<string, unknown>
  if (isAnthropic) {
    url = ANTHROPIC_MESSAGES_URL
    headers = { "content-type": "application/json", "x-api-key": secret, "anthropic-version": "2023-06-01" }
    const system = messages.filter(m => m.role === "system").map(m => m.content).join("\n\n")
    body = {
      model: input.model,
      max_tokens: maxTokens,
      messages: messages.filter(m => m.role !== "system"),
      ...(system ? { system } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    }
  } else {
    url = `${baseUrl}/chat/completions`
    headers = { "content-type": "application/json", authorization: `Bearer ${secret}` }
    body = {
      model: input.model,
      max_tokens: maxTokens,
      messages,
      ...(temperature !== undefined ? { temperature } : {}),
    }
  }

  // Only a genuine wallet/usage cap closes the account: a plain 429 or a
  // per-address cap stays a transient answer, as in session turns.
  const recordFailure = async (code: ModelCompleteErrorCode, message: string): Promise<void> => {
    if (code !== "usage_limit" || isPerAddressCapMessage(message)) return
    try {
      await (deps.accountHealth ?? createAccountHealthStore()).mark(profileRef, { reason: message.slice(0, 200) })
    } catch {
      // Health bookkeeping must never turn a typed result into a throw.
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const post = async (payload: Record<string, unknown>): Promise<{ res: Response; raw: string }> => {
    const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload), signal: controller.signal })
    return { res, raw: await res.text() }
  }
  try {
    let { res, raw } = await post(body)
    if (!res.ok && temperature !== undefined && isTemperatureControlledRefusal(res.status, raw)) {
      const withoutTemperature: Record<string, unknown> = { ...body }
      delete withoutTemperature.temperature
      ;({ res, raw } = await post(withoutTemperature))
    }
    if (!res.ok) {
      const { code, message } = classifyHttpFailure(res.status, raw)
      await recordFailure(code, message)
      return fail(code, message, profileRef)
    }
    let json: Record<string, unknown>
    try {
      json = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return fail("upstream_error", "Upstream returned a body that is not JSON.", profileRef)
    }
    let text: string | undefined
    let inputTokens: number | undefined
    let outputTokens: number | undefined
    if (isAnthropic) {
      const blocks = Array.isArray(json.content) ? (json.content as Array<{ type?: string; text?: string }>) : []
      text = blocks.filter(b => b.type === "text" && typeof b.text === "string").map(b => b.text).join("")
      const usage = (json.usage ?? {}) as Record<string, unknown>
      inputTokens = numberOrUndefined(usage.input_tokens)
      outputTokens = numberOrUndefined(usage.output_tokens)
    } else {
      const choices = Array.isArray(json.choices) ? (json.choices as Array<{ message?: { content?: unknown } }>) : []
      const content = choices[0]?.message?.content
      text = messageContentText(content)
      const usage = (json.usage ?? {}) as Record<string, unknown>
      inputTokens = numberOrUndefined(usage.prompt_tokens)
      outputTokens = numberOrUndefined(usage.completion_tokens)
    }
    if (text === undefined) return fail("upstream_error", "Upstream answered without any text.", profileRef)
    try {
      await (deps.accountHealth ?? createAccountHealthStore()).clear(profileRef)
    } catch {
      // Best effort: a successful answer must not fail on bookkeeping.
    }
    return {
      ok: true,
      text,
      model: typeof json.model === "string" ? json.model : input.model,
      profileRef,
      ...(slot ? { slot } : {}),
      usage: {
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
      },
      ms: now() - startedAt,
    }
  } catch (err) {
    if (controller.signal.aborted) return fail("timeout", `No answer within ${timeoutMs} ms.`, profileRef)
    return fail("upstream_error", `Could not reach the upstream (${err instanceof Error ? err.message : String(err)}).`, profileRef)
  } finally {
    clearTimeout(timer)
  }
}
