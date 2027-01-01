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
 * The opaque `requestState` never leaves this process: it is kept only in an
 * in-memory continuation and is never stored in an approval record, preview,
 * log, or error. The approval carries only a random continuation id.
 *
 * Spec (MCP draft, MRTR + elicitation):
 * - https://modelcontextprotocol.io/specification/draft/basic/patterns/mrtr
 * - https://modelcontextprotocol.io/specification/draft/client/elicitation
 * Google Workspace MCP form-elicitation shape (read for the exact field/values):
 * - https://developers.google.com/workspace/guides/mcp-elicitation
 */

import { randomUUID } from "node:crypto"
import { requestHumanApproval } from "../approvals/human-approval.js"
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
  /** Field name carrying the choice (Google: `approval_choice`). */
  choiceField: string
  /** The one-time allow value (e.g. ALLOW_ONCE) when present. */
  allowValue: string
  /** The one-time deny value (e.g. DENY_ONCE). */
  denyValue: string
  /** The input request as received (kept in memory only, never persisted). */
  request: Record<string, unknown>
}

type InputRequiredHandlerOutcome =
  | { ok: true; continuationId: string; inputResponses: Record<string, unknown> }
  | { ok: false; reason: string }

export interface InputRequiredContext {
  alias: string
  toolName: string
  args: unknown
  /** Who the call is made for (same shape the guard uses). */
  requester: ApprovalRequester
  /** Identity of the import/server for the recheck before replay (point 2). */
  importId?: string
  expectedServer?: string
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

// One-time Google Workspace MCP values (exact, from the documented spec table).
const ALLOW_ONCE = "ALLOW_ONCE"
const DENY_ONCE = "DENY_ONCE"
const PERSISTENT_CHOICES = new Set([
  "ALLOW_TOOL_ALWAYS",
  "ALLOW_RESOURCE_ALWAYS",
  "ALLOW_AUDIENCE_ALWAYS",
  "ALLOW_OWNER_ALWAYS",
])

export interface InputRequiredContinuation {
  id: string
  requestState: string
  key: string
  choiceField: string
  allowValue: string
  denyValue: string
  alias: string
  toolName: string
  args: unknown
  requester: ApprovalRequester
  importId?: string
  expectedServer?: string
  createdAt: number
  expiresAt: number
  reserved: boolean
  used: boolean
  /** Set when the replay was sent; a transport failure after this means unknown result. */
  sent: boolean
}

/** In-memory only. Never persisted, never copied into approvals/logs/errors. */
export class InputRequiredContinuations {
  private readonly map = new Map<string, InputRequiredContinuation>()

  create(input: Omit<InputRequiredContinuation, "id" | "createdAt" | "reserved" | "used" | "sent">): InputRequiredContinuation {
    const entry: InputRequiredContinuation = {
      ...input,
      id: randomUUID(),
      createdAt: Date.now(),
      reserved: false,
      used: false,
      sent: false,
    }
    this.map.set(entry.id, entry)
    return entry
  }

  get(id: string): InputRequiredContinuation | undefined {
    return this.map.get(id)
  }

  /** Atomically reserve a continuation for one replay. */
  reserve(id: string, now = Date.now()): InputRequiredContinuation | undefined {
    const entry = this.map.get(id)
    if (!entry) return undefined
    if (entry.used || entry.reserved) return undefined
    if (entry.expiresAt <= now) {
      this.map.delete(id)
      return undefined
    }
    entry.reserved = true
    return entry
  }

  markSent(id: string): void {
    const entry = this.map.get(id)
    if (!entry) return
    entry.sent = true
    entry.used = true
    entry.reserved = false
  }

  /** Release a reservation without consuming it (only before send). */
  release(id: string): void {
    const entry = this.map.get(id)
    if (!entry || entry.sent) return
    entry.reserved = false
  }

  clear(id: string): void {
    this.map.delete(id)
  }

  clearIfExpired(id: string, now = Date.now()): boolean {
    const entry = this.map.get(id)
    if (!entry) return false
    if (entry.expiresAt <= now || entry.used) {
      this.map.delete(id)
      return true
    }
    return false
  }
}

export const inputRequiredContinuations = new InputRequiredContinuations()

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
    return { ok: false, error: "unsupported input_required request method" }
  }

  const params = rawRequest.params
  if (!isRecord(params)) {
    return { ok: false, error: "input_required elicitation request is missing params" }
  }

  const mode = params.mode === undefined ? "form" : params.mode
  if (mode !== "form") {
    return { ok: false, error: "unsupported elicitation mode" }
  }

  const message = asTrimmedString(params.message)
  if (!message) {
    return { ok: false, error: "input_required elicitation request is missing message" }
  }

  const schema = params.requestedSchema
  if (!isRecord(schema) || schema.type !== "object" || !isRecord(schema.properties)) {
    return { ok: false, error: "input_required elicitation requestedSchema is malformed" }
  }

  const properties = Object.entries(schema.properties)
  const required = Array.isArray(schema.required) ? schema.required.filter((v): v is string => typeof v === "string") : []

  // Only a single required choice field is representable (Google approval_choice style).
  // Any optional field could change scope; reject (point 5 / rule 7).
  if (properties.length !== 1 || required.length !== 1) {
    return { ok: false, error: "input_required form is not a supported single-choice confirmation" }
  }
  const [fieldName, rawProp] = properties[0]!
  if (required[0] !== fieldName || !isRecord(rawProp)) {
    return { ok: false, error: "input_required form is not a supported single-choice confirmation" }
  }
  if (rawProp.type !== "string" || !Array.isArray(rawProp.enum) || !rawProp.enum.every((v) => typeof v === "string")) {
    return { ok: false, error: "input_required form choice field is malformed" }
  }
  const choices = rawProp.enum as string[]
  // Do not offer/send persistent choices. Require recognized one-time choices.
  const hasAllowOnce = choices.includes(ALLOW_ONCE)
  const hasDenyOnce = choices.includes(DENY_ONCE)
  if (!hasAllowOnce || !hasDenyOnce) {
    return { ok: false, error: "input_required form does not expose the supported one-time choices" }
  }
  // Reject if there are unknown choices that would change meaning? The form may include
  // persistent choices alongside one-time ones (Google does). We only expose once/deny.
  // But any extra choice is a scope we must not hide; persistent choices are present in
  // Google's form. The decision says "Never propose or send persistent choices" and
  // "Reject schemas we can't represent, including an optional field that changes scope".
  // A persistent choice is an option value, not an optional field. We can represent the
  // form by offering only the one-time allow and deny, and we never send persistent ones.
  // However to be safe and explicit, refuse if there are unknown (non-recognized) values.
  const known = new Set([ALLOW_ONCE, DENY_ONCE, ...PERSISTENT_CHOICES])
  if (choices.some((c) => !known.has(c))) {
    return { ok: false, error: "input_required form contains unsupported choices" }
  }

  // The field name is carried; we do not hardcode "approval_choice".
  return {
    ok: true,
    value: {
      requestState,
      key,
      message,
      choiceField: fieldName,
      allowValue: ALLOW_ONCE,
      denyValue: DENY_ONCE,
      request: rawRequest,
    },
  }
}

/** Build the `inputResponses` map for a human decision on a parsed request. */
export function buildInputResponses(
  parsed: Pick<ParsedInputRequired, "key" | "choiceField" | "allowValue" | "denyValue">,
  decision: "allow_once" | "deny",
): Record<string, unknown> {
  const value = decision === "allow_once" ? parsed.allowValue : parsed.denyValue
  // Google expects action "accept" with content carrying the exact choice value.
  return { [parsed.key]: { action: "accept", content: { [parsed.choiceField]: value } } }
}

export interface InputRequiredEngine {
  request: ApprovalsEngine["request"]
  wait: ApprovalsEngine["wait"]
  consume: ApprovalsEngine["consume"]
  cancel: ApprovalsEngine["cancel"]
  get: ApprovalsEngine["get"]
}

const DEFAULT_TTL_MS = 10 * 60 * 1000

export async function askHumanForInputRequired(
  engine: InputRequiredEngine,
  ctx: InputRequiredContext,
  parsed: ParsedInputRequired,
  opts?: { ttlMs?: number; signal?: AbortSignal; continuations?: InputRequiredContinuations; expectedServer?: string },
): Promise<InputRequiredHandlerOutcome> {
  const ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS
  const continuations = opts?.continuations ?? inputRequiredContinuations
  const expiresAt = Date.now() + ttlMs
  const continuation = continuations.create({
    requestState: parsed.requestState,
    key: parsed.key,
    choiceField: parsed.choiceField,
    allowValue: parsed.allowValue,
    denyValue: parsed.denyValue,
    alias: ctx.alias,
    toolName: ctx.toolName,
    args: ctx.args,
    requester: ctx.requester,
    ...(ctx.importId ? { importId: ctx.importId } : {}),
    ...(opts?.expectedServer ? { expectedServer: opts.expectedServer } : {}),
    expiresAt,
  })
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
        // No requestState, no raw args. Daemon-produced act + verbatim service text.
        preview: {
          alias: ctx.alias,
          toolName: ctx.toolName,
          source: "imported-mcp-service",
          serviceMessage: parsed.message,
          note: "The message below comes from the imported MCP service (verbatim). The action section is produced by the daemon.",
        },
        payload: {
          continuationId: continuation.id,
          alias: ctx.alias,
          toolName: ctx.toolName,
          requestKey: parsed.key,
        },
        // Human-only decision (point 8): no delegation, no agent, no memorized rule.
        approver: "human",
        expiresAt: new Date(expiresAt).toISOString(),
      },
      ctx.requester,
      { deadline: expiresAt + 1_000, signal: opts?.signal },
    )

    if (outcome.outcome !== "decided" || outcome.status !== "approved") {
      continuations.clear(continuation.id)
      return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} was not approved; nothing was sent.` }
    }

    // Bind consumption to the continuation id only (no requestState in payload).
    try {
      engine.consume(outcome.id, ctx.requester, {
        continuationId: continuation.id,
        alias: ctx.alias,
        toolName: ctx.toolName,
        requestKey: parsed.key,
      })
    } catch (err) {
      continuations.clear(continuation.id)
      const detail = err instanceof Error ? err.message : String(err)
      return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} could not be consumed (${detail}); nothing was sent.` }
    }

    return { ok: true, continuationId: continuation.id, inputResponses: buildInputResponses(parsed, "allow_once") }
  } catch (err) {
    continuations.clear(continuation.id)
    const detail = err instanceof Error ? err.message : String(err)
    return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} could not be completed (${detail}); nothing was sent.` }
  }
}

export async function handleInputRequired(
  engine: InputRequiredEngine | undefined,
  ctx: InputRequiredContext,
  result: unknown,
  opts?: { ttlMs?: number; signal?: AbortSignal; continuations?: InputRequiredContinuations; expectedServer?: string },
): Promise<
  | { handled: false }
  | { handled: true; ok: true; continuationId: string; inputResponses: Record<string, unknown> }
  | { handled: true; ok: false; reason: string }
> {
  const parsed = parseInputRequired(result)
  if (parsed === null) return { handled: false }
  if (!parsed.ok) {
    return { handled: true, ok: false, reason: "input_required result refused: unsupported or malformed request" }
  }
  if (!engine) {
    return { handled: true, ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} cannot be answered; nothing was sent.` }
  }
  const answer = await askHumanForInputRequired(engine, ctx, parsed.value, opts)
  if (!answer.ok) return { handled: true, ok: false, reason: answer.reason }
  return {
    handled: true,
    ok: true,
    continuationId: answer.continuationId,
    inputResponses: answer.inputResponses,
  }
}
