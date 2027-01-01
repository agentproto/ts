/**
 * Relay of an MCP `input_required` tool result (MRTR) to a human.
 *
 * When an imported MCP server answers a tool call with `resultType:
 * "input_required"`, the daemon cannot answer on its own: the question comes
 * from the server and the choice belongs to the human. This module recognizes
 * that result shape, asks the human through the existing approvals engine, and
 * builds the replay (`inputResponses` + the unchanged `requestState`) for the
 * single retry the proxy sends.
 *
 * Spec (MCP draft, MRTR + elicitation):
 * - https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr
 * - https://modelcontextprotocol.io/specification/draft/client/elicitation
 *
 * The daemon acts as the MCP *client* here (it calls the imported server). The
 * server's `input_required` result carries `inputRequests` and an opaque
 * `requestState`; the client retries the original request with the same
 * arguments plus `requestState` and `inputResponses`.
 */

import { requestHumanApproval } from "../approvals/human-approval.js"
import { maskedPreview } from "../approvals/masked-preview.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import type { ApprovalRequester } from "../approvals/types.js"
import { importedTarget } from "../permissions/target-id.js"
import { META_CLIENT_CAPABILITIES } from "../mcp-modern/constants.js"

/** Per-request client capabilities announced on every call to an imported server (spec: elicitation). */
export const IMPORTED_CALL_CLIENT_CAPABILITIES = { elicitation: { form: {} } } as const

/** `_meta` attached to every tool call so the server knows we support form elicitation. */
export function importedCallMeta(): Record<string, unknown> {
  return { [META_CLIENT_CAPABILITIES]: IMPORTED_CALL_CLIENT_CAPABILITIES }
}

export interface ParsedInputRequired {
  requestState: string
  /** The single request key. */
  key: string
  /** Exact message from the server, shown verbatim. */
  message: string
  /** The input request as received, kept for building the response. */
  request: Record<string, unknown>
}

type InputRequiredHandlerOutcome =
  | { ok: true; inputResponses: Record<string, unknown> }
  | { ok: false; reason: string }

export interface InputRequiredContext {
  alias: string
  toolName: string
  args: unknown
  /** Who the call is made for (same shape the guard uses). */
  requester: ApprovalRequester
}

export type InputRequiredHandler = (
  ctx: InputRequiredContext,
  parsed: ParsedInputRequired,
) => Promise<InputRequiredHandlerOutcome>

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)

function asTrimmedString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined
}

/**
 * Recognize and validate an `input_required` tool result. Returns `null` when
 * the result is not an input_required request. Returns `{error}` when it IS an
 * input_required request but its shape is unknown, missing a required field, or
 * asks for something we cannot display safely (rule 7): the caller must refuse
 * and must not execute anything.
 */
export function parseInputRequired(result: unknown):
  | { ok: true; value: ParsedInputRequired }
  | { ok: false; error: string }
  | null {
  if (!isRecord(result) || result.resultType !== "input_required") return null

  const requestState = asTrimmedString(result.requestState)
  if (!requestState) {
    return { ok: false, error: "input_required result is missing requestState" }
  }

  const inputRequests = result.inputRequests
  if (!isRecord(inputRequests)) {
    return { ok: false, error: "input_required result is missing inputRequests" }
  }

  const entries = Object.entries(inputRequests)
  if (entries.length === 0) {
    return { ok: false, error: "input_required result has no inputRequests" }
  }
  if (entries.length > 1) {
    return { ok: false, error: "input_required result contains multiple input requests; refusing to guess" }
  }

  const [key, rawRequest] = entries[0]!
  if (!asTrimmedString(key) || !isRecord(rawRequest)) {
    return { ok: false, error: "input_required request entry is malformed" }
  }

  const method = asTrimmedString(rawRequest.method)
  if (method !== "elicitation/create") {
    return { ok: false, error: `unsupported input_required request method "${method ?? ""}"` }
  }

  const params = rawRequest.params
  if (!isRecord(params)) {
    return { ok: false, error: "input_required elicitation request is missing params" }
  }

  const mode = params.mode === undefined ? "form" : params.mode
  if (mode !== "form") {
    return { ok: false, error: `unsupported elicitation mode "${String(mode)}"` }
  }

  const message = asTrimmedString(params.message)
  if (!message) {
    return { ok: false, error: "input_required elicitation request is missing message" }
  }

  // We can only answer a simple confirmation (Allow once / Deny). A form that
  // requires fields needs content we must not invent (rule 5) -> refuse (rule 7).
  const schema = params.requestedSchema
  if (schema !== undefined) {
    if (!isRecord(schema)) {
      return { ok: false, error: "input_required elicitation requestedSchema is malformed" }
    }
    const required = schema.required
    if (Array.isArray(required) && required.length > 0) {
      return { ok: false, error: "input_required elicitation requires form fields that cannot be answered here" }
    }
  }

  return { ok: true, value: { requestState, key, message, request: rawRequest } }
}

/** Build the `inputResponses` map for a human decision on a parsed request. */
export function buildInputResponses(
  parsed: ParsedInputRequired,
  decision: "allow_once" | "deny",
): Record<string, unknown> {
  // Decline on deny. Accept on allow; no content is sent (only requests with no
  // required fields reach this point).
  const result = decision === "allow_once" ? { action: "accept" } : { action: "decline" }
  return { [parsed.key]: result }
}

export interface InputRequiredEngine {
  request: ApprovalsEngine["request"]
  wait: ApprovalsEngine["wait"]
  consume: ApprovalsEngine["consume"]
}

const DEFAULT_TTL_MS = 10 * 60 * 1000

/**
 * Ask the human to answer an upstream `input_required` confirmation through the
 * existing approvals engine. The card carries the server's exact message,
 * labelled as coming from the service. Only "Allow once" and "Deny" are offered.
 */
export async function askHumanForInputRequired(
  engine: InputRequiredEngine,
  ctx: InputRequiredContext,
  parsed: ParsedInputRequired,
  opts?: { ttlMs?: number; signal?: AbortSignal },
): Promise<InputRequiredHandlerOutcome> {
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS
  const deadline = Date.now() + ttlMs + 1_000
  const target = importedTarget(ctx.alias, ctx.toolName)
  try {
    const outcome = await requestHumanApproval(
      engine,
      {
        kind: "mcp-input-required",
        target,
        facts: {
          attested: true,
          source: { type: "imported", id: ctx.alias, verified: true },
          control: "service",
          reason: "service-request",
        },
        title: `Confirmation requested by ${ctx.alias}`,
        // The service's message is shown verbatim and attributed to the service.
        preview: {
          alias: ctx.alias,
          toolName: ctx.toolName,
          source: "imported-mcp-service",
          serviceMessage: parsed.message,
          args: maskedPreview(ctx.args),
          note: "Message below comes from the imported MCP service (verbatim).",
        },
        payload: {
          alias: ctx.alias,
          toolName: ctx.toolName,
          args: ctx.args,
          requestState: parsed.requestState,
          requestKey: parsed.key,
          serviceMessage: parsed.message,
        },
        expiresAt: new Date(Date.now() + ttlMs).toISOString(),
      },
      ctx.requester,
      { deadline, signal: opts?.signal },
    )

    if (outcome.outcome === "expired" || outcome.outcome === "disappeared" || outcome.outcome === "cancelled") {
      return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} was not answered; nothing was sent.` }
    }
    if (outcome.status !== "approved") {
      return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} was denied; nothing was sent.` }
    }

    // Consume against the exact payload so the answer cannot be replayed for a
    // different question (requestState/message/args bound).
    engine.consume(outcome.id, ctx.requester, {
      alias: ctx.alias,
      toolName: ctx.toolName,
      args: ctx.args,
      requestState: parsed.requestState,
      requestKey: parsed.key,
      serviceMessage: parsed.message,
    })

    return { ok: true, inputResponses: buildInputResponses(parsed, "allow_once") }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} could not be completed (${detail}); nothing was sent.` }
  }
}

/**
 * Handle an input_required result end-to-end: validate the shape, ask the human,
 * return the inputResponses to replay. Never throws; returns a refusal reason on
 * any problem.
 */
export async function handleInputRequired(
  engine: InputRequiredEngine | undefined,
  ctx: InputRequiredContext,
  result: unknown,
  opts?: { ttlMs?: number; signal?: AbortSignal },
): Promise<
  | { handled: false }
  | { handled: true; ok: true; requestState: string; inputResponses: Record<string, unknown> }
  | { handled: true; ok: false; reason: string }
> {
  const parsed = parseInputRequired(result)
  if (parsed === null) return { handled: false }
  if (!parsed.ok) {
    return { handled: true, ok: false, reason: `input_required result refused: ${parsed.error}` }
  }
  if (!engine) {
    return { handled: true, ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} cannot be answered (no approvals engine); nothing was sent.` }
  }
  const answer = await askHumanForInputRequired(engine, ctx, parsed.value, opts)
  if (!answer.ok) return { handled: true, ok: false, reason: answer.reason }
  return { handled: true, ok: true, requestState: parsed.value.requestState, inputResponses: answer.inputResponses }
}
