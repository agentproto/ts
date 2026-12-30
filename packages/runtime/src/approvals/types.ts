/**
 * Approvals — the daemon's human-approval primitive, on AIP-7 signatures.
 *
 * An `ApprovalRequest` pins an exact payload (sha256 of its canonical JSON)
 * behind a human decision. Only a declared human channel may decide it —
 * never a model-callable MCP tool. Channels and forms register
 * (`registry.ts`); which channels a host enables is its configuration, and
 * the engine knows a channel only as an id declared on the request and
 * enabled by the host. An approve writes an AIP-7 `signature` on the pinned
 * payload bytes and appends a hash-chained audit event; a deny appends an
 * audit event with no signature. See AIP-7
 * (https://agentproto.dev/docs/aip-7) for the accepted specification.
 */

import type { ApprovalCategory, ApprovalControl, ApprovalReason, ApprovalSource } from "./classification.js"

/** One responder step as stored: a responder, or a joint group. */
export type ResponderStepRecord = { who: string; timeoutMs?: number } | { all: string[]; timeoutMs?: number }

/** One member's signed approval inside a group step. */
export interface ApprovalConsent {
  who: string
  step: number
  channel: string
  decidedAt: string
  signaturePath: string
}

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "expired",
  "consumed",
  "cancelled",
] as const
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number]

/** Who may answer an approval request. Stored on the record as given; read by a later step. */
export type ApprovalApprover = "human" | "agent" | "any"

/** Parse a raw query/body value into an `ApprovalStatus`, or `undefined`
 *  when it isn't one — mirrors `task-ledger.ts`'s `parseTaskStatus`. */
export function parseApprovalStatus(raw: string | null | undefined): ApprovalStatus | undefined {
  return APPROVAL_STATUSES.find(s => s === raw)
}

/** Any decision-channel id: an AIP-7 reference channel (registered by
 * `registry.ts`) or an adapter channel the host declared. Kept as an open
 * string on purpose — a record on disk keeps whatever channels its
 * request declared, including ids an earlier configuration used. */
export type ApprovalChannel = string

export type ApprovalDecision = "approve" | "deny"

/** Who asked. A spawned session, or the operator (root `/mcp`, HTTP twins). */
export type ApprovalRequester = { sessionId: string; agentId?: string } | { operator: true } | AppDeviceRequester

/**
 * A page of one app, holding one browser key (`apps/device-grant`): the app the edge let the request through to and the
 * whole sha256 of the key. Only the daemon's device-grant routes open a request with it, and only of the kind
 * `app_device_grant`. It is never the operator, a session or the owner: no line written for the owner or the operator
 * matches it, the operator cannot consume or withdraw its request, and its refusals bind no one else.
 */
export interface AppDeviceRequester {
  appDevice: { appId: string; deviceId: string }
}

/** Who to re-prompt when the approval is decided: the session that opened
 *  it, or an agent label (resolved at decision time, like a cron's `agent`
 *  target, so a relaunched agent still hears the answer). */
export interface ApprovalWakeTarget {
  sessionId?: string
  agent?: string
  /** Set only when `armWake` put this target on a record whose in-process wait stopped. `disarmWake` removes
   *  a target carrying it and never one the caller asked for. */
  armedByWait?: true
}

/** A session that joined a pending approval after it was requested, through a
 *  detached `approval_wait` (docs/design/tool-call-detach.md, 5.2). Kept apart
 *  from `wake`, which only the requester sets. One per session; `jobId` is the
 *  tool job the wait was converted into, and the only job that may remove it. */
export interface ApprovalLateWakeTarget {
  sessionId: string
  jobId: string
}

/** `reach` on a request: `false` keeps the REACH router silent for this
 *  approval, an object sets the message urgency. `now` is accepted from
 *  producer code (`POST /approvals`) only, never from the model-callable
 *  `approval_request` tool. Stored on the record; ignored when the daemon
 *  has no `reach.routes`. */
export type ApprovalReachOption = false | { urgency: "now" | "normal" | "digest" }

/** The origin chain of an approval's `originSessionId`. */
export interface ApprovalOrigin {
  /** The origin session's direct parent (its spawner). */
  parentSessionId?: string
  /** The top of its lineage, when that is not the session itself. */
  rootSessionId?: string
  /** The workflow run whose step session it is, or descends from. */
  workflow?: { id: string; runId?: string }
  /** The cron job that spawned it, or an ancestor. No run id: a cron run is
   *  recorded only once the run is over. */
  cron?: { id: string }
}

export interface ApprovalDecisionRecord {
  decision: "approved" | "denied"
  channel: ApprovalChannel
  decidedAt: string
  /** Workspace-relative path to the AIP-7 signature.json — present only
   *  on an approve (a deny writes an audit event, never a signature). */
  signaturePath?: string
  /** The verified user id of the human who decided, when the deciding
   *  surface attests one (an approval link's verified user, a chat
   *  adapter's verified member). Absent for every decision whose surface
   *  proves the actor another way (a ticket, an Origin pair). */
  actorId?: string
  /** Set only on a decision made by a delegated agent: `delegated:<operator>`
   *  (the canonical AIP-9 operator ref). Absent on every human decision. */
  by?: string
  /** The reason given with the decision, when there is one: a delegated agent's, or the one a person gave
   *  with a refusal (masked, bounded, plain text). */
  reason?: string
}

export interface ApprovalRecord {
  id: string
  kind: string
  /** Canonical target id the approval is about (`permissions/target-id.ts`),
   *  written by the newer producers next to `kind`. When absent (every older
   *  record), `targetOfKind(kind)` derives it. */
  target?: string
  title: string
  /** JSON-ready preview for a UI to render, supplied verbatim by the
   *  requester. Opaque to the engine. */
  preview: unknown
  /** sha256 (hex) of the canonical JSON of the payload written to
   *  `<id>/payload.json` at request time. */
  payloadHash: string
  status: ApprovalStatus
  requestedBy: ApprovalRequester
  /** The session this approval is asked FOR, so a decision page can lead
   *  the human back to that conversation. A session requester's own id when
   *  a session opened it; the session a producer named (`POST /approvals`
   *  `originSessionId`) when an app opened it on a session's behalf. Purely
   *  informational: `requestedBy` alone decides who may consume or cancel.
   *  Absent when no session is involved, and on every older record. */
  originSessionId?: string
  /** The launch operator of the session that opened the request, as the
   *  daemon attested it. Set only when `requestedBy` is a session the daemon
   *  identified (never from a session a producer merely named). A delegate with
   *  this same operator is refused (`not_delegated`): a successor of the
   *  requester must not decide for it. Absent when the session carried none
   *  (not identified). An older record may hold a declared operator here:
   *  read it through `recordIdentityOf` (`approvals/record-identity.ts`). */
  originOperator?: string
  /** The launch operator of `originSessionId` when a producer only NAMED that
   *  session (`POST /approvals`), or when the requesting session named its
   *  operator at launch without proving it. A hint, never an identity and never a right:
   *  it only widens who may not answer the request. */
  declaredOperator?: string
  /** What the daemon knew about `originSessionId` when the request was
   *  made (its lineage, the workflow or cron it runs for), resolved from the
   *  sessions registry and frozen. Never taken from a caller. Absent when
   *  there is nothing beyond the session itself, and on every older
   *  record. See `approvals/origin.ts`. */
  origin?: ApprovalOrigin
  /** Opt-in (draft spec follow-up/v1 amendment): a later session carrying the
   *  same attested agent identity (the operator-assigned label) (`requestedBy.agentId`) may consume this
   *  approval, not only the session that asked. Default `false`. */
  consumableByAgent?: boolean
  /** Set at consume: who consumed it, and whether that was a different
   *  session than the requester (the audit trail of the widening). */
  consumedBy?: { sessionId: string; viaAgent: boolean }
  /** Opt-in: re-prompt this session or agent when a human decides. */
  wake?: ApprovalWakeTarget
  /** Durable-delivery contract; see {@link ApprovalResumeContract}. Absent on every older record. */
  resume?: ApprovalResumeContract
  /** Sessions that asked to be woken by a detached `approval_wait`, besides
   *  `wake`. Stored on disk, never returned by the engine's reads (`getLateWake`
   *  reads it): it names other sessions and jobs. Absent on every older record. */
  lateWake?: ApprovalLateWakeTarget[]
  taskId?: string
  appId?: string
  /** Who may answer, as requested. Absent reads as `human`; decided on by a later step. */
  approver?: ApprovalApprover
  /** Attested launch operator allowed to decide a request for a specific delegate. */
  approverOperator?: string
  /** Human channels allowed to decide this approval. */
  channels: readonly ApprovalChannel[]
  requestedAt: string
  expiresAt?: string
  /** As requested; absent when the request did not say. */
  reach?: ApprovalReachOption
  decision?: ApprovalDecisionRecord
  consumedAt?: string
  /** What kind of thing is asked. Computed by the daemon at open, never chosen
   *  by a model, covered by no hash. Absent on every older record: a reader
   *  derives it (`approvalViewOf`) and never rewrites the record. */
  category?: ApprovalCategory
  /** True when the category came from a declaration or knowledge the daemon holds. */
  categoryVerified?: boolean
  /** The category a more trusted step overrode, or a declared one that was not accepted. */
  categoryDeclared?: ApprovalCategory
  /** Where the request comes from. `verified` only when the daemon derived it. */
  source?: ApprovalSource
  /** Who can actually stop the action. */
  control?: ApprovalControl
  /** Why the request exists. */
  reason?: ApprovalReason
  /** The rule that applied, `<layer>:<pattern>`. Written by the daemon's rule resolver only. */
  policyRuleId?: string
  /** True when an agent opened the request on its own. Written by the daemon only. */
  voluntary?: true
  /** For a harness or workflow target: whether the answer reached it. Read by the state; written by the producer of that answer. */
  applied?: "transmitted" | "not_applied"
  /** Why an approved answer did not reach the harness (`session_gone`, `expired`, `already_resolved`, `no_allow_option`, `restart`). */
  appliedReason?: string
  /** How the answer reaches the conversation that asked. Read by the state. */
  resumption?: ApprovalResumption
  /** Created by the daemon when a call enters it; a caller cannot choose it. Read by the state. */
  operationId?: string
  /** Other targets the same call touches, computed by the daemon and written once when the request opens. Never from a caller. */
  subjects?: string[]
  /** Every rule retained when several subjects resolved to equally strict answers (`policyRuleId` is the first). */
  policyRuleIds?: string[]
  /** Set once, on an approved record not yet consumed: it is held for the call of this session that was launched on it, and no other call may consume it. */
  reservedFor?: { sessionId: string; at: string }
  /** Only the human owner may answer. An agent may ask for it, never waive it. */
  personal?: true
  /** The refused request this one brings a new reason for. It goes to whoever said no. */
  reopens?: string
  /** The new reason given with `reopens`. */
  reopenReason?: string
  /** The owner changed a refusal: the record keeps its decision, the refusal no longer binds. */
  reopened?: { at: string; channel: ApprovalChannel; actorId?: string }
  /** A rules proposal the owner approved: whether anything was written, and why not. */
  rulesOutcome?: { applied: boolean; reason?: string; message?: string }
  /** A device-grant request the owner approved: whether a grant was written (its public id), and why not. */
  deviceGrantOutcome?: { granted: boolean; grantId?: string; reason?: string }
  /** The ordered responders as the rule wrote them (daemon code only). Absent: the single `approver` of old. */
  responders?: ResponderStepRecord[]
  /** The responder being asked now (`owner`, `operator://<ref>`, `supervisor`, `delegate`). Absent during a group step and when none is left. */
  pendingResponder?: string
  /** During a group step: the members that have not consented yet. */
  pendingResponders?: string[]
  /** Where the sequence stands: the step index, when it began and when it lapses. Written to disk so a restart re-arms it. */
  responderStep?: { index: number; startedAt: string; dueAt?: string }
  /** The consents of a group step, each signed as an ordinary approval. */
  consents?: ApprovalConsent[]
  /** Persisted with consumption by the isolated sudo approval engine. */
  sudoTicket?: { envelope: string; expires: number }
  /** Set when the producer cancelled the request (`pending -> cancelled`):
   *  never a signature, never consumable. Absent on every older record. */
  cancelledAt?: string
  /** Id of the replacement request, when the cancel named one. */
  supersedeBy?: string
  /** Why it was cancelled, when the cancel said (trimmed, at most
   *  {@link APPROVAL_CANCEL_REASON_MAX} characters). */
  cancelReason?: string
  /** The session that cancelled the request (`approval_cancel`), so the wake does not tell
   *  that session about its own act. Absent for an operator's cancel. */
  cancelledBySession?: string
  /** Set at cancel when a later session of the requesting operator, or a declared successor of
   *  the ended requesting session with the same agent identity and no operator named, withdrew
   *  the request rather than the requester itself: the audit trail of that widening, as
   *  `consumedBy.viaAgent` is for consume. Absent for the requester's own cancel and for an
   *  operator's cancel. */
  cancelledBySuccessor?: true
  /** Set only by `recordDelegatedAnswer`: the request was answered elsewhere and this cancel
   *  records it. Never derived from the free-text `cancelReason`. */
  delegatedAnswer?: true
}

/** Where an answer stands on its way back to the conversation that asked (AIP-7 1.5, "Answer, delivery and
 *  resumption"). `decided`: the request left `pending`. `delivered`: the transport accepted the message
 *  (never proof the conversation read it). `resumed`: proof the conversation took it up. Only moves forward.
 *  `manual`: the origin cannot be reached; the state stays `decided` and `reason` says why. */
export interface ApprovalResumption {
  state: "decided" | "delivered" | "resumed"
  manual?: boolean
  /** Why the origin could not be reached, with `manual`. Daemon-written text, never a caller's. */
  reason?: string
  /** The stable key of the one delivery; a replay carries the same key. */
  deliveryId?: string
}

/** Written when the request opens, before anything is announced, for a request a proven session opened with
 *  its wake on. Its presence is also the marker that this record takes part in durable delivery: a record
 *  decided before this existed carries none and is never replayed. The action itself is pinned by the
 *  record's own `payloadHash`, `target` and `operationId`; the suspended step is the origin conversation's
 *  own turn. */
export interface ApprovalResumeContract {
  /** The conversation that asked, proven from the session credential. */
  origin: { sessionId: string }
  /** Stable key of the answer's delivery. */
  deliveryId: string
  openedAt: string
}

/** Longest `reason` a cancel may carry. */
export const APPROVAL_CANCEL_REASON_MAX = 500

/** Lifetime given to a request that names no `expiresAt`: 7 days. The host
 *  overrides it with `approvals.defaultTtlMs`; 0 keeps such a request
 *  pending until decided or cancelled. */
export const DEFAULT_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Stable error codes for `approval_consume` / the HTTP twin. */
export type ApprovalErrorCode =
  | "approval_not_found"
  | "approval_not_approved"
  | "approval_pending"
  | "approval_denied"
  | "approval_cancelled"
  | "approval_reserved"
  | "approval_already_consumed"
  | "payload_mismatch"
  | "approval_expired"
  | "not_requester"
  | "approval_not_pending"
  | "no_agent_identity"
  | "refused_content"
  | "exception_closed"
  | "refusal_unknown"
  | "personal_only"
  | "field_not_allowed"
  | "reopen_invalid"
  | "target_mismatch"
  | "subject_not_covered"
  | "owner_unknown"
  | "not_owner"
  | "full_view_required"

export class ApprovalError extends Error {
  readonly name = "ApprovalError" as const
  constructor(
    readonly code: ApprovalErrorCode,
    message: string,
    /** Stable facts a caller may show, such as `refusedRequestId`. */
    readonly detail?: Readonly<Record<string, string>>,
  ) {
    super(message)
  }
}

/** Thrown by `decideByChannel` when the approval isn't `pending` any more —
 * not an `ApprovalErrorCode` (that vocabulary is about consuming, not
 * deciding); the HTTP layer maps this to 409. */
export class ApprovalNotPendingError extends Error {
  readonly name = "ApprovalNotPendingError" as const
  constructor(readonly status: ApprovalStatus) {
    super(`approval is "${status}", not pending`)
  }
}

/** Channel id recorded on a decision made by a delegated agent. */
export const DELEGATE_CHANNEL = "delegate"

/** Channel id of a refusal the delivery routing itself applied
 *  (`onUndelivered: "deny"`): no channel acknowledged past the delivery
 *  floor, so the routing line the operator declared refuses the request.
 *  Never a signature: the audit event carries it. */
export const UNDELIVERED_CHANNEL = "undelivered"

/** What a delegate may answer: approve, deny, or decline (doubt: the request moves on, it is not cancelled). */
export type DelegateVerdict = ApprovalDecision | "decline"

/** Stable refusal codes of `decideByDelegate`. */
export type ApprovalDelegateErrorCode = "not_delegated" | "human_only" | "not_pending" | "personal_only"

export class ApprovalDelegateError extends Error {
  readonly name = "ApprovalDelegateError" as const
  constructor(
    readonly code: ApprovalDelegateErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** The caller of `decideByDelegate`: the daemon-derived identity of the
 *  calling session, never a value the caller typed. */
export interface DelegateCaller {
  /** The AIP-9 operator ref recorded on the calling session at launch. */
  operator?: string
  /** The calling session, for the audit trail. */
  sessionId?: string
  /** The model the calling session runs, recorded as signature evidence. */
  modelId?: string
}

/** One-time card ticket for the `ui_card` channel (M2 wire-up point) — only
 *  the hash is ever persisted, mirroring the Orchestrator M1 gate reference. */
export interface CardTicketRecord {
  approvalId: string
  ticketHash: string
  expiresAt: string
  usedAt?: string
}

export type CardTicketErrorCode = "missing" | "expired" | "used" | "mismatch"

export class CardTicketError extends Error {
  readonly name = "CardTicketError" as const
  constructor(
    readonly code: CardTicketErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** 10 minutes — same TTL the Orchestrator M1 gate reference uses. */
export const CARD_TICKET_TTL_MS = 10 * 60 * 1000

/** A decision a subscriber still has to deliver to the system that asked for
 *  it (the Bureau bridge's W2 relay). Persisted next to the approval record as
 *  `<id>/relay-outbox.json`, so a daemon restart or an outage on the other side
 *  does not lose the human's answer. Holds NO header values or credentials: the
 *  target comes from `payload.json` and the connection is re-resolved at send. */
export interface RelayOutboxEntry {
  approvalId: string
  decision: "approved" | "denied"
  /** Failed delivery attempts so far. */
  attempts: number
  queuedAt: string
}

/** One adapter's pinned state for one approval — the generic form of what
 *  a chat adapter's open card is (a message sent and not yet closed, so
 *  a tap on a message sent before a daemon restart still decides, and a
 *  decision made while the daemon was down still strips the old
 *  message's buttons). Persisted next to the approval record as
 *  `<id>/adapter-state.json` keyed by adapter id; the pre-extraction
 *  single-adapter file is still read, so a card written before an upgrade
 *  survives it. Opaque JSON to the engine: the adapter owns the shape and
 *  validates what it reads back. No credentials, chat ids or user ids
 *  belong in it. */
export interface AdapterStateEntry {
  approvalId: string
  adapter: string
  state: unknown
}

/** Marker that a decision reached the system that asked for it, stored as
 *  `<id>/relayed.json`. The boot sweep skips approvals that carry one. */
export interface RelayedMarker {
  approvalId: string
  relayedAt: string
}

/** One REACH attempt for an approval, kept append-only in `<id>/reach.json`.
 *  A receipt plus the key it was for and what triggered it (`route` for the
 *  `approval:requested` pass, `watchdog` for the floor). No URL, secret, chat
 *  id or user id is ever stored. */
export interface ReachReceiptEntry {
  dedupeKey: string
  /** Presentation this receipt is for; absent means the first. */
  ordinal?: number
  adapterId: string
  kind: string
  status: "delivered" | "deferred" | "deduped" | "undelivered" | "failed"
  until?: string
  reason?: string
  at: string
  trigger: "route" | "watchdog"
}
/** Approval of one protected browser login fill through the Bureau bridge. */
export const PROTECTED_BROWSER_APPROVAL_KIND = "bureau.protected-login"
