/**
 * SentinelRuntime — the poll loop + delivery engine over poll-capable
 * sentinel providers (AIP-60 §2/§3/§6).
 *
 * Per tick: for every pollable sentinel (`active` or `orphaned` — the
 * provider-side watch is never cancelled just because a session died, the
 * PR is still real), resolve its provider, `poll()` new events, dedupe via
 * the store's persisted `seen` window, filter against `spec.match` (OR
 * semantics across clauses — design contract change: a spec now watches ANY
 * of several `{subject, types?}` clauses, not just one), and land each match
 * into the target session's AIP-46 inbox via
 * `sessions.sendMessage` IN-PROCESS (`relation: "system"`, `kind: "notice"`),
 * ack'ing the provider only once the whole batch has been handled (at-least-
 * once — a redelivered event is a no-op via `seen`).
 *
 * Dead session: `sendMessage` throws `SessionNotAliveError` -> resume via the
 * SAME `isSessionAlive`/`restartSession` hooks `inbound-router.ts` uses, and
 * retry once; otherwise the event is appended to
 * `~/.agentproto/sentinels-parked.jsonl` and the sentinel is marked
 * `orphaned`.
 *
 * Push providers (`webhook`) have no `poll()`: the daemon's inbound route
 * hands their parsed events to `deliverPushed`, which runs the SAME
 * per-event pipeline (seen -> match -> deliver -> markSeen -> lifetime) so
 * dedup, `until` and dead-session handling behave identically to polling.
 *
 * Cadence: 15s while any pollable sentinel had an event in the last 10 min,
 * 60s otherwise (design §3) — a self-rescheduling `setTimeout` rather than
 * `setInterval` so the interval can adapt tick to tick.
 */

import { resolve, dirname, join } from "node:path"
import { homedir } from "node:os"
import { mkdirSync, appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs"

import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import {
  createDeliveryBatcher,
  levelFromDecision,
  levelToTier,
  shadowDeliveryGrant,
  shouldApplyDelivery,
  type DeliveryApplyConfig,
  type DeliveryBatcher,
  type DeliveryGrantDecider,
  type Envelope,
  type LedgerLine,
  type LedgerOutcome,
  type Tier,
} from "@agentproto/delivery"

import type { MessageUrgency, SendMessageResult, SessionMessage } from "./local-types.js"
import { sentinelPlatform } from "./platform.js"
import type { RetirementFields } from "./local-types.js"
import type {
  Sentinel,
  SentinelStatus,
  SentinelStore,
  SentinelWebhookSecret,
  SentinelWebhookTargetAtRest,
} from "./sentinel-store.js"
// A VALUE import (not `import type`): the runtime scopes the rotation window.
import { WEBHOOK_SECRET_ROTATION_WINDOW_MS } from "./sentinel-store.js"
import {
  createCancelTombstoneStore,
  defaultCancelTombstonePath,
  type CancelTombstoneStore,
} from "./sentinel-cancel-tombstones.js"
import {
  createSentinelQuarantine,
  defaultSentinelQuarantinePath,
  type SentinelQuarantine,
} from "./sentinel-quarantine.js"
import {
  createSentinelWebhookOutbox,
  type SentinelWebhookOutboxOptions,
  type SentinelWebhookOutbox,
  type SentinelWebhookOutboxRow,
} from "./sentinel-webhook-outbox.js"
import type { DeliveryReplay } from "./platform.js"
import { coalesceKeyFor } from "./sentinel-coalesce.js"
import { createDeliveryDedupe } from "./sentinel-delivery-dedupe.js"
import type { FeedRecord, FeedRegistry } from "./sentinel-feeds.js"
import { createFeedPoller, feedFallbackActive, type FeedPoller, type FeedSnapshotAdapter } from "./sentinel-feed-poller.js"
import { isStaleCiEvent, trackHead } from "./sentinel-head-tracker.js"
import {
  RecentKeys,
  classifySentinelEvent,
  recordSentinelTriageKey,
  sentinelEnvelopeFor,
} from "./sentinel-triage.js"
import {
  deliveryPreferenceFor,
  type SentinelEvent,
  type SentinelMatchClause,
  type SentinelPollResult,
  type SentinelProviderHandle,
} from "./sentinel-providers/types.js"

// ── Constants ─────────────────────────────────────────────────────────

const DEFAULT_ACTIVE_INTERVAL_MS = 15_000
const DEFAULT_IDLE_INTERVAL_MS = 60_000
const DEFAULT_HOT_WINDOW_MS = 10 * 60 * 1000
const POLL_BATCH_LIMIT = 50

const CLOSED_SUBJECTS_CAP = 500

/** Statuses whose provider-side watch stays live — the sentinel keeps
 *  polling even while `orphaned` (design §2: "the provider-side watch is
 *  never cancelled just because a session died"). */
const POLLABLE_STATUSES: ReadonlySet<SentinelStatus> = new Set(["active", "orphaned"])

const URGENCY_RANK: Record<MessageUrgency, number> = {
  fyi: 0,
  "next-turn": 1,
  steer: 2,
  interrupt: 3,
}

/** `urgency`, lowered to `cap` when above it (a `drop` cap reads as `fyi`:
 *  capping never drops). */
function capUrgency(urgency: MessageUrgency, cap: Tier): MessageUrgency {
  const ceiling: MessageUrgency = cap === "drop" ? "fyi" : cap
  return URGENCY_RANK[urgency] > URGENCY_RANK[ceiling] ? ceiling : urgency
}

function agentprotoHome(): string {
  return process.env.AGENTPROTO_HOME ?? join(homedir(), ".agentproto")
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

interface DeliveryOutcome {
  outcome: LedgerOutcome
  messageId?: string
  routedTo?: string
}

/** What `sendMessage` did. Missing fields (a structural test double) mean the
 *  send resolved without a refusal, so it delivered. */
function outcomeOfSendResult(result: SendMessageResult | undefined): LedgerOutcome {
  if (result?.refused !== undefined) return "dropped"
  if (result?.queued === true) return "queued"
  if (result?.delivered?.via === "inbox") return "inbox"
  return "delivered"
}

// ── Matching (design §4 — type/subject grammar; contract change — `match`
// clauses, OR semantics) ──────────────────────────────────────────────

function effectiveTypes(clause: SentinelMatchClause, provider: SentinelProviderHandle): string[] {
  return clause.types && clause.types.length > 0 ? clause.types : provider.defaultTypes(clause.subject)
}

/** `*` is the only wildcard — matches any run of characters, same
 *  expressiveness the design's `types`/subject globs need. */
function matchesGlob(pattern: string, value: string): boolean {
  if (pattern === value) return true
  if (!pattern.includes("*")) return false
  const escaped = pattern
    .split("*")
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*")
  return new RegExp(`^${escaped}$`).test(value)
}

/** A clause subject ending in `*` prefix-matches any of the event's
 *  `subjects`; otherwise it must appear exactly. */
function matchesSubject(clauseSubject: string, eventSubjects: readonly string[]): boolean {
  if (clauseSubject.endsWith("*")) {
    const prefix = clauseSubject.slice(0, -1)
    return eventSubjects.some(s => s.startsWith(prefix))
  }
  return eventSubjects.includes(clauseSubject)
}

function clauseMatches(
  clause: SentinelMatchClause,
  event: SentinelEvent,
  provider: SentinelProviderHandle,
): boolean {
  const types = effectiveTypes(clause, provider)
  return types.some(t => matchesGlob(t, event.type)) && matchesSubject(clause.subject, event.subjects)
}

/** OR across `spec.match`: the event matches the sentinel if ANY clause
 *  matches. */
function eventMatchesSpec(
  sentinel: Sentinel,
  event: SentinelEvent,
  provider: SentinelProviderHandle,
): boolean {
  return sentinel.spec.match.some(clause => clauseMatches(clause, event, provider))
}

/** Envelope trimmed to fit the AIP-46 `data` cap — drop the provider's raw
 *  projection first (the biggest variable part), then fall back to a bare
 *  identity stub. */
function trimEventForEnvelope(event: SentinelEvent): Record<string, unknown> {
  const byteSize = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), "utf8")
  const maxBytes = sentinelPlatform().messages.maxMessageDataBytes
  const full: Record<string, unknown> = { ...event }
  if (byteSize(full) <= maxBytes) return full
  const trimmed = { ...full, data: { truncated: true } }
  if (byteSize(trimmed) <= maxBytes) return trimmed
  return { id: event.id, type: event.type, subject: event.subject, summary: event.summary, truncated: true }
}

/** A park whose journal write failed: the event is NOT parked. Thrown by
 *  `parkOrThrow` and never retried or re-parked by a surrounding catch. */
class ParkWriteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ParkWriteError"
  }
}

/** A batch flush where only SOME items failed: the others reached a final
 *  outcome (delivered, parked, retargeted...) and were booked. `failed` lists
 *  exactly the items that were neither delivered nor parked, so the caller
 *  never parks, counts or delivers a handled item a second time. */
class BatchFlushError<T> extends Error {
  readonly failed: readonly T[]
  constructor(failed: readonly T[], message: string) {
    super(message)
    this.name = "BatchFlushError"
    this.failed = failed
  }
}

// ── Public surface ────────────────────────────────────────────────────

/** The slice of `SessionsRegistry` the runtime needs — structural so this
 *  module stays unit-testable without a full registry (same shape as
 *  `supervisor-notify.ts`'s `SupervisorNotifyRegistry`). */
export interface SentinelRuntimeRegistry {
  sendMessage(
    msg: SessionMessage,
    opts?: { source?: string; origin?: string; allowInterrupt?: boolean; coalesceKey?: string },
  ): Promise<SendMessageResult>
}

/** What the sentinel needs to know about a target session to decide whether
 *  it may be revived: the retirement fields (see `isRetired`), its parent,
 *  and the end of its `continuedTo` chain when one exists. */
export interface SentinelSessionInfo extends Omit<RetirementFields, "endedReason"> {
  endedReason?: string
  parentSessionId?: string
  /** End of the target's `continuedTo` chain (a row that still exists). */
  successorId?: string
}

export interface SentinelRuntimeOptions {
  store: SentinelStore
  registry: SentinelRuntimeRegistry
  /** Resolve a sentinel's provider slug to a live handle — the daemon wires
   *  this to `resolveSentinelProvider` + the sentinel creds store; tests
   *  wire it directly to a `createFakeSentinelProvider()` instance. */
  resolveProvider: (slug: string) => Promise<SentinelProviderHandle | null>
  /** Same hook `inbound-router.ts` uses (`index.ts`'s `isSessionAlive`). */
  isSessionAlive: (sessionId: string) => boolean
  /** Same hook `inbound-router.ts` uses (`index.ts`'s `restartInboundSession`). */
  restartSession: (sessionId: string) => Promise<string>
  /** Looks up a session's end reason + parent. When the target ended with a
   *  deliberate outcome (`operator-completed`, `steward-*`, `operator-stopped`)
   *  the sentinel never resumes it — the notice goes to the parent (if alive)
   *  or is parked. Omitted → every dead target is resumed (legacy). */
  sessionInfo?: (sessionId: string) => SentinelSessionInfo | undefined
  /** Poll cadence while "hot" (an event landed within `hotWindowMs`).
   *  Default 15s. */
  activeIntervalMs?: number
  /** Poll cadence otherwise. Default 60s. */
  idleIntervalMs?: number
  /** Window that counts as "hot". Default 10 minutes. */
  hotWindowMs?: number
  /** Override for the parked-event journal (tests). Default
   *  `~/.agentproto/sentinels-parked.jsonl`. */
  parkedPath?: string
  /** Append-only delivery ledger (tests). Default
   *  `~/.agentproto/delivery-ledger.jsonl`. */
  ledgerPath?: string
  nowMs?: () => number
  log?: (line: string) => void
  /** Override persist path for the webhook outbox (tests). Default
   *  `~/.agentproto/sentinel-webhook-outbox.json`. Present ⇒ persisted. */
  outboxPath?: string
  /** DI boundary (not module fakes): replaces W-A's `deliverEventEnvelope`
   *  as the outbox's POST boundary. When given (and `outboxPath` is not),
   *  outbox disk persistence defaults OFF — tests must not sweep the
   *  operator's real outbox file. */
  deliverEvent?: SentinelWebhookOutboxOptions["deliverEvent"]
  /** Force the outbox's disk persistence on/off explicitly. */
  outboxPersist?: boolean
  /** Rotation window for the dual-sign delivery. Default 10 min. */
  secretRotationWindowMs?: number
  /** Host journal hook for webhook targets: called just before a matched event
   *  is enqueued. Returns the `cursor` to put in the envelope (the safe
   *  watermark) and the event's journal position, or undefined for none. */
  webhookStamp?: (sentinelId: string, event: SentinelEvent) => { cursor: string | null; seq?: number } | undefined
  /** Host observer: every event offered to a live sentinel that it has not
   *  seen yet, before clause filtering and delivery. A retried delivery offers
   *  the same event again and several sentinels can watch one subject, so the
   *  host deduplicates. It must return at once; a throw is logged and ignored. */
  onEvent?: (event: SentinelEvent) => void
  /** Poison-item quarantine JSONL (tests). Default
   *  `~/.agentproto/sentinel-quarantine.jsonl`; in-memory when the outbox is
   *  non-persistent (`deliverEvent` without `outboxPath`, or
   *  `outboxPersist: false`) so tests never touch the operator's file. */
  quarantinePath?: string
  /** Cancel-tombstone file (tests). Same default/persistence rule as
   *  `quarantinePath`: `~/.agentproto/sentinel-cancel-tombstones.json`. */
  cancelTombstonePath?: string
  /** Feed registry holding the natural-key dedup window (AIP-60, feeds).
   *  Absent = no natural-key dedup: events are deduplicated by id only. */
  feeds?: FeedRegistry
  /** The shared fallback poller of a feed (AIP-60 feeds, plan §E7). When set
   *  (with `feeds`), the watchers of one feed are served by ONE snapshot
   *  poll per feed per minute — never a poll per sentinel — and only while
   *  the feed's push cannot carry the events (`degraded`/`recovering`/
   *  `poll-only`, or no push subscription). `snapshotProviderSlug` names the
   *  provider able to snapshot a feed's scope (GitHub: `local-gh`); a source
   *  with no snapshot is skipped, never simulated. Absent: sentinels poll
   *  individually, as before. */
  feedPoller?: {
    snapshotProviderSlug?: string
    /** Overrides the slug-based adapter (tests, or a source with a snapshot
     *  of its own). */
    snapshotAdapter?(feed: FeedRecord): FeedSnapshotAdapter | undefined | Promise<FeedSnapshotAdapter | undefined>
    minIntervalMs?: number
    hourlyCapPerSource?: number
  }
  /** The daemon `delivery.apply` switch, read fresh per event. Absent or
   *  empty ⇒ the sentinel's classified decision is only observed (today's
   *  behaviour); an enabled type has its level APPLIED to the target
   *  urgency, and a level-0 event is dropped without a send. */
  apply?: () => DeliveryApplyConfig | undefined
  /** Shadow grant decider for ledger observation (tests / future
   *  enforcement). Omitted → the capability-based shadow decider. */
  grantDecide?: DeliveryGrantDecider
}

export interface SentinelRuntime {
  /** Re-attaches every pollable sentinel to its provider, then starts the
   *  poll timer. Startup ALSO runs the `until.at` expiry sweep and resumes
   *  every persisted webhook outbox row (by exact stored bytes). */
  start(): Promise<void>
  stop(): void
  /** Redeliver parked events (`sentinels-parked.jsonl`) whose sentinel now has
   *  a reachable target, then drop them from the journal so each is delivered
   *  once. With a session id: only sentinels targeting it (call it when that
   *  session registers/starts). Without: every sentinel whose target changed
   *  since its last successful replay (each poll tick does this, which also
   *  covers boot and out-of-band retargets; a failed replay is retried).
   *  Resolves to the number redelivered. */
  replayParked(sessionId?: string): Promise<number>
  /** Re-attach every pollable sentinel to its provider (what `start` does at
   *  boot): a push sentinel whose attach was tolerated without an address picks
   *  its subscription up once the address is back. */
  reattach(): Promise<void>
  /** Force one poll tick across every poll-capable, pollable sentinel —
   *  used by tests and (later) `sentinel_poll_now`. With a feed poller
   *  wired, the tick also runs the feeds' shared fallback (≤ 1 snapshot per
   *  feed per minute, floor respected). */
  pollOnce(): Promise<void>
  /** The shared fallback poller of the feeds (AIP-60 feeds), when wired.
   *  `sentinel_poll_now` reaches a feed through it. */
  readonly feedPoller?: FeedPoller
  /** Deliver every pending per-target batch now. Windows normally flush on
   *  their own timer; this is the explicit drain used by tests and shutdown. */
  flushBatches(): Promise<void>
  /** Deliver events a push provider already parsed + verified (the
   *  `/inbound/sentinel-<hookKey>` route) to one sentinel, through the same
   *  dedup/match/lifetime pipeline the poll loop uses. `failed: true` means a
   *  delivery threw and was NOT marked seen — the caller should answer 5xx so
   *  the sender can redeliver. Unknown or non-live sentinels are a no-op. */
  deliverPushed(sentinelId: string, events: readonly SentinelEvent[]): Promise<{ delivered: number; failed: boolean }>
  /** The persisted outbox behind every `target.kind === "webhook"` sentinel —
   *  rows in, terminal-state acks out (see `sentinel-webhook-outbox.ts`). */
  readonly webhookOutbox: SentinelWebhookOutbox
  /** Poison polled items (could not be parsed into events) recorded before
   *  their cursor was acknowledged. Identifiers + error only — no payload. */
  readonly quarantine: SentinelQuarantine
  /** Persisted remote-deletion intents (keyed by provider + remote id) behind
   *  every unwatch/unsubscribe/expiry; swept each tick and at start. */
  readonly cancelTombstones: CancelTombstoneStore
}

export function createSentinelRuntime(opts: SentinelRuntimeOptions): SentinelRuntime {
  const { store } = opts
  const nowMs = opts.nowMs ?? Date.now
  const log = opts.log ?? ((line: string): void => console.warn(line))
  const activeIntervalMs = opts.activeIntervalMs ?? DEFAULT_ACTIVE_INTERVAL_MS
  const idleIntervalMs = opts.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS
  const hotWindowMs = opts.hotWindowMs ?? DEFAULT_HOT_WINDOW_MS
  const parkedPath = opts.parkedPath ?? resolve(agentprotoHome(), "sentinels-parked.jsonl")
  const ledgerPath = opts.ledgerPath ?? resolve(agentprotoHome(), DELIVERY_LEDGER_FILE)
  const recentTriageKeys = new RecentKeys()
  /** One event id reaches one target session once, across every sentinel
   *  (see `sentinel-delivery-dedupe.ts`). */
  const deliveryDedupe = createDeliveryDedupe({ nowMs })

  // ── Shared fallback poller of the feeds (AIP-60 feeds, plan §E7) ────

  const feedPoller: FeedPoller | undefined =
    opts.feedPoller && opts.feeds
      ? createFeedPoller({
          feeds: opts.feeds,
          snapshotAdapter: async feed => {
            const o = opts.feedPoller!
            if (o.snapshotAdapter) return o.snapshotAdapter(feed)
            const slug = o.snapshotProviderSlug
            if (!slug || feed.source !== "github") return undefined
            const provider = await opts.resolveProvider(slug)
            if (!provider?.snapshotPoll) return undefined
            return { snapshotPoll: provider.snapshotPoll }
          },
          deliver: (sentinelId, events) => deliverPushed(sentinelId, events, { parkFailures: true }),
          subscriberAlive: id => {
            const s = store.get(id)
            return !!s && POLLABLE_STATUSES.has(s.status)
          },
          ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
          ...(opts.feedPoller.minIntervalMs !== undefined ? { minIntervalMs: opts.feedPoller.minIntervalMs } : {}),
          ...(opts.feedPoller.hourlyCapPerSource !== undefined ? { hourlyCapPerSource: opts.feedPoller.hourlyCapPerSource } : {}),
          log: line => log(line),
        })
      : undefined

  /** Event ids held in an open batch window, so a second poll tick never
   *  re-enqueues the same envelope before its flush finished. */
  const pendingBatchKeys = new Set<string>()

  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight = false

  // ── Natural-key dedup (AIP-60, feeds) ───────────────────────────────

  /** The feed and natural keys of an event, when its provider declares both
   *  capabilities and a registry is wired. */
  function naturalOf(
    sentinel: Sentinel,
    provider: SentinelProviderHandle,
    event: SentinelEvent,
  ): { feed: string; keys: readonly string[] } | undefined {
    if (!opts.feeds || !provider.feedKey || !provider.naturalKey) return undefined
    try {
      const feed = provider.feedKey(sentinel.spec)
      const keys = feed ? provider.naturalKey(event) : undefined
      return feed && keys && keys.length > 0 ? { feed, keys } : undefined
    } catch (err) {
      log(`[sentinel-runtime] natural key failed for ${sentinel.id}: ${describeError(err)}`)
      return undefined
    }
  }

  /** First of the three dedup checks (before the per-sentinel `seen` and the
   *  journal): the fact is a duplicate when every one of its keys was already
   *  offered to this sentinel, whichever path (push, poll, catch-up) brought it. */
  function isNaturalDuplicate(sentinel: Sentinel, provider: SentinelProviderHandle, event: SentinelEvent): boolean {
    const natural = naturalOf(sentinel, provider, event)
    return !!natural && natural.keys.every(k => opts.feeds!.hasNatural(natural.feed, k, sentinel.id))
  }

  /** `store.markSeen` plus the natural-key window, at the moment the event is
   *  settled (delivered, filtered, or dropped as noise) and never before. */
  function markSeenNatural(sentinelId: string, provider: SentinelProviderHandle, event: SentinelEvent): void {
    store.markSeen(sentinelId, event.id)
    const sentinel = store.get(sentinelId)
    const natural = sentinel ? naturalOf(sentinel, provider, event) : undefined
    if (!natural) return
    try {
      opts.feeds!.ensure(natural.feed)
      for (const k of natural.keys) opts.feeds!.markNatural(natural.feed, k, [sentinelId])
    } catch (err) {
      log(`[sentinel-runtime] natural window write failed for ${sentinelId}: ${describeError(err)}`)
    }
  }

  // ── Parking (dead, unresumable session) ─────────────────────────────

  /** The feed delivery pass in flight, per sentinel: parks made during it are
   *  counted here, so a feed delivery can show them in `lastError` (dead
   *  target or failure). Present only for the span of one pass (scoped, never
   *  fed by a push or poll delivery). */
  const feedPass = new Map<string, { count: number; reason: string }>()

  /** Append one event to the journal. Returns `true` only when the line was
   *  durably written; a caller that books the event as handled must check. */
  function parkEvent(sentinel: Sentinel, event: SentinelEvent, reason: string, replay = true): boolean {
    try {
      mkdirSync(dirname(parkedPath), { recursive: true })
      const line = JSON.stringify({
        sentinelId: sentinel.id,
        event,
        reason,
        ...(replay ? {} : { replay: false }),
        ts: new Date(nowMs()).toISOString(),
      })
      appendFileSync(parkedPath, line + "\n", { mode: 0o600 })
      const pass = replay ? feedPass.get(sentinel.id) : undefined
      if (pass) {
        pass.count++
        pass.reason = reason
      }
      return true
    } catch (err) {
      log(`[sentinel-runtime] failed to park event for ${sentinel.id}: ${describeError(err)}`)
      return false
    }
  }

  /** An in-place park that must not be lost: a failed journal append throws,
   *  so the event stays unseen (the poll keeps it, the feed path holds it
   *  under its bounded hold) instead of being booked as parked. */
  function parkOrThrow(sentinel: Sentinel, event: SentinelEvent, reason: string): void {
    if (!parkEvent(sentinel, event, reason)) throw new ParkWriteError(`parking journal write failed for ${sentinel.id}; event ${event.id} not parked`)
  }

  /** Sentinels the replay can still reach with a journal entry: one read of
   *  the journal for the whole pass. An entry of a removed, expired or
   *  non-session watch is never replayed, so it does not count. */
  function journalHeld(): Set<string> {
    const held = new Set<string>()
    let raw: string
    try {
      raw = readFileSync(parkedPath, "utf8")
    } catch {
      return held
    }
    const reachable = new Map<string, boolean>()
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as { sentinelId?: string; event?: unknown; replay?: boolean }
        const id = entry.sentinelId
        // Same filter as `replayParkedNow`: a line without an event is never replayed.
        if (!id || !entry.event || entry.replay === false || held.has(id)) continue
        let ok = reachable.get(id)
        if (ok === undefined) {
          ok = store.get(id)?.spec.target.kind === "session" && isDeliverableLive(id)
          reachable.set(id, ok)
        }
        if (ok) held.add(id)
      } catch {
        // an unreadable line is not an entry
      }
    }
    return held
  }

  /** Clear the "parked for replay" error of every watch the journal no longer
   *  holds anything replayable for (delivered, dropped as duplicates, removed,
   *  expired or retargeted away). Reads the journal once, and only when some
   *  watch carries such an error. */
  function settleFeedErrors(): void {
    const parked = store.list().filter(s => s.lastError?.startsWith(FEED_DELIVERY_ERROR) && s.lastError.includes("parked for replay"))
    if (parked.length === 0) return
    const held = journalHeld()
    for (const s of parked) if (!held.has(s.id)) store.update(s.id, { lastError: "" })
  }

  function markOrphaned(sentinel: Sentinel): void {
    const current = store.get(sentinel.id)
    if (current && current.status !== "orphaned") store.update(sentinel.id, { status: "orphaned" })
  }

  // ── Expiry (plan §4 W-B task 2 — consulted BEFORE every phase that can
  // deliver; until-at was previously applied only AFTER an event crossed
  // the whole pipeline, so an expired sub could deliver its first post-
  // expiry event and an idle expired sub never expired) ───────────────

  /** Pure `until` consultation — never mutates. Sweep callers flip status. */
  function isExpiredSpec(sentinel: Sentinel): boolean {
    // The record's own hard cap (the wiring sweep also removes it): a
    // persisted `expiresAt` gates delivery exactly like `until.at`.
    if (sentinelPlatform().lifecycle.isExpiresAtReached(sentinel.expiresAt, nowMs())) return true
    return sentinel.spec.until.kind === "at" && nowMs() >= sentinel.spec.until.ms
  }

  /** The gate a delivery-capable phase consults: gone or expired — no. */
  function isDeliverableLive(sentinelId: string): boolean {
    const current = store.get(sentinelId)
    return current !== undefined && current.status !== "expired" && !isExpiredSpec(current)
  }

  /** Startup + per-tick sweep: flip every expired-but-still-active sentinel
   *  to `status: "expired"` ("ended:expired") and cancel its provider-side
   *  watch. */
  async function sweepExpiredSentinels(): Promise<number> {
    let swept = 0
    for (const sentinel of store.list()) {
      if (sentinel.status === "active" && isExpiredSpec(sentinel)) {
        await expireSentinel(sentinel)
        swept++
      }
    }
    if (swept > 0) log(`[sentinel-runtime] expiry sweep: ${swept} sentinel(s) flipped to expired`)
    return swept
  }

  async function expireSentinel(sentinel: Sentinel): Promise<void> {
    if (store.get(sentinel.id)?.status !== "expired") {
      store.update(sentinel.id, { status: "expired" })
    }
    try {
      // Persisted intent + retry: a failed remote delete converges in the sweep.
      await cancelTombstones.cancel(sentinel.handle)
    } catch (err) {
      log(`[sentinel-runtime] expiry cancel failed for ${sentinel.id}: ${describeError(err)}`)
    }
  }

  // ── Webhook fire path (plan §4 W-B task 3 — persisted outbox owns the
  // delivery; ack-after-terminal only) ────────────────────────────────

  const outboxPersistent =
    opts.outboxPersist ?? (opts.outboxPath !== undefined || opts.deliverEvent === undefined)
  const quarantinePath = opts.quarantinePath ?? (outboxPersistent ? defaultSentinelQuarantinePath() : undefined)
  const quarantine = createSentinelQuarantine({
    ...(quarantinePath !== undefined ? { filePath: quarantinePath } : {}),
    nowMs,
  })

  const cancelTombstonePath =
    opts.cancelTombstonePath ?? (outboxPersistent ? defaultCancelTombstonePath() : undefined)
  const cancelTombstones = createCancelTombstoneStore({
    ...(cancelTombstonePath !== undefined ? { filePath: cancelTombstonePath } : {}),
    resolveProvider: opts.resolveProvider,
    // A live local watch that owns the remote makes the tombstone stale.
    isRemoteInUse: (provider, remoteId) =>
      store.list().some(s => s.provider === provider && s.handle.remoteId === remoteId && s.status !== "expired"),
    nowMs,
    log,
  })

  const outbox = createSentinelWebhookOutbox({
    ...(opts.outboxPath !== undefined ? { filePath: opts.outboxPath } : {}),
    nowMs,
    ...(opts.outboxPersist !== undefined ? { persist: opts.outboxPersist } : {}),
    ...(opts.deliverEvent !== undefined ? { deliverEvent: opts.deliverEvent } : {}),
    log,
    /** Signing secrets for the stored `{url, secretRef}` target — dual-sign
     *  while the rotation window from `rotatedAt` is open. */
    secretsFor: (sentinelId: string): DeliveryReplay | null => {
      const sentinel = store.get(sentinelId)
      const target = sentinel?.spec.target
      if (!sentinel || target?.kind !== "webhook") return null
      const stored: SentinelWebhookSecret | undefined = store.getSentinelSecret(
        (target as unknown as SentinelWebhookTargetAtRest).secretRef,
      )
      if (!stored) return null
      const windowMs = opts.secretRotationWindowMs ?? WEBHOOK_SECRET_ROTATION_WINDOW_MS
      const secretsOut = [stored.secret]
      if (stored.prevSecret && stored.rotatedAt !== undefined && nowMs() - stored.rotatedAt < windowMs) {
        secretsOut.push(stored.prevSecret)
      }
      // The subscription id IS the sentinel id (what `events/subscribe` returned to the client).
      const subId = sentinelId
      return { subId, callbackUrl: target.url, secrets: secretsOut }
    },
    /** Expiry gate consulted BEFORE every dispatch (plan §4 W-B task 2b). */
    isExpired: (sentinelId: string): boolean => !isDeliverableLive(sentinelId),
    /** Ack-at-least-once, only after the row reached terminal status. */
    onTerminal: (sentinelId: string, row: SentinelWebhookOutboxRow): void => {
      void ackAfterTerminalRow(sentinelId, row)
    },
  })

  async function ackAfterTerminalRow(sentinelId: string, row: SentinelWebhookOutboxRow): Promise<void> {
    const sentinel = store.get(sentinelId)
    if (!sentinel) return // removed mid-flight — nothing to ack
    if (store.isSeen(sentinelId, row.eventId)) return

    store.markSeen(sentinelId, row.eventId)
    const updated = store.get(sentinelId)
    if (!updated) return
    store.update(sentinelId, { eventCount: updated.eventCount + 1, lastEventTs: nowMs() })
    const withEvent = row as unknown as { event?: SentinelEvent }
    const event = withEvent.event
    if (!event) return
    const provider = await opts.resolveProvider(sentinel.provider)
    if (!provider) return
    const current = store.get(sentinelId)
    if (current) {
      if (current.spec.until.kind === "subject_terminal") {
        checkSubjectTerminalExpiry(current, event)
        const latest = store.get(sentinelId)
        if (latest) await applyLifetime(latest, event, provider)
      } else {
        await applyLifetime(current, event, provider)
      }
    }
  }

  // ── Delivery ─────────────────────────────────────────────────────────

  function buildMessage(
    sentinel: Sentinel,
    event: SentinelEvent,
    sessionId: string,
    urgency: MessageUrgency,
  ): SessionMessage {
    // The EVENT's own subject, not the matching clause's (which may be a
    // `*` prefix template) — contract change: `correlationId` names the
    // concrete thing that happened, so `inbox_wait {correlationId}` means
    // "anything on this exact PR/issue/etc", regardless of which clause's
    // wildcard let it through.
    const scheme = event.subject.split(":")[0] || sentinel.provider
    return sentinelPlatform().messages.createSessionMessage({
      to: sessionId,
      from: { relation: "system" },
      kind: "notice",
      urgency,
      correlationId: `sentinel:${event.subject}`,
      text: `[${scheme}] ${event.summary}`,
      data: trimEventForEnvelope(event),
    })
  }

  /** Another live sentinel already delivers `subject` to `targetId`? */
  function hasLiveWatchFor(targetId: string, subject: string, exceptId: string): boolean {
    return store
      .list()
      .some(
        s =>
          s.id !== exceptId &&
          POLLABLE_STATUSES.has(s.status) &&
          s.spec.target.kind === "session" &&
          s.spec.target.sessionId === targetId &&
          s.spec.match.some(m => m.subject === subject),
      )
  }

  /** The target cannot be written to and has no successor: hand the notice to
   *  its live parent and re-target the sentinel there, so the watch survives
   *  its executor. If the parent already watches the same subject (auto-link
   *  gives it its own sentinel), drop this duplicate instead of pointing a
   *  second watch at the parent. Returns false when there is no live parent
   *  to take it. */
  async function retargetToLiveParent(
    sentinel: Sentinel,
    event: SentinelEvent,
    msg: SessionMessage,
    parentId: string | undefined,
    oneShot?: { textPrefix: string },
  ): Promise<DeliveryOutcome | null> {
    const target = sentinel.spec.target
    if (target.kind !== "session" || !parentId || parentId === target.sessionId) return null
    if (!opts.isSessionAlive(parentId)) return null
    // Same retirement check the dead-session path uses: `isSessionAlive` is a
    // pid probe and reads "alive" for a pid-less retired row.
    const parentInfo = opts.sessionInfo?.(parentId)
    if (parentInfo && sentinelPlatform().lifecycle.isRetired(parentInfo)) return null

    if (hasLiveWatchFor(parentId, event.subject, sentinel.id)) {
      try {
        await cancelTombstones.cancel(sentinel.handle, () => store.remove(sentinel.id))
      } catch (err) {
        log(`[sentinel-runtime] failed to drop duplicate sentinel ${sentinel.id}: ${describeError(err)}`)
        store.remove(sentinel.id)
      }
      return { outcome: "duplicate", routedTo: parentId }
    }

    const key = coalesceKeyFor(event)
    // Keep the notice's own level: the forward is a re-address, not a
    // downgrade. The one-shot only adds context to the text.
    const forwarded: SessionMessage = oneShot
      ? { ...msg, to: parentId, text: `${oneShot.textPrefix}${msg.text}` }
      : { ...msg, to: parentId }
    // Another sentinel already handed the parent this very event: re-target
    // the watch, but never send the parent a second copy. The re-point still
    // happens on purpose: `hasLiveWatchFor` above found no exact-subject twin
    // on the parent, so the copy came from a differently scoped sentinel (a
    // wildcard or multi-subject one) that need not match this sentinel's
    // later events. Leaving the target on the dead child would re-run this
    // dead-session path on every event; per-event dedupe keeps any overlap
    // down to one copy.
    const firstCopy = deliveryDedupe.claim(parentId, event.id, sentinel.id)
    if (firstCopy) {
      try {
        await opts.registry.sendMessage(forwarded, {
          source: "sentinel",
          origin: sentinel.id,
          ...(key ? { coalesceKey: key } : {}),
        })
      } catch (err) {
        deliveryDedupe.release(parentId, event.id, sentinel.id)
        if (!sentinelPlatform().messages.isSessionNotAlive(err)) throw err
        return null
      }
    }
    store.update(sentinel.id, {
      spec: {
        ...sentinel.spec,
        target: { ...target, sessionId: parentId },
        ...(sentinel.spec.group !== undefined ? { group: parentId } : {}),
      },
    })
    const current = store.get(sentinel.id)
    if (current && current.status === "orphaned") store.update(sentinel.id, { status: "active" })
    if (!firstCopy) return { outcome: "duplicate", routedTo: parentId }
    return {
      outcome: "retargeted",
      routedTo: parentId,
      ...(forwarded.id ? { messageId: forwarded.id } : {}),
    }
  }

  /** The target was closed on purpose: never resume it. Hand the notice to
   *  its live parent and re-target the sentinel there; with no live parent,
   *  park it in the journal. The forward keeps the notice's own level (owner
   *  decision) and only adds a context prefix. */
  async function routeAroundClosedSession(
    sentinel: Sentinel,
    event: SentinelEvent,
    msg: SessionMessage,
    sessionId: string,
    info: SentinelSessionInfo,
  ): Promise<DeliveryOutcome> {
    const retargeted = await retargetToLiveParent(sentinel, event, msg, info.parentSessionId, {
      textPrefix: `[for closed session ${sessionId}] `,
    })
    if (retargeted) return retargeted
    parkOrThrow(
      sentinel,
      event,
      `session ${sessionId} retired (${info.endedReason ?? (info.archived ? "archived" : "superseded")}); not resuming, no live parent`,
    )
    markOrphaned(sentinel)
    return { outcome: "parked" }
  }

  /** The target was superseded: deliver to the end of its `continuedTo`
   *  chain and re-target the sentinel there. A dead successor is revived only
   *  if it is not itself retired. */
  async function deliverToSuccessor(
    sentinel: Sentinel,
    event: SentinelEvent,
    msg: SessionMessage,
    sessionId: string,
    successorId: string,
    replayed = false,
  ): Promise<DeliveryOutcome> {
    const target = sentinel.spec.target
    if (target.kind !== "session") return { outcome: "dropped" }
    try {
      let to = successorId
      if (!opts.isSessionAlive(successorId)) {
        const succInfo = opts.sessionInfo?.(successorId)
        if (replayed) {
          // A replayed event is a record of the past, never a reason to start a session.
          parkOrThrow(sentinel, event, `session ${sessionId} superseded by ${successorId}, which is not alive (replayed event, not resuming)`)
          markOrphaned(sentinel)
          return { outcome: "parked" }
        }
        if (!succInfo || sentinelPlatform().lifecycle.isRetired(succInfo)) {
          parkOrThrow(sentinel, event, `session ${sessionId} superseded by ${successorId}, which is not alive`)
          markOrphaned(sentinel)
          return { outcome: "parked" }
        }
        to = await opts.restartSession(successorId)
      }
      const firstCopy = deliveryDedupe.claim(to, event.id, sentinel.id)
      if (firstCopy) {
        try {
          await opts.registry.sendMessage({ ...msg, to }, { source: "sentinel", origin: sentinel.id })
        } catch (err) {
          deliveryDedupe.release(to, event.id, sentinel.id)
          throw err
        }
      }
      store.update(sentinel.id, {
        spec: { ...sentinel.spec, target: { ...target, sessionId: to } },
      })
      const current = store.get(sentinel.id)
      if (current && current.status === "orphaned") store.update(sentinel.id, { status: "active" })
      if (!firstCopy) return { outcome: "duplicate", routedTo: to }
      return {
        outcome: "retargeted",
        routedTo: to,
        ...(msg.id ? { messageId: msg.id } : {}),
      }
    } catch (err) {
      // A failed journal write above is final: no second attempt under a
      // misleading reason.
      if (err instanceof ParkWriteError) throw err
      parkOrThrow(sentinel, event, describeError(err))
      markOrphaned(sentinel)
      return { outcome: "parked" }
    }
  }

  async function handleDeadSession(
    sentinel: Sentinel,
    event: SentinelEvent,
    msg: SessionMessage,
  ): Promise<DeliveryOutcome> {
    const target = sentinel.spec.target
    if (target.kind !== "session") return { outcome: "dropped" }
    const sessionId = target.sessionId
    const replayed = event.replayed === true

    const info = opts.sessionInfo?.(sessionId)
    if (info && sentinelPlatform().lifecycle.isRetired(info)) {
      // Retired (closed on purpose / archived / superseded): never revived,
      // in place or under a new id. Its notices go to the successor when
      // there is one, else to the parent / the parking journal.
      if (info.successorId) {
        return deliverToSuccessor(sentinel, event, msg, sessionId, info.successorId, replayed)
      }
      return routeAroundClosedSession(sentinel, event, msg, sessionId, info)
    }

    // The retirement check above runs first on purpose: sendMessage already
    // decided by STATUS that the target is dead, and `isSessionAlive` is a
    // pid probe that reads "alive" for a pid-less row — consulting it first
    // would park a superseded target instead of forwarding to its successor.
    if (opts.isSessionAlive(sessionId)) {
      // sendMessage reported not-alive on a session our own liveness check
      // still sees as alive (a race) — park rather than spin retrying.
      parkOrThrow(sentinel, event, "session reported alive but sendMessage rejected it")
      markOrphaned(sentinel)
      return { outcome: "parked" }
    }

    if (replayed) {
      // AIP-60 (feeds): a replayed event only triggers the delivery step. It
      // never restarts a dead session; it waits in the parking journal for the
      // session to come back (the journal is replayed when it registers).
      parkOrThrow(sentinel, event, `session ${sessionId} is not alive; replayed event, not resuming`)
      markOrphaned(sentinel)
      return { outcome: "parked" }
    }

    try {
      const resumedId = await opts.restartSession(sessionId)
      const resumedMsg: SessionMessage = resumedId === sessionId ? msg : { ...msg, to: resumedId }
      await opts.registry.sendMessage(resumedMsg, { source: "sentinel", origin: sentinel.id })
      if (resumedId !== sessionId) {
        store.update(sentinel.id, {
          spec: { ...sentinel.spec, target: { ...target, sessionId: resumedId } },
        })
      }
      const current = store.get(sentinel.id)
      if (current && current.status === "orphaned") store.update(sentinel.id, { status: "active" })
      return {
        outcome: "revived",
        ...(resumedId !== sessionId ? { routedTo: resumedId } : {}),
        ...(msg.id ? { messageId: msg.id } : {}),
      }
    } catch (err) {
      const retargeted = await retargetToLiveParent(sentinel, event, msg, info?.parentSessionId).catch(() => null)
      if (retargeted) return retargeted
      parkOrThrow(sentinel, event, describeError(err))
      markOrphaned(sentinel)
      return { outcome: "parked" }
    }
  }

  // ── Per-target batching ─────────────────────────────────────────────
  //
  // `target.batchMs > 0` holds every prepared delivery for that session for
  // the window and flushes the whole burst through ONE `sendMessage`, so a
  // burst of sentinel envelopes starts one turn instead of one per envelope.
  // The default is 0: each envelope follows the original path below byte for
  // byte.

  type TriageOutcome = ReturnType<typeof classifySentinelEvent>

  interface PreparedDelivery {
    sentinel: Sentinel
    event: SentinelEvent
    provider: SentinelProviderHandle
    targetSessionId: string
    /** Urgency actually used for delivery: the target's own, or the
     *  classified tier when `applied`. */
    targetUrgency: MessageUrgency
    /** Whether the daemon delivery.apply switch adopted the classification. */
    applied: boolean
    /** Applied level 0: observed, ledgered, never sent. */
    dropped: boolean
    batchMs: number
    envelope: SentinelEvent & Envelope
    triage?: TriageOutcome
    effectiveTriage: TriageOutcome
    eventTs?: string
    repeatKey?: string
    msg: SessionMessage
    key?: string
  }

  function batchKey(sentinelId: string, eventId: string): string {
    return `${sentinelId}\u0000${eventId}`
  }

  function batchMsOf(target: Sentinel["spec"]["target"]): number {
    return target.kind === "session" ? (target.batchMs ?? 0) : 0
  }

  const batcher: DeliveryBatcher<PreparedDelivery> = createDeliveryBatcher<PreparedDelivery>({
    flush: (target, items) => flushBatch(target, items),
    onError: (target, _items, err) =>
      log(`[sentinel-runtime] batch flush for ${target} failed: ${describeError(err)}`),
  })

  function safeShouldApply(
    read: (() => DeliveryApplyConfig | undefined) | undefined,
    type: string,
  ): boolean {
    if (!read) return false
    try {
      return shouldApplyDelivery(read(), type)
    } catch (err) {
      // The switch must never block delivery.
      log(`[sentinel-runtime] delivery.apply unavailable: ${describeError(err)}`)
      return false
    }
  }

  function prepareDelivery(
    sentinel: Sentinel,
    event: SentinelEvent,
    provider: SentinelProviderHandle,
    target: Extract<Sentinel["spec"]["target"], { kind: "session" }>,
  ): PreparedDelivery {
    const now = nowMs()
    const envelope = sentinelEnvelopeFor(event)
    let triage: TriageOutcome | undefined
    try {
      triage = classifySentinelEvent(envelope, {
        target: target.sessionId,
        sentinelId: sentinel.id,
        now,
        recent: recentTriageKeys,
      })
    } catch (err) {
      // Observation only: triage must never block delivery.
      log(`[sentinel-runtime] triage failed: ${describeError(err)}`)
    }
    const effectiveTriage = triage ?? { decision: "wake" as const, rule: "default" as const }
    // The switch is the only thing that changes DELIVERY: the classification
    // itself is never recomputed here. Not applied ⇒ target urgency exactly
    // as before.
    const applied = safeShouldApply(opts.apply, envelope.type)
    const level = levelFromDecision(effectiveTriage.decision)
    const tier = applied ? levelToTier(level) : undefined
    // A level-0 tier is the applied drop, never a target urgency.
    const classified: MessageUrgency = tier === undefined || tier === "drop" ? target.urgency : tier
    // A superseded CI event (see sentinel-head-tracker.ts) is about a commit
    // that is no longer the PR head: it carries `levelHint: 1` and the GitHub
    // `superseded` classifier ranks it level 1, but with delivery.apply off
    // (the default) the classification is only observed. Being stale is a
    // fact, not a learned preference, so its level caps the target urgency
    // either way: it never wakes anyone.
    const targetUrgency: MessageUrgency = isStaleCiEvent(envelope)
      ? capUrgency(classified, levelToTier(envelope.levelHint ?? 1))
      : classified
    const key = coalesceKeyFor(event)
    return {
      sentinel,
      event,
      provider,
      targetSessionId: target.sessionId,
      targetUrgency,
      applied,
      dropped: applied && level === 0,
      batchMs: target.batchMs ?? 0,
      envelope,
      ...(triage !== undefined ? { triage } : {}),
      effectiveTriage,
      ...(typeof event.time === "string" && event.time.length > 0 ? { eventTs: event.time } : {}),
      ...(envelope.repeatKey !== undefined ? { repeatKey: envelope.repeatKey } : {}),
      msg: buildMessage(
        sentinel,
        event,
        target.sessionId,
        targetUrgency,
      ),
      ...(key !== undefined ? { key } : {}),
    }
  }

  /** One line per (envelope, target), written only once the outcome is
   *  known. The hash chain (`prev`) is the NEXT PR. */
  function writeLedgerFor(prepared: PreparedDelivery, outcome: DeliveryOutcome): void {
    const line: LedgerLine = {
      ts: new Date(nowMs()).toISOString(),
      producer: "sentinel",
      subscriptionId: prepared.sentinel.id,
      target: { kind: "session", id: prepared.targetSessionId },
      eventId: prepared.event.id,
      type: prepared.event.type,
      subject: prepared.event.subject,
      ...(prepared.eventTs !== undefined ? { eventTs: prepared.eventTs } : {}),
      ...(prepared.repeatKey !== undefined ? { repeatKey: prepared.repeatKey } : {}),
      level: levelFromDecision(prepared.effectiveTriage.decision),
      cap: 3,
      rule: prepared.effectiveTriage.rule,
      applied: prepared.applied,
      grant: shadowDeliveryGrant({
        producer: prepared.provider,
        subject: prepared.event.subject,
        target: prepared.targetSessionId,
        ...(opts.grantDecide !== undefined ? { decide: opts.grantDecide } : {}),
      }),
      outcome: outcome.outcome,
      ...(outcome.routedTo !== undefined ? { routedTo: outcome.routedTo } : {}),
      ...(outcome.messageId !== undefined ? { messageId: outcome.messageId } : {}),
    }
    appendLedgerLine(ledgerPath, line)
  }

  function recordTriage(prepared: PreparedDelivery): void {
    if (!prepared.triage) return
    try {
      recordSentinelTriageKey(prepared.envelope, {
        target: prepared.targetSessionId,
        now: nowMs(),
        recent: recentTriageKeys,
      })
    } catch (err) {
      log(`[sentinel-runtime] triage record failed: ${describeError(err)}`)
    }
  }

  /** The per-event send path used both directly (batchMs 0) and as the
   *  dead-session fallback for a combined batch send. Never writes the ledger. */
  async function attemptSend(prepared: PreparedDelivery): Promise<DeliveryOutcome> {
    try {
      const result = await opts.registry.sendMessage(prepared.msg, {
        source: "sentinel",
        origin: prepared.sentinel.id,
        ...(prepared.key ? { coalesceKey: prepared.key } : {}),
      })
      recordTriage(prepared)
      return {
        outcome: outcomeOfSendResult(result),
        ...(prepared.msg.id ? { messageId: prepared.msg.id } : {}),
      }
    } catch (err) {
      if (sentinelPlatform().messages.isSessionNotAlive(err)) {
        return handleDeadSession(prepared.sentinel, prepared.event, prepared.msg)
      }
      // The target row is gone altogether (deleted/GC'd, not merely ended):
      // nothing to resume and nobody to route to. Rethrowing here leaves the
      // event unseen, so the sentinel re-delivers it every poll forever and
      // never reaches its terminal event — park it and orphan the sentinel.
      if (
        opts.sessionInfo &&
        !opts.isSessionAlive(prepared.targetSessionId) &&
        !opts.sessionInfo(prepared.targetSessionId)
      ) {
        parkOrThrow(prepared.sentinel, prepared.event, `target session ${prepared.targetSessionId} no longer exists`)
        markOrphaned(prepared.sentinel)
        return { outcome: "parked" }
      }
      throw err
    }
  }

  /** Move the per-event bookkeeping that processEvents normally does inline
   *  to the moment a batched delivery actually landed. */
  async function bookkeepPrepared(prepared: PreparedDelivery): Promise<void> {
    // A replayed event counts like a live one on purpose: it is a fact the
    // watch is about (a replayed terminal event must still end a
    // `subject_terminal` watch), only its delivery differs.
    pendingBatchKeys.delete(batchKey(prepared.sentinel.id, prepared.event.id))
    const current = store.get(prepared.sentinel.id)
    if (!current) return
    markSeenNatural(current.id, prepared.provider, prepared.event)
    const updated = store.update(current.id, {
      eventCount: current.eventCount + 1,
      lastEventTs: nowMs(),
    })
    if (updated) await applyLifetime(updated, prepared.event, prepared.provider)
  }

  function highestUrgency(items: readonly PreparedDelivery[]): MessageUrgency {
    let highest: MessageUrgency = "fyi"
    for (const item of items) {
      if (URGENCY_RANK[item.targetUrgency] > URGENCY_RANK[highest]) highest = item.targetUrgency
    }
    return highest
  }

  /** ONE message for a burst. A single item keeps its original message
   *  (correlationId, data and coalesce key included); two or more become a
   *  compact digest naming each event's own text. */
  function buildBatchMessage(target: string, items: readonly PreparedDelivery[]): SessionMessage {
    if (items.length === 1) return items[0]!.msg
    const maxBytes = sentinelPlatform().messages.maxMessageDataBytes
    const events = items.map(item => trimEventForEnvelope(item.event))
    const replayed = items.every(item => item.event.replayed === true)
    const fullData: Record<string, unknown> = { batch: true, count: items.length, events, ...(replayed ? { replayed: true } : {}) }
    const data =
      Buffer.byteLength(JSON.stringify(fullData), "utf8") <= maxBytes
        ? fullData
        : { batch: true, count: items.length, events: [], truncated: true, ...(replayed ? { replayed: true } : {}) }
    const text = [`[sentinel] ${items.length} ${replayed ? "replayed " : ""}updates:`, ...items.map(item => item.msg.text)].join("\n")
    return sentinelPlatform().messages.createSessionMessage({
      to: target,
      from: { relation: "system" },
      kind: "notice",
      urgency: highestUrgency(items),
      text,
      data,
    })
  }

  async function flushBatch(target: string, items: readonly PreparedDelivery[]): Promise<void> {
    const primary = buildBatchMessage(target, items)
    let result: SendMessageResult | undefined
    try {
      result = await opts.registry.sendMessage(primary, {
        source: "sentinel",
        origin: items.length === 1 ? items[0]!.sentinel.id : "sentinel:batch",
        ...(items.length === 1 && items[0]!.key ? { coalesceKey: items[0]!.key } : {}),
      })
    } catch (err) {
      if (sentinelPlatform().messages.isSessionNotAlive(err)) {
        // The target died between the burst and its flush. Fall back to the
        // per-event path so revive/retarget/park behave exactly as they do
        // without batching.
        const failed: PreparedDelivery[] = []
        for (const item of items) {
          try {
            writeLedgerFor(item, await attemptSend(item))
            await bookkeepPrepared(item)
          } catch (itemError) {
            writeLedgerFor(item, { outcome: "dropped" })
            pendingBatchKeys.delete(batchKey(item.sentinel.id, item.event.id))
            deliveryDedupe.release(item.targetSessionId, item.event.id, item.sentinel.id)
            log(`[sentinel-runtime] ${item.sentinel.id} batched delivery failed: ${describeError(itemError)}`)
            failed.push(item)
          }
        }
        // The items that did not reach a final outcome go back to the caller
        // (a feed delivery holds its cursor for them, the poll re-offers them).
        if (failed.length > 0) throw new BatchFlushError(failed, `${failed.length} of ${items.length} batched deliveries failed`)
        return
      }
      if (opts.sessionInfo && !opts.isSessionAlive(target) && !opts.sessionInfo(target)) {
        const notParked: PreparedDelivery[] = []
        for (const item of items) {
          if (!parkEvent(item.sentinel, item.event, `target session ${target} no longer exists`)) {
            // Journal write failed: the event is not parked, so free it for the next offer.
            notParked.push(item)
            writeLedgerFor(item, { outcome: "dropped" })
            pendingBatchKeys.delete(batchKey(item.sentinel.id, item.event.id))
            deliveryDedupe.release(item.targetSessionId, item.event.id, item.sentinel.id)
            continue
          }
          // Parked and journaled: book it like any parked event (seen, counted),
          // so neither the poll nor the caller parks it a second time.
          markOrphaned(item.sentinel)
          writeLedgerFor(item, { outcome: "parked" })
          await bookkeepPrepared(item)
        }
        if (notParked.length > 0) throw new BatchFlushError(notParked, `parking journal write failed for ${notParked.length} of ${items.length} events`)
        return
      }
      for (const item of items) {
        writeLedgerFor(item, { outcome: "dropped" })
        pendingBatchKeys.delete(batchKey(item.sentinel.id, item.event.id))
        deliveryDedupe.release(item.targetSessionId, item.event.id, item.sentinel.id)
      }
      throw err
    }

    const outcome: DeliveryOutcome = {
      outcome: outcomeOfSendResult(result),
      ...(primary.id ? { messageId: primary.id } : {}),
    }
    for (const item of items) {
      recordTriage(item)
      writeLedgerFor(item, outcome)
      await bookkeepPrepared(item)
    }
  }

  function enqueueBatch(prepared: PreparedDelivery): void {
    if (prepared.dropped) {
      // An applied drop never joins the batch: bookkeep it now so the poll
      // can acknowledge the cursor, and ledger the drop.
      recordTriage(prepared)
      writeLedgerFor(prepared, { outcome: "dropped" })
      void bookkeepPrepared(prepared).catch(err => {
        log(`[sentinel-runtime] dropped-event bookkeeping failed: ${describeError(err)}`)
      })
      return
    }
    if (!deliveryDedupe.claim(prepared.targetSessionId, prepared.event.id, prepared.sentinel.id)) {
      // Another sentinel already delivered (or holds) this event for the same
      // session: acknowledge it here without a second copy in the batch.
      writeLedgerFor(prepared, { outcome: "duplicate" })
      void bookkeepPrepared(prepared).catch(err => {
        log(`[sentinel-runtime] duplicate-event bookkeeping failed: ${describeError(err)}`)
      })
      return
    }
    const key = batchKey(prepared.sentinel.id, prepared.event.id)
    // An applied level-0 event (above) is booked immediately; the poll cursor
    // still holds one tick on purpose, so the provider re-serves the already
    // seen batch once and the dedup (`isSeen`) skips it.
    pendingBatchKeys.add(key)
    void batcher.enqueue(prepared.targetSessionId, prepared.batchMs, prepared).catch(err => {
      pendingBatchKeys.delete(key)
      deliveryDedupe.release(prepared.targetSessionId, prepared.event.id, prepared.sentinel.id)
      log(`[sentinel-runtime] batch enqueue failed: ${describeError(err)}`)
    })
  }

  async function deliverEvent(
    sentinel: Sentinel,
    event: SentinelEvent,
    provider: SentinelProviderHandle,
  ): Promise<void> {
    const target = sentinel.spec.target
    // Defensive only: `SentinelStore.create` already rejects any target
    // kind other than "session" (`SentinelTargetNotImplementedError`), so a
    // persisted sentinel never actually reaches this branch - narrows the
    // type for `target.sessionId`/`target.urgency` below.
    if (target.kind !== "session") return
    const prepared = prepareDelivery(sentinel, event, provider, target)
    if (prepared.dropped) {
      // Applied drop: the event is observed and ledgered, never delivered.
      recordTriage(prepared)
      writeLedgerFor(prepared, { outcome: "dropped" })
      return
    }
    if (!deliveryDedupe.claim(prepared.targetSessionId, event.id, sentinel.id)) {
      // Another sentinel watching the same subject for the same session
      // already delivered this event: one copy per session, not per sentinel.
      // Resolving normally lets processEvents mark it seen and run lifetime.
      writeLedgerFor(prepared, { outcome: "duplicate" })
      return
    }
    try {
      const outcome = await attemptSend(prepared)
      writeLedgerFor(prepared, outcome)
    } catch (err) {
      // Not delivered: the event stays unseen and is retried, by this
      // sentinel or another one watching the same session.
      deliveryDedupe.release(prepared.targetSessionId, event.id, sentinel.id)
      writeLedgerFor(prepared, { outcome: "dropped" })
      throw err
    }
  }

  // ── Lifetime (design §2 — `until`; contract change — `subject_terminal`
  // with multiple `match` clauses expires only once EVERY clause's subject
  // has seen a terminal event) ─────────────────────────────────────────

  /** Records which of `sentinel.spec.match`'s clause subjects this terminal
   *  event satisfies, then reports whether ALL of them now have. A
   *  single-clause spec expires on that one clause's first terminal event —
   *  same behaviour as before `match` supported fan-out. */
  function checkSubjectTerminalExpiry(sentinel: Sentinel, event: SentinelEvent): boolean {
    if (event.terminal !== true) return false
    const satisfied = sentinel.spec.match
      .map(clause => clause.subject)
      .filter(subject => matchesSubject(subject, event.subjects))
    if (satisfied.length === 0) return false

    const merged = new Set([...sentinel.terminalSubjects, ...satisfied])
    store.update(sentinel.id, { terminalSubjects: [...merged] })

    const allSubjects = sentinel.spec.match.map(clause => clause.subject)
    return allSubjects.every(subject => merged.has(subject))
  }

  async function applyLifetime(
    sentinel: Sentinel,
    event: SentinelEvent,
    provider: SentinelProviderHandle,
  ): Promise<void> {
    const until = sentinel.spec.until
    let expire: boolean
    switch (until.kind) {
      case "subject_terminal":
        expire = checkSubjectTerminalExpiry(sentinel, event)
        break
      case "count":
        expire = sentinel.eventCount >= until.n
        break
      case "at":
        expire = nowMs() >= until.ms
        break
      case "never":
        expire = false
        break
    }
    if (!expire) return
    store.update(sentinel.id, { status: "expired" })
    try {
      await provider.cancel(sentinel.handle)
    } catch (err) {
      log(`[sentinel-runtime] cancel failed for ${sentinel.id}: ${describeError(err)}`)
    }
  }

  // ── Closed subjects (merged/closed PR) ──────────────────────────────

  /** Maintains `closedSubjects` from the event stream and reports whether
   *  `event.subject` is closed AFTER this event (a terminal event closes its
   *  own subject; a `.reopened` event reopens it). Only subjects the spec
   *  actually watches are tracked. */
  function trackClosure(sentinel: Sentinel, event: SentinelEvent): boolean {
    const closed = sentinel.closedSubjects ?? []
    const isClosed = closed.includes(event.subject)
    if (event.terminal === true) {
      if (isClosed || !sentinel.spec.match.some(c => matchesSubject(c.subject, event.subjects))) return isClosed
      const next = [...closed, event.subject].slice(-CLOSED_SUBJECTS_CAP)
      store.update(sentinel.id, { closedSubjects: next })
      return true
    }
    if (isClosed && event.type.endsWith(".reopened")) {
      store.update(sentinel.id, { closedSubjects: closed.filter(s => s !== event.subject) })
      return false
    }
    return isClosed
  }

  // ── Shared per-event pipeline (poll + push) ─────────────────────────

  /** A replay group that was not sent: free its batch keys and its delivery
   *  claims, so the next attempt (by this sentinel or another one watching
   *  the same session) delivers it. */
  function unholdReplayGroup(items: readonly PreparedDelivery[]): void {
    for (const item of items) {
      pendingBatchKeys.delete(batchKey(item.sentinel.id, item.event.id))
      deliveryDedupe.release(item.targetSessionId, item.event.id, item.sentinel.id)
    }
  }

  /** Prefix of the `lastError` a feed delivery failure leaves on a watcher. */
  const FEED_DELIVERY_ERROR = "feed delivery failed: "

  async function processEvents(
    sentinelId: string,
    provider: SentinelProviderHandle,
    events: readonly SentinelEvent[],
    /** `parkFailures`: the events come from a feed snapshot shared by every
     *  watcher of a repository, whose cursor moves on. A delivery failure to
     *  THIS watcher's session then parks the event in the durable journal
     *  (retried by the replay every tick) instead of halting, so one failing
     *  watcher never holds the others' cursor. */
    mode: { parkFailures?: boolean } = {},
  ): Promise<{
    haltedOnError: boolean
    delivered: number
    stoppedEarly: boolean
    heldForBatch: boolean
    lastFailure?: string
  }> {
    let haltedOnError = false
    let lastFailure: string | undefined
    /** Park an event whose delivery failed, and book it like a parked one. */
    const parkFailed = async (cur: Sentinel, event: SentinelEvent, err: unknown): Promise<boolean> => {
      lastFailure = describeError(err)
      // Not journaled: the event stays unseen and the failure halts, so the
      // cursor is held (bounded) and the next tick offers it again.
      if (!parkEvent(cur, event, `delivery failed: ${lastFailure}`)) return false
      markSeenNatural(cur.id, provider, event)
      const latest = store.get(cur.id) ?? cur
      const updated = store.update(cur.id, { eventCount: latest.eventCount + 1, lastEventTs: nowMs() })
      if (updated) await applyLifetime(updated, event, provider)
      return true
    }
    let stoppedEarly = false
    let heldForBatch = false
    let delivered = 0
    /** Replayed events of this sentinel, delivered as one notice after the loop. */
    const replayGroup: PreparedDelivery[] = []

    for (const incoming of events) {
      let current = store.get(sentinelId)
      if (!current) {
        stoppedEarly = true // removed mid-batch
        break
      }
      if (!POLLABLE_STATUSES.has(current.status)) {
        stoppedEarly = true // paused/expired/error — stop watching
        break
      }

      // Ingress expiry gate (poll and push alike) — plan §4 W-B task 2a:
      // an event that arrives after `until.at` must not create a
      // delivery-capable row (or a parked notice); flip first, then stop.
      if (isExpiredSpec(current)) {
        await expireSentinel(current)
        stoppedEarly = true
        break
      }

      if (isNaturalDuplicate(current, provider, incoming)) {
        // Same fact already delivered through another path: drop it, and
        // remember its id so the exact-id guard answers next time.
        store.markSeen(current.id, incoming.id)
        continue
      }
      if (store.isSeen(current.id, incoming.id)) continue
      if (pendingBatchKeys.has(batchKey(current.id, incoming.id))) {
        // Still waiting on its flush: not delivered yet, so the poll must not ack it.
        heldForBatch = true
        continue
      }

      try {
        opts.onEvent?.(incoming)
      } catch (err) {
        log(`[sentinel-runtime] event observer failed: ${describeError(err)}`)
      }

      // Superseded-head marking (webhook, agentpush and poll alike): a CI
      // event whose sha is a KNOWN superseded sha of its PR is marked and
      // demoted to fyi, never dropped; an unknown sha is unchanged (fail
      // open). Runs before the per-clause `types` filter so a sentinel whose
      // types omit `pull_request.*` still learns heads from the events its
      // provider delivers anyway.
      const tracked = trackHead(incoming, current.prHeads)
      const event = tracked.event
      if (tracked.heads) current = store.update(current.id, { prHeads: tracked.heads }) ?? current

      const closedNow = trackClosure(current, event)
      if (closedNow && !event.terminal) {
        // Post-merge/close noise (a check_suite failing after the merge):
        // journal it, never wake or resume anything for it.
        if (!parkEvent(current, event, `subject ${event.subject} already closed`, false)) {
          // Not journaled: leave it unseen so the next offer retries it.
          haltedOnError = true
          break
        }
        markSeenNatural(current.id, provider, event)
        continue
      }

      if (!eventMatchesSpec(current, event, provider)) {
        // Filtered out, not a delivery attempt — still mark it seen so it's
        // never reconsidered on a later tick. Only the exact id: a filtered
        // event never reached the subscriber, so it must not stand for the
        // fact (a sibling event type sharing the key could still match).
        store.markSeen(current.id, event.id)
        continue
      }

      if (current.spec.target.kind === "webhook") {
        // Webhook fire path: the persisted outbox owns the delivery; the
        // event is acked (markSeen / counters / lifetime) ONLY once its
        // outbox row reaches terminal status. Enqueue idempotently dedups.
        try {
          const stamp = opts.webhookStamp?.(current.id, event)
          await outbox.enqueue({ sentinelId: current.id, event, ...(stamp ? { stamp } : {}) })
        } catch (err) {
          // Don't mark seen — row bookkeeping blew; leave the at-least-once
          // promise to the dedup/outbox key on the next tick.
          log(`[sentinel-runtime] webhook enqueue failed: ${describeError(err)}`)
          haltedOnError = true
          break
        }
        continue
      }

      const target = current.spec.target
      if (target.kind === "session" && batchMsOf(target) > 0) {
        try {
          enqueueBatch(prepareDelivery(current, event, provider, target))
        } catch (err) {
          // Nothing was held: treat it exactly like a delivery failure so the
          // event is retried on the next tick.
          log(`[sentinel-runtime] ${current.id} batch preparation failed: ${describeError(err)}`)
          if (mode.parkFailures) {
            if (await parkFailed(current, event, err)) continue
          }
          haltedOnError = true
          break
        }
        // Bookkeeping (markSeen / counters / lifetime) moves to the flush:
        // until the combined send lands, the event has not been delivered,
        // so the poll must not ack its cursor (at-least-once).
        heldForBatch = true
        delivered++
        continue
      }

      if (target.kind === "session" && event.replayed === true) {
        // Catch-up events for one sentinel travel as ONE message (AIP-60,
        // feeds): collected here, sent after the loop, then booked one by one.
        try {
          const prepared = prepareDelivery(current, event, provider, target)
          if (prepared.dropped) {
            recordTriage(prepared)
            writeLedgerFor(prepared, { outcome: "dropped" })
            // Same bookkeeping as a dropped event in a batch (count, lifetime).
            await bookkeepPrepared(prepared)
            continue
          }
          if (!deliveryDedupe.claim(prepared.targetSessionId, event.id, current.id)) {
            // The feed snapshot reaches every watcher of the feed: another
            // sentinel already delivered (or holds) this event for the same
            // session. Book it here, without a second copy.
            writeLedgerFor(prepared, { outcome: "duplicate" })
            await bookkeepPrepared(prepared)
            continue
          }
          pendingBatchKeys.add(batchKey(current.id, event.id))
          replayGroup.push(prepared)
        } catch (err) {
          log(`[sentinel-runtime] ${current.id} replay preparation failed: ${describeError(err)}`)
          if (mode.parkFailures) {
            if (await parkFailed(current, event, err)) continue
          }
          haltedOnError = true
          break
        }
        continue
      }

      try {
        await deliverEvent(current, event, provider)
      } catch (err) {
        // Do NOT mark seen: delivery did not complete (delivered OR parked
        // both resolve normally — see deliverEvent/handleDeadSession), so
        // this is a genuinely unhandled failure. Marking seen here would
        // dedupe the event out of every future redelivery attempt on the
        // next tick, silently losing it and breaking at-least-once.
        log(`[sentinel-runtime] ${current.id} delivery failed: ${describeError(err)}`)
        if (mode.parkFailures) {
          // Durable and retried by the journal replay: park, book it as
          // handled, and keep serving the later events of the snapshot.
          if (await parkFailed(current, event, err)) continue
        }
        haltedOnError = true
        break
      }
      markSeenNatural(current.id, provider, event)
      delivered++

      const updated = store.update(current.id, {
        eventCount: current.eventCount + 1,
        lastEventTs: nowMs(),
      })
      if (updated) await applyLifetime(updated, event, provider)
    }

    if (replayGroup.length > 0 && !stoppedEarly) {
      const first = replayGroup[0]!
      try {
        await flushBatch(first.targetSessionId, replayGroup)
        delivered += replayGroup.length
      } catch (err) {
        // Either the whole combined send failed (nothing was marked seen: all
        // items failed), or only some items did (`BatchFlushError`: the others
        // were delivered or parked and booked, and must not be touched again).
        const failedItems = err instanceof BatchFlushError ? (err.failed as readonly PreparedDelivery[]) : replayGroup
        delivered += replayGroup.length - failedItems.length
        unholdReplayGroup(failedItems)
        log(`[sentinel-runtime] ${first.sentinel.id} replayed delivery failed: ${describeError(err)}`)
        if (mode.parkFailures) {
          for (const item of failedItems) {
            const cur = store.get(item.sentinel.id)
            if (cur && !(await parkFailed(cur, item.event, err))) haltedOnError = true
          }
        } else {
          haltedOnError = true
        }
      }
    } else {
      unholdReplayGroup(replayGroup)
    }

    return { haltedOnError, delivered, stoppedEarly, heldForBatch, ...(lastFailure !== undefined ? { lastFailure } : {}) }
  }

  // ── Poll ──────────────────────────────────────────────────────────

  async function pollSentinel(sentinel: Sentinel): Promise<void> {
    const provider = await opts.resolveProvider(sentinel.provider)
    if (!provider || !provider.poll) return

    let result: SentinelPollResult
    try {
      result = await provider.poll(sentinel.handle, POLL_BATCH_LIMIT)
    } catch (err) {
      store.update(sentinel.id, { lastError: describeError(err) })
      return
    }

    // Every poison item in the batch is durably quarantined BEFORE the cursor
    // can be acknowledged: an ack lets the remote drop the row, so an
    // unrecorded one would be lost. If the quarantine write fails, the batch
    // is left un-acked and re-served next tick (a poison item must neither be
    // lost nor stall the later valid events — those still deliver below).
    let quarantineFailed = false
    for (const item of result.malformed ?? []) {
      try {
        quarantine.record({
          sentinelId: sentinel.id,
          provider: sentinel.provider,
          ...(sentinel.handle.remoteId !== undefined ? { remoteId: sentinel.handle.remoteId } : {}),
          item,
        })
      } catch (err) {
        quarantineFailed = true
        log(`[sentinel-runtime] quarantine write failed for ${sentinel.id}: ${describeError(err)}`)
      }
    }

    const { haltedOnError, stoppedEarly, heldForBatch } = await processEvents(sentinel.id, provider, result.events)

    // Ack only a fully-handled batch: every item at or before `cursor` is
    // delivered (outbox/session) or quarantined. A halted/stopped batch, or a
    // failed quarantine write, keeps the cursor where it was.
    // A batched event whose flush has not landed is not delivered yet: leave the
    // cursor so a failed flush is redelivered by the next poll. Once the flush
    // lands the event is seen and a later poll acks the whole batch.
    if (haltedOnError || stoppedEarly || quarantineFailed || heldForBatch) {
      if (quarantineFailed) store.update(sentinel.id, { lastError: "quarantine write failed; batch not acknowledged" })
      return
    }

    const latest = store.get(sentinel.id)
    if (latest) {
      if (provider.ack) {
        try {
          await provider.ack(latest.handle, result.cursor)
        } catch (err) {
          log(`[sentinel-runtime] ack failed for ${sentinel.id}: ${describeError(err)}`)
        }
      }
      store.update(sentinel.id, { handle: { ...latest.handle, cursor: result.cursor } })
    }
  }

  // ── Replay of parked events ─────────────────────────────────────────

  /** Last target session a replay successfully delivered to, per sentinel: a
   *  tick retries a sentinel only after its target changed (or the last
   *  attempt failed and so never set this). */
  const replayTried = new Map<string, string>()
  let replayChain: Promise<unknown> = Promise.resolve()

  function replayParked(sessionId?: string): Promise<number> {
    const run = replayChain.then(async () => {
      const n = await replayParkedNow(sessionId)
      settleFeedErrors()
      return n
    })
    replayChain = run.catch(() => undefined)
    return run
  }

  async function replayParkedNow(sessionId?: string): Promise<number> {
    let raw: string
    try {
      raw = readFileSync(parkedPath, "utf8")
    } catch {
      return 0
    }
    const eligible = new Map<string, boolean>()
    const isEligible = (sentinel: Sentinel): boolean => {
      const cached = eligible.get(sentinel.id)
      if (cached !== undefined) return cached
      const target = sentinel.spec.target
      let ok = target.kind === "session" && isDeliverableLive(sentinel.id)
      if (ok && target.kind === "session") {
        ok = sessionId !== undefined ? target.sessionId === sessionId : replayTried.get(sentinel.id) !== target.sessionId
      }
      eligible.set(sentinel.id, ok)
      return ok
    }

    const delivered: string[] = []
    const replayed = new Set<string>()
    const failed = new Set<string>()
    // Targets that refused as definitively not alive this pass: remembered so
    // the next no-arg tick does not retry (and log) the same dead target. A
    // restart / respawn of that session replays through the explicit path.
    const deadTargets = new Set<string>()
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      let entry: { sentinelId?: string; event?: SentinelEvent; replay?: boolean }
      try {
        entry = JSON.parse(line) as typeof entry
      } catch {
        continue
      }
      if (entry.replay === false || !entry.event || !entry.sentinelId) continue
      const sentinel = store.get(entry.sentinelId)
      const target = sentinel?.spec.target
      if (!sentinel || target?.kind !== "session" || !isEligible(sentinel)) continue
      if (!deliveryDedupe.claim(target.sessionId, entry.event.id, sentinel.id)) {
        // The same event was already replayed or delivered to this session
        // through another sentinel: drop the parked copy without a resend.
        delivered.push(line)
        continue
      }
      const key = coalesceKeyFor(entry.event)
      try {
        await opts.registry.sendMessage(buildMessage(sentinel, entry.event, target.sessionId, target.urgency), {
          source: "sentinel",
          origin: sentinel.id,
          ...(key ? { coalesceKey: key } : {}),
        })
      } catch (err) {
        deliveryDedupe.release(target.sessionId, entry.event.id, sentinel.id)
        failed.add(sentinel.id)
        eligible.set(sentinel.id, false) // target still unreachable; later entries would fail too
        if (sentinelPlatform().messages.isSessionNotAlive(err)) {
          deadTargets.add(sentinel.id)
          log(`[sentinel-runtime] parked replay for ${sentinel.id} paused: ${describeError(err)} (retried when the session comes back)`)
        } else {
          log(`[sentinel-runtime] parked replay for ${sentinel.id} failed: ${describeError(err)}`)
        }
        continue
      }
      replayed.add(sentinel.id)
      // No eventCount/lastEventTs/applyLifetime here on purpose: parking
      // happens inside deliverEvent, and processEvents then runs the normal
      // bookkeeping (markSeen, eventCount++, lastEventTs, applyLifetime) for
      // that event. Counting it again on replay would double-count `until:
      // { kind: "count" }` and expire the sentinel early; replay only re-sends
      // the message body.
      delivered.push(line)
      const current = store.get(sentinel.id)
      if (current && current.status === "orphaned") store.update(sentinel.id, { status: "active" })
    }
    // Record the attempted target ONLY after the sends succeeded. Recording it
    // before (or on failure) would make the next no-arg tick treat it as
    // unchanged and strand the event forever after a transient failure.
    if (sessionId === undefined) {
      for (const id of deadTargets) {
        const target = store.get(id)?.spec.target
        if (target?.kind === "session") replayTried.set(id, target.sessionId)
      }
      for (const id of replayed) {
        if (failed.has(id)) continue
        const target = store.get(id)?.spec.target
        if (target?.kind === "session") replayTried.set(id, target.sessionId)
      }
    }
    if (delivered.length === 0) return 0

    // Re-read so lines parked while the sends were in flight survive.
    // Compaction is safe within one process (no await between the re-read,
    // write and rename), but it is NOT coordinated with a second daemon
    // appending to the same journal under the same home; one daemon per home
    // is the supported deployment.
    try {
      const remaining = readFileSync(parkedPath, "utf8").split("\n").filter(l => l.trim())
      for (const line of delivered) {
        const at = remaining.indexOf(line)
        if (at >= 0) remaining.splice(at, 1)
      }
      const tmp = `${parkedPath}.tmp`
      writeFileSync(tmp, remaining.length > 0 ? remaining.join("\n") + "\n" : "", { mode: 0o600 })
      renameSync(tmp, parkedPath)
    } catch (err) {
      log(`[sentinel-runtime] failed to compact parked journal: ${describeError(err)}`)
    }
    return delivered.length
  }

  /** Feeds with a watcher that can receive a workflow run event whose subject
   *  is the repository itself (rebuilt by each `collectFeedWatchers`). */
  const feedsWantingRuns = new Set<string>()

  /** The pollable sentinels grouped by the feed their provider scopes them
   *  to. A sentinel whose provider declares a `feedKey` is owned by the
   *  feed's shared fallback poller from the tick on — never polled per
   *  sentinel again (AIP-60 feeds, plan §E7). `anyPollOnly` says whether any
   *  watcher's provider cannot push (`local-gh`): those watchers can only
   *  ever be served by a poll, so the feed is fallback-active for them even
   *  when its push is healthy. */
  async function collectFeedWatchers(pollable: readonly Sentinel[]): Promise<Map<string, { ids: string[]; anyPollOnly: boolean }>> {
    const groups = new Map<string, { ids: string[]; anyPollOnly: boolean }>()
    feedsWantingRuns.clear()
    for (const sentinel of pollable) {
      const provider = await opts.resolveProvider(sentinel.provider)
      const feedKey = provider?.feedKey?.(sentinel.spec)
      if (!feedKey) continue
      if (provider?.snapshotWants?.(sentinel.spec).workflowRuns) feedsWantingRuns.add(feedKey)
      // A poll-only watcher may be the first on a repo that never had a feed
      // record (nothing was ever delivered): the poller must see the feed.
      // Gated on the watcher being poll-only: an ensured subscription-less
      // feed would read as fallback-active and prompt an unnecessary
      // snapshot for a push provider's feed.
      if (provider?.capabilities.push !== true) opts.feeds?.ensure(feedKey)
      const group = groups.get(feedKey)
      if (group) {
        group.ids.push(sentinel.id)
        group.anyPollOnly = group.anyPollOnly || provider?.capabilities.push !== true
      } else {
        groups.set(feedKey, { ids: [sentinel.id], anyPollOnly: provider?.capabilities.push !== true })
      }
    }
    return groups
  }

  async function pollOnce(): Promise<void> {
    if (inFlight) return
    inFlight = true
    try {
      // Periodic sweep (plan §4 W-B task 2c): flip expired sentinels and
      // reap delivered / age-out pending webhook outbox rows.
      await sweepExpiredSentinels()
      await cancelTombstones.sweep().catch(err => log(`[sentinel-runtime] tombstone sweep failed: ${describeError(err)}`))
      outbox.sweep()
      await clearAwaitingLogin()
      await replayParked().catch(err => log(`[sentinel-runtime] parked replay failed: ${describeError(err)}`))
      const pollable = store.list().filter(s => POLLABLE_STATUSES.has(s.status))
      // Feed-level fallback first: ONE snapshot per feed serves every watcher
      // of that feed's scope, filtered per sentinel downstream. A feed the
      // poller owns is never polled per sentinel, whichever outcome the
      // poller had (polled, deferred at the floor, or errored into backoff).
      let feedOwned: Set<string> | undefined
      if (feedPoller) {
        try {
          const groups = await collectFeedWatchers(pollable)
          if (groups.size > 0) {
            feedOwned = new Set()
            for (const ids of groups.values()) for (const id of ids.ids) feedOwned.add(id)
            await feedPoller.tick({
              subscribersOf: feed => groups.get(feed.key)?.ids ?? [],
              fallbackActive: feed => feedFallbackActive(feed) || (groups.get(feed.key)?.anyPollOnly ?? false),
              snapshotHint: feed => ({ workflowRuns: feedsWantingRuns.has(feed.key) }),
            })
          }
        } catch (err) {
          // A poller failure (grouping, ensure, tick) must not starve the
          // sentinels: per-sentinel polling keeps running this tick.
          feedOwned = undefined
          log(`[sentinel-runtime] feed poller tick failed: ${describeError(err)}`)
        }
      }
      for (const sentinel of pollable) {
        if (feedOwned?.has(sentinel.id)) continue
        await pollSentinel(sentinel)
      }
    } finally {
      inFlight = false
    }
  }

  /** A watch waiting for a login turns `active` once its provider can watch. */
  async function clearAwaitingLogin(): Promise<void> {
    const checked = new Map<string, boolean>()
    for (const sentinel of store.list()) {
      if (!sentinel.awaitingLogin || !POLLABLE_STATUSES.has(sentinel.status)) continue
      let ready = checked.get(sentinel.provider)
      if (ready === undefined) {
        const provider = await opts.resolveProvider(sentinel.provider)
        ready = provider ? await provider.check().catch(() => false) : false
        checked.set(sentinel.provider, ready)
      }
      if (ready) store.update(sentinel.id, { awaitingLogin: "" })
    }
  }

  // ── Push ────────────────────────────────────────────────────────────

  /** Make a feed delivery failure visible on the watcher's record (what
   *  `sentinel_list` and `sentinel_poll_now` read), and clear it once a later
   *  delivery lands. A failure whose events were parked stays visible until
   *  the journal replay delivers them (see `replayParkedNow`). */
  function recordFeedDeliveryOutcome(
    sentinelId: string,
    halted: boolean,
    pass: { count: number; reason: string },
    failure: string | undefined,
  ): void {
    const current = store.get(sentinelId)
    if (!current) return
    if (halted || pass.count > 0) {
      const text = pass.count > 0 ? `${pass.count} event(s) parked for replay (${pass.reason})` : `will be retried${failure ? ` (${failure})` : ""}`
      store.update(sentinelId, { lastError: `${FEED_DELIVERY_ERROR}${text}` })
      return
    }
    // A "parked for replay" error is settled by the journal pass, not here.
    if (current.lastError?.startsWith(FEED_DELIVERY_ERROR) && !current.lastError.includes("parked for replay")) {
      store.update(sentinelId, { lastError: "" })
    }
  }

  /** Per-sentinel serial chain: two concurrent deliveries of the same event
   *  (a GitHub redelivery racing the original) must not both pass `isSeen`
   *  before either calls `markSeen`. */
  const pushChains = new Map<string, Promise<unknown>>()

  function deliverPushed(
    sentinelId: string,
    events: readonly SentinelEvent[],
    mode: { parkFailures?: boolean } = {},
  ): Promise<{ delivered: number; failed: boolean }> {
    const run = async (): Promise<{ delivered: number; failed: boolean }> => {
      const sentinel = store.get(sentinelId)
      if (!sentinel || !POLLABLE_STATUSES.has(sentinel.status)) return { delivered: 0, failed: false }
      // Ingress expiry gate for push-mode (plan §4 W-B task 2a).
      if (isExpiredSpec(sentinel)) {
        await expireSentinel(sentinel)
        return { delivered: 0, failed: false }
      }
      const provider = await opts.resolveProvider(sentinel.provider)
      if (!provider) return { delivered: 0, failed: false }
      const pass = mode.parkFailures ? { count: 0, reason: "" } : undefined
      if (pass) feedPass.set(sentinelId, pass)
      let result: Awaited<ReturnType<typeof processEvents>>
      try {
        result = await processEvents(sentinelId, provider, events, mode)
      } finally {
        if (pass) feedPass.delete(sentinelId)
      }
      const { haltedOnError, delivered, lastFailure } = result
      if (pass) recordFeedDeliveryOutcome(sentinelId, haltedOnError, pass, lastFailure)
      return { delivered, failed: haltedOnError }
    }
    const prev = pushChains.get(sentinelId) ?? Promise.resolve()
    const next = prev.then(run, run)
    const tail = next.catch(() => undefined)
    pushChains.set(sentinelId, tail)
    void tail.then(() => {
      if (pushChains.get(sentinelId) === tail) pushChains.delete(sentinelId)
    })
    return next
  }

  // ── Timer ─────────────────────────────────────────────────────────

  function currentIntervalMs(): number {
    const now = nowMs()
    const hot = store
      .list()
      .some(
        s =>
          POLLABLE_STATUSES.has(s.status) &&
          s.lastEventTs !== undefined &&
          now - s.lastEventTs < hotWindowMs,
      )
    return hot ? activeIntervalMs : idleIntervalMs
  }

  function scheduleNext(): void {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      void pollOnce()
        .catch(err => log(`[sentinel-runtime] unhandled poll error: ${describeError(err)}`))
        .finally(scheduleNext)
    }, currentIntervalMs())
  }

  // ── Re-attach (daemon restart) ───────────────────────────────────────

  async function reattachAll(): Promise<void> {
    const pollable = store.list().filter(s => POLLABLE_STATUSES.has(s.status))
    for (const sentinel of pollable) {
      const provider = await opts.resolveProvider(sentinel.provider)
      if (!provider) {
        store.update(sentinel.id, {
          status: "error",
          lastError: `unknown sentinel provider "${sentinel.provider}"`,
        })
        continue
      }
      const delivery = deliveryPreferenceFor(provider, activeIntervalMs)
      try {
        const handle = await provider.attach(sentinel.handle, delivery)
        store.update(sentinel.id, { handle })
      } catch (err) {
        store.update(sentinel.id, { status: "error", lastError: describeError(err) })
      }
    }
  }

  return {
    reattach: reattachAll,
    async start(): Promise<void> {
      await reattachAll()
      // Startup duties (plan §4 W-B tasks 2c + 3): flip anything already
      // past its `until.at`, then re-dispatch every persisted outbox row
      // by its exact stored bytes.
      await sweepExpiredSentinels()
      await cancelTombstones.sweep().catch(err => log(`[sentinel-runtime] tombstone sweep failed: ${describeError(err)}`))
      await outbox.dispatch()
      if (!timer) scheduleNext()
    },
    stop(): void {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      batcher.dispose()
      pendingBatchKeys.clear()
    },
    pollOnce,
    ...(feedPoller ? { feedPoller } : {}),
    async flushBatches(): Promise<void> {
      await batcher.flush()
    },
    replayParked,
    deliverPushed,
    webhookOutbox: outbox,
    quarantine,
    cancelTombstones,
  }
}
