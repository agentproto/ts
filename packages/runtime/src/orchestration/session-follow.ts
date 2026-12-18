/**
 * session-follow — wake a long-lived session (the FOLLOWER) when sessions it
 * did not necessarily spawn end a turn, await input, exit/crash, or get a PR
 * opened/merged. No polling: it hangs one `onAny` subscriber off the
 * in-process session event bus.
 *
 * Until now events only reached a parent (`supervisor-notify.ts`,
 * `notifyParentOnCrash`) or the owner of a PR sentinel. A follow is the
 * generic primitive: a SELECTOR (`sessionIds` / `all` / `cwdPrefix`, minus an
 * `exclude`) evaluated at EVENT time against the sessions that exist then, so
 * a session spawned later by anybody is covered automatically.
 *
 * Delivery mirrors `supervisor-notify.ts`: matched events are coalesced per
 * follower within `batchMs` into ONE daemon-attested system message
 * (`relation:"system"`, `kind:"notice"`, `urgency:"next-turn"`, or `"fyi"` per follow) through
 * `registry.sendMessage` — an idle follower runs it as its own turn now, a
 * busy one parks it in its prompt queue as a separate turn. It never
 * interrupts. The follower's own events are never delivered to itself, and
 * (by default) neither are its descendants'.
 *
 * Dead follower: first check whether a live replacement already exists —
 * either because the batch's follow(s) were re-pointed at a new follower
 * since the events were enqueued (`store.setFollower` / `upsert` by key), or
 * because the daemon's own lineage (`continuedTo`) already links to one —
 * and deliver the digest there instead of reviving anything. Only when no
 * replacement exists do we fall back to the `sentinel-runtime.ts` approach:
 * resume through the injected `restartSession` hook (never a
 * deliberately-closed one). Concurrent deliveries racing for the same dead
 * id share one in-flight revival, so a stale id is never resurrected twice.
 * Otherwise the digest parks in `~/.agentproto/follows-parked.jsonl` so the
 * events are not silently lost. The follow record is always kept.
 */

import { agentprotoHome } from "../agentproto-home.js"
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

import { DELIVERY_LEDGER_FILE, appendLedgerLine } from "@agentproto/delivery/ledger-writer"
import {
  computeLevel,
  createClassifierRegistry,
  levelFromDecision,
  shadowDeliveryGrant,
  type Classifier,
  type ClassifierRegistry,
  type Envelope,
  type Floor,
  type LedgerLine,
  type LedgerOutcome,
  type Level,
  shouldApplyDelivery,
  type DeliveryApplyConfig,
} from "@agentproto/delivery"

import type { ActivityRecord } from "./activity-projection.js"
import { readTranscriptTail } from "../sessions/index-store.js"
import { createSessionMessage, type SessionMessage } from "../messaging/session-message.js"
import type { SessionEvent, SessionEventBus } from "../sessions/event-bus.js"
import type { FollowEvent, FollowUrgency, SessionFollow, SessionFollowStore } from "./session-follow-store.js"
import { SessionNotAliveError, type DigestEntry, type QueuedDigest, type QueuedPrompt, type SessionDescriptor } from "../sessions/contract.js"
import { isExternalInboxOpen, isRetired, resolveSuccessor } from "../automation/session-retirement.js"
import { DELIBERATE_END_REASONS } from "../lifecycle/end-reason.js"
import {
  createSessionLifecycleClassifier,
  evaluateFollowEvent,
  followEnvelopeType,
  followFloor,
  triageEventFromEnvelope,
  triageFollowEvent,
  defaultFollowTriageConfig,
  type FollowTriageConfig,
  type TriageEvent,
  type TriageFacts,
  type TriageResult,
} from "./follow-triage.js"

/** Max characters of the per-line excerpt. */
export const FOLLOW_EXCERPT_MAX = 300
/** Max event lines in one digest; the rest collapse into a "+N more" line. */
export const FOLLOW_DIGEST_MAX_LINES = 40
/** Cap on retained events when queued digests merge (newest wins). */
export const FOLLOW_DIGEST_MERGE_MAX_ENTRIES = 50
/** A pr-merged whose real time is older than this is catch-up, not news: the
 *  projector re-asks the forge after every daemon restart (its verdict memo is
 *  in-memory), so PRs that merged days ago settle "now". Those are dropped,
 *  not delivered as new. */
export const FOLLOW_STALE_EVENT_MS = 24 * 60 * 60_000
const ANCESTOR_WALK_CAP = 32
const SEEN_PR_CAP = 500
const PR_SENT_CAP = 5000

/** The slice of the sessions registry this subscriber needs (structural, like
 *  `SupervisorNotifyRegistry`). */
export interface SessionFollowRegistry {
  get(id: string): SessionDescriptor | undefined
  sendMessage(
    msg: SessionMessage,
    opts?: {
      source?: string
      origin?: string
      coalesceKey?: string
      digest?: QueuedDigest
      merge?: (existing: QueuedPrompt) => {
        message: string
        envelope?: SessionMessage
        digest: QueuedDigest
      }
    },
  ): Promise<unknown>
}

export interface WireSessionFollowOptions {
  /** Injectable clock (tests). Default `Date.now`. */
  now?: () => number
  /** PR events older than this are ignored as catch-up. Default
   *  {@link FOLLOW_STALE_EVENT_MS}. */
  staleEventMs?: number
  registry: SessionFollowRegistry
  sessionEvents: SessionEventBus
  store: SessionFollowStore
  /** Resume a dead follower; resolves to the session id to deliver to.
   *  Omitted → a dead follower's digest is parked. */
  restartSession?: (sessionId: string) => Promise<string>
  /** Last assistant text of a session, for the digest excerpt. Default: the
   *  tail of its `events.jsonl`. */
  readLastOutput?: (desc: SessionDescriptor) => string | undefined
  /** Injectable timers (tests). Default: global `setTimeout`/`clearTimeout`,
   *  resolved at call time so vitest fake timers apply. */
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  /** Parked-digest journal (tests). Default `~/.agentproto/follows-parked.jsonl`. */
  parkedPath?: string
  /** Daemon-level triage default (what `config.follow.triage` resolves to).
   *  A follow's own `triage` block overrides it. Triage is OFF by default:
   *  with it off nothing about delivery changes. A FUNCTION is re-read
   *  before every digest (the daemon passes the live config resolver). */
  triage?: FollowTriageConfig | (() => FollowTriageConfig | Promise<FollowTriageConfig>)
  /** Daemon-level delivery-apply switch (`config.delivery.apply`). A
   *  follow's own `triage.enabled` is the per-subscription override; the
   *  daemon `follow.triage.enabled` still means "apply every type". A
   *  FUNCTION is re-read before every digest. */
  apply?: DeliveryApplyConfig | (() => DeliveryApplyConfig | undefined | Promise<DeliveryApplyConfig | undefined>)
  /** Append-only delivery ledger (tests). Default
   *  `~/.agentproto/delivery-ledger.jsonl`. */
  ledgerPath?: string
  /** Classifier registry used for the observation-only (triage off) level.
   *  Defaults to one `session-lifecycle` classifier closing over the follow
   *  facts; tests pass an EMPTY registry to prove a floor alone pins level 3. */
  classifierRegistry?: ClassifierRegistry
  /** Classifiers to register instead of the built-in session-lifecycle one.
   *  `[]` is the same as an empty registry. */
  classifiers?: readonly Classifier[]
  /** Extra facts the triage rules need but the engine cannot see alone (e.g.
   *  "did this session's cron run finish OK?"). */
  triageFacts?: TriageFacts
  /** Resolve, at EVENT time, whether a non-crashed exit is informational
   *  rather than a wake. Called once per exit with the descriptor captured
   *  then, so a later delete or rename cannot change the outcome. */
  sourceUrgency?: (desc: SessionDescriptor) => "fyi" | undefined
  /** True when an active sentinel owned by `followerId` already watches this
   *  PR url AND subscribes to the matching event type: the follow's own pr-*
   *  event is then redundant and skipped. */
  sentinelCoversPr?: (followerId: string, prUrl: string, event: "pr-opened" | "pr-merged") => boolean
  /** Durable (follower, session, PR, type) delivery journal. Default
   *  `~/.agentproto/follows-pr-sent.jsonl`. */
  prSentPath?: string
  log?: (line: string) => void
}

export interface SessionFollowHandle {
  /** Deliver every pending batch now (or just `followerId`'s). Resolves once
   *  the deliveries settled. */
  flush(followerId?: string): Promise<void>
  /** Redeliver parked digests whose follower is alive again. With a session
   *  id: only entries parked for it (call it when that follower respawns).
   *  Without: every entry whose follower currently accepts delivery. Resolves
   *  to the number redelivered. */
  replayParked(followerId?: string): Promise<number>
  /** Unsubscribe and drop pending batches (shutdown). */
  dispose(): void
}

// ── Event → signal ───────────────────────────────────────────────────

interface Signal {
  sessionId: string
  /** Raw kind; `turn-end` may be promoted to `awaiting-input` per follow. */
  event: FollowEvent
  /** A turn-end that also left the session awaiting input. */
  awaitingInput: boolean
  empty: boolean
  /** A turn-end the host recorded as an explicit no-op ack. */
  silent?: boolean
  ts: string
  label?: string
  /** Event-specific excerpt source (error, question, reason, PR title). */
  detail?: string
  /** Distinguishes collapse groups (a PR activity id). */
  key?: string
  /** The PR's forge url (pr-* signals only). */
  prUrl?: string
  /** Set on `task-changed` signals: the board whose task moved. Its presence
   *  is what routes a signal through board matching instead of session
   *  matching. */
  boardId?: string
  /** Set on `task-changed` signals: the task that moved. */
  taskId?: string
  /** The turn-end / exit reason (`cancelled`, `error`, `operator-stopped`, …). */
  reason?: string
  /** The delivery envelope this signal produces, with `floor` pinned. */
  envelope: Envelope
}

function followEnvelopeOf(signal: Omit<Signal, "envelope">): Envelope {
  const type = followEnvelopeType(signal.event)
  const subject = `session:${signal.sessionId}`
  const floor = followFloor(signal.event, signal.awaitingInput)
  return {
    specversion: "1.0",
    id: `${signal.sessionId}:${signal.event}:${signal.ts}`,
    source: "//agentproto.local/session-follow",
    type,
    subject,
    subjects: [subject],
    time: signal.ts,
    summary: signal.detail ?? `${signal.sessionId} ${signal.event}`,
    data: {
      sessionId: signal.sessionId,
      ...(signal.label ? { label: signal.label } : {}),
      ...(signal.detail ? { detail: signal.detail } : {}),
      ...(signal.key ? { key: signal.key } : {}),
      ...(signal.boardId ? { boardId: signal.boardId } : {}),
      ...(signal.taskId ? { taskId: signal.taskId } : {}),
      ...(signal.awaitingInput ? { awaitingInput: true } : {}),
      ...(signal.empty ? { empty: true } : {}),
      ...(signal.reason ? { reason: signal.reason } : {}),
    },
    terminal: signal.event === "exited" || signal.event === "crashed",
    ...(floor !== undefined ? { floor } : {}),
    about: { sessionId: signal.sessionId },
  }
}

function signalOf(ev: SessionEvent, seenPrs: Set<string>): Signal | undefined {
  const signal = rawSignalOf(ev, seenPrs)
  return signal === undefined ? undefined : { ...signal, envelope: followEnvelopeOf(signal) }
}

/** The per-entry envelope: a `turn-end` promoted to `awaiting-input` by the
 *  follow's event filter changes the type (floor and data are unchanged). */
function followEnvelopeForEntry(signal: Signal, event: FollowEvent): Envelope {
  const type = followEnvelopeType(event)
  return signal.envelope.type === type ? signal.envelope : { ...signal.envelope, type }
}

function rawSignalOf(ev: SessionEvent, seenPrs: Set<string>): Omit<Signal, "envelope"> | undefined {
  switch (ev.type) {
    case "session:turn-end": {
      const detail =
        ev.error ??
        (ev.awaitingInput && ev.question?.text ? ev.question.text : undefined) ??
        (ev.reason && ev.reason !== "completed" ? `turn ended: ${ev.reason}` : undefined)
      return {
        sessionId: ev.sessionId,
        event: "turn-end",
        awaitingInput: ev.awaitingInput === true,
        empty: ev.empty === true,
        silent: ev.silent === true,
        ts: ev.ts,
        ...(ev.label ? { label: ev.label } : {}),
        ...(detail ? { detail } : {}),
        ...(ev.reason ? { reason: ev.reason } : {}),
      }
    }
    case "session:awaiting-input":
      return {
        sessionId: ev.sessionId,
        event: "awaiting-input",
        awaitingInput: true,
        empty: false,
        ts: ev.ts,
        ...(ev.label ? { label: ev.label } : {}),
        ...(ev.question?.text ? { detail: ev.question.text } : {}),
      }
    case "session:exited": {
      const crashed = ev.status === "error" || ev.reason === "crashed"
      return {
        sessionId: ev.sessionId,
        event: crashed ? "crashed" : "exited",
        awaitingInput: false,
        empty: false,
        ts: ev.ts,
        ...(ev.label ? { label: ev.label } : {}),
        ...(ev.reason ? { detail: ev.reason, reason: ev.reason } : {}),
      }
    }
    case "activity:changed":
      return prSignalOf(ev.activity, ev.ts, seenPrs)
    case "task:changed": {
      // A pure field edit (title/meta/…) is not something to wake anyone for;
      // created / claimed / status / released are.
      if (ev.change === "edited") return undefined
      return {
        sessionId: ev.sessionId ?? "",
        event: "task-changed",
        awaitingInput: false,
        empty: false,
        ts: ev.ts,
        boardId: ev.boardId,
        taskId: ev.taskId,
        detail: `${ev.change} → ${ev.status}`,
        key: `${ev.boardId}:${ev.taskId}`,
      }
    }
    default:
      return undefined
  }
}

function prUrlOf(activity: ActivityRecord): { prUrl?: string } {
  return typeof activity.sourceRef === "string" && activity.sourceRef ? { prUrl: activity.sourceRef } : {}
}

/** Map a `kind:"pr"` activity to pr-opened (first sighting while open) /
 *  pr-merged (state `done`); cancelled/failed/other are ignored. Defensive
 *  about the payload shape — anything unexpected is simply not a PR signal. */
function prSignalOf(activity: ActivityRecord | undefined, ts: string, seenPrs: Set<string>): Omit<Signal, "envelope"> | undefined {
  if (!activity || activity.kind !== "pr" || typeof activity.id !== "string") return undefined
  const sessionId = activity.sessionId
  if (typeof sessionId !== "string" || !sessionId) return undefined
  const title = typeof activity.title === "string" ? activity.title : activity.id
  if (activity.state === "done") {
    seenPrs.add(activity.id)
    // The forge's real merge time when the resolver gave one; the emission
    // time otherwise (unknown merge time, assumed fresh).
    const mergedAt = typeof activity.endedAt === "string" && !Number.isNaN(Date.parse(activity.endedAt)) ? activity.endedAt : ts
    return { sessionId, event: "pr-merged", awaitingInput: false, empty: false, ts: mergedAt, detail: title, key: activity.id, ...prUrlOf(activity) }
  }
  if (activity.state === "cancelled" || activity.state === "failed") return undefined
  // Still open (pending/active/…): only the FIRST sighting is "opened".
  if (seenPrs.has(activity.id)) return undefined
  seenPrs.add(activity.id)
  if (seenPrs.size > SEEN_PR_CAP) {
    const oldest = seenPrs.values().next().value
    if (oldest !== undefined) seenPrs.delete(oldest)
  }
  return { sessionId, event: "pr-opened", awaitingInput: false, empty: false, ts, detail: title, key: activity.id, ...prUrlOf(activity) }
}

// ── Selector matching ────────────────────────────────────────────────

function cwdUnder(cwd: string | undefined, prefix: string): boolean {
  if (!cwd) return false
  const norm = (p: string): string => (p.length > 1 ? p.replace(/\/+$/, "") : p)
  const c = norm(cwd)
  const p = norm(prefix)
  return c === p || c.startsWith(p === "/" ? "/" : `${p}/`)
}

function descendsFrom(
  registry: SessionFollowRegistry,
  desc: SessionDescriptor | undefined,
  ancestorId: string,
): boolean {
  let parent = desc?.parentSessionId
  for (let i = 0; parent && i < ANCESTOR_WALK_CAP; i++) {
    if (parent === ancestorId) return true
    parent = registry.get(parent)?.parentSessionId
  }
  return false
}

/** Does `follow`'s selector (minus exclusions) cover this session NOW? Pure
 *  of event kind/filters — see {@link followWants} for those. `desc` is the
 *  session's current descriptor (absent → only id-based rules can match). */
export function followCoversSession(
  follow: SessionFollow,
  sessionId: string,
  desc: SessionDescriptor | undefined,
  registry: Pick<SessionFollowRegistry, "get">,
  eventLabel?: string,
): boolean {
  if (sessionId === follow.follower) return false
  if (follow.exclude?.sessionIds?.includes(sessionId)) return false
  const label = desc?.label ?? eventLabel
  if (label && follow.exclude?.labels?.includes(label)) return false
  const ownDescendant = descendsFrom(registry as SessionFollowRegistry, desc, follow.follower)
  if (ownDescendant && follow.excludeFollowerChildren) return false
  const sel = follow.selector
  if (sel.sessionIds?.includes(sessionId)) return true
  // Opting IN to its own descendants (`excludeFollowerChildren: false`) must
  // actually deliver them: a supervisor following `all` (rootOnly by default)
  // would otherwise still miss every child it spawned, since those have a
  // parent. They bypass `rootOnly` and `cwdPrefix`, like explicit ids.
  if (ownDescendant && (sel.all === true || (sel.cwdPrefix !== undefined && sel.cwdPrefix !== ""))) return true
  const broad = sel.all === true || (sel.cwdPrefix !== undefined && sel.cwdPrefix !== "")
  if (!broad) return false
  if (sel.cwdPrefix && !cwdUnder(desc?.cwd, sel.cwdPrefix)) return false
  const rootOnly = sel.rootOnly ?? sel.all === true
  if (rootOnly && desc?.parentSessionId) return false
  return true
}

/** Would the follow's selector cover the FOLLOWER's own session? Used by
 *  the triage path: the follower's own board write may reach the triage
 *  stage (where the `ownTaskChanges` rule drops it) but triage must never
 *  WIDEN what a follow sees. */
function selectorCoversFollower(
  follow: SessionFollow,
  followerDesc: SessionDescriptor | undefined,
): boolean {
  const sel = follow.selector
  if (sel.sessionIds?.includes(follow.follower)) return true
  const broad = sel.all === true || (sel.cwdPrefix !== undefined && sel.cwdPrefix !== "")
  if (!broad) return false
  if (sel.cwdPrefix && !cwdUnder(followerDesc?.cwd, sel.cwdPrefix)) return false
  const rootOnly = sel.rootOnly ?? sel.all === true
  if (rootOnly && followerDesc?.parentSessionId) return false
  return true
}

/** The event kind `follow` would deliver for `signal`, or undefined when its
 *  event filter / empty-turn rule drops it. */
function followWants(follow: SessionFollow, signal: Signal): FollowEvent | undefined {
  const wants = (e: FollowEvent): boolean => follow.events.includes(e)
  if (signal.event === "turn-end") {
    if (signal.awaitingInput && wants("awaiting-input")) return "awaiting-input"
    if (!wants("turn-end")) return undefined
    if (signal.empty && follow.skipEmptyTurns && !signal.awaitingInput) return undefined
    if (signal.silent && follow.skipEmptyTurns && !signal.awaitingInput) return undefined
    return "turn-end"
  }
  return wants(signal.event) ? signal.event : undefined
}

/** Does `follow` cover a `task-changed` signal for `boardId`? Board follows
 *  match purely on the board id — the session selector (`sessionIds`/`all`/
 *  `cwdPrefix`) does not apply. The follower's own writes are filtered earlier
 *  (the actor session id never equals the follower), so a board the brain
 *  itself edited never wakes it. */
function followMatchesBoard(follow: SessionFollow, boardId: string): boolean {
  return follow.selector.boardId !== undefined && follow.selector.boardId === boardId
}

// ── Digest ───────────────────────────────────────────────────────────

interface BatchEntry {
  sessionId: string
  event: FollowEvent
  ts: string
  /** The delivery envelope for this entry (type, floor, facts). */
  envelope: Envelope
  label?: string
  cwd?: string
  detail?: string
  key?: string
  /** Task-board entries (`task-changed`): the board and task that moved. When
   *  `boardId` is set the digest renders a board line, not a session line. */
  boardId?: string
  taskId?: string
  /** `turn-end` / `awaiting-input`: the session is waiting on the human. */
  awaitingInput?: boolean
  /** `turn-end`: the turn produced no output at all. */
  empty?: boolean
  /** `turn-end`: the host recorded the agent's explicit no-op ack. */
  silent?: boolean
  /** `exited`: the source declared this success informational (fyi). */
  fyi?: boolean
  /** The turn-end / exit reason. */
  reason?: string
  /** The follow this entry came from, when one is known. */
  followId?: string
}

const TURN_FAMILY: ReadonlySet<FollowEvent> = new Set(["turn-end", "awaiting-input"])

/** The always-wake events (`follow-triage.ts` rule `always-wake`): a session
 *  waiting on the human, a crash, or a turn-end carrying a question. These
 *  are pinned through both digest caps. */
function isMustWakeEntry(entry: { event: string; awaitingInput?: boolean; floor?: Floor }): boolean {
  return entry.floor !== undefined || followFloor(entry.event as FollowEvent, entry.awaitingInput) !== undefined
}

function sameCollapseGroup(a: BatchEntry, b: BatchEntry): boolean {
  if (a.sessionId !== b.sessionId) return false
  if ((a.key ?? "") !== (b.key ?? "")) return false
  if (!(a.event === b.event || (TURN_FAMILY.has(a.event) && TURN_FAMILY.has(b.event)))) return false
  // A must-wake entry is never replaced by a later event of the same session:
  // the later event is kept next to it. An identical must-wake event (the
  // same awaiting-input reported twice) still collapses to one line.
  if (isMustWakeEntry(a)) return a.event === b.event && isMustWakeEntry(b)
  return true
}

/** Squeeze to one line, <= {@link FOLLOW_EXCERPT_MAX} chars. The TAIL is kept
 *  (the conclusion, not the preamble). */
export function excerptOf(text: string | undefined): string | undefined {
  if (!text) return undefined
  const flat = text.replace(/\s+/g, " ").trim()
  if (!flat) return undefined
  return flat.length <= FOLLOW_EXCERPT_MAX ? flat : `…${flat.slice(flat.length - (FOLLOW_EXCERPT_MAX - 1))}`
}

function formatAge(ms: number): string {
  const min = Math.floor(Math.max(0, ms) / 60_000)
  if (min < 1) return "à l'instant"
  if (min < 60) return `il y a ${min} min`
  const h = Math.floor(min / 60)
  if (h < 48) return `il y a ${h} h`
  return `il y a ${Math.floor(h / 24)} j`
}

/** `[il y a 18 j, 29/10 05:27Z]` — the real event time. A pr-merged reads
 *  `[fusionnée il y a 18 j, 29/10 05:28Z]` (its ts is the forge merge time).
 *  Exported for tests. */
export function eventTimeTag(entry: { event: string; ts: string }, now: number): string {
  const t = Date.parse(entry.ts)
  if (Number.isNaN(t)) return "[heure inconnue]"
  const d = new Date(t)
  const p = (n: number): string => String(n).padStart(2, "0")
  const stamp = `${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}Z`
  const prefix = entry.event === "pr-merged" ? "fusionnée " : ""
  return `[${prefix}${formatAge(now - t)}, ${stamp}]`
}

/** Compose the digest text. Exported for tests. `mode:"fyi"` renders the
 *  header of a digest that must NOT wake the follower. */
export function formatFollowDigest(
  entries: readonly DigestEntry[],
  resolveText: (entry: DigestEntry) => string | undefined,
  desc: (id: string) => SessionDescriptor | undefined,
  mode: "wake" | "fyi" = "wake",
  omitted = 0,
  coalesced = 1,
  now: number = Date.now(),
): string {
  const coalescedNote =
    coalesced > 1 ? ` Coalesced from ${coalesced} queued digests.` : ""
  const header =
    (mode === "fyi"
      ? `[session-follow] automatic digest (for your information only — no action expected) — ` +
        `${entries.length} event${entries.length === 1 ? "" : "s"} from sessions you follow.`
      : `[session-follow] automatic digest — ${entries.length} event${entries.length === 1 ? "" : "s"} ` +
        `from sessions you follow. Decide whether anything needs the human's attention; ` +
        `if not, no reply is needed.`) + coalescedNote
  const omittedLine =
    omitted > 0
      ? `[session-follow] ${omitted} earlier event${omitted === 1 ? "" : "s"} omitted`
      : undefined
  // Must-wake lines are pinned: when the render cap bites, non-must-wake
  // lines are dropped first. A digest with no must-wake entry keeps the
  // original oldest-first prefix, byte-identical to before.
  const mustWakeCount = entries.reduce((n, entry) => n + (isMustWakeEntry(entry) ? 1 : 0), 0)
  let nonMustWakeBudget = Math.max(0, FOLLOW_DIGEST_MAX_LINES - mustWakeCount)
  const rendered =
    mustWakeCount === 0
      ? entries.slice(0, FOLLOW_DIGEST_MAX_LINES)
      : entries.filter(entry => {
          if (isMustWakeEntry(entry)) return true
          if (nonMustWakeBudget <= 0) return false
          nonMustWakeBudget--
          return true
        })
  const lines = rendered.map(entry => {
    if (entry.boardId !== undefined) {
      const parts = [`[session-follow] board ${entry.boardId} task ${entry.taskId ?? "?"} ${entry.event}`]
      const text = excerptOf(entry.detail)
      if (text) parts.push(text)
      return parts.join(" — ")
    }
    const d = desc(entry.sessionId)
    const label = d?.label ?? entry.label
    const who = `${label ?? entry.sessionId} (${entry.sessionId})`
    const cwd = d?.cwd ?? entry.cwd
    const parts = [`[session-follow] ${who} ${entry.event} ${eventTimeTag(entry, now)}`]
    if (cwd) parts.push(basename(cwd) || cwd)
    const text = excerptOf(resolveText(entry))
    if (text) parts.push(text)
    return parts.join(" — ")
  })
  const hidden = entries.length - rendered.length
  if (hidden > 0) {
    lines.push(`[session-follow] … and ${hidden} more event(s)`)
  }
  return [header, ...(omittedLine ? [omittedLine] : []), ...lines].join("\n")
}

/** Union two queued digest payloads, keeping the newest
 *  {@link FOLLOW_DIGEST_MERGE_MAX_ENTRIES} events and counting the rest as
 *  `omitted`. Must-wake events are pinned: they are never dropped by the cap,
 *  and only non-must-wake events count toward the omitted total. */
export function mergeQueuedDigests(existing: QueuedDigest | undefined, incoming: QueuedDigest): QueuedDigest {
  const all = [...(existing?.entries ?? []), ...incoming.entries]
  const mustWakeCount = all.reduce((n, entry) => n + (isMustWakeEntry(entry) ? 1 : 0), 0)
  let nonMustWakeBudget = Math.max(0, FOLLOW_DIGEST_MERGE_MAX_ENTRIES - mustWakeCount)
  let overflow = 0
  const retained: DigestEntry[] = []
  // Walk backwards so the newest non-must-wake events win, then emit the kept
  // entries in their original chronological order.
  for (let i = all.length - 1; i >= 0; i--) {
    const entry = all[i]!
    if (isMustWakeEntry(entry)) {
      retained.unshift(entry)
    } else if (nonMustWakeBudget > 0) {
      nonMustWakeBudget--
      retained.unshift(entry)
    } else {
      overflow++
    }
  }
  return {
    entries: retained,
    omitted: (existing?.omitted ?? 0) + incoming.omitted + overflow,
  }
}

// ── Wiring ───────────────────────────────────────────────────────────

const describeError = (err: unknown): string => (err instanceof Error ? err.message : String(err))

function isAlive(desc: SessionDescriptor): boolean {
  return (desc.status === "running" || desc.status === "starting") && desc.processAlive !== false
}

interface Batch {
  followerId: string
  entries: BatchEntry[]
  followIds: Set<string>
  /** Batches are keyed per follower AND urgency, so a passive ("fyi") follow's
   *  events never ride in (or wait behind the window of) a "next-turn" digest. */
  urgency: FollowUrgency
  timer: unknown
}

export function wireSessionFollow(opts: WireSessionFollowOptions): SessionFollowHandle {
  const { registry, sessionEvents, store } = opts
  const log = opts.log ?? ((line: string): void => console.warn(line))
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    opts.clearTimer ?? ((h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>))
  const nowMs = opts.now ?? ((): number => Date.now())
  const staleEventMs = opts.staleEventMs ?? FOLLOW_STALE_EVENT_MS
  const parkedPath = opts.parkedPath ?? resolve(agentprotoHome(), "follows-parked.jsonl")
  const ledgerPath = opts.ledgerPath ?? resolve(agentprotoHome(), DELIVERY_LEDGER_FILE)
  const daemonTriage: FollowTriageConfig =
    typeof opts.triage === "object" && opts.triage !== null
      ? opts.triage
      : defaultFollowTriageConfig()
  /** Re-read the daemon-level triage default (the daemon passes a resolver
   *  so a `config_set` applies to the next digest). */
  /** Last `delivery.apply` read at flush time: the synchronous event
   *  listener uses it when the caller's getter is async. */
  let cachedApply: DeliveryApplyConfig | undefined

  /** Sync read for the event listener: a plain value or a sync getter is
   *  current; an async getter falls back to the last flush's value. */
  function currentApply(): DeliveryApplyConfig | undefined {
    if (typeof opts.apply !== "function") return opts.apply
    const value = (opts.apply as () => DeliveryApplyConfig | undefined | Promise<DeliveryApplyConfig | undefined>)()
    if (value !== undefined && typeof (value as Promise<unknown>).then === "function") return cachedApply
    return value as DeliveryApplyConfig | undefined
  }

  async function refreshDaemonTriage(): Promise<void> {
    if (typeof opts.triage !== "function") return
    try {
      const next = await opts.triage()
      if (next) {
        daemonTriage.enabled = next.enabled
        daemonTriage.rules = { ...next.rules }
        daemonTriage.reportWindowMs = next.reportWindowMs
        if (next.classifier) daemonTriage.classifier = next.classifier
        else delete daemonTriage.classifier
      }
    } catch (err) {
      log(`[session-follow] could not refresh the triage config: ${describeError(err)}`)
    }
  }
  const readLastOutput =
    opts.readLastOutput ??
    ((d: SessionDescriptor): string | undefined =>
      d.eventsPath ? readTranscriptTail(d.eventsPath).lastOutputText : undefined)

  const batches = new Map<string, Batch>()
  const seenPrs = new Set<string>()
  // Durable pr-* dedup: one line per (follower, session, PR, type) ever
  // enqueued, reloaded at start so a restart cannot replay old PR events.
  const prSentPath = opts.prSentPath ?? resolve(agentprotoHome(), "follows-pr-sent.jsonl")
  const prSent = new Set<string>()
  try {
    const lines = readFileSync(prSentPath, "utf8").split("\n").filter(l => l.trim())
    for (const l of lines.slice(-PR_SENT_CAP)) prSent.add(l)
    if (lines.length > PR_SENT_CAP) {
      const tmp = `${prSentPath}.tmp`
      writeFileSync(tmp, [...prSent].join("\n") + "\n", { mode: 0o600 })
      renameSync(tmp, prSentPath)
    }
  } catch {
    // no journal yet
  }
  const prSentKey = (follower: string, sessionId: string, key: string, event: string): string =>
    JSON.stringify([follower, sessionId, key, event])
  /** First claim wins; false = already delivered (or queued) to this follower.
   *  Claimed at enqueue on purpose: a dropped digest is not retried from a
   *  re-projection, which is the replay this journal exists to stop. */
  function claimPrSent(k: string): boolean {
    if (prSent.has(k)) return false
    prSent.add(k)
    try {
      mkdirSync(dirname(prSentPath), { recursive: true })
      appendFileSync(prSentPath, k + "\n", { mode: 0o600 })
    } catch (err) {
      log(`[session-follow] could not persist the pr dedup journal: ${describeError(err)}`)
    }
    return true
  }
  const inFlight = new Set<Promise<void>>()
  /** One in-flight `restartSession` promise per dead follower id, so two
   *  stale batches racing for the same dead id collapse into one revival. */
  const revivals = new Map<string, Promise<string>>()
  /** follower id → reporter session id → epoch ms of the last report the
   *  reporter sent UP to that follower (`message_parent`). Bounded by the
   *  {@link REPORT_RETENTION_MS}: stale entries are pruned on every write. */
  const reports = new Map<string, Map<string, number>>()
  const REPORT_RETENTION_MS = 60 * 60_000

  function park(followerId: string, text: string, reason: string, urgency: FollowUrgency): void {
    log(`[session-follow] follower ${followerId}: ${reason} — digest parked`)
    try {
      mkdirSync(dirname(parkedPath), { recursive: true })
      appendFileSync(
        parkedPath,
        JSON.stringify({ follower: followerId, reason, text, urgency, ts: new Date().toISOString() }) + "\n",
        { mode: 0o600 },
      )
    } catch (err) {
      log(`[session-follow] failed to park digest for ${followerId}: ${describeError(err)}`)
    }
  }

  function isDeliverableNow(desc: SessionDescriptor | undefined): boolean {
    return desc !== undefined && !isRetired(desc) && (isAlive(desc) || isExternalInboxOpen(desc))
  }

  /** One replay at a time: a spawn/changed burst must not send the same
   *  parked line twice before the journal has been compacted. */
  let replayChain: Promise<unknown> = Promise.resolve()

  function replayParked(followerId?: string): Promise<number> {
    const run = replayChain.then(() => replayParkedNow(followerId))
    replayChain = run.catch(() => undefined)
    return run
  }

  async function replayParkedNow(followerId?: string): Promise<number> {
    let raw: string
    try {
      raw = readFileSync(parkedPath, "utf8")
    } catch {
      return 0
    }
    const delivered: string[] = []
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue
      let entry: { follower?: string; text?: string; urgency?: string }
      try {
        entry = JSON.parse(line) as typeof entry
      } catch {
        continue
      }
      if (typeof entry.follower !== "string" || typeof entry.text !== "string") continue
      if (followerId !== undefined && entry.follower !== followerId) continue
      // A still-dead or retired follower keeps its entry for a later replay:
      // parking is a journal, not a queue that ticks forever. If the follow
      // was re-pointed at a live successor, the line only knows the retired
      // id, so follow the lineage instead of orphaning it.
      let target = entry.follower
      if (!isDeliverableNow(registry.get(target))) {
        const successor = resolveSuccessor(id => registry.get(id), entry.follower)
        if (successor === undefined || !isDeliverableNow(registry.get(successor))) continue
        target = successor
      }
      // Legacy journal lines carry no urgency; they predate the field and
      // were always next-turn, so default to that rather than inventing one.
      const urgency: FollowUrgency = entry.urgency === "fyi" ? "fyi" : "next-turn"
      try {
        const outcome = await sendOnce(target, entry.text, entry.follower, urgency)
        if (outcome.outcome === "dropped") {
          // A refused redelivery still has to happen later: keep the line
          // rather than compacting its only copy.
          log(`[session-follow] parked replay for ${entry.follower} was refused; keeping it parked`)
          continue
        }
      } catch (err) {
        log(`[session-follow] parked replay for ${entry.follower} failed: ${describeError(err)}`)
        continue
      }
      delivered.push(line)
    }
    if (delivered.length === 0) return 0
    // Re-read so a digest parked while the sends were in flight survives.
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
      log(`[session-follow] failed to compact the parked journal: ${describeError(err)}`)
    }
    return delivered.length
  }

  // ── Triage ──────────────────────────────────────────────────────────

  /** The effective triage config of a batch: the daemon default, overridden
   *  by every contributing follow. Triage runs for the batch as soon as ONE
   *  contributing follow turns it on. Per rule: a value a follow set
   *  explicitly beats the daemon default; when contributing follows disagree,
   *  ON wins (a follow that wants the rule beats one that does not). The
   *  classifier is operator-owned and only ever comes from the daemon config. */
  function triageConfigFor(follows: readonly SessionFollow[]): FollowTriageConfig {
    const rules = { ...daemonTriage.rules }
    for (const key of Object.keys(rules) as (keyof FollowTriageConfig["rules"])[]) {
      const explicit = follows
        .map(f => f.triage?.rules?.[key])
        .filter((v): v is boolean => typeof v === "boolean")
      if (explicit.length > 0) rules[key] = explicit.some(Boolean)
    }
    const reportWindowMs =
      follows.find(f => f.triage?.reportWindowMs !== undefined)?.triage?.reportWindowMs ??
      daemonTriage.reportWindowMs
    return {
      enabled: follows.some(f => (f.triage?.enabled ?? daemonTriage.enabled) === true),
      rules,
      ...(daemonTriage.classifier ? { classifier: daemonTriage.classifier } : {}),
      reportWindowMs,
    }
  }

  /** Did `sessionId` report UP to `follower` within the window before the
   *  event? A report is a child→parent message (`message_parent`). */
  function reportedRecently(event: TriageEvent, windowMs: number): boolean {
    const byReporter = reports.get(event.follower)
    const at = byReporter?.get(event.sessionId)
    if (at === undefined) return false
    const evAt = Date.parse(event.ts)
    if (!Number.isFinite(evAt)) return false
    // The report may land a hair AFTER the turn-end it announces (same
    // tick) — a 2s grace covers that without widening the window.
    const delta = evAt - at
    return delta <= windowMs && delta >= -2_000
  }

  /** Is this session one of the follower's OWN live sessions (the follower
   *  itself or one of its descendants)? */
  function isFollowerSession(sessionId: string, follower: string): boolean {
    if (sessionId === follower) return true
    const desc = registry.get(sessionId)
    if (!desc || !isAlive(desc)) return false
    return descendsFrom(registry, desc, follower)
  }

  /** Was this turn-end followed by a NEW turn of the same session? True
   *  when a later turn-end of the same session is already in the batch, or
   *  when the session is busy again (a new turn is in flight). */
  function supersededByNewTurn(event: TriageEvent, entries: readonly BatchEntry[]): boolean {
    const evAt = Date.parse(event.ts)
    for (const entry of entries) {
      if (entry.sessionId !== event.sessionId) continue
      if (entry.event !== "turn-end") continue
      const at = Date.parse(entry.ts)
      if (Number.isFinite(evAt) && Number.isFinite(at) && at > evAt) return true
    }
    return registry.get(event.sessionId)?.busy === true
  }

  /** The facts the triage rules read. Engine-owned ones first, then the
   *  caller's overrides (a cron-status probe, a test seam). */
  function factsFor(entries: readonly BatchEntry[]): TriageFacts {
    return {
      reportedRecently,
      isFollowerSession,
      supersededByNewTurn: event => supersededByNewTurn(event, entries),
      ...(opts.triageFacts ?? {}),
    }
  }

  function toTriageEvent(followerId: string, entry: BatchEntry): TriageEvent {
    return triageEventFromEnvelope(entry.envelope, followerId)
  }

  interface DigestOutcome {
    target: string
    outcome: LedgerOutcome
    messageId?: string
    routedTo?: string
  }

  /** What `sendMessage` did. A structural test double that resolves `{}` is
   *  treated as delivered. */
  function outcomeOfResult(result: unknown): { outcome: LedgerOutcome; messageId?: string } {
    const r = (result ?? {}) as {
      messageId?: unknown
      queued?: unknown
      delivered?: { via?: unknown } | null
      refused?: unknown
    }
    const messageId = typeof r.messageId === "string" ? r.messageId : undefined
    const base = messageId !== undefined ? { messageId } : {}
    if (r.refused !== undefined) return { outcome: "dropped", ...base }
    if (r.queued === true) return { outcome: "queued", ...base }
    if (r.delivered && typeof r.delivered === "object" && r.delivered.via === "inbox") {
      return { outcome: "inbox", ...base }
    }
    return { outcome: "delivered", ...base }
  }

  function floorOfEntry(entry: BatchEntry): Floor | undefined {
    return entry.envelope.floor ?? followFloor(entry.event, entry.awaitingInput)
  }

  /** One line per digest entry, written after the delivery outcome is known.
   *  The eventId is deterministic from the entry: `<sessionId>:<event>:<ts>`
   *  (the follow line historically carried no event id). `subscriptionId` is
   *  the contributing `fol_` id when the entry carries one, else
   *  `follower:<followerId>`. */
  function writeLedgerLine(
    followerId: string,
    entry: BatchEntry,
    result: TriageResult,
    applied: boolean,
    delivery: DigestOutcome,
  ): void {
    const floor = floorOfEntry(entry)
    const line: LedgerLine = {
      ts: new Date().toISOString(),
      producer: "follow",
      subscriptionId: entry.followId ?? `follower:${followerId}`,
      target: { kind: "session", id: delivery.target },
      eventId: `${entry.sessionId}:${entry.event}:${entry.ts}`,
      type: entry.event,
      subject: entry.sessionId,
      eventTs: entry.ts,
      ...(entry.key !== undefined ? { repeatKey: entry.key } : {}),
      ...(floor !== undefined ? { floor } : {}),
      level: result.level ?? levelFromDecision(result.decision),
      cap: 3,
      rule: result.rule,
      applied,
      grant: shadowDeliveryGrant({
        producer: {},
        subject: entry.sessionId,
        target: delivery.target,
      }),
      outcome: delivery.outcome,
      ...(delivery.routedTo !== undefined ? { routedTo: delivery.routedTo } : {}),
      ...(delivery.messageId !== undefined ? { messageId: delivery.messageId } : {}),
    }
    appendLedgerLine(ledgerPath, line)
  }

  const textFor = (entry: DigestEntry): string | undefined => {
    const d = registry.get(entry.sessionId)
    if (entry.event === "pr-opened" || entry.event === "pr-merged") return entry.detail
    if (entry.event === "crashed") {
      return [entry.detail, d?.lastError].filter(Boolean).join(": ") || undefined
    }
    if (entry.event === "exited") {
      const body = d?.outcome?.summary ?? (d ? readLastOutput(d) : undefined)
      return [entry.detail, body].filter(Boolean).join(": ") || undefined
    }
    // turn-end / awaiting-input: the question or error beats the prose.
    if (entry.detail) return entry.detail
    return d ? readLastOutput(d) : undefined
  }

  /** Capture everything `formatFollowDigest` needs for these events at
   *  classification time. A later merge re-renders from these plain entries
   *  only, never from a live session or transcript. */
  const digestEntriesFor = (entries: readonly BatchEntry[]): DigestEntry[] =>
    entries.map(entry => {
      const text = textFor(entry)
      return {
        sessionId: entry.sessionId,
        event: entry.event,
        ts: entry.ts,
        ...(entry.label ? { label: entry.label } : {}),
        ...(entry.cwd ? { cwd: entry.cwd } : {}),
        ...(entry.detail ? { detail: entry.detail } : {}),
        ...(entry.key ? { key: entry.key } : {}),
        ...(entry.boardId ? { boardId: entry.boardId } : {}),
        ...(entry.taskId ? { taskId: entry.taskId } : {}),
        ...(entry.awaitingInput !== undefined ? { awaitingInput: entry.awaitingInput } : {}),
        ...(entry.empty !== undefined ? { empty: entry.empty } : {}),
        ...(entry.silent !== undefined ? { silent: entry.silent } : {}),
        ...(entry.fyi ? { fyi: true } : {}),
        ...(entry.reason ? { reason: entry.reason } : {}),
        ...(entry.envelope.floor ? { floor: entry.envelope.floor } : {}),
        ...(text ? { text } : {}),
      }
    })

  async function sendOnce(
    to: string,
    text: string,
    followerId: string,
    urgency: FollowUrgency,
    digest?: QueuedDigest,
  ): Promise<DigestOutcome> {
    // fyi digests only ever land in the inbox, never the prompt queue, so
    // they carry no merge payload.
    const queuedDigest = urgency === "fyi" ? undefined : digest
    const merge = queuedDigest
      ? (existing: QueuedPrompt): { message: string; digest: QueuedDigest } => {
          const merged = mergeQueuedDigests(existing.digest, queuedDigest)
          return {
            message: formatFollowDigest(
              merged.entries,
              entry => entry.text,
              id => registry.get(id),
              "wake",
              merged.omitted,
              (existing.coalescedCount ?? 1) + 1,
              nowMs(),
            ),
            digest: merged,
          }
        }
      : undefined
    const result = await registry.sendMessage(
      createSessionMessage({ to, from: { relation: "system" }, text, kind: "notice", urgency }),
      {
        source: "session-follow",
        origin: `follow:${followerId}`,
        ...(queuedDigest
          ? { coalesceKey: `follow-digest:${followerId}`, digest: queuedDigest, merge: merge! }
          : {}),
      },
    )
    return { target: to, ...outcomeOfResult(result) }
  }

  /** A dead follower may already have a live replacement: its follow(s) may
   *  have been re-pointed since this batch's events were enqueued (repoint
   *  race), or the daemon's own lineage may already link to one. */
  function findLiveReplacement(followerId: string, followIds: ReadonlySet<string>): string | undefined {
    for (const followId of followIds) {
      const follower = store.get(followId)?.follower
      if (!follower || follower === followerId) continue
      const desc = registry.get(follower)
      if (desc && isAlive(desc)) return follower
    }
    const successor = resolveSuccessor(id => registry.get(id), followerId)
    if (successor) {
      const desc = registry.get(successor)
      if (desc && isAlive(desc)) {
        // The conversation moved on: the follow follows it, so the next
        // digest doesn't go through the dead row again.
        for (const f of store.list({ follower: followerId })) store.setFollower(f.id, successor)
        return successor
      }
    }
    return undefined
  }

  /** Resume a dead follower's id, reusing an already in-flight revival for
   *  the same id instead of starting a second one. */
  function reviveOnce(followerId: string): Promise<string> {
    const pending = revivals.get(followerId)
    if (pending) return pending
    const started = opts.restartSession!(followerId).finally(() => revivals.delete(followerId))
    revivals.set(followerId, started)
    return started
  }

  function routeTo(delivery: DigestOutcome, followerId: string): DigestOutcome {
    return delivery.target === followerId
      ? delivery
      : { ...delivery, outcome: "retargeted", routedTo: delivery.target }
  }

  async function reviveAndSend(
    followerId: string,
    text: string,
    followIds: ReadonlySet<string>,
    urgency: FollowUrgency,
    digest?: QueuedDigest,
  ): Promise<DigestOutcome> {
    const replacement = findLiveReplacement(followerId, followIds)
    if (replacement) {
      try {
        return routeTo(await sendOnce(replacement, text, replacement, urgency, digest), followerId)
      } catch (err) {
        park(followerId, text, `could not deliver to replacement ${replacement}: ${describeError(err)}`, urgency)
        return { target: replacement, outcome: "parked", ...(replacement !== followerId ? { routedTo: replacement } : {}) }
      }
    }
    const desc = registry.get(followerId)
    // The follower was superseded by a successor that is itself dead but not
    // retired: resume THAT row (the conversation's current head), never the
    // retired one.
    const headId = desc && isRetired(desc) ? resolveSuccessor(id => registry.get(id), followerId) : undefined
    const head = headId ? registry.get(headId) : undefined
    if (headId && head && !isRetired(head) && opts.restartSession) {
      try {
        const resumed = await reviveOnce(headId)
        for (const f of store.list({ follower: followerId })) store.setFollower(f.id, resumed)
        return routeTo(await sendOnce(resumed, text, resumed, urgency, digest), followerId)
      } catch (err) {
        park(followerId, text, `could not resume successor ${headId}: ${describeError(err)}`, urgency)
        return { target: headId, outcome: "parked", ...(headId !== followerId ? { routedTo: headId } : {}) }
      }
    }
    if (desc && isRetired(desc)) {
      // Retired (closed on purpose / archived / superseded) with no live
      // successor: never revived, in place or under a new id.
      const why = desc.continuedTo
        ? `superseded by ${desc.continuedTo}, which is not alive`
        : desc.archived
          ? "archived"
          : desc.endedReason && DELIBERATE_END_REASONS.has(desc.endedReason)
            ? `closed on purpose (${desc.endedReason})`
            : "retired"
      // A retired follower with no successor but a LIVE parent: forward the
      // digest there, keeping the digest's level (owner decision), and record
      // the hop as `routedTo` in the ledger. The follow stays on the retired
      // row so a later respawn can replay anything parked.
      const parentId = desc.parentSessionId
      const parent = parentId ? registry.get(parentId) : undefined
      if (!desc.continuedTo && parentId && parentId !== followerId && isDeliverableNow(parent)) {
        try {
          return routeTo(await sendOnce(parentId, text, parentId, urgency, digest), followerId)
        } catch (err) {
          park(
            followerId,
            text,
            `could not forward to live parent ${parentId}: ${describeError(err)}`,
            urgency,
          )
          return { target: parentId, outcome: "parked", routedTo: parentId }
        }
      }
      park(followerId, text, `follower is retired (${why}); not resuming`, urgency)
      return { target: followerId, outcome: "parked" }
    }
    if (!opts.restartSession) {
      park(followerId, text, "follower is not alive and no restart hook is wired", urgency)
      return { target: followerId, outcome: "parked" }
    }
    try {
      const resumed = await reviveOnce(followerId)
      if (resumed !== followerId) {
        for (const f of store.list({ follower: followerId })) store.setFollower(f.id, resumed)
      }
      const delivery = await sendOnce(resumed, text, resumed, urgency, digest)
      return { ...routeTo(delivery, followerId), outcome: "revived" }
    } catch (err) {
      park(followerId, text, `could not resume follower: ${describeError(err)}`, urgency)
      return { target: followerId, outcome: "parked" }
    }
  }

  async function deliver(
    followerId: string,
    text: string,
    followIds: ReadonlySet<string>,
    urgency: FollowUrgency,
    digest?: QueuedDigest,
  ): Promise<DigestOutcome> {
    const desc = registry.get(followerId)
    if (!desc) {
      log(`[session-follow] follower ${followerId} no longer exists — digest dropped (follow kept)`)
      return { target: followerId, outcome: "dropped" }
    }
    // An external row that lapsed its liveness window has no process to
    // restart, so its inbox stays deliverable: send first instead of taking
    // the revive path (which would park the digest for an external row).
    if (!isAlive(desc) && !isExternalInboxOpen(desc)) {
      return reviveAndSend(followerId, text, followIds, urgency, digest)
    }
    try {
      return await sendOnce(followerId, text, followerId, urgency, digest)
    } catch (err) {
      if (err instanceof SessionNotAliveError) {
        return reviveAndSend(followerId, text, followIds, urgency, digest)
      }
      log(`[session-follow] delivery to ${followerId} failed: ${describeError(err)}`)
      return { target: followerId, outcome: "dropped" }
    }
  }

  const batchKey = (followerId: string, urgency: FollowUrgency): string => `${followerId}\u0000${urgency}`

  /** Ids of followed sessions seen ending (exited/crashed events). */
  const endedSessions = new Set<string>()

  function hasEnded(id: string): boolean {
    // A superseded session (restart / continue-fresh) lives on in its
    // successor: the follow is retargeted, not finished.
    if (registry.get(id)?.continuedTo) return false
    if (endedSessions.has(id)) return true
    const status = registry.get(id)?.status
    return status === "exited" || status === "killed" || status === "error"
  }

  function hasPending(followId: string): boolean {
    for (const b of batches.values()) if (b.followIds.has(followId)) return true
    return false
  }

  /** Remove a follow on explicit session ids (`untilExit`) once every one of
   *  them has ended and no digest for it is still waiting to be delivered. */
  function closeIfEnded(followId: string): void {
    const follow = store.get(followId)
    const ids = follow?.selector.sessionIds
    if (!follow || follow.untilExit === false || !ids || ids.length === 0) return
    if (hasPending(followId) || !ids.every(hasEnded)) return
    store.remove(followId)
    log(`[session-follow] follow ${followId} closed: all followed sessions have ended`)
  }

  async function flushFollower(followerId: string): Promise<void> {
    const keys = [...batches.entries()].filter(([, b]) => b.followerId === followerId).map(([k]) => k)
    await Promise.all(keys.map(flushBatch))
  }

  async function flushBatch(key: string): Promise<void> {
    const batch = batches.get(key)
    if (!batch) return
    const followerId = batch.followerId
    batches.delete(key)
    clearTimer(batch.timer)
    if (batch.entries.length === 0) return
    await refreshDaemonTriage()
    const entries = batch.entries
    const follows = [...batch.followIds]
      .map(id => store.get(id))
      .filter((f): f is SessionFollow => f !== undefined)
    const triage = triageConfigFor(follows)
    let text: string
    let deliveredEntries: BatchEntry[] = entries
    let urgency: FollowUrgency = batch.urgency
    let results: TriageResult[] | undefined
    let applyCfg: DeliveryApplyConfig | undefined
    try {
      applyCfg = typeof opts.apply === "function" ? await opts.apply() : opts.apply
      cachedApply = applyCfg
    } catch (err) {
      // An unreadable switch must never lose a digest: fall through with
      // nothing applied, which is the historical behaviour.
      log(`[session-follow] delivery.apply unavailable for ${followerId}: ${describeError(err)}`)
    }
    /** The level each entry computed to. `computeLevel` is the one place a
     *  floor becomes level 3; everything below reads this, never a separate
     *  must-wake branch. */
    const levels = new Map<BatchEntry, Level>()
    const resultAt = (i: number): TriageResult => results?.[i] ?? { decision: "wake", rule: "default" }
    // One funnel for the switch: a follow's own `triage.enabled` is the
    // per-subscription override; the daemon `follow.triage.enabled` still
    // means "apply every type" (backwards compat); otherwise the
    // `delivery.apply` globs decide. There is no second switch.
    const applyEntry = (entry: BatchEntry): boolean => {
      const follow = batch.followIds.has(entry.followId ?? "")
        ? follows.find(f => f.id === entry.followId)
        : undefined
      const override = follow?.triage?.enabled
      if (override === true) return true
      if (override === false) return false
      if (triage.enabled) return true
      return shouldApplyDelivery(applyCfg, entry.envelope.type)
    }
    const appliedEntries = new Set(entries.filter(applyEntry))
    if (appliedEntries.size > 0) {
      // At least one event opted in: every event is still classified, but
      // only the opted-in ones have their decision APPLIED. A non-opted-in
      // event keeps today's delivery (a wake), with the verdict recorded.
      try {
        const facts = factsFor(entries)
        const classifierRegistry =
          opts.classifierRegistry ??
          createClassifierRegistry(
            opts.classifiers ?? [
              createSessionLifecycleClassifier({
                rules: triage.rules,
                facts,
                reportWindowMs: triage.reportWindowMs,
              }),
            ],
          )
        const evaluated: TriageResult[] = []
        for (const entry of entries) {
          if (!appliedEntries.has(entry)) {
            const observed = evaluateFollowEvent(
              toTriageEvent(followerId, entry),
              triage.rules,
              facts,
              triage.reportWindowMs,
            )
            const classified = classifierRegistry.classify(entry.envelope, { targetId: followerId })
            const level = computeLevel(entry.envelope, classified.level, 3)
            levels.set(entry, level)
            evaluated.push({ decision: observed.decision, rule: observed.rule, level })
            continue
          }
          const result = await triageFollowEvent(toTriageEvent(followerId, entry), triage, facts)
          // A source-declared fyi is already an explicit downgrade: triage may
          // drop it, but never raise it back to a wake.
          const forced = entry.fyi && result.decision === "wake"
          const adjusted: TriageResult = forced
            ? {
                decision: "fyi",
                rule: "source-fyi",
                level: result.level === 3 ? 3 : 1,
              }
            : result
          evaluated.push(adjusted)
          levels.set(entry, adjusted.level ?? levelFromDecision(adjusted.decision))
        }
        results = evaluated
        const decisionAt = (i: number): TriageResult["decision"] =>
          appliedEntries.has(entries[i]!) ? evaluated[i]!.decision : "wake"
        const wakeEntries = entries.filter((_, i) => decisionAt(i) === "wake")
        const fyiEntries = entries.filter((_, i) => decisionAt(i) === "fyi")
        if (wakeEntries.length === 0) {
          if (fyiEntries.length === 0) {
            // Everything was dropped: nothing to deliver, nothing to wake.
            log(`[session-follow] follower ${followerId}: digest dropped by apply (${entries.length} event(s))`)
            entries.forEach((entry, i) =>
              writeLedgerLine(followerId, entry, resultAt(i), appliedEntries.has(entry), {
                target: followerId,
                outcome: "dropped",
              }),
            )
            return
          }
          text = formatFollowDigest(fyiEntries, textFor, id => registry.get(id), "fyi", 0, 1, nowMs())
          deliveredEntries = fyiEntries
          urgency = "fyi"
        } else {
          text = formatFollowDigest(wakeEntries, textFor, id => registry.get(id), "wake", 0, 1, nowMs())
          deliveredEntries = wakeEntries
          if (fyiEntries.length > 0) {
            text += `\n[session-follow] ${fyiEntries.length} other event(s) in info (not shown)`
          }
          urgency = batch.urgency === "fyi" ? "fyi" : "next-turn"
        }
      } catch (err) {
        // Fail open: the switch is an optimisation, never a reason to lose the
        // batch (an awaiting-input or a crash must still reach the follower).
        log(
          `[session-follow] ${triage.enabled ? "triage" : "apply"} failed for ${followerId}: ${describeError(err)}`,
        )
        text = formatFollowDigest(entries, textFor, id => registry.get(id), "wake", 0, 1, nowMs())
        deliveredEntries = entries
        urgency = batch.urgency
        try {
          const facts = factsFor(entries)
          results = entries.map(entry => {
            const result = evaluateFollowEvent(
              toTriageEvent(followerId, entry),
              triage.rules,
              facts,
              triage.reportWindowMs,
            )
            levels.set(entry, result.level)
            return result
          })
        } catch {
          results = undefined
        }
      }
    } else {
      // Nothing opted in still records the rules' verdict for every event,
      // marked as not applied: the ledger is always on, the delivery is
      // unchanged.
      try {
        const facts = factsFor(entries)
        const classifierRegistry =
          opts.classifierRegistry ??
          createClassifierRegistry(
            opts.classifiers ?? [
              createSessionLifecycleClassifier({
                rules: triage.rules,
                facts,
                reportWindowMs: triage.reportWindowMs,
              }),
            ],
          )
        results = entries.map(entry => {
          const evaluated = evaluateFollowEvent(
            toTriageEvent(followerId, entry),
            triage.rules,
            facts,
            triage.reportWindowMs,
          )
          const classified = classifierRegistry.classify(entry.envelope, { targetId: followerId })
          const level = computeLevel(entry.envelope, classified.level, 3)
          levels.set(entry, level)
          return { decision: evaluated.decision, rule: evaluated.rule, level }
        })
      } catch (err) {
        log(`[session-follow] could not record the triage ledger for ${followerId}: ${describeError(err)}`)
      }
      if (entries.every(entry => entry.fyi === true)) {
        // Every event is informational: reuse the all-fyi path (inbox only).
        text = formatFollowDigest(entries, textFor, id => registry.get(id), "fyi", 0, 1, nowMs())
        urgency = "fyi"
      } else {
        // A mixed digest keeps today's urgency and lists every line.
        text = formatFollowDigest(entries, textFor, id => registry.get(id), "wake", 0, 1, nowMs())
      }
    }
    // Floor: an entry whose computed level is 3 is never delivered at `fyi`,
    // even when every contributing follow is `fyi`. `computeLevel` is the
    // only thing that produces 3, so this replaces the old always-wake pins.
    if (
      urgency === "fyi" &&
      deliveredEntries.some(entry => (levels.get(entry) ?? (isMustWakeEntry(entry) ? 3 : 0)) >= 3)
    ) {
      urgency = "next-turn"
    }
    const delivered = new Set(deliveredEntries)
    const closeCandidates = [...batch.followIds]
    const digest = { entries: digestEntriesFor(deliveredEntries), omitted: 0 }
    const p = deliver(followerId, text, batch.followIds, urgency, digest)
      .then(outcome => {
        entries.forEach((entry, i) =>
          writeLedgerLine(
            followerId,
            entry,
            resultAt(i),
            appliedEntries.has(entry),
            delivered.has(entry) ? outcome : { target: followerId, outcome: "dropped" },
          ),
        )
      })
      .catch(err => log(`[session-follow] flush for ${followerId} failed: ${describeError(err)}`))
      .finally(() => {
        inFlight.delete(p)
        for (const id of closeCandidates) closeIfEnded(id)
      })
    inFlight.add(p)
    return p
  }

  function enqueue(followerId: string, follow: SessionFollow, entry: BatchEntry): void {
    const key = batchKey(followerId, follow.urgency)
    let batch = batches.get(key)
    if (!batch) {
      batch = { followerId, entries: [], followIds: new Set(), urgency: follow.urgency, timer: undefined }
      batches.set(key, batch)
    }
    // Same-session duplicates collapse, keeping the latest (moved to the end).
    for (let i = batch.entries.length - 1; i >= 0; i--) {
      if (sameCollapseGroup(batch.entries[i]!, entry)) {
        batch.entries.splice(i, 1)
        break
      }
    }
    entry.followId = follow.id
    batch.entries.push(entry)
    batch.followIds.add(follow.id)
    if (batch.timer === undefined) {
      const target = batch
      target.timer = setTimer(() => {
        void flushBatch(key)
      }, follow.batchMs)
      // Don't let a pending coalescing window hold the process open.
      ;(target.timer as { unref?: () => void } | undefined)?.unref?.()
    }
  }

  const unsubscribe = sessionEvents.onAny(ev => {
    try {
      const follows = store.list()
      if (follows.length === 0) return
      const signal = signalOf(ev, seenPrs)
      if (!signal) return
      // Catch-up guard: a PR event whose real time is long past (a restart
      // re-settling old PRs) is not news. Only pr-merged carries a time
      // (the forge merge time) that differs from "now".
      if (signal.event === "pr-merged" && nowMs() - Date.parse(signal.ts) > staleEventMs) {
        log(`[session-follow] ignored stale ${signal.event} for ${signal.sessionId} (event time ${signal.ts})`)
        return
      }
      const desc = registry.get(signal.sessionId)
      // Resolve the source's declared urgency ONCE, at event time. Only a
      // non-crashed exit can be an informational success.
      const sourceFyi =
        signal.event === "exited" && desc !== undefined && opts.sourceUrgency?.(desc) === "fyi"
      if (signal.event === "exited" || signal.event === "crashed") endedSessions.add(signal.sessionId)
      const claimed = new Set<string>()
      // next-turn follows first: when both a passive and an active follow
      // match one event, the active one claims it and the passive one adds
      // nothing, so no event is delivered twice.
      const ordered = [...follows].sort(
        (a, b) => Number(a.urgency === "fyi") - Number(b.urgency === "fyi"),
      )
      for (const follow of ordered) {
        const alreadyClaimed = claimed.has(follow.follower)
        const event = followWants(follow, signal)
        if (!event) continue
        const triageOn =
          follow.triage?.enabled === true ||
          (follow.triage?.enabled !== false &&
            (daemonTriage.enabled || shouldApplyDelivery(currentApply(), signal.envelope.type)))
        // The follower's OWN board write. With triage on it reaches the
        // triage stage (where the `ownTaskChanges` rule drops it — and the
        // decision is logged as training data); with triage off the legacy
        // anti-loop filter below skips it outright.
        const selfTaskChange =
          signal.event === "task-changed" && signal.sessionId !== "" && signal.sessionId === follow.follower
        if (selfTaskChange) {
          if (!triageOn) continue
          // Only if the follow's selector would otherwise cover the
          // follower itself — triage must not WIDEN what a follow sees.
          if (!selectorCoversFollower(follow, registry.get(follow.follower))) continue
        } else if (signal.boardId !== undefined) {
          // Board follow: match the board, never wake the actor's own session
          // (anti-loop — the brain/secretary's own writes come back attributed
          // to it).
          if (!followMatchesBoard(follow, signal.boardId)) continue
          if (signal.sessionId !== "" && signal.sessionId === follow.follower) continue
        } else if (
          !followCoversSession(follow, signal.sessionId, desc, registry, signal.label)
        ) {
          continue
        }
        if (alreadyClaimed) continue
        if ((signal.event === "pr-opened" || signal.event === "pr-merged") && signal.key) {
          // Keyed by the PR url (activity ids carry no repo).
          const claimed = claimPrSent(
            prSentKey(follow.follower, signal.sessionId, signal.prUrl ?? signal.key, signal.event),
          )
          if (!claimed) continue
          // An active sentinel of this follower already reports the PR. The
          // claim above is kept so the follow stays silent after that
          // sentinel is removed (its terminal event ends it).
          if (signal.prUrl && opts.sentinelCoversPr?.(follow.follower, signal.prUrl, signal.event)) continue
        }
        claimed.add(follow.follower)
        enqueue(follow.follower, follow, {
          sessionId: signal.sessionId,
          event,
          ts: signal.ts,
          envelope: followEnvelopeForEntry(signal, event),
          ...((desc?.label ?? signal.label) ? { label: (desc?.label ?? signal.label)! } : {}),
          ...(desc?.cwd ? { cwd: desc.cwd } : {}),
          ...(signal.detail ? { detail: signal.detail } : {}),
          ...(signal.key ? { key: signal.key } : {}),
          ...(signal.boardId ? { boardId: signal.boardId } : {}),
          ...(signal.taskId ? { taskId: signal.taskId } : {}),
          ...(signal.awaitingInput ? { awaitingInput: true } : {}),
          ...(signal.empty ? { empty: true } : {}),
          ...(signal.silent ? { silent: true } : {}),
          ...(sourceFyi ? { fyi: true } : {}),
          ...(signal.reason ? { reason: signal.reason } : {}),
        })
      }
      // A follow that wanted no exit event (or whose digest was already
      // flushed) still closes once its sessions are all gone.
      if (signal.event === "exited" || signal.event === "crashed") {
        for (const follow of follows) {
          if (follow.selector.sessionIds?.includes(signal.sessionId)) closeIfEnded(follow.id)
        }
      }
    } catch (err) {
      log(`[session-follow] event handling failed: ${describeError(err)}`)
    }
  })

  const unsubscribeReports = sessionEvents.on("session:message", ev => {
    // A child→parent report (`message_parent`): the follower will read it
    // as a message, so the turn-end that follows is its echo.
    if (ev.relation !== "child" || !ev.fromSessionId) return
    const at = Date.parse(ev.ts)
    if (!Number.isFinite(at)) return
    let byReporter = reports.get(ev.sessionId)
    if (!byReporter) {
      byReporter = new Map()
      reports.set(ev.sessionId, byReporter)
    }
    byReporter.set(ev.fromSessionId, at)
    for (const [reporter, reportedAt] of byReporter) {
      if (at - reportedAt > REPORT_RETENTION_MS) byReporter.delete(reporter)
    }
  })

  return {
    replayParked,
    async flush(followerId) {
      if (followerId) await flushFollower(followerId)
      else await Promise.all([...batches.keys()].map(flushBatch))
      await Promise.all([...inFlight])
    },
    dispose() {
      unsubscribe()
      unsubscribeReports()
      reports.clear()
      for (const batch of batches.values()) clearTimer(batch.timer)
      batches.clear()
    },
  }
}
