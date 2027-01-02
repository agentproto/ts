/**
 * The approvals engine — the daemon's human-approval primitive (AIP-7
 * signatures as the mechanism).
 *
 * Every mutation here is atomic in the sense the Orchestrator M1 gate uses the
 * word: the status check + in-memory mutation + sync persistence happen
 * with NO `await` between them, so a second concurrent call always
 * observes the first call's write. The AIP-7 signature write
 * (`signArtifact`) and its audit event are async and run AFTER that
 * synchronous transition — a decide can never race itself, only the
 * signature can arrive slightly after the status flip a `wait()` caller
 * already observed pending→approved.
 *
 * Nothing exported here can decide, mint a ticket, or sign — the one
 * decide entry, `decideByChannel`, is reachable only from a surface whose
 * caller has already checked that surface's actor proof (an HTTP decide
 * route behind its Origin allowlist or shared secret, an adapter bridge
 * that verified its chat and user allow-lists, a link token's verified
 * claims, the app-only card tool presenting its one-time ticket);
 * `mintCardTicket` only from the card list tool. The MCP tools facing an
 * agent (`approvals/tools.ts`) expose only `request` / `get` / `wait` /
 * `consume` / `cancel` (a caller cancelling its own request, never deciding).
 *
 * The engine knows no channel by name — not even the AIP-7 reference
 * channels. Which channels exist is the registry plus the host's
 * configuration (`registry.ts`, wired by the host); the host passes the
 * enabled channel ids to `createApprovalsEngine`, a request declares a
 * subset, and `decideByChannel` refuses anything the request did not
 * declare. The surface implementations live in the host's routes and the
 * adapter packages; a new channel appears by configuration alone, with
 * zero engine diff.
 *
 * No task-board coupling here — that lands in a later lane (E1b). A
 * request's `taskId` is recorded verbatim and rides the `approval:*`
 * events for a future subscriber; this engine never reads or writes a
 * task ledger.
 */

import { assertMayOpenOsPermission, type OsPermissionMark } from "./os-permission-kind.js"; import { assertMayOpenMcpImport, MCP_IMPORT_KIND, type McpImportMark } from "./mcp-import-kind.js"
import { claimOwnerPresenceIssuer, type OwnerPresence } from "./owner-presence.js"

const issueOwnerPresence = claimOwnerPresenceIssuer()
import { SUDO_APPROVAL_KIND } from "../sudo/contract.js"
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"

import { recordAuditEvent, signArtifact } from "@agentproto/governance-engine"

import type { SessionEventBus } from "../sessions/event-bus.js"
import { canonicalOperatorRef } from "../sessions/operator.js"
import { delegateSigner } from "./delegation.js"
import { createResponders } from "./responders/runtime.js"
import { createDelegateFlow, createOwnerFlow } from "./responders/delegate-flow.js"
import { validateResponders } from "./responders/steps.js"
import { isRequesterOperator } from "./record-identity.js"
import {
  classifyApproval,
  sourceOfRequest,
  type AppManifestCategories,
  type ApprovalCategory,
  type ApprovalHostFacts,
} from "./classification.js"
import { admitIntake, withIntake, type RequestIntake } from "./request-intake/admit.js"
import type { OwnerProof } from "./request-intake/owner.js"
import { createReopen } from "./request-intake/reopen.js"
import { checkConsumeBinding, type ConsumeBinding } from "./request-intake/consume-binding.js"
import { isSameAttestedOperator } from "./request-intake/demandeur.js"
import { assertCancellable, normalizeAgent, sameRequester } from "./supersede.js"
import { findApprovalForCall, findRefusal, findReusable, type ApprovalForCallQuery, type RefusalQuery, type RequestClass, type ReuseQuery } from "./request-intake/lookup.js"
import { readingText } from "./reading-text.js"
import { refusalReason } from "./refusal-reason.js"
import { buildReadableCard, type ReadableCardInput } from "./readable-card.js"
import { matchesApprovalFilter, type ApprovalListFilter } from "./filter.js"
import { targetOfKind } from "../permissions/target-id.js"
import { canonicalPayloadFor, payloadSha256, sha256Hex } from "./canonical.js"
import { RULES_CHANGE_KIND } from "./rules-change/kind.js"
import { createRulesChangeGlue, OPERATOR_TERMINAL_CHANNEL, type RulesChangeHooks } from "./rules-change/engine-glue.js"
import type { RulesChangeMark } from "./rules-change/mark.js"
import { createDeviceGrantGlue, type DeviceGrantMark } from "./device-grant/engine-glue.js"
import { auditActorOf } from "./requester.js"
import { resolveApprovalsGovernanceConfig } from "./governance.js"
import { assertConsumableStatus } from "./error-status.js"
import { openWakeFor, resumeFieldFor } from "./resumption/open-wake.js"
import { createResumptionOps } from "./resumption/engine-ops.js"
import {
  defaultApprovalsHomeDir,
  loadAllApprovals, removeApprovalDir,
  loadAllCardTickets,
  hasRelayedMarker,
  loadAllRelayOutbox,
  loadAdapterStates,
  payloadRelativePath,
  readAdapterState,
  readCardTicket,
  readPayload,
  removeAdapterState,
  removeRelayOutbox,
  writeAdapterState,
  writeApprovalRecord,
  writeCardTicket,
  writePayload,
  writeRelayOutbox,
  writeRelayedMarker,
  appendReachReceipt,
  readReachReceipts,
} from "./store.js"
import {
  APPROVAL_CANCEL_REASON_MAX,
  CARD_TICKET_TTL_MS,
  DEFAULT_APPROVAL_TTL_MS,
  ApprovalError,
  ApprovalNotPendingError,
  ApprovalDelegateError,
  DELEGATE_CHANNEL,
  UNDELIVERED_CHANNEL,
  CardTicketError,
  type DelegateCaller,
  type DelegateVerdict,
  type AdapterStateEntry,
  type ApprovalChannel,
  type ApprovalDecision,
  type ApprovalOrigin,
  type ApprovalApprover,
  type ApprovalReachOption,
  type ApprovalRecord,
  type ApprovalResumption,
  type ApprovalRequester,
  type ApprovalStatus,
  type ApprovalLateWakeTarget,
  type ApprovalWakeTarget,
  type CardTicketErrorCode,
  type CardTicketRecord,
  type ReachReceiptEntry,
  type RelayOutboxEntry,
} from "./types.js"

export interface ApprovalRequestInput {
  kind: string
  /** Canonical target id (`permissions/target-id.ts`), written next to `kind`
   *  by the newer producers. `kind` stays for the records that predate it. */
  target?: string
  title: string
  preview: unknown
  payload: unknown
  taskId?: string
  appId?: string
  /** Who may answer. Stored on the record as given; absent reads as `human`.
   *  Written by the tool-mode sites today, decided on by a later step. */
  approver?: ApprovalApprover
  /** Pin an agent-only request to one attested launch operator. */
  approverOperator?: string
  /** Restrict to a subset of the enabled channels. Omit for "every
   *  channel this daemon has enabled" (see {@link ApprovalsEngineOptions.channels}). */
  channels?: readonly ApprovalChannel[]
  expiresAt?: string
  /** Who to re-prompt when the request ends. A session requester always wakes its own session unless
   *  this is `false`; an operator requester wakes only a target trusted in-process code names here
   *  (`resumption/open-wake.ts`). */
  wake?: ApprovalWakeTarget | false
  /** REACH opt-out or urgency, stored on the record as given. */
  reach?: ApprovalReachOption
  /** A later session of the same agent identity may consume it. Refused
   *  (`no_agent_identity`) when the requester has no attested identity. */
  consumableByAgent?: boolean
  /** The session the request is made on behalf of (a producer app relaying
   *  for the session that called its tool). Honoured only for an operator
   *  requester: a session requester's record always carries its own id, so
   *  a session can never name another one. Validated by the caller. */
  originSessionId?: string
  /** What the daemon itself knows about this request: only daemon code sets it.
   *  The model-callable tool and `POST /approvals` never pass it. */
  facts?: ApprovalHostFacts
  /** A category a network caller sent (`POST /approvals`). Kept only as a
   *  declaration: checked against the manifest of the app it names. */
  declaredCategory?: ApprovalCategory
  /** Ask for the readable card: the engine writes `summary` and `sections` into the
   *  preview from the tool's declaration and these real arguments. Daemon code only. */
  card?: Pick<ReadableCardInput, "tool" | "args">
  /** One call, one request: the operation, subjects, repeat and refusal rules. Daemon code only;
   *  absent, the request opens as it always did (`request-intake/admit.ts`). */
  intake?: RequestIntake
  /** Only the daemon's rules-proposal tool holds the first, and its device-grant routes the second; `rules_change` and `app_device_grant` open with nothing else. */
  ruleChangeMark?: RulesChangeMark; deviceGrantMark?: DeviceGrantMark; osPermissionMark?: OsPermissionMark; mcpImportMark?: McpImportMark
}

export interface ApprovalsEngineOptions {
  /** Root dir for persisted approvals. Defaults to `~/.agentproto/approvals`;
   *  tests pass a tmp dir. */
  homeDir?: string
  /** Only the isolated sudo authority opens this approval type. */
  sudoAuthority?: true
  sessionEvents: SessionEventBus
  /** The decision-channel ids the host's configuration enables — the
   *  registry-resolved set the host wired (the reference channels, the
   *  adapter channels its config names, a link-configured channel). The
   *  engine only stores the ids; it knows none by name. Empty/absent ⇒ no
   *  channel: every new request's `channels` is empty and every decide is
   *  refused. A request narrows this set, it never widens it. */
  channels?: readonly string[]
  /** Enabled channels a request gets ONLY when it names them: they are left
   *  out of "every enabled channel", so a request that names no channel never
   *  becomes decidable through them (the follow-up test channel). */
  explicitOnlyChannels?: readonly string[]
  /** The channel whose decisions require an engine-issued one-time ticket. */
  ticketChannel?: string
  /** Resolve the origin chain of the session a request is asked for (the
   *  host wires `resolveApprovalOrigin` over its sessions registry). Called
   *  once per request; its answer is frozen on the record. Absent ⇒ no
   *  `origin` is recorded. */
  resolveOrigin?: (sessionId: string) => ApprovalOrigin | undefined
  /** Lifetime of a request that names no `expiresAt`, in ms
   *  (`approvals.defaultTtlMs`). Absent ⇒ {@link DEFAULT_APPROVAL_TTL_MS};
   *  0 or less ⇒ no default, such a request stays pending until decided or
   *  cancelled. Also applied to a record already stored without
   *  `expiresAt`: it expires at `requestedAt` + this. */
  defaultTtlMs?: number
  /** The attested agent identity (label) of a session, from the host's own
   *  registry, never from a caller. Absent ⇒ no request can be
   *  `consumableByAgent`. */
  agentIdOfSession?: (sessionId: string) => string | undefined
  /** Declared `succeededBy` chain of an ended session (neither `running` nor `starting`), oldest successor first, each with its frozen identity; `undefined` when unknown, live or cyclic. Absent: no successor cancel. */
  endedSuccessorChainOf?: (sessionId: string) => readonly { sessionId: string; succeededByAgentId?: string }[] | undefined
  /** The attested launch operator of a session, from the host's own registry.
   *  Frozen on a request as `originOperator`. */
  operatorOfSession?: (sessionId: string) => string | undefined
  /** The operator of a session whose launch PROVED it. Reads the supervisor step: a parent that is not proved gives it no one, so the step is skipped. Absent: `operatorOfSession`. */
  provedOperatorOfSession?: (sessionId: string) => string | undefined
  /** The operator a session NAMED at launch, proved or not. It only ever takes a right away (it is kept as `declaredOperator`
   *  for a session that was not proved), never gives one. Absent: the proved operator is the only one known. */
  namedOperatorOfSession?: (sessionId: string) => string | undefined
  /** The category table an installed app's manifest declares for its own
   *  requests, or `undefined` when the app is unknown or declares none. */
  appManifest?: (appId: string) => AppManifestCategories | undefined
  /** Who is delegated what: resolves the delegation that lets `operator`
   *  decide a request about `target`, or `undefined`. Absent ⇒ nobody is
   *  delegated and every `decideByDelegate` is refused `not_delegated`. The
   *  host wires it to the AIP-38 grant evaluation (`delegation.ts`). */
  resolveDelegation?: (operator: string, target: string) => DelegationGrant | undefined | Promise<DelegationGrant | undefined>
  /** The operators holding a valid delegation over every one of some targets, with when it ends. Absent ⇒ no `delegate` step has a holder. */
  delegationHolders?: (targets: readonly string[]) => Promise<Array<{ operator: string; until?: number }>>
  /** Do not arm the expiry timers of the records restored at boot: the host calls
   *  {@link ApprovalsEngine.armBootTimers} once every subscriber of the approval events is
   *  wired, so a record that lapsed while the daemon was down is not announced to nobody. */
  deferBootTimers?: true
  /** What the host can prove about the owner (`approvals/owner-proof.ts`). A personal request and the
   *  reopening of a refusal need it: without it, or with no enabled channel on which the owner can be
   *  recognised, a personal request is refused at the opening (`owner_unknown`) and nothing is reopened.
   *  A daemon token alone proves no one; a delegate never counts. */
  owner?: OwnerProof
  /** What to set so that the owner can be recognised, said in the refusal of a personal request. Written by the surface module that knows the channel. */
  ownerHint?: string
  /** Applies an approved rules proposal and settles one a stop interrupted (`rules-change/engine-glue.ts`). */
  rulesChange?: RulesChangeHooks
}

/** A delegation that covers one request: `id` names it in the audit trail. */
export interface DelegationGrant {
  id: string
  /** When the grant ends (epoch ms), read again in the synchronous step that writes an answer. */
  until?: number
}

export interface ApprovalCancelOptions {
  /** Id of the replacement request. */
  supersedeBy?: string
  /** Why it is cancelled; trimmed and cut to
   *  {@link APPROVAL_CANCEL_REASON_MAX} characters. */
  reason?: string
  /** The caller is the local operator principal of `POST
   *  /approvals/:id/cancel`: it may cancel any pending approval, whoever
   *  requested it. Honoured only with an operator requester. */
  operatorOverride?: boolean
}

export type { ApprovalListFilter }

export interface ApprovalDecideEvidence {
  ipAddress: string
  userAgent: string
  /** The decider's verified user id on the deciding surface (an approval
   *  link's verified user, a chat adapter's verified member). Stored on the
   *  decision record and carried by `approval:decided`. */
  actorId?: string
  /** The surface showed the whole request (the approval page). A request that needs it cannot be approved without. */
  fullView?: true
  /** The mark of a decision given at the terminal (`rules-change/terminal-mark.ts`); the engine reads it through its rules glue and nothing else. */
  terminal?: unknown
  /** Why the person refused. Read on a refusal only; anything but text is ignored, and the text is masked and bounded ({@link refusalReason}). */
  reason?: string
}

export interface ApprovalsEngine {
  enabledChannels: readonly ApprovalChannel[]
  /** The approvals home dir the engine was built with: the root the audit
   *  chain, signatures and records live under. Read by the routing HTTP
   *  surface (routing-http.ts) to anchor its audit events in the same
   *  chain. */
  governanceHomeDir: string
  request(input: ApprovalRequestInput, requester: ApprovalRequester): ApprovalRecord
  /** Like `request`, and says whether a repeat of the call found the request or approval it already had. */
  openRequest(input: ApprovalRequestInput, requester: ApprovalRequester): { record: ApprovalRecord; reused: boolean }
  /** The open request or unconsumed approval of a requester for a content (read from the table, which boot reloads from disk). */
  findReusable(query: ReuseQuery): ApprovalRecord | undefined
  /** An approval not yet consumed that the real call that follows may use (any class, with its class). */
  findApprovalForCall(query: ApprovalForCallQuery): { record: ApprovalRecord; class: RequestClass } | undefined
  /** The no that still binds a content for a requester's group, under any identifier or rule. */
  findRefusal(query: RefusalQuery): ApprovalRecord | undefined
  /** The owner changes a refusal: `approval:reopened`, the record keeps its decision. The caller has checked the actor proof of `channel`. */
  reopen(id: string, channel: ApprovalChannel, evidence: ApprovalDecideEvidence): Promise<ApprovalRecord>
  get(id: string): ApprovalRecord | undefined
  /** The pinned payload's parsed JSON, read from `<id>/payload.json`. This is
   *  the restart-safe source for a subscriber that acts on a decision:
   *  `undefined` when the file is missing or unparsable. */
  getPayload(id: string): unknown | undefined
  list(filter?: ApprovalListFilter): ApprovalRecord[]
  /** Persist a decision a subscriber still has to deliver, next to the
   *  approval record. Overwrites an earlier entry for the same approval. */
  putRelayOutbox(entry: RelayOutboxEntry): void
  /** Drop the entry once the decision is delivered or can never be. */
  removeRelayOutbox(id: string): void
  /** Every persisted undelivered decision, read from disk. */
  listRelayOutbox(): RelayOutboxEntry[]
  /** Record that the decision reached the system that asked for it, so the
   *  boot sweep does not relay it again. */
  markRelayed(id: string): void
  /** Whether {@link markRelayed} was called for this approval. */
  isRelayed(id: string): boolean
  /** Persist one adapter's open state next to the approval record (opaque
   *  JSON the adapter owns), so a tap on a message sent before a daemon
   *  restart still decides. Overwrites an earlier state for the pair. */
  putAdapterState(id: string, adapter: string, state: unknown): void
  /** Drop the state once its message is closed, whatever the channel. */
  removeAdapterState(id: string, adapter: string): void
  /** One adapter's state for one approval: the generic file first, the
   *  legacy single-adapter file included. */
  getAdapterState(id: string, adapter: string): unknown | undefined
  /** Every persisted open state of one adapter, read from disk. */
  listAdapterStates(adapter: string): AdapterStateEntry[]
  /** Every REACH attempt for this approval (`<id>/reach.json`), oldest first. */
  listReachReceipts(id: string): ReachReceiptEntry[]
  /** Append one REACH attempt next to the approval record. */
  appendReachReceipt(id: string, entry: ReachReceiptEntry): void
  /** Resolve once the approval leaves `pending` (approved/denied/expired/cancelled),
   *  or after `timeoutMs` with whatever the current record is (still
   *  pending, most likely). Resolves immediately if already decided. */
  wait(id: string, timeoutMs: number, signal?: AbortSignal): Promise<ApprovalRecord | undefined>
  /** Move a record's `resumption` forward (decided, delivered, resumed; `manual` with a reason keeps it at
   *  decided). Never backwards, never on a record that is still pending or carries no `resume` contract.
   *  Returns whether anything changed. Written to disk before it returns. */
  recordResumption(id: string, next: ApprovalResumption): boolean
  recordApplied(id: string, applied: "transmitted" | "not_applied", reason?: string): boolean // once, on an approved harness answer; `not_applied` is never consumed
  reserveGranted(id: string, sessionId: string, accepts: (record: ApprovalRecord) => boolean): boolean // an approved unused record held for one session's call (disk first)
  releaseReserved(id: string, sessionId: string): boolean // the call never started: the hold is given back
  /** Where this engine keeps its records (and the delivery files next to them). */
  readonly homeDir: string
  /** Whether a decision on `channel` by `actorId` is the declared owner's (the same proof a personal request uses). */
  isOwnerDecision(channel: ApprovalChannel, actorId: string | undefined): boolean
  /** The proof that the owner in person approved this MCP import, while the record is approved; no other kind gives one. Nothing consumes it yet (the commit step is to come). In memory only: gone after a restart. */
  ownerPresence(id: string): OwnerPresence | undefined
  /** Arm the wake of a PENDING record that was opened without one (a site that held the call and
   *  stopped waiting while the request stays open). Only the requesting session itself can be armed:
   *  false, changing nothing, when the record is missing, not pending, already carries a wake, or was
   *  not opened by that session. */
  armWake(id: string, sessionId: string): boolean
  /** Undo `armWake` when a new in-process wait takes the request over; never removes a requested wake. */
  disarmWake(id: string, sessionId: string): boolean
  /** Add a wake target to an existing PENDING record, next to `wake` (which is
   *  never touched). One per session: adding again for the same session
   *  replaces it. Returns false, changing nothing, when the record is missing
   *  or no longer pending. */
  addLateWake(id: string, target: ApprovalLateWakeTarget): boolean
  /** Re-point the late target that carries `jobId` to `sessionId`, atomically: another target of that
   *  session is replaced (one per session). Returns false, changing nothing (the old target stays), when
   *  the record is missing, no longer pending, or carries no target for the job. */
  moveLateWake(id: string, jobId: string, sessionId: string): boolean
  /** The late wake targets of a record. Every read of the engine leaves them out. */
  getLateWake(id: string): readonly ApprovalLateWakeTarget[]
  /** Arm the expiry timers of the restored pending records (see `deferBootTimers`). Idempotent. */
  armBootTimers(): void
  /** Called when a decision's signing or audit write fails after the record changed state: no
   *  `approval:decided` follows, so a subscriber that waits on the approval must end. */
  onFinishError(listener: (approvalId: string, error: unknown) => void): () => void
  /** Remove the late target that carries `jobId`, on a record in any state (the job ended, so the
   *  target is dead weight on a terminal one too). Returns whether one was removed. */
  removeLateWake(id: string, jobId: string): boolean
  /** The one decide entry. The caller — a surface that has already checked
   *  its own actor proof (an HTTP decide route behind its Origin allowlist
   *  or shared secret, an adapter bridge that verified its allow-lists, a
   *  link token's verified claims, the app-only card tool presenting its
   *  one-time ticket) — supplies the channel id; this refuses anything the
   *  request did not declare. Same AIP-7 signature, same single
   *  consumption, whatever the channel. `proof` is the channel's actor
   *  proof credential when it is a one-time ticket: verified and burned
   *  here (on any attempt), and its hash recorded as the signature's
   *  `signedUrlToken`. */
  decideByChannel(
    id: string,
    decision: ApprovalDecision,
    channel: ApprovalChannel,
    evidence: ApprovalDecideEvidence,
    proof?: { ticket: string },
  ): Promise<ApprovalRecord>
  /** `approver` is a constraint on the TYPE of principal that may decide a
   *  request: `human` admits `user://` identities only (the authenticated human
   *  channels of `decideByChannel`), `agent` admits `operator://` only (this
   *  verb), `any` both. That is why the two entries are separate and why a human
   *  channel is never refused on a request marked `agent`.
   *
   *  The delegated decide entry: an agent decides a request under its own
   *  identity (AIP-7: only what is declared approvable by an agent, by a
   *  delegation the operator declared). Accepted only when the request is
   *  `pending`, its `approver` is `agent` or `any` (absent = `human`), and
   *  `resolveDelegation` finds a delegation for `caller.operator` over the
   *  request's target (`target`, else `targetOfKind(kind)`). Refusals throw `ApprovalDelegateError` with a stable
   *  code: `not_pending`, `human_only`, `not_delegated`. The check and the
   *  transition are one synchronous step, so with `approver: "any"` the first
   *  decision (an agent's or a human's) wins and the other is refused. An
   *  approve is signed `agent:<operator>` (`agent_confirm`); both outcomes
   *  are audited with `actorKind: "agent"`. */
  decideByDelegate(id: string, caller: DelegateCaller, verdict: DelegateVerdict, reason?: string): Promise<ApprovalRecord>
  /** The delivery-routing policy `onUndelivered: "deny"`, applied by the REACH
   *  router: a pending approval whose channels never acknowledged past the
   *  delivery floor is refused. Not a human decision and never a signature:
   *  the record gets a `denied` decision on the `undelivered` channel, one
   *  `approval.denied` audit event, and `approval:decided` is emitted (so an
   *  announced card is closed). Same order as every other decide path — the
   *  synchronous `pending` check and write first, the audit event after —
   *  so the append-only chain never holds a refusal that did not happen:
   *  from the write on, the deny is committed, and a decide racing the
   *  audit await reads the request as already decided. Returns the record,
   *  or `undefined` when it is not pending. */
  denyUndelivered(id: string, reason?: string): Promise<ApprovalRecord | undefined>
  /** Mint the one-time ticket the card surface's proof rests on (only the
   *  hash is ever persisted). Refuses anything not pending. */
  mintCardTicket(id: string): { ticket: string; expiresAt: string }
  /** `bind` carries the target and subjects of the call that consumes; a mismatch is refused. */
  consume(id: string, requester: ApprovalRequester, payload: unknown, bind?: ConsumeBinding): ApprovalRecord
  consumeSudo(
    id: string, payload: unknown, channel: string, actors: ReadonlySet<string>,
    mint: (record: Readonly<ApprovalRecord>) => NonNullable<ApprovalRecord["sudoTicket"]>,
  ): ApprovalRecord
  /** `pending -> cancelled`, requested by the producer of the request (the
   *  session that created it, or the operator) and nobody else. Never a
   *  signature: the record gets `cancelledAt` (and `supersedeBy`, the
   *  replacement request's id, when given), an `approval:cancelled` audit
   *  event is appended and the event of the same name is emitted so
   *  announced cards are closed. Refuses a request that is not pending
   *  (`approval_not_pending`) and one the caller did not create
   *  (`not_requester`); an existing decision is never altered. */
  cancel(id: string, requester: ApprovalRequester, opts?: ApprovalCancelOptions): Promise<ApprovalRecord>
  /** The cancel verification `cancel` shares with `approval_request` with `supersedes`: exists, right without an operator override, pending. */
  assertCancelable(id: string, requester: ApprovalRequester): ApprovalRecord
  /** The "delegated answer" path (AIP-7: agents never decide). An
   *  orchestrator answered the harness-side request on its own authority, so
   *  the daemon withdraws every still-pending engine approval linked to that
   *  request (`pending -> cancelled`, reason `delegated`, never a signature)
   *  and appends one `approval.cancelled` audit event each (it names the
   *  delegating session). It always appends one `approval.delegated`
   *  event: subject, delegate, scope, time, outcome and the cancelled ids
   *  (empty when nothing is linked). An approval that is no longer pending is
   *  left untouched (a human decided first). Resolves with the cancelled ids. */
  recordDelegatedAnswer(input: DelegatedAnswerInput): Promise<{ cancelled: string[]; keptOpen?: string[] }>
  dispose(): void
}

/** What an orchestrator answered, for {@link ApprovalsEngine.recordDelegatedAnswer}. */
export interface DelegatedAnswerInput {
  /** The orchestrator session that answered; absent for the local operator's own call. */
  delegateSessionId?: string
  /** The request it answered: a held harness permission, a parked workflow approval, a suspended step, or an escalated input. */
  subject: { kind: "harness-permission" | "workflow-approval" | "workflow-suspend" | "workflow-escalation"; id: string; sessionId?: string }
  /** The outcome it chose, as the tool reported it. */
  outcome: string
  /** Engine approvals linked to the subject; the pending ones are cancelled. */
  approvalIds?: readonly string[]
}

/** Cancel reason of an approval withdrawn by a delegated answer. */
export const APPROVAL_DELEGATED_CANCEL_REASON = "delegated"

export function createApprovalsEngine(opts: ApprovalsEngineOptions): ApprovalsEngine {
  const homeDir = opts.homeDir ?? defaultApprovalsHomeDir()
  const { sessionEvents } = opts
  // The engine knows no channel by name: the host resolved this list from
  // its configuration (registry + adapter wiring); a request narrows it,
  // never widens it.
  const enabledChannels: ApprovalChannel[] = []
  for (const channel of opts.channels ?? []) {
    // The terminal is never enabled by a list: a request carries it only when the daemon opened it as a rules change.
    if (channel !== OPERATOR_TERMINAL_CHANNEL && !enabledChannels.includes(channel)) enabledChannels.push(channel)
  }

  const { ticketChannel } = opts
  const defaultTtlMs = opts.defaultTtlMs ?? DEFAULT_APPROVAL_TTL_MS
  /** When a pending record lapses: its own `expiresAt`, else (a request
   *  that named none, older records included) `requestedAt` + the default
   *  lifetime. `undefined` ⇒ never. */
  const expiryMs = (record: ApprovalRecord): number | undefined => {
    if (record.expiresAt) return Date.parse(record.expiresAt)
    if (defaultTtlMs <= 0) return undefined
    const requested = Date.parse(record.requestedAt)
    return Number.isFinite(requested) ? requested + defaultTtlMs : undefined
  }
  const approvals = loadAllApprovals(homeDir)
  // D3: a relay card must never survive a restart; cancel pending mcp-input-required.
  for (const [id, rec] of approvals) {
    if (rec.status === "pending" && rec.kind === "mcp-input-required") {
      const cancelled = { ...rec, status: "cancelled" as const, cancelledAt: new Date().toISOString(), cancelReason: "daemon_restart" }
      writeApprovalRecord(homeDir, cancelled)
      approvals.set(id, cancelled)
    }
  }
  const cardTickets = loadAllCardTickets(homeDir)
  const waiters = new Map<string, Array<(record: ApprovalRecord) => void>>()

  const expiryTimers = new Map<string, NodeJS.Timeout>()
  let disposed = false

  const clearExpiryTimer = (id: string): void => {
    const timer = expiryTimers.get(id)
    if (!timer) return
    clearTimeout(timer)
    expiryTimers.delete(id)
  }

  /** Every terminal transition ends here (it wakes the waiters), so the
   *  expiry timer of the record is cleared in the same place. */
  const notifyWaiters = (record: ApprovalRecord): void => {
    clearExpiryTimer(record.id)
    responders.clear(record.id)
    const list = waiters.get(record.id)
    if (!list) return
    waiters.delete(record.id)
    for (const resolve of list) resolve(record)
  }

  const deviceGlue = createDeviceGrantGlue() // before `emit`, which tells it a request ended
  const emit = (
    type: "approval:requested" | "approval:decided" | "approval:consumed" | "approval:expired" | "approval:cancelled",
    record: ApprovalRecord,
  ): void => {
    if (type === "approval:expired" || type === "approval:cancelled" || type === "approval:decided") deviceGlue.forget(record.id) // every decision path emits after its glue step
    const ts = new Date().toISOString()
    const base = { approvalId: record.id, ...(record.taskId ? { taskId: record.taskId } : {}), ts }
    if (type === "approval:requested") {
      sessionEvents.emit({ type, kind: record.kind, ...base })
    } else if (type === "approval:decided") {
      const decision = record.decision
      if (!decision) return
      sessionEvents.emit({
        type,
        decision: decision.decision,
        channel: decision.channel,
        ...(decision.actorId ? { actorId: decision.actorId } : {}),
        ...base,
      })
    } else if (type === "approval:cancelled") {
      sessionEvents.emit({
        type,
        ...(record.supersedeBy ? { supersedeBy: record.supersedeBy } : {}),
        ...(record.cancelReason ? { reason: record.cancelReason } : {}),
        ...base,
      })
    } else {
      sessionEvents.emit({ type, ...base })
    }
  }

  /** Expiry: a `pending` record whose `expiresAt` has passed flips to
   *  `expired` the first time anything looks at it, or when its timer
   *  (`armExpiryTimer`) fires, whichever comes first: exactly one
   *  `approval:expired` per record. Called at the top of every read/mutate
   *  entry point. */
  const checkExpiry = (record: ApprovalRecord): ApprovalRecord => {
    if (record.status !== "pending") return record
    const lapse = expiryMs(record)
    if (lapse === undefined || lapse > Date.now()) return record
    const expired: ApprovalRecord = { ...record, status: "expired" }
    approvals.set(record.id, expired)
    writeApprovalRecord(homeDir, expired)
    emit("approval:expired", expired)
    notifyWaiters(expired)
    return expired
  }

  /** Largest delay `setTimeout` accepts (32-bit); a longer lifetime re-arms. */
  const MAX_TIMER_MS = 2_147_483_647

  /** Make a pending record expire on its own, so an approval nobody reads
   *  still emits `approval:expired`. A lapse already past fires on the next
   *  tick, never synchronously, so a boot-time record expires after the
   *  host's wake wiring subscribed. */
  const armExpiryTimer = (record: ApprovalRecord): void => {
    clearExpiryTimer(record.id)
    if (disposed || record.status !== "pending") return
    const lapse = expiryMs(record)
    if (lapse === undefined) return
    // An `expiresAt` that does not parse is expired on read (`checkExpiry`): the timer agrees.
    const delay = Number.isFinite(lapse) ? Math.min(MAX_TIMER_MS, Math.max(0, lapse - Date.now())) : 0
    const timer = setTimeout(() => {
      expiryTimers.delete(record.id)
      try {
        const current = approvals.get(record.id)
        if (!current) return
        const after = checkExpiry(current)
        if (after.status === "pending") armExpiryTimer(after)
      } catch {
        // A store that went away (a removed home dir) must not crash the daemon.
      }
    }, delay)
    timer.unref?.()
    expiryTimers.set(record.id, timer)
  }

  const liveGet = (id: string): ApprovalRecord | undefined => {
    const record = approvals.get(id)
    return record ? checkExpiry(record) : undefined
  }

  /** Reads one operator of a session through `read`, canonical; a failed read is no operator. */
  const operatorFrom = (read: ((sessionId: string) => string | undefined) | undefined) => (sessionId: string | undefined): string | undefined => {
    if (!sessionId || !read) return undefined
    try {
      const raw = read(sessionId)
      return raw === undefined ? undefined : canonicalOperatorRef(raw)
    } catch {
      return undefined
    }
  }
  /** The operator by which a session is RECOGNISED as a requester (proved, or a row that predates the proof). It never gives a right. */
  const recognisedOperatorOfSession = operatorFrom(opts.operatorOfSession)
  /** The operator of a session whose launch PROVED it: the only one that gives a right (the supervisor step). */
  const provedOperatorOfSessionId = operatorFrom(opts.provedOperatorOfSession ?? opts.operatorOfSession)
  /** The operator a session named, proved or not: it only takes a right away. */
  const namedOperatorOfSessionId = operatorFrom(opts.namedOperatorOfSession)

  /** Every record as it is now: a pending one past its expiry reads `expired`, so no lookup returns a lapsed request. */
  const liveRecords = (): ApprovalRecord[] => Array.from(approvals.keys(), id => liveGet(id)!)

  /** The decision is the owner's only when the host says so. */
  const isOwnerDecision = (channel: ApprovalChannel, actorId: string | undefined): boolean =>
    rulesGlue.isTerminalOwner(channel, actorId) || (opts.owner?.channels.includes(channel) === true && opts.owner.isOwner(channel, actorId))

  /** The enabled channels on which the owner can be recognised. */
  const ownerChannels = (): ApprovalChannel[] => enabledChannels.filter(c => opts.owner?.channels.includes(c) === true)

  const defaultChannelList = (): ApprovalChannel[] => enabledChannels.filter(c => !(opts.explicitOnlyChannels ?? []).includes(c))
  const stepContextOf = (record: ApprovalRecord) => ({
    supervisorOperator: record.origin?.parentSessionId === undefined ? undefined : provedOperatorOfSessionId(record.origin.parentSessionId),
  })
  const responders = createResponders({
    liveGet,
    commit: record => {
      writeApprovalRecord(homeDir, record)
      approvals.set(record.id, record)
    },
    announce: record => sessionEvents.emit({ type: "approval:responder", approvalId: record.id, step: record.responderStep?.index ?? 0, ts: new Date().toISOString() }),
    contextOf: stepContextOf,
    defaultChannels: defaultChannelList,
    resolveDelegation: opts.resolveDelegation,
    delegationHolders: opts.delegationHolders,
    isDisposed: () => disposed,
  })

  const rulesGlue = createRulesChangeGlue(opts.rulesChange)

  const openRequest = (
    input: ApprovalRequestInput,
    requester: ApprovalRequester,
  ): { record: ApprovalRecord; reused: boolean } => {
    if ((input.kind === SUDO_APPROVAL_KIND) !== (opts.sudoAuthority === true)) {
      throw new Error("this approval kind is reserved to the sudo authority")
    }
    rulesGlue.assertMayOpen(input); deviceGlue.assertMayOpen(input, requester); assertMayOpenOsPermission(input); assertMayOpenMcpImport(input)
    const canonicalJson = canonicalPayloadFor(input.payload)
    const payloadHash = sha256Hex(canonicalJson)
    let intakeFields: Partial<ApprovalRecord> = {}
    let channelsOverride: readonly ApprovalChannel[] | undefined
    if (input.intake) {
      // Read the table and write the record with no `await` between: concurrent repeats see each other.
      const outcome = admitIntake(
        { records: liveRecords(), recognisedOperatorOfSession, ...rulesGlue.admitChannels(input, enabledChannels, ownerChannels()), ownerHint: opts.ownerHint },
        input.intake,
        requester,
        {
          target: input.target ?? targetOfKind(input.kind),
          payloadHash,
          voluntary: input.facts?.voluntary === true,
          approver: input.approver,
          approverOperator: input.approverOperator,
        },
      )
      if ("reused" in outcome) return { record: liveGet(outcome.reused.id) ?? outcome.reused, reused: true }
      input = withIntake(input, outcome.open)
      intakeFields = outcome.open.fields
      channelsOverride = outcome.open.channels
    }
    const approverOperator = input.approverOperator === undefined ? undefined : canonicalOperatorRef(input.approverOperator)
    if (input.approverOperator !== undefined && (!approverOperator || input.approver !== "agent")) {
      throw new Error("a designated approval operator must be a canonical agent approver")
    }
    // The agent identity is the daemon's attestation of the requesting
    // session, never a caller-supplied value.
    const agentId = "sessionId" in requester ? normalizeAgent(opts.agentIdOfSession?.(requester.sessionId)) : undefined
    if (input.consumableByAgent && !agentId) {
      throw new ApprovalError("no_agent_identity", "consumableByAgent needs a requesting session that carries an agent identity (label)")
    }
    if ("sessionId" in requester) requester = agentId ? { sessionId: requester.sessionId, agentId } : { sessionId: requester.sessionId }
    const id = `${deviceGlue.idPrefixOf(input.kind)}${randomUUID().replace(/-/g, "").slice(0, 20)}`
    const requestedChannels =
      approverOperator !== undefined ? [] : channelsOverride ? [...channelsOverride] : input.channels && input.channels.length > 0
        ? input.channels.filter(c => enabledChannels.includes(c))
        : enabledChannels.filter(c => !(opts.explicitOnlyChannels ?? []).includes(c))
    const nowMs = Date.now()
    const now = new Date(nowMs).toISOString()
    // An explicit `expiresAt` always wins; otherwise the default lifetime.
    const expiresAt =
      input.expiresAt ?? (defaultTtlMs > 0 ? new Date(nowMs + defaultTtlMs).toISOString() : undefined)
    // A session asks for itself; only an operator (a producer over HTTP) may
    // name the session it relays for.
    const originSessionId = "sessionId" in requester ? requester.sessionId : input.originSessionId
    // The rest of the chain is the daemon's own knowledge, never the caller's.
    let origin: ApprovalOrigin | undefined
    if (originSessionId && opts.resolveOrigin) {
      try {
        origin = opts.resolveOrigin(originSessionId)
      } catch {
        // Provenance is informational: a lookup failure never blocks a request.
        origin = undefined
      }
    }

    // `originOperator` only from a session the daemon proved (the requester);
    // a session a producer merely named gives `declaredOperator`, a hint.
    const operatorOf = recognisedOperatorOfSession
    const sessionRequester = "sessionId" in requester
    const originOperator = sessionRequester ? operatorOf(originSessionId) : undefined
    // A session that named an operator without proving it carries it as a hint too: it never gives a right, but it still keeps that operator's delegates from answering for it.
    const declaredOperator = sessionRequester ? (originOperator === undefined ? namedOperatorOfSessionId(originSessionId) : undefined) : operatorOf(originSessionId) ?? namedOperatorOfSessionId(originSessionId)

    const manifest = input.appId !== undefined ? opts.appManifest?.(input.appId) : undefined
    // Set by the internal site that took the target, kind and appId from its own knowledge. Never deduced from `facts`.
    const attested = input.facts?.attested === true
    const classified = classifyApproval({
      kind: input.kind,
      attested,
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.appId !== undefined ? { appId: input.appId } : {}),
      ...(input.facts?.category !== undefined ? { hostCategory: input.facts.category } : {}),
      ...(input.declaredCategory !== undefined ? { declaredCategory: input.declaredCategory } : {}),
      ...(manifest ? { manifest } : {}),
    })
    // An app that declares a kind or target as a control says the request is its own control point.
    const control =
      input.facts?.control ??
      (attested && manifest?.controls && (manifest.controls.includes(input.kind) || (input.target !== undefined && manifest.controls.includes(input.target)))
        ? ("service" as const)
        : undefined)
    const source = sourceOfRequest({
      attested,
      ...(input.facts?.source ? { hostSource: input.facts.source } : {}),
      ...(input.appId !== undefined ? { appId: input.appId } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      requester,
    })

    const card = input.card && attested ? buildReadableCard({
      title: input.title, category: classified.category, categoryVerified: classified.categoryVerified, requester,
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(input.facts?.reason ? { reason: input.facts.reason } : {}), ...(input.facts?.noticeUnwritable ? { noticeUnwritable: true as const } : {}),
      ...(input.facts?.reading ? { readAs: readingText(input.facts.reading) } : {}),
      ...(control ? { control } : {}),
      ...(source ? { source } : {}),
      ...(originOperator ? { requesterOperator: originOperator } : {}),
      ...input.card,
    }) : undefined

    const wakeTarget = openWakeFor(requester, input.wake)
    let record: ApprovalRecord = {
      id,
      kind: input.kind,
      ...(input.target !== undefined ? { target: input.target } : {}),
      title: card?.title ?? input.title,
      preview: card ? { ...(input.preview && typeof input.preview === "object" && !Array.isArray(input.preview) ? input.preview : {}), summary: card.summary, sections: card.sections } : input.preview,
      payloadHash,
      status: "pending",
      requestedBy: requester,
      ...(originSessionId ? { originSessionId } : {}),
      ...(originOperator ? { originOperator } : {}),
      ...(declaredOperator ? { declaredOperator } : {}),
      category: classified.category,
      categoryVerified: classified.categoryVerified,
      ...(classified.categoryDeclared ? { categoryDeclared: classified.categoryDeclared } : {}),
      ...(source ? { source } : {}),
      ...(control ? { control } : {}),
      ...(input.facts?.reason ? { reason: input.facts.reason } : {}),
      ...(input.facts?.policyRuleId ? { policyRuleId: input.facts.policyRuleId } : {}),
      ...(input.facts?.voluntary ? { voluntary: true as const } : {}),
      ...(origin ? { origin } : {}),
      ...(input.consumableByAgent ? { consumableByAgent: true } : {}),
      ...(wakeTarget ? { wake: wakeTarget } : {}),
      ...resumeFieldFor(requester, wakeTarget, id, now),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.appId ? { appId: input.appId } : {}),
      channels: requestedChannels,
      requestedAt: now,
      ...(expiresAt ? { expiresAt } : {}),
      ...(input.reach !== undefined ? { reach: input.reach } : {}),
      ...(input.approver !== undefined ? { approver: input.approver } : {}),
      ...(approverOperator !== undefined ? { approverOperator } : {}),
      ...intakeFields,
    }
    // Responders: the rule's, or (a reopening) the delegate who said no, then the owner.
    // A reopening goes to whoever said no, then the owner, whatever sequence a rule would give.
    const steps = record.reopens && record.approverOperator ? [{ who: record.approverOperator }, { who: "owner" }] : input.facts?.responders
    if (steps) record = responders.seed(record, validateResponders(steps, record.personal === true))
    // The disk write comes first: if it fails nothing is in memory and the caller gets no request.
    try {
      writePayload(homeDir, id, canonicalJson)
      writeApprovalRecord(homeDir, record)
    } catch (error) {
      removeApprovalDir(homeDir, id)
      throw error
    }
    approvals.set(id, record)
    armExpiryTimer(record)
    responders.watch(record)
    emit("approval:requested", record)
    return { record, reused: false }
  }

  const request = (input: ApprovalRequestInput, requester: ApprovalRequester): ApprovalRecord =>
    openRequest(input, requester).record

  const get = (id: string): ApprovalRecord | undefined => liveGet(id)

  const getPayload = (id: string): unknown | undefined => readPayload(homeDir, id)

  const list = (filter?: ApprovalListFilter): ApprovalRecord[] => {
    const all = Array.from(approvals.keys()).map(id => liveGet(id)!)
    if (!filter) return all
    return all.filter(a => matchesApprovalFilter(a, filter))
  }

  const wait = (id: string, timeoutMs: number, signal?: AbortSignal): Promise<ApprovalRecord | undefined> => {
    const current = liveGet(id)
    if (!current) return Promise.resolve(undefined)
    if (current.status !== "pending") return Promise.resolve(current)
    return new Promise(resolve => {
      const list = waiters.get(id) ?? []
      list.push(resolve)
      waiters.set(id, list)
      // Frees this waiter and answers with the current record (still pending
      // on a timeout or a release).
      const release = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener("abort", release)
        const list2 = waiters.get(id)
        if (!list2) return
        const idx = list2.indexOf(resolve)
        if (idx < 0) return
        list2.splice(idx, 1)
        if (list2.length === 0) waiters.delete(id)
        resolve(liveGet(id))
      }
      const timer = setTimeout(release, timeoutMs)
      timer.unref?.()
      if (signal?.aborted) release()
      else signal?.addEventListener("abort", release, { once: true })
    })
  }

  const { armWake, disarmWake, recordResumption, recordApplied, reserveGranted, releaseReserved, addLateWake, moveLateWake, removeLateWake } = createResumptionOps({ approvals, liveGet, persist: record => writeApprovalRecord(homeDir, record) })

  /** The synchronous half of a decide: validate + mutate + persist, with
   *  NO await in this function — see the module doc. Returns the mutated
   *  record (decision.signaturePath still absent for an approve; the
   *  async caller patches it in after `signArtifact` resolves). */
  const decideCore = (
    id: string,
    decision: ApprovalDecision,
    channel: ApprovalChannel,
    actorId?: string,
    reason?: string,
  ): ApprovalRecord => {
    const existing = liveGet(id)
    if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
    if (existing.status !== "pending") throw new ApprovalNotPendingError(existing.status)
    if (!existing.channels.includes(channel)) {
      throw new Error(`approval ${id}: channel "${channel}" is not allowed for this approval`)
    }
    if (existing.personal && !isOwnerDecision(channel, actorId)) {
      throw new ApprovalError("personal_only", `approval ${id} is for the owner in person: answer it from the owner's own verified approval channel (a daemon token alone does not prove the owner)`)
    }
    const record: ApprovalRecord = {
      ...existing,
      status: decision === "approve" ? "approved" : "denied",
      decision: {
        decision: decision === "approve" ? "approved" : "denied",
        channel,
        decidedAt: new Date().toISOString(),
        ...(actorId ? { actorId } : {}),
        ...(reason ? { reason } : {}),
      },
    }
    approvals.set(id, record)
    writeApprovalRecord(homeDir, record)
    if (record.kind === MCP_IMPORT_KIND && record.personal && decision === "approve" && opts.owner?.isOwner(channel, actorId)) presences.set(id, issueOwnerPresence({ id, payloadHash: record.payloadHash, decidedAt: record.decision!.decidedAt, expiresAt: record.expiresAt }))
    return record
  }

  const presences = new Map<string, OwnerPresence>()
  const finishListeners = new Set<(approvalId: string, error: unknown) => void>()
  /** Run the async tail of a transition. A failure leaves the record changed, with no event: the
   *  listeners learn it (a detached wait must end), then the caller still gets the rejection. */
  const guardFinish = async <T>(id: string, run: () => Promise<T>): Promise<T> => {
    try {
      return await run()
    } catch (error) {
      for (const listener of [...finishListeners]) {
        try {
          listener(id, error)
        } catch {
          // A listener never changes what the caller sees.
        }
      }
      throw error
    }
  }

  /** The record as it is NOW, plus what the async tail added: another write (a late target
   *  removed, a consume) may have landed while it awaited, and must not be overwritten. */
  const settledRecord = (written: ApprovalRecord, signaturePath?: string): ApprovalRecord => {
    const latest = approvals.get(written.id) ?? written
    if (signaturePath === undefined) return latest
    const decision = latest.decision ?? written.decision
    return decision ? { ...latest, decision: { ...decision, signaturePath } } : latest
  }

  /** After `decideCore`: approve → AIP-7 `signArtifact` on the pinned
   *  payload; deny → a bare audit event. Either way, patch the persisted
   *  record with `decision.signaturePath` (approve only), emit
   *  `approval:decided`, and resolve any `wait()` callers. */
  const finishDecide = (
    record: ApprovalRecord,
    evidence: ApprovalDecideEvidence,
    signedUrlToken: string,
  ): Promise<ApprovalRecord> =>
    guardFinish(record.id, async () => {
      const config = resolveApprovalsGovernanceConfig(homeDir)
      let signaturePath: string | undefined
      if (record.decision?.decision === "approved") {
        signaturePath = await signAsHuman(record, evidence, signedUrlToken)
      } else {
        await recordAuditEvent(config, {
          actorKind: "user",
          actorId: "local",
          entityType: "approval",
          entityId: payloadRelativePath(record.id),
          action: "approval.denied",
          payload: { approvalId: record.id, channel: record.decision?.channel, ...(record.decision?.reason ? { reason: record.decision.reason } : {}) },
        })
      }
      let final = settledRecord(record, signaturePath)
      // The owner outside the group (or at a later step) answers the request: recorded alone as a consent.
      const groupStep = final.responders?.[final.responderStep?.index ?? 0]
      if (groupStep && "all" in groupStep && signaturePath && record.decision && isOwnerDecision(record.decision.channel, record.decision.actorId)) {
        const consent = { who: "owner", step: final.responderStep?.index ?? 0, channel: record.decision.channel, decidedAt: record.decision.decidedAt, signaturePath }
        final = { ...final, consents: [...(final.consents ?? []), consent] }
      }
      const rulesOutcome = signaturePath && record.decision ? await rulesGlue.afterApproval(final, getPayload(final.id), isOwnerDecision(record.decision.channel, record.decision.actorId)) : undefined
      final = deviceGlue.afterDecision(rulesOutcome ? { ...(approvals.get(final.id) ?? final), rulesOutcome } : final, signaturePath !== undefined && record.decision !== undefined && isOwnerDecision(record.decision.channel, record.decision.actorId))
      approvals.set(final.id, final)
      writeApprovalRecord(homeDir, final)
      emit("approval:decided", final)
      notifyWaiters(final)
      return final
    })

  /** Sign a human's approval on the pinned payload (`click_through`); returns the signature path. */
  const signAsHuman = async (record: ApprovalRecord, evidence: ApprovalDecideEvidence, signedUrlToken: string): Promise<string> =>
    (
      await signArtifact(resolveApprovalsGovernanceConfig(homeDir), {
        artifactPath: payloadRelativePath(record.id),
        signer: "user:local",
        signerKind: "user",
        method: "click_through",
        evidence: { kind: "click_through", ipAddress: evidence.ipAddress, userAgent: evidence.userAgent, signedUrlToken },
      })
    ).signaturePath

  /** The one decide entry — see the interface doc. The trust boundary is
   *  the actor proof the surface checked before this ever runs (a route's
   *  Origin allowlist or shared secret, a bridge's chat and user
   *  allow-list, an approval link's verified claims), not anything checked
   *  here — except the one proof the engine itself holds the state for: a
   *  one-time card ticket, verified and burned below before anything async
   *  runs. `evidence` is the (truthful) ip/UA of the request that carried
   *  the human's tap. The request must have declared the channel. */
  const decideByChannel = async (
    id: string,
    decision: ApprovalDecision,
    channel: ApprovalChannel,
    evidence: ApprovalDecideEvidence,
    proof?: { ticket: string },
  ): Promise<ApprovalRecord> => {
    // Guard the channel before touching tickets. A guess on the ticket
    // channel burns the stored ticket synchronously, and a successful
    // ticket contributes its hash to the signature evidence.
    const needsTicket = channel === ticketChannel
    if (needsTicket && !proof) throw new CardTicketError("missing", "this channel requires a decision ticket")
    if (!needsTicket && proof) throw new CardTicketError("mismatch", "this channel does not accept decision tickets")
    const signedUrlToken = proof ? takeCardTicket(id, proof.ticket) : randomBytes(16).toString("hex")
    const pre = liveGet(id)
    if (pre?.kind === RULES_CHANGE_KIND && decision === "approve" && !evidence.fullView) throw new ApprovalError("full_view_required", "this change is read and approved on the approval page, which shows all of it: open the link there")
    if (pre?.status === "pending" && pre.pendingResponders !== undefined && pre.channels.includes(channel)) {
      // A group step: the owner, if a member, brings its own consent only.
      const out = await ownerFlow(id, decision === "approve", channel, evidence.actorId, r => signAsHuman(r, evidence, signedUrlToken))
      if (out) return out.final ? announceDecided(settledRecord(out.record)) : settledRecord(out.record)
    }
    const record = decideCore(id, decision, channel, rulesGlue.actorFor(channel, evidence), decision === "deny" ? refusalReason(evidence.reason) : undefined)
    return finishDecide(record, evidence, signedUrlToken)
  }

  /** Validate and burn a one-time card ticket (the card surface's actor
   *  proof), synchronously — burned on ANY attempt, valid or not, so a
   *  second try with the same ticket can never decide. Returns the stored
   *  ticket hash for the signature's `signedUrlToken`; throws
   *  `CardTicketError` when the ticket is missing, already used, expired
   *  or a mismatch. */
  const takeCardTicket = (id: string, ticket: string): string => {
    const before = cardTickets.get(id) ?? readCardTicket(homeDir, id)
    const nowMs = Date.now()
    const notExpired = before !== undefined && Date.parse(before.expiresAt) > nowMs
    const matches = before !== undefined && constantTimeEqualHex(sha256Hex(ticket), before.ticketHash)
    const valid = before !== undefined && !before.usedAt && notExpired && matches

    if (before && !before.usedAt) {
      const burned: CardTicketRecord = { ...before, usedAt: new Date().toISOString() }
      cardTickets.set(id, burned)
      writeCardTicket(homeDir, burned)
    }

    if (!valid) {
      const code: CardTicketErrorCode = !before
        ? "missing"
        : before.usedAt
          ? "used"
          : !notExpired
            ? "expired"
            : "mismatch"
      throw new CardTicketError(code, `card ticket ${code} for approval ${id}`)
    }
    return before!.ticketHash
  }

  /** Sign an agent's approval on the pinned payload as an ordinary approval (`agent_confirm`); returns the signature path. */
  const signAsDelegate = async (
    record: ApprovalRecord,
    operator: string,
    grant: DelegationGrant,
    caller: DelegateCaller,
    reason: string | undefined,
  ): Promise<string> => {
    const result = await signArtifact(resolveApprovalsGovernanceConfig(homeDir), {
      artifactPath: payloadRelativePath(record.id),
      signer: delegateSigner(operator),
      signerKind: "agent",
      method: "agent_confirm",
      evidence: {
        kind: "agent_confirm",
        modelId: caller.modelId ?? "unknown",
        promptContextHash: record.payloadHash,
        ...(reason ? { reasoningSummary: reason } : {}),
        authorizedByPolicy: `approvals.grants:${grant.id}`,
      },
      metadata: { agentproto: { operator, approverId: grant.id, ...(caller.sessionId ? { sessionId: caller.sessionId } : {}) } },
    })
    return result.signaturePath
  }

  const delegateFlow = createDelegateFlow({ liveGet, responders, contextOf: stepContextOf, defaultChannels: defaultChannelList, signConsent: signAsDelegate })
  const ownerFlow = createOwnerFlow({ liveGet, responders, contextOf: stepContextOf, defaultChannels: defaultChannelList })

  /** A decision reached by consents: announce it like any other. */
  const announceDecided = (record: ApprovalRecord): ApprovalRecord => {
    emit("approval:decided", record)
    notifyWaiters(record)
    return record
  }

  const decideByDelegate = async (
    id: string,
    caller: DelegateCaller,
    verdict: DelegateVerdict,
    reason?: string,
  ): Promise<ApprovalRecord> => {
    const cleanReason = reason?.trim().slice(0, APPROVAL_CANCEL_REASON_MAX) || undefined
    // The flow reads, plans and writes with no `await` between the last read and the write.
    const out = await delegateFlow(id, caller, verdict, cleanReason)
    if (out.kind === "decided") return finishDelegateDecide(out.record, out.operator, out.grant, caller, cleanReason)
    if (out.kind === "declined") {
      // The request is not cancelled: it is still pending, with its next responder.
      return guardFinish(id, async () => {
        await recordAuditEvent(resolveApprovalsGovernanceConfig(homeDir), {
          actorKind: "agent",
          actorId: delegateSigner(out.operator).slice("agent:".length),
          entityType: "approval",
          entityId: payloadRelativePath(id),
          action: "approval.declined",
          payload: { approvalId: id, operator: out.operator, ...(caller.sessionId ? { sessionId: caller.sessionId } : {}), ...(cleanReason ? { reason: cleanReason } : {}) },
        })
        return settledRecord(out.record)
      })
    }
    return out.final ? announceDecided(settledRecord(out.record)) : settledRecord(out.record)
  }

  /** After the synchronous transition: sign (approve) or audit (deny) as the agent, then announce. */
  const finishDelegateDecide = (
    record: ApprovalRecord,
    operator: string,
    grant: DelegationGrant,
    caller: DelegateCaller,
    reason: string | undefined,
  ): Promise<ApprovalRecord> =>
    guardFinish(record.id, async () => {
      const config = resolveApprovalsGovernanceConfig(homeDir)
      const signer = delegateSigner(operator)
      let signaturePath: string | undefined
      if (record.decision?.decision === "approved") {
        signaturePath = await signAsDelegate(record, operator, grant, caller, reason)
      } else {
        await recordAuditEvent(config, {
          actorKind: "agent",
          actorId: signer.slice("agent:".length),
          entityType: "approval",
          entityId: payloadRelativePath(record.id),
          action: "approval.denied",
          payload: {
            approvalId: record.id,
            channel: DELEGATE_CHANNEL,
            signer,
            operator,
            approverId: grant.id,
            ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
            ...(reason ? { reason } : {}),
          },
        })
      }
      const final = settledRecord(record, signaturePath)
      approvals.set(final.id, final)
      writeApprovalRecord(homeDir, final)
      emit("approval:decided", final)
      notifyWaiters(final)
      return final
    })

  const denyUndelivered = async (id: string, reason?: string): Promise<ApprovalRecord | undefined> => {
    const existing = liveGet(id)
    if (!existing || existing.status !== "pending") return undefined
    const cleanReason = reason?.trim().slice(0, APPROVAL_CANCEL_REASON_MAX) || undefined
    const record: ApprovalRecord = {
      ...existing,
      status: "denied",
      decision: {
        decision: "denied",
        channel: UNDELIVERED_CHANNEL,
        decidedAt: new Date().toISOString(),
        ...(cleanReason ? { reason: cleanReason } : {}),
      },
    }
    // From the check to the write: no await, exactly like `decideCore` — a
    // human or a delegate decide in flight can never be clobbered, and a
    // racing decide reads the request as already decided. The audit event
    // is appended after the persisted transition, like `finishDecide`, so
    // it never names a refusal that did not happen: from here on the deny
    // is committed, whatever the audit does.
    approvals.set(id, record)
    writeApprovalRecord(homeDir, record)
    // The routing line the operator declared is the actor: same actorKind as
    // an operator cancel, same bare audit event a human deny appends.
    // A failing audit write ends the open detached waits (`guardFinish`); what landed during the
    // await (a late target removed, a consume) is kept (`settledRecord`).
    return guardFinish(id, async () => {
      await recordAuditEvent(resolveApprovalsGovernanceConfig(homeDir), {
        actorKind: "operator",
        actorId: "local",
        entityType: "approval",
        entityId: payloadRelativePath(record.id),
        action: "approval.denied",
        payload: {
          approvalId: record.id,
          channel: UNDELIVERED_CHANNEL,
          ...(cleanReason ? { reason: cleanReason } : {}),
        },
      })
      const final = settledRecord(record)
      emit("approval:decided", final)
      notifyWaiters(final)
      return final
    })
  }

  const mintCardTicket = (id: string): { ticket: string; expiresAt: string } => {
    const existing = liveGet(id)
    if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
    if (existing.status !== "pending") throw new ApprovalNotPendingError(existing.status)
    const ticket = randomBytes(32).toString("base64url")
    const expiresAt = new Date(Date.now() + CARD_TICKET_TTL_MS).toISOString()
    const record: CardTicketRecord = { approvalId: id, ticketHash: sha256Hex(ticket), expiresAt }
    cardTickets.set(id, record)
    writeCardTicket(homeDir, record)
    return { ticket, expiresAt }
  }

  const consume = (id: string, requester: ApprovalRequester, payload: unknown, bind?: ConsumeBinding): ApprovalRecord => {
    const existing = liveGet(id)
    if (!existing) throw new ApprovalError("approval_not_found", `no approval ${id}`)
    if (existing.kind === SUDO_APPROVAL_KIND) {
      throw new ApprovalError("not_requester", "sudo approvals are consumed by the sudo authority")
    }
    // Same caller, or (opt-in) a session whose attested identity is the
    // requesting agent's. Any other caller, a different agent included, is refused.
    let viaAgent = false
    if (!sameRequester(existing.requestedBy, requester)) {
      const owner = "sessionId" in existing.requestedBy ? normalizeAgent(existing.requestedBy.agentId) : undefined
      const caller = "sessionId" in requester ? normalizeAgent(opts.agentIdOfSession?.(requester.sessionId)) : undefined
      // A request born of a call (it carries `operationId`) is also the attested operator's own.
      if (!(existing.consumableByAgent && owner && caller === owner) &&
          !isSameAttestedOperator(existing, requester, recognisedOperatorOfSession)) {
        throw new ApprovalError("not_requester", `approval ${id} was not requested by this caller`)
      }
      viaAgent = true
    }
    assertConsumableStatus(existing)
    if (payloadSha256(payload) !== existing.payloadHash) {
      throw new ApprovalError("payload_mismatch", "payload does not match the approved payload")
    }
    checkConsumeBinding(existing, bind)
    const record: ApprovalRecord = {
      ...existing,
      status: "consumed",
      consumedAt: new Date().toISOString(),
      ...("sessionId" in requester ? { consumedBy: { sessionId: requester.sessionId, viaAgent } } : {}),
    }
    // Disk first: a failed write leaves the approval unconsumed, and the caller gets no consumed record.
    writeApprovalRecord(homeDir, record)
    approvals.set(id, record)
    emit("approval:consumed", record)
    return record
  }

  const consumeSudo: ApprovalsEngine["consumeSudo"] = (id, payload, channel, actors, mint) => {
    const current = liveGet(id)
    const decision = current?.decision
    if (!opts.sudoAuthority || current?.kind !== SUDO_APPROVAL_KIND ||
        !decision?.actorId || !actors.has(decision.actorId) || decision.channel !== channel ||
        decision.decision !== "approved" || !decision.signaturePath || decision.by ||
        (current.status !== "approved" && current.status !== "consumed")) {
      throw new ApprovalError("approval_not_approved", "a verified human decision is required")
    }
    if (payloadSha256(payload) !== current.payloadHash) {
      throw new ApprovalError("payload_mismatch", "payload does not match the approved payload")
    }
    if (current.status === "consumed") return current
    const record: ApprovalRecord = {
      ...current,
      status: "consumed",
      consumedAt: new Date().toISOString(),
      sudoTicket: mint(current),
    }
    // Commit the burn and envelope in the same atomic record replacement.
    // No HTTP response or other caller sees the ticket before this write.
    writeApprovalRecord(homeDir, record)
    approvals.set(id, record)
    emit("approval:consumed", record)
    return record
  }

  const cancel = async (
    id: string,
    requester: ApprovalRequester,
    cancelOpts?: ApprovalCancelOptions,
  ): Promise<ApprovalRecord> => {
    // Synchronous transition, like `decideCore`: no await before the write.
    const { existing, operatorOverride, viaSuccessor } = assertCancellable(liveGet(id), id, requester, {
      operatorOverride: cancelOpts?.operatorOverride === true,
      recognisedOperatorOfSession,
      agentIdOfSession: opts.agentIdOfSession,
      endedSuccessorChainOf: opts.endedSuccessorChainOf,
    })
    const supersedeBy = cancelOpts?.supersedeBy?.trim() || undefined
    const cancelReason = cancelOpts?.reason?.trim().slice(0, APPROVAL_CANCEL_REASON_MAX) || undefined
    const record: ApprovalRecord = {
      ...existing,
      status: "cancelled",
      cancelledAt: new Date().toISOString(),
      ...(supersedeBy ? { supersedeBy } : {}),
      ...(cancelReason ? { cancelReason } : {}),
      ...("sessionId" in requester ? { cancelledBySession: requester.sessionId } : {}),
      ...(viaSuccessor ? { cancelledBySuccessor: true } : {}),
    }
    writeApprovalRecord(homeDir, record)
    approvals.set(id, record)
    emit("approval:cancelled", record)
    notifyWaiters(record)
    await recordAuditEvent(resolveApprovalsGovernanceConfig(homeDir), {
      ...auditActorOf(requester),
      entityType: "approval",
      entityId: payloadRelativePath(record.id),
      // The audit grammar is `<entity>.<verb>` (like `approval.denied`): the
      // spec's `approval:cancelled` is this event's name on the session bus.
      action: "approval.cancelled",
      payload: {
        approvalId: record.id,
        ...(supersedeBy ? { supersedeBy } : {}),
        ...(cancelReason ? { reason: cancelReason } : {}),
        // Withdrawn by the operator on a request it did not make.
        ...(operatorOverride && !sameRequester(existing.requestedBy, requester) ? { byOperator: true } : {}),
        // Withdrawn by a later session of the requesting operator, or a declared successor of the ended requesting session.
        ...(viaSuccessor ? { viaSuccessor: true } : {}),
      },
    })
    return record
  }

  const reopen = createReopen({
    homeDir,
    liveGet,
    commit: record => {
      writeApprovalRecord(homeDir, record)
      approvals.set(record.id, record)
    },
    enabledChannels,
    isOwner: isOwnerDecision,
  })

  const recordDelegatedAnswer = async (input: DelegatedAnswerInput): Promise<{ cancelled: string[]; keptOpen?: string[] }> => {
    const cancelled: string[] = []
    const keptOpen: string[] = []
    for (const approvalId of input.approvalIds ?? []) {
      const existing = liveGet(approvalId)
      if (!existing || existing.status !== "pending") continue
      // A delegated answer never touches a request that is for the owner in person.
      if (existing.personal) {
        keptOpen.push(approvalId)
        continue
      }
      const record: ApprovalRecord = {
        ...existing,
        status: "cancelled",
        cancelledAt: new Date().toISOString(),
        cancelReason: APPROVAL_DELEGATED_CANCEL_REASON,
        delegatedAnswer: true,
      }
      approvals.set(approvalId, record)
      writeApprovalRecord(homeDir, record)
      emit("approval:cancelled", record)
      notifyWaiters(record)
      cancelled.push(approvalId)
      // AIP-7 (delegated answers): the `approval:cancelled` audit event names the delegating session.
      await recordAuditEvent(resolveApprovalsGovernanceConfig(homeDir), {
        ...(input.delegateSessionId
          ? { actorKind: "agent" as const, actorId: input.delegateSessionId }
          : { actorKind: "operator" as const, actorId: "local" }),
        entityType: "approval",
        entityId: payloadRelativePath(record.id),
        action: "approval.cancelled",
        payload: {
          approvalId: record.id,
          reason: APPROVAL_DELEGATED_CANCEL_REASON,
          delegatedBy: input.delegateSessionId ?? "operator",
          subject: input.subject,
          outcome: input.outcome,
        },
      })
    }
    // Always one line per delegated or operator answer, even with no linked approval.
    await recordAuditEvent(resolveApprovalsGovernanceConfig(homeDir), {
      ...(input.delegateSessionId
        ? { actorKind: "agent" as const, actorId: input.delegateSessionId }
        : { actorKind: "operator" as const, actorId: "local" }),
      entityType: "approval",
      entityId: `delegated/${input.subject.kind}/${input.subject.id}`,
      action: "approval.delegated",
      payload: {
        subject: input.subject,
        delegate: input.delegateSessionId ?? "operator",
        scope: input.delegateSessionId
          ? { kind: "subtree", root: input.delegateSessionId }
          : { kind: "operator" },
        outcome: input.outcome,
        at: new Date().toISOString(),
        cancelledApprovalIds: cancelled,
        ...(keptOpen.length > 0 ? { personalApprovalIdsKeptOpen: keptOpen } : {}),
      },
    })
    return { cancelled, ...(keptOpen.length > 0 ? { keptOpen } : {}) }
  }

  /** What a read returns: the record without its late wake targets, which name other sessions. */
  const publicRecord = <T extends ApprovalRecord | undefined>(record: T): T => {
    if (!record || record.lateWake === undefined) return record
    const { lateWake: _hidden, ...rest } = record
    return rest as T
  }
  let bootArmed = false
  const armBootTimers = (): void => {
    if (bootArmed) return
    bootArmed = true
    for (const record of approvals.values()) {
      armExpiryTimer(record)
      responders.watch(record)
    }
  }

  const engine: ApprovalsEngine = {
    governanceHomeDir: homeDir,
    enabledChannels,
    request: (input, requester) => publicRecord(request(input, requester)),
    openRequest: (input, requester) => {
      const out = openRequest(input, requester)
      rulesGlue.noteOpened(input, out.record); deviceGlue.noteOpened(input, out.record)
      return { record: publicRecord(out.record), reused: out.reused }
    },
    findReusable: query => publicRecord(findReusable(liveRecords(), query)),
    findRefusal: query => publicRecord(findRefusal(liveRecords(), query)),
    findApprovalForCall: query => {
      const found = findApprovalForCall(liveRecords(), query)
      return found ? { record: publicRecord(found.record), class: found.class } : undefined
    },
    reopen: async (...args) => publicRecord(await reopen(...args)),
    get: id => publicRecord(get(id)),
    getPayload,
    list: filter => list(filter).map(publicRecord),
    putRelayOutbox: entry => writeRelayOutbox(homeDir, entry),
    removeRelayOutbox: id => removeRelayOutbox(homeDir, id),
    listRelayOutbox: () => loadAllRelayOutbox(homeDir),
    markRelayed: id => writeRelayedMarker(homeDir, { approvalId: id, relayedAt: new Date().toISOString() }),
    isRelayed: id => hasRelayedMarker(homeDir, id),
    putAdapterState: (id, adapter, state) => writeAdapterState(homeDir, id, adapter, state),
    removeAdapterState: (id, adapter) => removeAdapterState(homeDir, id, adapter),
    getAdapterState: (id, adapter) => readAdapterState(homeDir, id, adapter),
    listAdapterStates: adapter => loadAdapterStates(homeDir, adapter),
    listReachReceipts: id => readReachReceipts(homeDir, id),
    appendReachReceipt: (id, entry) => appendReachReceipt(homeDir, id, entry),
    wait: async (id, timeoutMs, signal) => publicRecord(await wait(id, timeoutMs, signal)),
    addLateWake,
    armWake,
    disarmWake,
    recordResumption, recordApplied, reserveGranted, releaseReserved,
    homeDir,
    isOwnerDecision,
    ownerPresence: id => (liveGet(id)?.status === "approved" ? presences.get(id) : undefined),
    moveLateWake,
    removeLateWake,
    getLateWake: id => [...(approvals.get(id)?.lateWake ?? [])],
    armBootTimers,
    onFinishError: listener => {
      finishListeners.add(listener)
      return () => void finishListeners.delete(listener)
    },
    decideByChannel: async (...args) => publicRecord(await decideByChannel(...args)),
    decideByDelegate: async (...args) => publicRecord(await decideByDelegate(...args)),
    denyUndelivered: async (...args) => publicRecord(await denyUndelivered(...args)),
    mintCardTicket,
    consume: (...args) => publicRecord(consume(...args)),
    consumeSudo: (...args) => publicRecord(consumeSudo(...args)),
    cancel: async (...args) => publicRecord(await cancel(...args)),
    assertCancelable: (id, requester) => publicRecord(assertCancellable(liveGet(id), id, requester, { operatorOverride: false, recognisedOperatorOfSession, agentIdOfSession: opts.agentIdOfSession, endedSuccessorChainOf: opts.endedSuccessorChainOf }).existing),
    recordDelegatedAnswer,
    dispose(): void {
      disposed = true
      responders.clearAll()
      for (const timer of expiryTimers.values()) clearTimeout(timer)
      expiryTimers.clear()
      waiters.clear()
    },
  }
  // Boot: a restored pending record gets its timer too. One that already lapsed fires on the
  // next tick; a host with subscribers wired later defers this to `armBootTimers`.
  for (const settled of rulesGlue.settleAtStart([...approvals.values()], getPayload)) {
    approvals.set(settled.id, settled)
    writeApprovalRecord(homeDir, settled)
  }
  if (!opts.deferBootTimers) armBootTimers()
  return engine
}

/** Constant-time compare of two equal-length hex digests (mirrors
 *  `join-token-registry.ts`'s `constantTimeEqual`): HMAC both sides under a
 *  fresh random key first so `timingSafeEqual` always compares two 32-byte
 *  buffers regardless of the inputs' own lengths. */
function constantTimeEqualHex(a: string, b: string): boolean {
  const key = randomBytes(32)
  const da = createHmac("sha256", key).update(a, "utf8").digest()
  const db = createHmac("sha256", key).update(b, "utf8").digest()
  return timingSafeEqual(da, db)
}

