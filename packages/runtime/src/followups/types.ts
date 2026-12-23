/**
 * Follow-up ledger (draft spec `follow-up/v1`, not yet a numbered AIP): the durable record of
 * something owed at a date, either by an agent (a commitment) or to an agent
 * by a human (a wait).
 *
 * A follow-up belongs to an agent IDENTITY (its label), never to a session id:
 * sessions are disposable, the record outlives them. The host owns the clock
 * (`scheduler.ts`); the record carries the continuity.
 *
 * Silence is a state, never an answer: a wait nobody answered has no
 * `outcome`, and nothing an agent can call produces `answered`, `declined` or
 * `dropped`.
 */

export const FOLLOWUP_KINDS = ["commitment", "wait"] as const
export type FollowupKind = (typeof FOLLOWUP_KINDS)[number]

export const FOLLOWUP_STATES = ["proposed", "open", "overdue", "escalated", "closed"] as const
export type FollowupState = (typeof FOLLOWUP_STATES)[number]

export type FollowupFlag = "orphaned" | "late" | "frozen" | "undelivered"

export type FollowupOpenedBy = "agent" | "host" | "clerk" | "operator"

/** There is no outcome for silence. */
export type FollowupOutcome =
  | "kept"
  | "released"
  | "broken"
  | "answered"
  | "declined"
  | "dropped"
  | "withdrawn"
  | "superseded"
  | "rejected"

/** Outcomes an agent (or the operator) may write through the ledger's public
 *  close. The three that only a principal's own answer produces
 *  (`answered`, `declined`, `dropped`) are absent on purpose. */
export const OWNER_CLOSE_OUTCOMES = ["kept", "released", "broken", "withdrawn"] as const
export type OwnerCloseOutcome = (typeof OWNER_CLOSE_OUTCOMES)[number]

/** Event a due can wait for. Only the ledger's own event is subscribable in
 *  this version; any other event is refused at opening rather than accepted
 *  and never observed. */
export type FollowupEventRef = { event: "followup-closed"; id: string }

export type FollowupDue =
  | { at: string }
  | { on: FollowupEventRef; noLaterThan: string }

export type FollowupClosure = { by: "owner" }

export interface AskOption {
  id: string
  label: string
  consequence?: string
}

export interface Evidence {
  kind: string
  ref: string
  verified?: boolean
}

export type FollowupSubjectKind = "approval" | "permission" | "run-input" | "question"

export interface FollowupSubject {
  kind: FollowupSubjectKind
  ref: string
}

export interface FollowupHistoryEntry {
  at: string
  event:
    | "opened"
    | "redated"
    | "due-fired"
    | "subject-unanswered"
    | "delivery-failed"
    | "presented"
    | "snoozed"
    | "reengaged"
    | "review"
    | "closed"
  by: "agent" | "host" | "operator"
  note?: string
}

/** Re-presentation state of a wait (the host's schedule for reaching the
 *  human again; see `represent.ts`). The first presentation is implicit (the
 *  wait's `openedAt`): only the later ones are recorded. */
export interface WaitRepresentation {
  /** Ordinal of the latest presentation (1 = the first, never recorded). */
  ordinal: number
  /** Every re-presentation (ordinal 2 and up), oldest first. */
  presentations: { ordinal: number; at: string }[]
  /** Scheduled steps already used. A re-presentation caused by a snooze does
   *  not use one. */
  stepsDone: number
  /** Snoozes the human used. */
  snoozes: number
  snoozedUntil?: string
  /** When the presentation a snooze asked for went out: the silence is
   *  counted from there, not from the opening. */
  awaitingSince?: string
  /** When the owner was told, once and for good, that this wait is silent. */
  reengagedAt?: string
  /** Failed attempts to tell the owner so. Apart from `deliveryAttempts`, so
   *  they never eat into the notice of a later expiry. */
  ownerAttempts?: number
  /** The wait left the calendar and is listed in the review. It stays open:
   *  the host never closes it. */
  review?: { since: string; reason: ReviewReason }
}

/** `reengaged`: its owner was told nobody answered. `owner-unreachable`: that
 *  notice could not be delivered. */
export type ReviewReason = "calendar-exhausted" | "snooze-limit" | "reengaged" | "owner-unreachable"

export interface FollowUp {
  /** `fu_<opaque>` */
  id: string
  kind: FollowupKind
  /** AIP-42 agent identity (the agent's label). Never a session id. Absent
   *  when the requester is not an agent (an operator, an app): only the
   *  principal-side rules apply then. */
  owner?: string
  title: string
  detail?: string
  state: FollowupState
  flags?: FollowupFlag[]
  /** Id of the first follow-up of the chain. */
  lineage: string
  supersedes?: string
  openedAt: string
  openedBy: FollowupOpenedBy
  origin?: { sessionId?: string; taskId?: string; runId?: string }
  links?: { rel: string; ref: string }[]
  dedupeKey?: string
  history: FollowupHistoryEntry[]

  // commitment only
  due?: FollowupDue
  closes?: FollowupClosure
  /** Redates used, counted over the lineage. */
  redates?: number
  wakes?: { total: number; idle: number }
  /** When the awaited event of a `due.on` was observed. */
  dueResolvedAt?: string

  // wait only
  principal?: string
  subject?: FollowupSubject
  /** When the subject lapses (an approval's `expiresAt`). The ledger arms its
   *  own timer at this instant: it never relies on the subject's engine
   *  noticing. */
  subjectExpiresAt?: string
  ask?: { options: AskOption[]; recommended?: string; ifUnanswered: string }
  /** Set when the subject expired with nobody answering. The wait stays
   *  `open`, carries NO outcome, and is never read as an approval. */
  unanswered?: { reason: "subject-expired"; at: string }
  rerequests?: number
  /** Present once the wait was presented again, snoozed or put in review. */
  represent?: WaitRepresentation

  /** Set once the timer's notice (due, deadline, or subject expiry) went
   *  through the host. A restart never fires it a second time. */
  firedAt?: string
  deliveryAttempts?: number

  // closure
  closedAt?: string
  outcome?: FollowupOutcome
  closeReason?: string
  evidence?: Evidence[]
}

/** Who is acting on the ledger. */
export type FollowupActor =
  | { kind: "agent"; id: string; sessionId?: string }
  | { kind: "operator" }
  | { kind: "host" }

export type FollowupErrorCode =
  | "followup_not_found"
  | "forbidden"
  | "invalid"
  | "no_agent_identity"
  | "evidence_required"
  | "reason_required"
  | "redate_limit"
  | "open_limit"
  | "not_open"
  | "subject_bound"
  | "unsupported_event"

export class FollowupError extends Error {
  readonly name = "FollowupError" as const
  constructor(
    readonly code: FollowupErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export interface FollowupLimits {
  /** Open follow-ups per owner (host-projected waits do not count). */
  maxOpenPerOwner: number
  /** Redates over a lineage. */
  maxRedates: number
  /** Window in which a new commitment joins the lineage of one closed
   *  `released` or `superseded`. */
  lineageWindowMs: number
  /** Due given when the agent gives none. */
  defaultDueMs: number
  titleMax: number
  detailMax: number
  reasonMax: number
}

export const DEFAULT_FOLLOWUP_LIMITS: FollowupLimits = {
  maxOpenPerOwner: 50,
  maxRedates: 2,
  lineageWindowMs: 24 * 60 * 60 * 1000,
  defaultDueMs: 24 * 60 * 60 * 1000,
  titleMax: 200,
  detailMax: 2000,
  reasonMax: 500,
}

/** The principal a wait is addressed to when nothing says otherwise (the
 *  agent block's default, `principal: owner`). */
export const DEFAULT_PRINCIPAL = "owner"
