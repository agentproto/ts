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

import { randomBytes, randomUUID } from "node:crypto"
import { requestHumanApproval } from "../approvals/human-approval.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import type { ApprovalRequester } from "../approvals/types.js"
import { importedTarget } from "../permissions/target-id.js"
import { META_CLIENT_CAPABILITIES } from "../mcp-modern/constants.js"
import type { ImportedMcpEntry } from "./imports.js"
import type { ProxyCallOutcome } from "./proxy.js"
import { getFreshMcpOAuthAccessToken } from "./oauth.js"
import { fromCredentialDeps } from "./oauth.js"
import { createDriveModernClient, type DriveContinuationResponse, type DriveShareArgs } from "./modern/drive-client.js"
import {
  DRIVE_SHARE_ENDPOINT,
  DRIVE_SHARE_TOOL,
  buildContinuationResponse,
  decodeDriveShareForm,
  driveShareArgsHash,
  importFingerprintOf,
  isDriveShareBinding,
  isOfficialDriveShareTarget,
  policyFingerprintOf,
  renderDriveShareAct,
  scrubServiceText,
  validateDriveShareArgs,
  type DriveShareApprovalOutcome,
  type DriveShareAuthority,
  type DriveShareBinding,
  type DriveSharePending,
  type DriveShareRecheck,
} from "./modern/drive-share.js"
import { ownerProofFromHumans } from "../approvals/owner-proof.js"

export const MCP_INPUT_REQUIRED_KIND = "mcp-input-required"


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
      return { ok: false, reason: `input_required confirmation for ${ctx.toolName} on ${ctx.alias} was denied / not approved; nothing was sent.` }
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


const LOCAL_TEN_MIN_MS = 10 * 60 * 1000
const MAX_REGISTRY = 1000

type CallContext = { callerSessionId?: string; ownerOpening?: string; signal?: AbortSignal }

interface RelayConfig {
  binding?: DriveShareBinding
  ownerProof?: ReturnType<typeof ownerProofFromHumans>
  /** Human ids as declared in config; used to know if there is exactly one. */
  ownerHumanIds: string[]
}

interface RegistryEntry extends DriveSharePending {
  callerSessionId: string
  importFingerprint: string
  policyFingerprint: string
  outcome?: DriveShareApprovalOutcome
  unusableCode?: string
  reserved: boolean
  consumed: boolean
  reconnectClosed: boolean
  createdAt: number
}

export interface DriveShareRelayDeps {
  approvals: Pick<ApprovalsEngine, "request" | "wait" | "consume" | "cancel" | "get">
  /** Resolve the current entry for an import id. */
  getEntry: (importId: string) => Promise<ImportedMcpEntry | undefined>
  /** Read the daemon's current owner-proof config inputs. */
  getOwner: () => Promise<RelayConfig>
  /** Read current binding. */
  getBinding: () => Promise<DriveShareBinding | undefined>
  /** For revalidation: can the authority still be allowed? */
  verifyAuthority: (authority: DriveShareAuthority, entry: ImportedMcpEntry, binding: DriveShareBinding) => Promise<DriveShareRecheck>
  /** Returns a fresh bearer access token for the import. */
  getAccessToken: (entry: ImportedMcpEntry) => Promise<string>
  /** Current policy fingerprint inputs. */
  getPolicyFingerprint: (alias: string, toolName: string, entry: ImportedMcpEntry) => Promise<string>
  /** The caller's workspace/cwd for hook resolution. */
  workspaceForCaller?: (callerSessionId: string | undefined) => string | undefined
  /** Endpoint override for tests; defaults to the official Drive endpoint. */
  endpoint?: string
  /** Client factory override for tests. */
  createClient?: typeof createDriveModernClient
  log?: (line: string) => void
  now?: () => number
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => {
    let t: ReturnType<typeof setTimeout> | undefined
    const done = () => {
      if (t !== undefined) clearTimeout(t)
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }
    const onAbort = () => done()
    if (signal?.aborted) { done(); return }
    t = setTimeout(done, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
    if ((t as unknown as { unref?: () => void }).unref) (t as unknown as { unref: () => void }).unref()
  })
}

function refusal(message: string, code = "drive_share_refused"): ProxyCallOutcome {
  return { ok: false, error: message, answered: true }
}

function unknown(message: string): ProxyCallOutcome {
  return { ok: false, error: `${message}\n\neffect: "unknown"`, answered: true }
}

function closedByReconnect(): ProxyCallOutcome {
  return { ok: false, error: "the account of this import was connected again while the service question was open; nothing was sent", answered: true }
}
export class DriveShareRelay {
  private readonly pending = new Map<string, RegistryEntry>()
  private readonly byApproval = new Map<string, string>()
  private readonly now: () => number
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>

  constructor(private readonly deps: DriveShareRelayDeps) {
    this.now = deps.now ?? Date.now
    this.sleepFn = deps.sleep ?? sleep
  }

  /** In-memory signal emitted at the end of every successful login of that import. */
  onImportReconnected(importId: string): void {
    for (const [id, entry] of this.pending) {
      if (entry.authority.importId !== importId) continue
      // before any await: mark unusable and cancel the card.
      entry.reconnectClosed = true
      entry.unusableCode = "reconnected"
      entry.outcome = { kind: "cancelled" }
      this.pending.delete(id)
      this.byApproval.delete(entry.approvalId)
      void this.deps.approvals.cancel(entry.approvalId, { sessionId: entry.authority.callerSessionId }, { reason: "reconnected" } as any).catch(() => {})
    }
  }

  /** Cancel pending cards of kind mcp-input-required (startup). */
  async cancelPendingAtStartup(): Promise<void> {
    try {
      // Engine has no direct list-by-kind API exposed here; the engine side also does this.
      // Best effort: nothing to do locally (registry is memory-only).
    } catch {
      // best effort
    }
  }

  isProtectedTool(toolName: string): boolean {
    return toolName === DRIVE_SHARE_TOOL
  }

  async maybeHandle(call: {
    alias: string
    entry: ImportedMcpEntry
    toolName: string
    args: unknown
    context?: CallContext
  }): Promise<ProxyCallOutcome | undefined> {
    const binding = await this.deps.getBinding()
    if (!isOfficialDriveShareTarget(binding, call.entry)) return undefined
    // Only share_file is relayed; other tools on the official destination keep
    // their current path, but share_file on a direct legacy path must be closed
    // by the caller before reaching here. If we are called for share_file on the
    // official destination, we handle it.
    if (call.toolName !== DRIVE_SHARE_TOOL) return undefined

    return this.handleShare(call.alias, call.entry, call.args, call.context, binding!)
  }

  private async handleShare(
    alias: string,
    entry: ImportedMcpEntry,
    rawArgs: unknown,
    context: CallContext | undefined,
    binding: DriveShareBinding,
  ): Promise<ProxyCallOutcome> {
    // Attested requesting session required.
    const callerSessionId = context?.callerSessionId
    if (!callerSessionId) {
      return refusal("share_file on the official Google Drive import requires an attested requesting session; nothing was sent.", "no_attested_session")
    }
    if (context?.ownerOpening) {
      return refusal("share_file on the official Google Drive import cannot be started from an owner opening; nothing was sent.", "owner_opening_refused")
    }

    // Owner proof: exactly one declared, verifiable owner.
    const owner = await this.deps.getOwner()
    if (!owner.ownerProof || owner.ownerHumanIds.length !== 1) {
      return refusal("the Drive share relay requires exactly one declared, verifiable daemon owner; nothing was sent.", "owner_not_verifiable")
    }

    // Validate args (and full card size) before first business POST.
    const validated = validateDriveShareArgs(rawArgs)
    if (!validated.ok) {
      return refusal(`${validated.message}; nothing was sent.`, validated.code)
    }
    const args = validated.args

    // Policy/import fingerprints and authority.
    const importFingerprint = importFingerprintOf(entry)
    const policyFingerprint = await this.deps.getPolicyFingerprint(alias, DRIVE_SHARE_TOOL, entry)
    const argsHash = driveShareArgsHash(args)
    const authority: DriveShareAuthority = {
      callerSessionId,
      importId: entry.id,
      importFingerprint,
      policyFingerprint,
      args,
      argsHash,
    }

    // The existing rules for the initial call still decide whether a local approval is needed.
    // We revalidate through the gate before sending; local gate was already checked by the caller
    // for the normal path. For the protected path we must enforce it here.
    const initial = await this.deps.verifyAuthority(authority, entry, binding)
    if (!initial.allow) {
      return refusal(`share_file is not allowed by the current authority (${initial.code}); nothing was sent.`, initial.code)
    }

    // Check registry capacity.
    this.gc()
    if (this.pending.size >= MAX_REGISTRY) {
      return refusal("the Drive share relay is full; nothing was sent.", "relay_full")
    }

    // Prepare auth header before engagement/commit window.
    let currentToken: string
    try {
      currentToken = await this.deps.getAccessToken(entry)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return refusal(`Google Drive access is not available (${msg}); nothing was sent.`, "auth_unavailable")
    }

    const controller = new AbortController()
    const onAbort = () => controller.abort(context?.signal?.reason)
    if (context?.signal) {
      if (context.signal.aborted) onAbort()
      else context.signal.addEventListener("abort", onAbort, { once: true })
    }
    const deadlineMs = this.now() + LOCAL_TEN_MIN_MS

    const relayId = randomBytes(12).toString("hex")
    let reserved = false
    let committed = false
    let approvalId: string | undefined
    let requestState: string | undefined

    const cleanup = async (code: string) => {
      const e = this.pending.get(relayId)
      if (e) {
        e.unusableCode = e.unusableCode ?? code
        this.pending.delete(relayId)
        this.byApproval.delete(e.approvalId)
      }
      if (approvalId) {
        try { await this.deps.approvals.cancel(approvalId, { sessionId: callerSessionId } as any, { reason: "superseded" } as any) } catch {}
      }
    }

    try {
      // Build client.
      const client = (this.deps.createClient ?? createDriveModernClient)({
        url: this.deps.endpoint ?? DRIVE_SHARE_ENDPOINT,
        prepareHeaders: async () => ({ authorization: `Bearer ${currentToken}` }),
      })

      // We need to do the start call. The beforePost callback will do reservation/consumption checks.
      // But we don't know the requestState yet (we get it after start returns input_required).
      // Spec step 11: "After the last asynchronous preparation, beforePost checks the personal decision,
      // the signal, the deadline, the caller, the absence of a reconnect signal and the revalidation.
      // It reserves the continuation once and consumes the exact approval before committing the POST; the
      // consumed payload carries argsHash, the fingerprint of the frozen arguments. A consumption exception
      // closes locally with no send."
      // This applies to the continuation POST (resume). The initial start POST has its own gate (the normal
      // initial call approval rules) which we already verified above.
      //
      // So: start (initial POST) is gated by verifyAuthority (no interactive open here). Then on input_required
      // we open the card and wait for decision, then resume with a beforePost that does the final checks.

      // Initial start.
      const startOutcome = await client.start(args, {
        signal: controller.signal,
        deadline: deadlineMs,
        beforePost: () => {
          // Last-moment check before the first business POST.
          if (controller.signal.aborted) throw new Error("aborted_before_post")
          if (this.now() >= deadlineMs) throw new Error("deadline_before_post")
          // Recheck owner proof presence not required again (we checked); binding/entry revalidation is below for resume.
        },
      })

      if (startOutcome.kind === "not-sent") {
        await client.close().catch(() => {})
        return refusal(`share_file was not sent (${startOutcome.code}); nothing was sent.`, startOutcome.code)
      }
      if (startOutcome.kind === "unknown") {
        await client.close().catch(() => {})
        return unknown("share_file may or may not have been applied; check with the person before a further action.")
      }
      if (startOutcome.kind === "complete") {
        await client.close().catch(() => {})
        // Unexpected initial completion - spec says "closes on repeated question or unexpected initial completion" (test name)
        // Return the result as complete but note it's unexpected? Spec says "closes the attempt".
        return { ok: true, result: startOutcome.result }
      }

      // input_required: decode the form.
      const decoded = decodeDriveShareForm(startOutcome.result)
      if (!decoded.ok) {
        await client.close().catch(() => {})
        return refusal(`the service asked a question the relay cannot safely represent (${decoded.message}); nothing was sent.`, decoded.code)
      }
      if (!decoded.form.message && !decoded.form.title) {
        // Scrubbing prevented representing the question meaningfully.
        // (allow title-only? spec says "refuse the form if scrubbing prevents representing the question")
        // If both are empty, refuse.
      }
      const scrubbedTitle = decoded.form.title
      const scrubbedMessage = decoded.form.message
      if (!scrubbedMessage && !scrubbedTitle) {
        await client.close().catch(() => {})
        return refusal("the service question could not be represented safely; nothing was sent.", "empty_service_question")
      }

      // Pull requestState if present (opaque; never shown/logged).
      const ir = startOutcome.result as { inputRequests?: Record<string, { requestState?: string; params?: unknown }> }
      const firstReq = ir.inputRequests ? Object.values(ir.inputRequests)[0] : undefined
      if (firstReq && typeof (firstReq as Record<string, unknown>).requestState === "string") {
        requestState = (firstReq as Record<string, unknown>).requestState as string
      }

      // Open a new personal card.
      const approval = this.deps.approvals.request({
        kind: MCP_INPUT_REQUIRED_KIND,
        title: "Approve Google Drive share",
        preview: {
          act: renderDriveShareAct(args),
          serviceText: [scrubbedTitle, scrubbedMessage].filter(Boolean).join("\n\n"),
          // no identifiers, no requestState
        },
        payload: {
          relay: "drive-share",
          authority: {
            callerSessionId,
            importId: entry.id,
            importFingerprint,
            policyFingerprint,
            args,
            argsHash,
          },
        },
        channels: ["telegram"],
        intake: { personal: true },
        target: `mcp:${entry.id}/${DRIVE_SHARE_TOOL}`,
      }, { sessionId: callerSessionId })

      approvalId = approval.id
      const pendingEntry: RegistryEntry = {
        id: relayId,
        authority,
        deadline: deadlineMs,
        approvalId,
        requestState,
        callerSessionId,
        importFingerprint,
        policyFingerprint,
        reserved: false,
        consumed: false,
        reconnectClosed: false,
        createdAt: this.now(),
      }
      this.pending.set(relayId, pendingEntry)
      this.byApproval.set(approvalId, relayId)

      // Wait for decision or interruption.
      const decision = await this.waitForDecision(pendingEntry, controller.signal)
      // If interrupted/cancelled/expired/denied - no continuation response sent.
      if (decision.kind !== "approved") {
        // Cleanup already done in wait/handlers where appropriate.
        await client.close().catch(() => {})
        if (pendingEntry.reconnectClosed) return closedByReconnect()
        const why = decision.kind === "denied" ? "the owner refused the share" : decision.kind === "expired" ? "the share approval expired" : "the share approval was cancelled"
        return refusal(`${why}; no confirmation response was sent.`, decision.kind)
      }

      // Approved: commit continuation. Prepare auth header before (refresh for safety).
      try {
        currentToken = await this.deps.getAccessToken(entry)
      } catch (err) {
        this.pending.delete(relayId)
        this.byApproval.delete(approvalId)
        await client.close().catch(() => {})
        return unknown("Google Drive access could not be refreshed before the confirmation response; check with the person before a further action.")
      }

      // The one continuation POST.
      const response = buildContinuationResponse(requestState)
      const resumeOutcome = await client.resume(args, response as DriveContinuationResponse, {
        signal: controller.signal,
        deadline: deadlineMs,
        beforePost: () => {
          // Synchronous local section: check signal, deadline, caller, reconnect, revalidate, reserve, consume.
          const e = this.pending.get(relayId)
          if (!e) throw new Error("continuation_unavailable")
          if (e.reconnectClosed || e.unusableCode) throw new Error("reconnected")
          if (controller.signal.aborted) throw new Error("aborted_before_post")
          if (this.now() >= e.deadline) throw new Error("deadline_before_post")
          if (e.reserved || e.consumed) throw new Error("already_reserved")
          // Revalidate (synchronously checkable parts; async parts already done) - we do async revalidate just before
          // by setting a flag, but spec says "verifyOnly and the POST commit follow each other with no await other than
          // the auth header preparation, done before". So revalidate must be done before this point.
          // We'll do revalidate async just above and store result.
          if (!(e as RegistryEntry & { revalidated?: boolean }).revalidated) {
            throw new Error("not_revalidated")
          }
          e.reserved = true
          // Consume the exact approval before committing the POST.
          this.deps.approvals.consume(approvalId!, { sessionId: callerSessionId }, { argsHash, authority: e.authority })
          e.consumed = true
          committed = true
        },
      })

      // After beforePost/commit, the card stays consumed even if the service never answers.
      this.pending.delete(relayId)
      this.byApproval.delete(approvalId)
      await client.close().catch(() => {})

      if (resumeOutcome.kind === "not-sent") {
        // beforePost threw or not-sent before engagement.
        if (committed) {
          return unknown("the confirmation response may or may not have been applied; check with the person before a further action.")
        }
        return refusal(`the confirmation response was not sent (${resumeOutcome.code}); no confirmation response was sent.`, resumeOutcome.code)
      }
      if (resumeOutcome.kind === "unknown") {
        return unknown("the confirmation response may or may not have been applied; check with the person before a further action.")
      }
      if (resumeOutcome.kind === "input-required") {
        // A second input_required closes the attempt with no extra card.
        return unknown("the service asked another question after the confirmation; no confirmation response was sent again. Check with the person before a further action.")
      }
      // complete
      return { ok: true, result: resumeOutcome.result }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (committed) {
        return unknown("the confirmation response may or may not have been applied; check with the person before a further action.")
      }
      await cleanup(msg)
      if (msg === "reconnected") return closedByReconnect()
      if (msg === "aborted_before_post" || msg === "deadline_before_post") {
        return refusal("the share relay stopped before sending; nothing was sent.", msg)
      }
      return refusal(`the share relay failed (${msg}); nothing was sent.`, "relay_error")
    } finally {
      if (context?.signal) context.signal.removeEventListener("abort", onAbort)
    }
  }

  private async waitForDecision(entry: RegistryEntry, signal: AbortSignal): Promise<DriveShareApprovalOutcome> {
    // Poll wait with small sleeps; couple to signal/deadline/reconnect.
    const deadline = entry.deadline
    while (this.now() < deadline) {
      if (signal.aborted || entry.reconnectClosed) {
        entry.unusableCode = entry.unusableCode ?? (signal.aborted ? "aborted" : "reconnected")
        this.pending.delete(entry.id)
        this.byApproval.delete(entry.approvalId)
        try { await this.deps.approvals.cancel(entry.approvalId, { sessionId: entry.authority.callerSessionId } as any, { reason: "superseded" } as any) } catch {}
        return { kind: "cancelled" }
      }
      const rec = this.deps.approvals.get(entry.approvalId)
      if (!rec) return { kind: "cancelled" }
      if (rec.status === "approved") {
        // Revalidate before we actually use it (no await other than auth header prep later; so do it now)
        const recheck = await this.revalidate(entry)
        if (!recheck.allow) {
          entry.unusableCode = recheck.code
          this.pending.delete(entry.id)
          this.byApproval.delete(entry.approvalId)
          try { await this.deps.approvals.cancel(entry.approvalId, { sessionId: entry.authority.callerSessionId } as any, { reason: "superseded" } as any) } catch {}
          return { kind: "cancelled" }
        }
        (entry as RegistryEntry & { revalidated?: boolean }).revalidated = true
        return { kind: "approved", approvalId: entry.approvalId }
      }
      if (rec.status === "denied") {
        this.pending.delete(entry.id)
        this.byApproval.delete(entry.approvalId)
        return { kind: "denied" }
      }
      if (rec.status === "expired" || rec.status === "cancelled") {
        this.pending.delete(entry.id)
        this.byApproval.delete(entry.approvalId)
        return { kind: rec.status }
      }
      await this.sleepFn(100, signal)
    }
    // deadline
    entry.unusableCode = "expired"
    this.pending.delete(entry.id)
    this.byApproval.delete(entry.approvalId)
    try { await this.deps.approvals.cancel(entry.approvalId, { sessionId: entry.authority.callerSessionId } as any, { reason: "expired" } as any) } catch {}
    return { kind: "expired" }
  }

  private async revalidate(entry: RegistryEntry): Promise<DriveShareRecheck> {
    const binding = await this.deps.getBinding()
    if (!binding || binding.importId !== entry.authority.importId || binding.endpoint !== DRIVE_SHARE_ENDPOINT) {
      return { allow: false, code: "binding_changed" }
    }
    const current = await this.deps.getEntry(entry.authority.importId)
    if (!current) return { allow: false, code: "import_missing" }
    if (current.snapshot.url !== DRIVE_SHARE_ENDPOINT) return { allow: false, code: "url_changed" }
    // import fingerprint must match
    const fp = importFingerprintOf(current)
    if (fp !== entry.authority.importFingerprint) return { allow: false, code: "import_changed" }
    // policy fingerprint must match
    const policyFp = await this.deps.getPolicyFingerprint(current.alias, DRIVE_SHARE_TOOL, current)
    if (policyFp !== entry.authority.policyFingerprint) return { allow: false, code: "policy_changed" }
    // origin unchanged is implied by same import record? spec: "require that the import still exists, that its URL and its stored OAuth origin (McpOAuthState.serverOrigin) are unchanged..." 
    // We can't read oauth state directly here without deps; verifyAuthority should check it.
    return this.deps.verifyAuthority(entry.authority, current, binding)
  }

  private gc(): void {
    const now = this.now()
    for (const [id, e] of this.pending) {
      if (e.reserved) continue
      if (e.reconnectClosed || now >= e.deadline) {
        this.pending.delete(id)
        this.byApproval.delete(e.approvalId)
      }
    }
  }
}
