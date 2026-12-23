/**
 * Shared types for pluggable sentinel providers (AIP-60 §3, §4).
 *
 * The sentinel family is a `@agentproto/provider-kit` consumer, same shape as
 * the tunnel family (`remote-providers/types.ts`) and the sandbox family
 * (`sandbox-providers/types.ts`): {@link SentinelProviderHandle} extends the
 * kit's generic `AdapterHandle` (slug/name/version/description/requiresSetup/
 * check) with the sentinel-specific `capabilities` plus the create/attach/
 * cancel/status/poll/ack/parseInbound lifecycle a provider implements.
 *
 * This file is deliberately self-contained (no import from `sentinel-store.js`)
 * so the contract never depends on the store's internals — `SentinelSpec` is
 * the vocabulary a provider is handed, `sentinel-store.ts` imports it from
 * here rather than the other way around.
 */

import type { Envelope } from "@agentproto/delivery"
import type { AdapterHandle, SetupField } from "@agentproto/provider-kit"
import type { MessageUrgency } from "../local-types.js"

// ── Event envelope (AIP-60 §4 — CloudEvents 1.0 profile) ────────────────

/**
 * One normalized immutable fact, emitted by a provider and landed into a
 * session's inbox. CloudEvents 1.0 structured JSON plus agentproto extension
 * attributes (`summary`, `subjects`, `terminal`, `consumerref`, `seq`).
 *
 * `type` grammar: `<scheme>.<object>.<action>` (e.g.
 * `github.pull_request.closed`). `subject` grammar: `<scheme>:<path>` (e.g.
 * `github:agentproto/ts#1428`). `subjects` is the full hierarchy, most
 * specific first — a sentinel `subject` ending in `*` prefix-matches it.
 */
export interface SentinelEvent extends Envelope {
  /** Content type of `data`; SentinelEvents are always structured JSON. */
  readonly datacontenttype: "application/json"
  /** Opaque consumer reference the provider was asked to stamp (agentpush's
   *  `consumerRef`), when applicable. */
  readonly consumerref?: string
  /** Monotonic sequence, when the provider assigns one. */
  readonly seq?: number
  /** `true` when the event came from a catch-up (a redelivery, a snapshot
   *  diff after an outage) rather than the live push path (AIP-60, feeds:
   *  natural key and `replayed`). A replayed event is a record of the past:
   *  it is delivered with its original time, never resumes a dead session,
   *  and replayed events of one sentinel travel as a single notice. */
  readonly replayed?: boolean
}

// ── Feed capabilities (AIP-60, feeds: source adapter capabilities) ───────

/** One delivery as a source reports it (`deliveryHealth`). */
export interface SourceDeliveryRecord {
  /** The source's own delivery id. */
  id: string
  /** ISO time the source attempted it. */
  at: string
  /** HTTP status the receiver answered, 0 when it never answered. */
  status: number
  /** True when this attempt was itself a redelivery. */
  redelivery?: boolean
  /** The handle `redeliver` wants when it differs from `id` (GitHub redelivers
   *  by the numeric row id, while the journal knows the delivery guid). */
  ref?: string
}

/** What a `redeliver` call reports: the refs the source refused (too old,
 *  hook gone). A rejected promise means the whole call failed. */
export interface SourceRedeliverResult {
  failed?: string[]
}

/** What a source adapter reports about what it sent since a point in time. */
export interface SourceDeliveryHealth {
  deliveries: SourceDeliveryRecord[]
  /** Opaque cursor of the next page (newest first); absent on the last one. */
  nextCursor?: string
}

/** What the daemon tells a snapshot about the watchers of its feed, so it can
 *  skip work nobody uses. Absent = no information: do everything. */
export interface SnapshotPollHint {
  /** A live watcher can receive a workflow run event whose subject is the
   *  repository itself. `false`: the extra run listing is not worth a call. */
  workflowRuns?: boolean
}

/** Result of a catch-up: events to deliver as `replayed`, the cursor to
 *  persist, and whether the source could not cover the whole gap. */
export interface SourceCatchUp {
  events: SentinelEvent[]
  cursor: string
  /** The cursor was older than the source's retention: history is missing. */
  gap?: boolean
}

/**
 * Optional capabilities of a source adapter (AIP-60, feeds). Every member is
 * optional and a missing one is never simulated: a provider that declares none
 * behaves exactly as it did before feeds existed. These are NOT new members of
 * the provider contract proper (`create`/`attach`/`poll`/`parseInbound` keep
 * their meaning); they are extra, independent hooks a feed consults.
 */
export interface SourceFeedCapabilities {
  /** The feed key an adapter's sentinel belongs to (`github:owner/repo`), from
   *  its spec. Absent, or `undefined` for a spec it cannot scope, means the
   *  sentinel is not part of any feed. */
  feedKey?(spec: SentinelSpec): string | undefined
  /** "Same fact" key shared by the push and the poll path, derived from state
   *  that exists on both sides, never from an event timestamp or a transport
   *  id. `undefined` = the event has no natural twin: it is deduplicated by its
   *  `id` only. An event that summarises several facts (a CI verdict over
   *  several suites) returns one key per fact and is a duplicate only when
   *  every one is already known. */
  naturalKey?(event: SentinelEvent): readonly string[] | undefined
  /** How long the source keeps its history, in ms. Bounds the age of the
   *  persisted natural-key window from below. */
  retentionMs?: number
  /** Minimum expected rhythm of the source in ms (silence detector). */
  expectedCadenceMs?: number
  /** One page of what the source says it sent, newest first, with statuses.
   *  `cursor` is the previous page's `nextCursor` (none = first page). */
  deliveryHealth?(feedKey: string, cursor?: string): Promise<SourceDeliveryHealth>
  /** Ask the source to send these deliveries again (`SourceDeliveryRecord.ref`
   *  when set, else `id`). */
  redeliver?(feedKey: string, refs: readonly string[]): Promise<void | SourceRedeliverResult>
  /** What happened since `cursor`; events are marked `replayed`. */
  catchUp?(feedKey: string, cursor: string | undefined): Promise<SourceCatchUp>
  /** One call returning the scope's current state as events (snapshot form of
   *  `poll`), for the shared fallback poller. */
  snapshotPoll?(feedKey: string, cursor: string | undefined, hint?: SnapshotPollHint): Promise<SourceCatchUp>
  /** What a sentinel of this spec needs from its feed's snapshot; the runtime
   *  ORs it over a feed's live watchers into the `hint` of `snapshotPoll`. */
  snapshotWants?(spec: SentinelSpec): SnapshotPollHint
  /** End-to-end test, source to daemon. */
  ping?(feedKey: string): Promise<void>
}

// ── Sentinel spec (AIP-60 §2 — the primitive, defined in sentinel-store.ts) ──

/** When a sentinel stops watching. */
export type SentinelUntil =
  | { kind: "subject_terminal" }
  | { kind: "at"; ms: number }
  | { kind: "count"; n: number }
  | { kind: "never" }

/** Where a matching event is delivered.
 *
 *  `routine` is reserved for AIP-41 `schedule.kind: event` binding; `webhook`
 *  is reserved for forwarding a matched event to an external HTTP callback.
 *  Both are FROZEN SHAPES ONLY — `SentinelStore.create` rejects them with
 *  {@link SentinelTargetNotImplementedError} until a later step wires actual
 *  delivery (design §6/§12 step 4 for `routine`; `webhook` has no design
 *  section yet). Declaring the shape now lets callers/tools reference the
 *  full union before delivery exists. */
export type SentinelTarget =
  | {
      kind: "session"
      sessionId: string
      urgency: MessageUrgency
      /** Coalescing window for this target's deliveries. A burst of
       *  envelopes for the session is delivered as ONE message after this
       *  many milliseconds. `0` (the default when absent) keeps the
       *  pre-batching behaviour: one delivery per envelope. */
      batchMs?: number
    }
  | { kind: "routine"; routineId: string }
  | { kind: "webhook"; url: string; secret: string }

/** One clause of a sentinel's watch: a subject (exact, or a `*`-suffixed
 *  prefix match against an event's `subjects`) plus an optional per-clause
 *  type glob list. */
export interface SentinelMatchClause {
  /** Hierarchical routing key, e.g. "github:agentproto/ts#1428". A trailing
   *  `*` is a prefix match against an event's `subjects`. */
  subject: string
  /** Type globs; undefined = the provider's `defaultTypes(subject)`. */
  types?: string[]
}

/** Build a single-clause `match` array — the common case, and the shape
 *  every sentinel used before multi-clause fan-out existed. */
export function singleMatch(subject: string, types?: string[]): SentinelMatchClause[] {
  return [{ subject, ...(types ? { types } : {}) }]
}

/**
 * "Watch any of `match` until `condition`, deliver to `target`."
 *
 * `match` is OR semantics: an event matches the sentinel if it matches ANY
 * clause (subject + that clause's own type glob / provider default). At
 * least one clause is required — use {@link singleMatch} for a one-clause
 * spec. The event's own `subject` (not the matching clause's, which may be a
 * `*` prefix template) is what lands as `correlationId: sentinel:<subject>`
 * and the `[<scheme>]` inbox-text prefix — see `sentinel-runtime.ts`.
 *
 * Dedup key is `(sentinelId, event.id)`, same for every clause — see
 * {@link SentinelEvent.id}.
 */
export interface SentinelSpec {
  match: SentinelMatchClause[]
  until: SentinelUntil
  target: SentinelTarget
  /** Provider slug; undefined = auto-select (not implemented by the runtime
   *  yet — step 2 requires an explicit slug). */
  provider?: string
  /** Fan-out grouping — sentinels created together (e.g. several
   *  PR-related watches for one review) share a `group` id so they can be
   *  listed/removed together later. Purely descriptive: the runtime never
   *  reads it, no MCP tool consumes it yet. */
  group?: string
  /** Human-readable label surfaced by `sentinel_list` / the CLI. Purely
   *  descriptive, same as `group`. */
  label?: string
}

// ── Provider contract (AIP-60 §3) ────────────────────────────────────────

/** Declared capabilities of a sentinel provider — pure metadata, surfaced in
 *  `list_sentinel_adapters`. Never carries secrets. */
export interface SentinelProviderCapabilities {
  /** Subject schemes it can watch, e.g. `["github"]`, or `["*"]`. */
  subjects: string[]
  /** Can deliver by calling back into the daemon (push ingress). */
  push: boolean
  /** Supports `poll`/`ack`. */
  poll: boolean
  /** Events survive daemon downtime (hosted queue). */
  durable: boolean
  /** Push mode requires a reachable daemon (public URL). */
  needsPublicUrl: boolean
  requiresAuth: boolean
  /** Documentation only — surfaced in `list_sentinel_adapters`. */
  typicalLatencyMs: number
}

/** Opaque provider-owned state for one sentinel. Persisted on the
 *  `Sentinel` record; round-tripped through `create`/`attach`/`cancel`. */
export interface SentinelHandle {
  provider: string
  /** Remote id — agentpush subscription id, GitHub hook id, … */
  remoteId?: string
  /** Poll cursor — agentpush seq, local-gh snapshot hash, … */
  cursor?: string
  state?: Record<string, unknown>
}

/** How the daemon wants events delivered — passed to `create`/`attach` so a
 *  provider can register a webhook (push) or just start polling. */
export type DeliveryPreference =
  | { mode: "poll"; intervalMs: number }
  | {
      mode: "push"
      /** Public daemon origin the provider should call back into. A push
       *  provider that owns its own secret/route (the `webhook` provider)
       *  ignores or derives both; absent when no public URL is known. */
      callbackUrl?: string
      secret?: string
    }

/** One polled item the provider could not turn into a {@link SentinelEvent}
 *  (poison envelope). Reported — never silently skipped — so the runtime can
 *  quarantine it durably BEFORE the cursor moves past it. Deliberately carries
 *  no payload `data`: identifiers, the parse error, and a digest only, so the
 *  quarantine record can be inspected without exposing secrets. */
export interface SentinelMalformedItem {
  /** Provider sequence number, when the item had one. */
  seq?: number
  /** The provider's own delivery id (agentpush `delivery_id`). */
  remoteDeliveryId?: string
  error: string
  /** Best-effort string identifiers lifted from the envelope. */
  excerpt?: { id?: string; type?: string; subject?: string; source?: string }
  /** sha256 hex of the item's JSON, for correlating with the remote copy. */
  digest?: string
  bytes?: number
}

/** Result of one provider poll. */
export interface SentinelPollResult {
  events: SentinelEvent[]
  cursor: string
  /** Items that could not be parsed. The runtime quarantines each before it
   *  acknowledges `cursor`. */
  malformed?: SentinelMalformedItem[]
}

/** `renew` found the backing remote subscription already expired or deleted.
 *  The caller must unsubscribe and recreate; a provider never silently
 *  provisions a replacement. */
export class SentinelBackingExpiredError extends Error {
  readonly code = "backing_subscription_expired" as const
  readonly remoteId?: string
  constructor(message: string, remoteId?: string) {
    super(message)
    this.name = "SentinelBackingExpiredError"
    if (remoteId !== undefined) this.remoteId = remoteId
  }
}

/** The delivery a runtime/tool should request from `provider`: poll when it
 *  can poll (cheap, zero infra), otherwise push. Keeps every `create`/
 *  `attach` call site from hardcoding `mode: "poll"` now that push-only
 *  providers exist. */
export function deliveryPreferenceFor(
  provider: Pick<SentinelProviderHandle, "capabilities" | "preferredDelivery">,
  intervalMs: number,
): DeliveryPreference {
  if (provider.preferredDelivery) return provider.preferredDelivery(intervalMs)
  return provider.capabilities.poll ? { mode: "poll", intervalMs } : { mode: "push" }
}

/** Extra context the runtime/tools hand to `create` beyond the spec. */
export interface SentinelCreateContext {
  /** The id the store will record this sentinel under (`sen_<ulid>`), minted
   *  BEFORE `create` so a provider that stamps it remotely (agentpush's
   *  `consumerRef`) names the same sentinel the daemon does. */
  sentinelId?: string
}

/** Whether a provider can operate right now, and if not, why. */
export interface SentinelProviderReadiness {
  ready: boolean
  /** Human-readable, actionable reason when `ready` is false. */
  reason?: string
}

/**
 * A pluggable adapter that turns a sentinel spec into a stream of
 * {@link SentinelEvent}s. Same registry/adapter-kit pattern as the tunnel and
 * sandbox provider families (`AdapterHandle` gives slug/name/version/
 * description/requiresSetup/check).
 */
export interface SentinelProviderHandle extends AdapterHandle, SourceFeedCapabilities {
  readonly capabilities: SentinelProviderCapabilities
  /** Credential fields this provider accepts via `setup_sentinel_provider`.
   *  Omit (or empty) when the provider needs no credentials. */
  readonly setupFields?: readonly SetupField[]
  /** Start watching. `delivery` tells the provider how the daemon wants
   *  events. */
  create(spec: SentinelSpec, delivery: DeliveryPreference, ctx?: SentinelCreateContext): Promise<SentinelHandle>
  /** Re-attach after a daemon restart (re-point a callback, resume a
   *  cursor). */
  attach(handle: SentinelHandle, delivery: DeliveryPreference): Promise<SentinelHandle>
  cancel(handle: SentinelHandle): Promise<void>
  /** True when every handle owns a DISTINCT remote resource (agentpush: one
   *  subscription per sentinel), so a failed `cancel` is worth persisting and
   *  retrying as a cancel tombstone keyed by `provider + remoteId`. Providers
   *  that share one remote across handles (the webhook provider's per-repo
   *  hook, refcounted by holder) leave this unset and keep the best-effort
   *  cancel. */
  exclusiveRemote?: boolean
  /** Extend the backing remote watch to `until` (MCP Events refresh). Throws
   *  {@link SentinelBackingExpiredError} when the remote is already expired or
   *  deleted; any other throw is a transient failure. Absent = the provider
   *  holds no remote lifetime to extend (local-only watches). Returns the
   *  (possibly updated) handle. */
  renew?(handle: SentinelHandle, until: SentinelUntil): Promise<SentinelHandle>
  status(handle: SentinelHandle): Promise<{ ok: boolean; detail?: string; pending?: number }>
  /** Poll mode: events after `handle.cursor`, oldest first, plus the new
   *  cursor. */
  poll?(handle: SentinelHandle, limit: number): Promise<SentinelPollResult>
  ack?(handle: SentinelHandle, cursor: string): Promise<void>
  /** Push mode: verify + parse one inbound HTTP request into events (called
   *  by the `"sentinel"` dialect on `POST /inbound/sentinel-<hookKey>`). */
  parseInbound?(
    req: { rawBody: string; headers: Record<string, string | string[] | undefined> },
    handle: SentinelHandle,
  ): { ok: true; events: SentinelEvent[] } | { ok: false; reason: string }
  /** Delivery a provider that supports both modes wants by default. Absent =
   *  poll when `capabilities.poll`, else push (see {@link deliveryPreferenceFor}). */
  preferredDelivery?(intervalMs: number): DeliveryPreference
  /** Default `types` for a subject scheme when the spec leaves it undefined. */
  defaultTypes(subject: string): string[]
  /** The event types this provider really sends for `subject`, as the daemon
   *  delivers them (through its shared feed poller where there is one): exact
   *  names or `*` globs (action-based types are open-ended). An embedder that
   *  polls a sentinel directly (no shared poller) can receive more, for
   *  example local-gh's `synchronize`; those extras are not claimed. The daemon
   *  itself can fall back to that direct path: when the feed tick throws,
   *  `pollOnce` polls each watch directly, which may then send more than is
   *  declared. `neverSent` then only over-warns; nothing is wrongly accepted.
   *  `undefined` = it does not know (a source it cannot see into): no delivery
   *  claim is made (no `emits`, `neverSent` or `types_never_sent`); only names
   *  that cannot exist for the subject scheme are still refused (a `github:`
   *  subject: `pr.merged`). Absent = same as `undefined`. A
   *  type listed in a watch's `types` that is not in this list never arrives
   *  through this provider in the daemon; `sentinel_watch` reports or refuses
   *  it. */
  emittedTypes?(subject: string): readonly string[] | undefined
  /** Optional operational-readiness probe (public URL known, auth scope
   *  sufficient, ...). Consulted by `list_sentinel_adapters` and provider
   *  auto-selection. Absent = always ready. Never throws — a probe failure
   *  is `{ready:false, reason}`. */
  readiness?(): Promise<SentinelProviderReadiness>
}
