/**
 * MCP Events adapter (W-C of `.plans/sentinel-mcp-events/PLAN.md`, §2/§3).
 *
 * Three methods over the existing Sentinel core — `events/list`,
 * `events/subscribe`, `events/unsubscribe`. This module owns the subscription
 * lifecycle; the transport (native JSON-RPC methods + `events:{}` in
 * `server/discover`) lives in `@agentproto/mcp-server` and is wired in
 * `runtime/index.ts`.
 *
 * Poll and replay: `events/poll` is served by a durable journal fed by a shared
 * provider watch (`poll-lease.ts`, `poll-journal.ts`), independent of the
 * webhook outbox. A webhook subscription is bound to the same journal
 * (`webhook-cursor.ts`): its deliveries and its subscribe result carry a
 * cursor in the poll format (a safe watermark), and a subscribe that carries
 * a cursor (decoded and checked like a poll cursor) replays the journal after
 * it. Without a journal binding the result keeps `cursor: null` and a supplied
 * cursor answers `truncated: true`, the single signal that delivery starts
 * later than the cursor the client supplied.
 *
 * Subscription ids are deterministic (`subscription-id.ts`): subscribe upserts
 * on identity, unsubscribe RECOMPUTES the id (never an id-lookup). The store
 * has no CAS and `create()` silently overwrites, so every mutation is
 * serialized behind an in-process async mutex.
 */

import "../sentinel-platform.js"

import { decodeWhsecSecret } from "../webhook-egress/signing.js"
import { verifyCallback, type ChallengeOutcome } from "../webhook-egress/challenge.js"
import {
  deliveryPreferenceFor,
  SentinelBackingExpiredError,
  type SentinelEvent,
  type SentinelProviderHandle,
  type SentinelSpec,
  type SentinelUntil,
} from "@agentproto/sentinel"
import type { CancelTombstoneStore } from "@agentproto/sentinel"
import type { SentinelStore } from "@agentproto/sentinel"
import type { McpEventEnvelope } from "../webhook-egress/delivery.js"
import { createHash } from "node:crypto"
import { subscriptionId } from "./subscription-id.js"
import { journalKey, type JournalEvent, type PollJournal } from "./poll-journal.js"
import { PollLeaseError, type PollLeaseManager } from "./poll-lease.js"
import type { WebhookCursors } from "./webhook-cursor.js"
import {
  findEventDefinition,
  tenantScope,
  validateAgainstInputSchema,
  type EventDefinition,
  type EventDeliveryMode,
  type EventRegistration,
  type Principal,
} from "./events-registry.js"

// ── TTL / refreshBefore (§3) ─────────────────────────────────────────────

export const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Store minimum lifetime — prevents churn-refresh for a tiny requested TTL. */
export const MIN_TTL_MS = 60 * 1000

/**
 * `refreshBefore` is the GRANTED EXPIRATION itself (`until.ms` as ISO-8601),
 * per the official doc — never a pre-expiry hint. `until:{kind:"never"}`
 * (only granted for `ttlMs: null`) yields `null`.
 */
export function computeRefreshBefore(until: SentinelUntil): string | null {
  return until.kind === "at" ? new Date(until.ms).toISOString() : null
}

/**
 * `ttlMs` mapping (§2):
 *   omitted → default 7d;
 *   number  → grant `min(requested, 30d)`, floored at 60s;
 *   null    → `until:{kind:"never"}` (no expiration).
 */
export function untilForTtl(ttlMs: number | null | undefined, now: number): SentinelUntil {
  if (ttlMs === null) return { kind: "never" }
  const requested = ttlMs === undefined ? DEFAULT_TTL_MS : ttlMs
  const granted = Math.max(MIN_TTL_MS, Math.min(requested, MAX_TTL_MS))
  return { kind: "at", ms: now + granted }
}

// ── JSON-RPC errors ──────────────────────────────────────────────────────

/**
 * An error the native-method transport surfaces verbatim as a JSON-RPC error:
 * the SDK's request path copies `code` and `data` straight onto the error
 * response, so no transport-side catch is needed.
 */
export class McpEventsError extends Error {
  readonly code: number
  readonly data?: Record<string, unknown>
  constructor(code: number, message: string, data?: Record<string, unknown>) {
    super(message)
    this.name = "McpEventsError"
    this.code = code
    this.data = data
  }
}

/** Official MCP Events error codes (SEP-3415). */
export const EVENTS_ERR = {
  invalidParams: -32602,
  internal: -32603,
  notFound: -32023,
  forbidden: -32024,
  resourceExhausted: -32025,
  unsupported: -32026,
  callbackEndpoint: -32027,
} as const

/** `-32602 Invalid params` — bad args vs `inputSchema`, bad cursor, … */
export function invalidParams(reason: string, detail: string): McpEventsError {
  return new McpEventsError(EVENTS_ERR.invalidParams, `Invalid params: ${detail}`, { reason })
}

/** `-32023 NotFound`: unknown event type (`data.kind: "event"`). */
export function eventNotFound(reason: string, detail: string): McpEventsError {
  return new McpEventsError(EVENTS_ERR.notFound, `NotFound: ${detail}`, { reason, kind: "event" })
}

/** `-32024 Forbidden` — the caller may not use this event with these arguments. */
export function forbidden(reason: string, detail: string): McpEventsError {
  return new McpEventsError(EVENTS_ERR.forbidden, `Forbidden: ${detail}`, { reason })
}

/** `-32025 ResourceExhausted`: a server-side quota is spent; `data.limit` names it, `data.max` is its ceiling. */
export function resourceExhausted(
  reason: string,
  detail: string,
  limit?: { limit: string; max?: number },
): McpEventsError {
  return new McpEventsError(EVENTS_ERR.resourceExhausted, `ResourceExhausted: ${detail}`, { reason, ...limit })
}

/**
 * `-32026 Unsupported`: the delivery mode or provider is not offered for this
 * event. `option` identifies the refused option (`{ feature: "deliveryMode", value }`).
 */
export function unsupported(
  reason: string,
  detail: string,
  option?: { feature: string; value: unknown },
): McpEventsError {
  return new McpEventsError(EVENTS_ERR.unsupported, `Unsupported: ${detail}`, { reason, ...option })
}

/** The `lastError` categories the spec allows in `-32027` `data.reason`. */
export type CallbackEndpointReason =
  | "connection_refused"
  | "timeout"
  | "tls_error"
  | "http_4xx"
  | "http_5xx"
  | "challenge_failed"

const CALLBACK_ENDPOINT_MESSAGES: Record<CallbackEndpointReason, string> = {
  connection_refused: "the callback endpoint could not be reached",
  timeout: "the callback endpoint did not answer in time",
  tls_error: "the TLS handshake with the callback endpoint failed",
  http_4xx: "the callback endpoint rejected the verification request",
  http_5xx: "the callback endpoint failed to process the verification request",
  challenge_failed: "the callback endpoint did not echo the verification challenge",
}

/**
 * Translate a failed challenge outcome to its `-32027` category. The
 * translation lives at the MCP boundary: `ChallengeFailureReason` also serves
 * the sentinel webhook surface and keeps its own values.
 *   - `connect` → `connection_refused`; `timeout` stays;
 *   - an SSRF refusal (`private_target`, `redirect`, `non_https`) →
 *     `connection_refused` (nothing was, or may be, reached);
 *   - non-2xx: 5xx → `http_5xx`, any other status → `http_4xx`.
 * `tls_error` is never emitted: `ssrfFetch` reports a TLS failure as `connect`.
 */
export function callbackEndpointReason(outcome: Extract<ChallengeOutcome, { ok: false }>): CallbackEndpointReason {
  switch (outcome.reason) {
    case "challenge_failed":
      return "challenge_failed"
    case "non_2xx":
      // `verifyCallback` always sets `status` on `non_2xx`. An outcome without one
      // (from another producer) is read as a rejection, `http_4xx`, not a server fault.
      return outcome.status !== undefined && outcome.status >= 500 && outcome.status <= 599 ? "http_5xx" : "http_4xx"
    case "timeout":
      return outcome.cause === "connect" ? "connection_refused" : "timeout"
    case "non_https":
    case "ssrf_blocked":
      return "connection_refused"
  }
}

/**
 * `-32027 CallbackEndpointError`. `data.reason` is a `lastError` category
 * (`callbackEndpointReason`); `data.legacyReason` carries the challenge reason
 * this surface used to send, and `data.legacyCode` the pre-standard `-32015`,
 * for one release. The message is a fixed sentence per category: it never
 * repeats the endpoint's host, address, status or response text, so the error
 * is not an oracle on the endpoint.
 */
export function callbackEndpointError(outcome: Extract<ChallengeOutcome, { ok: false }>): McpEventsError {
  const reason = callbackEndpointReason(outcome)
  return new McpEventsError(EVENTS_ERR.callbackEndpoint, `CallbackEndpointError: ${CALLBACK_ENDPOINT_MESSAGES[reason]}`, {
    reason,
    legacyReason: outcome.reason,
    legacyCode: -32015,
  })
}

/** `delivery.url` must be an absolute `https:` URL (checked on subscribe only, before any network call). */
function requireHttpsCallbackUrl(url: string): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw invalidParams("invalid_callback_url", "delivery.url must be an absolute https URL")
  }
  if (parsed.protocol !== "https:") {
    throw invalidParams("invalid_callback_url", "delivery.url must be an absolute https URL")
  }
}

/**
 * The remote subscription behind a refresh could not be renewed. The spec has
 * no dedicated code, so this is `-32603` with `data.kind:"backing_subscription"`
 * (`data.legacyCode` carries the pre-standard `-32016` for one release).
 * `data.reason`:
 *   - `backing_subscription_expired`: the remote is already expired/deleted;
 *     the caller must unsubscribe and subscribe again (a refresh never
 *     silently provisions a second remote). Local state is untouched.
 *   - `backing_renew_failed`: transient (provider unreachable); retry the
 *     refresh. Local state is untouched.
 */
export function backingSubscriptionError(
  reason: "backing_subscription_expired" | "backing_renew_failed",
  detail: string,
  subscriptionId: string,
): McpEventsError {
  return new McpEventsError(EVENTS_ERR.internal, `BackingSubscriptionError: ${detail}`, {
    kind: "backing_subscription",
    reason,
    subscriptionId,
    legacyCode: -32016,
  })
}

// ── Serialize subscribe/unsubscribe mutations ────────────────────────────

let mutationChain: Promise<unknown> = Promise.resolve()

/** In-process async mutex: `SentinelStore` has no CAS and `create()`
 *  overwrites silently, so two concurrent mutations on one identity must not
 *  both run their read-modify-write. */
function withSubscribeMutex<T>(fn: () => Promise<T>): Promise<T> {
  const run = mutationChain.then(fn, fn)
  mutationChain = run.catch(() => undefined)
  return run
}

// ── Types (§3) ───────────────────────────────────────────────────────────

export interface EventsListRequest {
  cursor?: string
  pageSize?: number
}

export interface EventsListContext {
  principal: Principal
  /** When false, `poll` is not advertised in `delivery` (the extension is switched off). Default true. */
  pollEnabled?: boolean
  /**
   * When true, `push` is advertised in `delivery` (`events/stream` is served, 2026-07-28 era only). Default FALSE, so
   * the legacy era and every existing caller keep announcing `["poll", "webhook"]`.
   */
  pushEnabled?: boolean
}

export interface EventsListResult {
  events: EventDefinition[]
  /** Omitted on the last page (never `null`). */
  nextCursor?: string
}

export interface EventsSubscribeInput {
  name: string
  arguments: Record<string, unknown>
  delivery: { mode: "webhook"; url: string; secret: string }
  ttlMs?: number | null
  /** Decoded like a poll cursor; with a journal binding the events after it are replayed,
   *  without one a non-null cursor answers `truncated: true`. */
  cursor?: string | null
  maxAgeMs?: number
}

export interface EventsSubscribeContext {
  principal: Principal
  store: SentinelStore
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  nowMs?: () => number
  /** DI seam (tests): replaces `verifyCallback`'s POST boundary. */
  verify?: typeof verifyCallback
  /** Journal binding of webhook subscriptions: the cursor in deliveries and in this result, and replay from a
   *  supplied cursor. Absent = `cursor: null` and no replay. */
  webhook?: WebhookCursors
  activeIntervalMs?: number
}

export interface EventsSubscribeResult {
  id: `sub_${string}`
  refreshBefore: string | null
  cursor: string | null
  truncated?: boolean
}

export interface EventsUnsubscribeInput {
  name: string
  arguments: Record<string, unknown>
  /** `mode` is optional and defaults to `webhook`. */
  delivery: { mode?: "webhook"; url: string }
}

export interface EventsUnsubscribeContext {
  principal: Principal
  store: SentinelStore
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  /** Persisted remote-cancel store. Present ⇒ unsubscribe records a tombstone
   *  keyed by provider + remote id, drops the local row (delivery eligibility
   *  ends immediately) and lets the sweep converge an unreachable remote. */
  tombstones?: CancelTombstoneStore
  /** Drops the journal binding of the removed subscription. */
  webhook?: WebhookCursors
}

// ── Helpers ──────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const LIST_PAGE_DEFAULT = 50
const LIST_PAGE_MAX = 200

/** Opaque list cursor = offset + scheme checkpoint (base64url JSON). */
function encodeListCursor(offset: number, scheme: string): string {
  return Buffer.from(JSON.stringify({ offset, scheme }), "utf8").toString("base64url")
}

function decodeListCursor(cursor: string | undefined): number {
  if (cursor === undefined || cursor === "") return 0
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { offset?: unknown }
    if (typeof parsed.offset !== "number" || !Number.isInteger(parsed.offset) || parsed.offset < 0) {
      throw new Error("bad offset")
    }
    return parsed.offset
  } catch {
    throw invalidParams("invalid_cursor", "`cursor` is not a cursor issued by a previous events/list response")
  }
}

function requireWebhookDelivery(
  delivery: unknown,
  opts: { modeOptional?: boolean } = {},
): { mode: "webhook"; url: string; secret?: string } {
  if (!isRecord(delivery)) throw invalidParams("invalid_delivery", "`delivery` must be an object")
  const mode = delivery.mode
  if (mode === undefined ? !opts.modeOptional : mode !== "webhook") {
    throw unsupported("unsupported_delivery_mode", 'delivery.mode must be "webhook" (use events/poll for pull delivery)', {
      feature: "deliveryMode",
      value: mode ?? null,
    })
  }
  if (typeof delivery.url !== "string" || delivery.url.length === 0) {
    throw invalidParams("invalid_callback_url", "delivery.url is required")
  }
  return { mode: "webhook", url: delivery.url, ...(typeof delivery.secret === "string" ? { secret: delivery.secret } : {}) }
}

export function validateArgsOrThrow(name: string, registration: EventRegistration, args: unknown): Record<string, unknown> {
  if (!isRecord(args)) throw invalidParams("invalid_arguments", "`arguments` must be an object")
  const schemaCheck = validateAgainstInputSchema(registration.definition.inputSchema, args)
  if (!schemaCheck.ok) {
    throw invalidParams("invalid_arguments", `arguments for "${name}": ${schemaCheck.reason}`)
  }
  return args
}

// ── events/list ──────────────────────────────────────────────────────────

export async function eventsList(r: EventsListRequest, ctx: EventsListContext): Promise<EventsListResult> {
  const schemes = tenantScope(ctx.principal)
  const pollEnabled = ctx.pollEnabled !== false
  const pushEnabled = ctx.pushEnabled === true
  const definitions = schemes.flatMap((scheme) =>
    scheme.events.map((event): EventDefinition => ({
      ...event.definition,
      delivery: event.definition.delivery.filter(
        (mode): mode is EventDeliveryMode => (pollEnabled || mode !== "poll") && (pushEnabled || mode !== "push"),
      ),
    })),
  )
  const requested = r.pageSize ?? LIST_PAGE_DEFAULT
  const pageSize = Math.max(1, Math.min(Number.isFinite(requested) ? Math.floor(requested) : LIST_PAGE_DEFAULT, LIST_PAGE_MAX))
  const offset = decodeListCursor(r.cursor)
  const page = definitions.slice(offset, offset + pageSize)
  const next = offset + page.length
  const scheme = schemes[0]?.scheme ?? "*"
  return { events: page, ...(next < definitions.length ? { nextCursor: encodeListCursor(next, scheme) } : {}) }
}

// ── events/subscribe ─────────────────────────────────────────────────────

export async function eventsSubscribe(
  input: EventsSubscribeInput,
  ctx: EventsSubscribeContext,
): Promise<EventsSubscribeResult> {
  const now = ctx.nowMs ?? Date.now

  const registration = findEventDefinition(input.name)
  if (!registration) throw eventNotFound("unknown_event", `unknown event "${input.name}"`)
  const args = validateArgsOrThrow(input.name, registration, input.arguments)
  if (!registration.meta.authorize(args, ctx.principal)) {
    throw forbidden("unauthorized", `not authorized to subscribe to "${input.name}" with the given arguments`)
  }
  const mapped = registration.meta.argumentsToMatch(args)
  if (!mapped.ok) throw invalidParams("invalid_arguments", `arguments for "${input.name}": ${mapped.reason}`)

  const delivery = requireWebhookDelivery(input.delivery)
  requireHttpsCallbackUrl(delivery.url)
  const secret = delivery.secret
  if (secret === undefined || decodeWhsecSecret(secret) === null) {
    throw invalidParams(
      "invalid_secret",
      "delivery.secret must be `whsec_` followed by base64 that decodes to 24..64 bytes",
    )
  }
  if (input.ttlMs !== undefined && input.ttlMs !== null && (typeof input.ttlMs !== "number" || !Number.isFinite(input.ttlMs))) {
    throw invalidParams("invalid_ttl", "`ttlMs` must be a finite number or null")
  }
  if (input.cursor !== undefined && input.cursor !== null && typeof input.cursor !== "string") {
    throw invalidParams("invalid_cursor", "`cursor` must be a string or null")
  }
  // Same decoder as poll: an unreadable cursor is -32602, another caller's is -32024.
  const after = typeof input.cursor === "string" ? decodePollCursor(input.cursor, ctx.principal) : null
  let truncated = typeof input.cursor === "string"
  validateMaxAgeMs(input.maxAgeMs)
  // An event type that can be replayed always gets a cursor (and a supplied one is replayed).
  const journaled = ctx.webhook !== undefined && registration.meta.replayable
  const bindToJournal = async (): Promise<string | null> => {
    if (!journaled) return null
    const bound = await ctx.webhook!.subscribe({
      subId: id,
      name: input.name,
      args,
      principal: ctx.principal,
      after,
      ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}),
    })
    truncated = bound.truncated
    return bound.cursor
  }

  const id = subscriptionId({
    principal: ctx.principal,
    callbackUrl: delivery.url,
    eventName: input.name,
    args,
  })

  // verifyCallback FIRST, before any store mutation (plan §4 W-C task 3). The
  // challenge cache is keyed on sha256(secret), so a NEW secret during a
  // refresh always misses and forces a fresh challenge — the cache can never
  // bless an unverified secret.
  const verify = ctx.verify ?? verifyCallback
  const outcome: ChallengeOutcome = await verify({ principal: ctx.principal, url: delivery.url, subscriptionId: id, secret })
  if (!outcome.ok) throw callbackEndpointError(outcome)

  return withSubscribeMutex(async () => {
    const until = untilForTtl(input.ttlMs, now())
    const existing = ctx.store.get(id)

    if (existing) {
      // REFRESH: same deterministic identity. Rotate the signing secret when
      // the submitted one differs (`putSentinelSecret` records
      // `prevSecret` + `rotatedAt`; delivery dual-signs during the window).
      // A submitted cursor is decoded but not replayed over the webhook (`truncated`).
      const target = existing.spec.target
      if (target.kind !== "webhook") {
        throw invalidParams("identity_conflict", `subscription ${id} exists with a non-webhook target`)
      }
      // Renew the backing remote FIRST: local TTL/secret only move once the
      // remote lifetime has moved, so a failure leaves the previous state
      // intact and local never outlives the remote.
      let handle = existing.handle
      const provider = await ctx.resolveProvider(existing.provider)
      if (provider?.renew) {
        try {
          handle = await provider.renew(existing.handle, until)
        } catch (err) {
          if (err instanceof SentinelBackingExpiredError) {
            throw backingSubscriptionError(
              "backing_subscription_expired",
              `${err.message}; unsubscribe and subscribe again`,
              id,
            )
          }
          throw backingSubscriptionError(
            "backing_renew_failed",
            err instanceof Error ? err.message : String(err),
            id,
          )
        }
      }
      const ref = ctx.store.materializeWebhookTargetRef(target)
      if (ref !== undefined) ctx.store.putSentinelSecret(ref, { secret })
      ctx.store.update(id, { spec: { ...existing.spec, until }, handle, status: "active" })
      const cursor = await bindToJournal()
      return { id, refreshBefore: computeRefreshBefore(until), cursor, truncated }
    }

    // CREATE
    const provider = await ctx.resolveProvider(mapped.providerSlug)
    if (!provider) {
      throw unsupported("provider_unavailable", `sentinel provider "${mapped.providerSlug}" is not available`)
    }
    const spec: SentinelSpec = {
      match: mapped.matchClauses,
      until,
      target: { kind: "webhook", url: delivery.url, secret },
      provider: mapped.providerSlug,
    }
    const handle = await provider.create(spec, deliveryPreferenceFor(provider, ctx.activeIntervalMs ?? 15_000), {
      sentinelId: id,
    })
    ctx.store.create({ id, spec, provider: mapped.providerSlug, handle })
    const cursor = await bindToJournal()
    return { id, refreshBefore: computeRefreshBefore(until), cursor, truncated }
  })
}

// ── events/unsubscribe ───────────────────────────────────────────────────

export async function eventsUnsubscribe(
  input: EventsUnsubscribeInput,
  ctx: EventsUnsubscribeContext,
): Promise<{}> {
  const registration = findEventDefinition(input.name)
  if (!registration) throw eventNotFound("unknown_event", `unknown event "${input.name}"`)
  const args = validateArgsOrThrow(input.name, registration, input.arguments)
  if (!registration.meta.authorize(args, ctx.principal)) {
    throw forbidden("unauthorized", `not authorized to unsubscribe from "${input.name}" with the given arguments`)
  }
  const delivery = requireWebhookDelivery(input.delivery, { modeOptional: true })

  // RECOMPUTE the deterministic id (never an id-lookup): unsubscribe identity
  // is the SAME identity subscribe used, minus the secret.
  const id = subscriptionId({
    principal: ctx.principal,
    callbackUrl: delivery.url,
    eventName: input.name,
    args,
  })

  await withSubscribeMutex(async () => {
    ctx.webhook?.unbind(id)
    const existing = ctx.store.get(id)
    if (!existing) return // idempotent: second call returns {} with no record
    if (ctx.tombstones) {
      try {
        // Tombstone durable → local row dropped (no more deliveries) → remote
        // delete attempted; if it fails the sweep retries until 404/204.
        await ctx.tombstones.cancel(existing.handle, () => ctx.store.remove(id))
        return
      } catch {
        // Could not persist the intent: fall back to best-effort below.
      }
    }
    const provider = await ctx.resolveProvider(existing.provider)
    if (provider) {
      try {
        await provider.cancel(existing.handle)
      } catch {
        // Best-effort — a stuck provider-side watch must not strand removal.
      }
    }
    ctx.store.remove(id)
  })
  return {}
}

// ── Envelope mapping (canonical owner) ───────────────────────────────────

/**
 * CloudEvents `SentinelEvent` → the MCP Events wire envelope (official doc
 * verbatim): `id→eventId`, `type→name`, `time→timestamp`, `data→data` (plus
 * the `subject`/`summary` projection so the 256 KiB clamp's `{summary,
 * subject}` replacement never goes blind), and `cursor: null` (v1
 * non-replayable). No top-level `type` — that field is reserved for protocol
 * control notifications we never send.
 */
export function toMcpEvent(event: SentinelEvent): McpEventEnvelope {
  return {
    eventId: event.id,
    name: event.type,
    timestamp: event.time,
    data: { ...event.data, subject: event.subject, summary: event.summary },
    cursor: null,
  }
}

/** The journal/poll event shape: the webhook envelope without its `cursor` member. */
export function toJournalEvent(event: SentinelEvent): JournalEvent {
  const { eventId, name, timestamp, data } = toMcpEvent(event)
  return { eventId, name, timestamp, data }
}

export function validateMaxAgeMs(value: unknown): void {
  if (value === undefined) return
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw invalidParams("invalid_max_age", "`maxAgeMs` must be a positive number")
  }
}

// ── events/poll ──────────────────────────────────────────────────────────

export const POLL_DEFAULT_MAX_EVENTS = 100
export const POLL_MAX_EVENTS = 1000

export interface EventsPollInput {
  name: string
  arguments: Record<string, unknown>
  /** `null` / omitted = from now. */
  cursor?: string | null
  maxAgeMs?: number
  maxEvents?: number
}

export interface EventsPollContext {
  principal: Principal
  journal: PollJournal
  leases: PollLeaseManager
}

export interface EventsPollResult {
  events: JournalEvent[]
  cursor: string
  truncated: boolean
  hasMore: boolean
  nextPollMs: number
}

function principalTag(principal: Principal): string {
  return createHash("sha256").update(principal).digest("base64url").slice(0, 12)
}

/** Shared by `events/poll` and `events/stream`: one cursor format, interchangeable between the two. */
export function encodePollCursor(journalId: string, seq: number, principal: Principal): string {
  return Buffer.from(JSON.stringify({ v: 1, j: journalId, s: seq, p: principalTag(principal) }), "utf8").toString("base64url")
}

export function decodePollCursor(cursor: string, principal: Principal): { journalId: string; seq: number } {
  let parsed: { v?: unknown; j?: unknown; s?: unknown; p?: unknown }
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
  } catch {
    throw invalidParams("invalid_cursor", "`cursor` is not a cursor issued by a previous events/poll response")
  }
  if (
    parsed === null ||
    typeof parsed !== "object" ||
    parsed.v !== 1 ||
    typeof parsed.j !== "string" ||
    typeof parsed.s !== "number" ||
    !Number.isInteger(parsed.s) ||
    parsed.s < 0 ||
    typeof parsed.p !== "string"
  ) {
    throw invalidParams("invalid_cursor", "`cursor` is not a cursor issued by a previous events/poll response")
  }
  if (parsed.p !== principalTag(principal)) {
    throw forbidden("cursor_principal_mismatch", "`cursor` was issued to a different caller")
  }
  return { journalId: parsed.j, seq: parsed.s }
}

/**
 * `events/poll`: pull the events of `(name, arguments)` after `cursor`. Needs no
 * prior subscribe; the cursor is the client's only state. `cursor: null` starts
 * from now; a cursor older than the journal (or the retention, or a watch gap)
 * answers `truncated: true` with the events that remain, never an error.
 */
export async function eventsPoll(input: EventsPollInput, ctx: EventsPollContext): Promise<EventsPollResult> {
  const registration = findEventDefinition(input.name)
  if (!registration) throw eventNotFound("unknown_event", `unknown event "${input.name}"`)
  const args = validateArgsOrThrow(input.name, registration, input.arguments)
  if (!registration.meta.authorize(args, ctx.principal)) {
    throw forbidden("unauthorized", `not authorized to poll "${input.name}" with the given arguments`)
  }
  if (!registration.definition.delivery.includes("poll") || !registration.meta.replayable) {
    throw unsupported("unsupported_delivery_mode", `"${input.name}" is not offered for poll delivery`, {
      feature: "deliveryMode",
      value: "poll",
    })
  }
  const mapped = registration.meta.argumentsToMatch(args)
  if (!mapped.ok) throw invalidParams("invalid_arguments", `arguments for "${input.name}": ${mapped.reason}`)

  if (input.cursor !== undefined && input.cursor !== null && typeof input.cursor !== "string") {
    throw invalidParams("invalid_cursor", "`cursor` must be a string or null")
  }
  validateMaxAgeMs(input.maxAgeMs)
  let maxEvents = POLL_DEFAULT_MAX_EVENTS
  if (input.maxEvents !== undefined) {
    if (typeof input.maxEvents !== "number" || !Number.isInteger(input.maxEvents) || input.maxEvents < 1) {
      throw invalidParams("invalid_max_events", "`maxEvents` must be a positive integer")
    }
    maxEvents = Math.min(input.maxEvents, POLL_MAX_EVENTS)
  }
  const after = typeof input.cursor === "string" ? decodePollCursor(input.cursor, ctx.principal) : null

  const key = journalKey(input.name, args)
  try {
    await ctx.leases.acquire({ key, name: input.name, mapped })
  } catch (err) {
    if (err instanceof PollLeaseError) {
      if (err.kind === "exhausted") {
        throw resourceExhausted("poll_watch_quota", err.message, { limit: "pollWatches", max: err.max })
      }
      if (err.kind === "unsupported") throw unsupported("provider_unavailable", err.message)
      throw new McpEventsError(EVENTS_ERR.internal, `BackingSubscriptionError: ${err.message}`, {
        kind: "backing_subscription",
        reason: "backing_create_failed",
      })
    }
    throw err
  }

  const read = ctx.journal.read(key, { after, ...(input.maxAgeMs !== undefined ? { maxAgeMs: input.maxAgeMs } : {}), maxEvents })
  return {
    events: read.events.map(e => e.event),
    cursor: encodePollCursor(read.journalId, read.lastReturnedSeq, ctx.principal),
    truncated: read.truncated,
    hasMore: read.hasMore,
    nextPollMs: read.hasMore ? 0 : ctx.leases.nextPollMs,
  }
}
