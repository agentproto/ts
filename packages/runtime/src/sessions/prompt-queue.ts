/**
 * Prompt queue and inter-session messaging types and helpers of the
 * sessions registry: queued prompts and digests, prompt tickets, queue
 * previews/origin labels, inbox and dedupe bounds, pending-prompt views.
 * Moved verbatim out of `sessions.ts`, which re-exports the public names.
 */
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import type { ClaudeSocketWakeOutcome } from "../claude-socket-wake.js"
import type { CodexDesktopWakeOutcome } from "../codex-desktop-wake.js"
import { createSessionMessage, matchesMessageFilter, type MessageDeliveryVia, type MessageFilter, type MessageUrgency, type SessionMessage } from "../messaging/session-message.js"
import type { SessionDescriptor } from "./types.js"
import { PromptRefusedError } from "./errors.js"

/** One event in a coalesced follow digest, as plain JSON. Everything
 *  `formatFollowDigest` needs is captured at classification time:
 *  identifiers plus the already-resolved excerpt text, so a merged digest
 *  never has to re-read a live session or its transcript after a restart. */
export interface DigestEntry {
  sessionId: string
  event: string
  ts: string
  label?: string
  cwd?: string
  detail?: string
  key?: string
  boardId?: string
  taskId?: string
  awaitingInput?: boolean
  empty?: boolean
  /** `turn-end`: the agent acked its wake as an explicit no-op. */
  silent?: boolean
  /** `exited`: the source declared this success informational (fyi). */
  fyi?: boolean
  reason?: string
  /** The level-3 pin this entry carried when it was produced. */
  floor?: import("@agentproto/delivery").Floor
  /** Already-resolved excerpt text for this event. */
  text?: string
}

/** The persisted body of a follow digest queued behind a busy follower. */
export interface QueuedDigest {
  entries: DigestEntry[]
  /** Events dropped by the merge cap, oldest first. */
  omitted: number
}

/** One prompt waiting in `SessionDescriptor.promptQueue` — see that
 *  field's doc for the FIFO/force ordering contract. */
export interface QueuedPrompt {
  /** Stable id, assigned at queue time (by the HTTP layer for
   *  `POST /sessions/:id/prompt`'s `queue` arm so the caller can echo it
   *  straight back in the response, or minted here for any other
   *  caller). Used by `removeQueuedPrompt` to cancel this one item
   *  before it dispatches. */
  id: string
  /** Same shape `runAgentTurn`'s `message` parameter accepts — a raw
   *  string or an ACP content block/array. */
  message: unknown
  /** ISO 8601 timestamp this item was queued. */
  queuedAt: string
  /** Same as `enqueuePrompt`'s `opts.source` — carried through to the
   *  turn this item eventually becomes (transcript provenance). */
  source?: string
  /** Who this prompt was admitted for (the drain runs outside the request's
   *  proof scope): a proven human, a session/job (or session-sourced prompt),
   *  or an unproven caller. Gates a parked structured-question answer. */
  answerCaller?: StructuredAnswerCaller
  /** Legacy flag of items queued before `answerCaller`: only `true` counts, and never with a source. */
  human?: boolean
  /** Reserved compaction was admitted at admission, so the drain may run it. */
  compactionAllowed?: true
  /** System slice carried by a blocking sendPrompt. */
  system?: string
  /** Who/what queued this, for the AFTER-THE-FACT queue UI — DISTINCT
   *  from `source` (transcript provenance). Set from `enqueuePrompt`'s
   *  `opts.origin` at the enqueue site so a human session-operator, an
   *  agent session (`agent_prompt`), and a child's report (`message_parent`)
   *  are cleanly separable when someone inspects the queue later across a
   *  daemon restart. Absent for legacy queued items — `promptOriginLabel`
   *  falls back to `source`, then `"user"`. */
  origin?: string
  /** Set when this item is a typed inter-session message (`message_parent`,
   *  …) rather than a prompt: the daemon-attested envelope. `message` then
   *  only carries `envelope.text` (for `previewPrompt` / `promptText`); the turn is built
   *  from the envelope — rendered as an `<agentproto-message>` tag, recorded
   *  as a `session-message` transcript record, and coalesced with any
   *  envelope items queued right behind it (never with a plain prompt). */
  envelope?: SessionMessage
  /** Set when this plain prompt was sent by another session (`agent_prompt`):
   *  the daemon-attested sender envelope. Unlike `envelope`, the item stays a
   *  prompt (its turn, transcript user-prompt, tickets and structured-answer
   *  routing are unchanged); delivery renders the prompt inside the same
   *  `<agentproto-message>` envelope `message_send` uses (except a slash
   *  command, which must keep its leading `/`). */
  promptEnvelope?: SessionMessage
  /** Opt-in (`enqueuePrompt` `opts.steer`): this item may be injected into
   *  the target's RUNNING turn at the next safe point instead of waiting for
   *  the turn to end — only when the agent advertises steering. Plain
   *  (non-envelope), non-child prompts only, and never into a turn a human
   *  opened (a session's item then waits for the next turn). */
  steer?: boolean
  /** ISO 8601 deadline (`deliverWithin`): past it, the pending-prompt sweep
   *  force-delivers this item per {@link deliverVia}. */
  deliverBy?: string
  /** How the sweep forces delivery at {@link deliverBy}: `steer` (inject,
   *  else stay queued), `interrupt` (cancel the turn and run it now), or
   *  `auto` (steer when the agent can, else interrupt). Default `auto`.
   *  A session's `auto` or `steer` item never forces a turn a human opened:
   *  it stays queued until that turn ends. */
  deliverVia?: "auto" | "steer" | "interrupt"
  /** ISO 8601 — when the staleness notice for this item was sent (once). */
  staleNotifiedAt?: string
  /** Items sharing a key collapse: a newer enqueue with the same key
   *  replaces this item in place (message/envelope/queuedAt updated, id and
   *  position kept). */
  coalesceKey?: string
  /** How many enqueues have collapsed into this item (absent ⇒ 1 — never
   *  coalesced). Lets a queue UI show "x3". */
  coalescedCount?: number
  /** Retry-safe admission key that queued this item (`enqueuePrompt`'s
   *  `opts.dedupeKey`). Retained on the item so a duplicate result can
   *  echo its `queueId` while it still waits; a later coalesce-in-place
   *  merge keeps the original item's key untouched. */
  dedupeKey?: string
  /** Follow-digest payload carried across a replace-in-place merge. Plain
   *  JSON so it survives the promptQueue persist/restore round-trip. */
  digest?: QueuedDigest
}

/** What `enqueuePrompt` resolved to — lets a caller (e.g. MCP `agent_prompt`)
 *  tell the user whether the prompt was delivered/started now or PARKED behind
 *  an in-flight turn. `queued: true` fires ONLY on the mid-turn queue arm
 *  (including mandatory deferral during compaction): the prompt sits in
 *  `promptQueue` and won't run until the current turn ends. Every other path —
 *  idle dispatch, an interrupt that redirected the live turn, a structured-
 *  question answer — resolves `queued: false`. */
export interface EnqueuePromptResult {
  /** Legacy: true ONLY when the prompt is parked in `promptQueue` (not yet
   *  delivered). Prefer `delivery` / `pending`. */
  queued: boolean
  /** `delivered` — started as a turn (idle target, or an interrupt);
   *  `steered` — injected into the running turn; `queued-mid-turn` — parked
   *  until the current turn ends (or a steer / `deliverWithin` fires);
   *  `duplicate`: a prompt with the same `dedupeKey` was already accepted
   *  inside the window; nothing was delivered or queued.
   *  `delivery` / `pending` are always set by the registry; optional here so
   *  structural stand-ins that only know `queued` still type-check. */
  delivery?: PromptDelivery
  /** ISO 8601 delivery time, when already delivered. */
  deliveredAt?: string
  /** True while the prompt has NOT reached the target yet. */
  pending?: boolean
  /** Id of the parked item (`delivery: "queued-mid-turn"`). */
  queueId?: string
  /** `true` when a prompt with the same `dedupeKey` was already accepted
   *  inside the window; nothing was delivered or queued. */
  duplicate?: true
}

export type PromptDelivery = "delivered" | "steered" | "queued-mid-turn" | "duplicate"

/**
 * Lifecycle of one prompt ticket (`enqueuePrompt`'s `opts.promptId`), the stable
 * handle a caller reserves for a prompt before it is accepted. Tickets are
 * observed through {@link SessionsRegistry.onPromptTicket}; an id that was
 * never passed as a ticket produces no event.
 *
 *  - `started`: the ticket's turn began (it left the queue, or was delivered at once).
 *  - `steered`: the ticket was injected into the turn already running; it ends with that turn.
 *  - `ended`: the turn the ticket belonged to ended (`interrupted` when it was cancelled).
 *  - `dropped`: the ticket left the queue, or was cancelled, without ever starting a turn
 *    (`superseded`: a first-turn reservation whose turn ran under its own ticket instead).
 */
export type PromptTicketEvent =
  | { type: "started"; sessionId: string; promptId: string }
  | { type: "steered"; sessionId: string; promptId: string }
  | { type: "ended"; sessionId: string; promptId: string; interrupted: boolean; reason?: string }
  | {
      type: "dropped"
      sessionId: string
      promptId: string
      cause: "removed" | "cancelled" | "answered-question" | "refused-question" | "refused-compaction" | "dispatch-failed" | "superseded"
    }

/** Where a prompt ticket stands right now. `unknown` = never seen, already ended or dropped. */
export type PromptTicketState = "queued" | "in-flight" | "unknown"

/**
 * Full text of a queued `QueuedPrompt.message` (raw string OR an ACP content
 * block / array — the same shape `runAgentTurn`'s `message` accepts),
 * preserving whitespace and line breaks. Flattens text out of content-block
 * arrays and falls back to `[non-text content]` when there is no text to
 * show. The queue listing exposes this next to the short `previewPrompt`
 * so a client can reopen a queued prompt for editing.
 */
export function promptText(message: unknown): string {
  let text: string
  if (typeof message === "string") {
    text = message
  } else if (Array.isArray(message)) {
    text = message
      .map(block => textOfContentBlock(block))
      .filter(Boolean)
      .join("\n")
  } else if (message !== null && typeof message === "object") {
    text = textOfContentBlock(message)
  } else {
    text = ""
  }
  return text.trim() ? text : "[non-text content]"
}

/**
 * Short text preview of a queued `QueuedPrompt.message` (raw string OR an
 * ACP content block / array — the same shape `runAgentTurn`'s `message`
 * accepts). Flattens text out of content-block arrays and truncates to a
 * sane single line so a queue UI can show "what's waiting" without the
 * full payload. Shared by the daemon's `session_queue_list` verb + HTTP
 * route (the single producer), which the CLI and VS Code panel consume —
 * it lives here (not duplicated) so no consumer re-implements it.
 */
export function previewPrompt(message: unknown, maxLength = 80): string {
  const text = promptText(message)
  if (text === "[non-text content]") return text
  const single = text.replace(/\s+/g, " ").trim()
  if (!single) return "[non-text content]"
  return single.length > maxLength ? `${single.slice(0, maxLength - 1)}…` : single
}

/** Extract the human-readable text of a single ACP content block, or empty
 *  string when it has none (tool-use, images, results, …). */
export function textOfContentBlock(block: unknown): string {
  if (block === null || typeof block !== "object") return ""
  const b = block as { type?: unknown; text?: unknown; name?: unknown }
  if (b.text !== undefined && typeof b.text === "string") return b.text
  if (b.type === "text" && typeof (block as { text?: unknown }).text === "string") {
    return (block as { text: string }).text
  }
  return ""
}

/**
 * Human-readable label for a queued item's origin — "who put this in the
 * queue". Blanks a code (`"user"`, `"agent:<sessionId>"`,
 * `"child:<sessionId>"`) into display text; falls back to `source`, then
 * `"user"` (the historical default for any item that predates `origin`).
 */
export function promptOriginLabel(item: { source?: string; origin?: string }): string {
  const code = item.origin ?? item.source ?? "user"
  if (code === "user") return "user"
  if (code.startsWith("agent:")) return `agent ${code.slice("agent:".length)}`
  if (code.startsWith("child:")) return `child ${code.slice("child:".length)}`
  return code
}

/** True for a turn a CHILD session authored (`message_parent` report or a
 *  `[child-crashed]` notice — `source:"child:<sessionId>"`) or a tool-job
 *  report (`source:"tool-job:<jobId>"`, see `tool-jobs/types.ts`). Such a turn
 *  is never matched as the answer to a structured question (only the human
 *  answers those) — a child whose report happens to read `keep-going` must
 *  not decide the parent's context-continuity prompt. */
export function isChildPromptSource(source: string | undefined): boolean {
  return source?.startsWith("child:") === true || source?.startsWith("tool-job:") === true
}

/** A person channel's attributed text carries a `[Name · surface] ` prefix; strip it for a structured-answer match only. */
const PERSON_CHANNEL_SOURCES: ReadonlySet<string> = new Set(["telegram", "whatsapp", "slack"])
export function structuredAnswerText(message: unknown, source: string | undefined): unknown {
  if (typeof message !== "string" || !source || !PERSON_CHANNEL_SOURCES.has(source)) return message
  return message.replace(/^\[[^\]]*\]\s+/, "")
}

/** Who a prompt is attributed to for the parked structured-question gate. */
export type StructuredAnswerCaller = "human" | "session" | "unproven"

/** Classify a prompt from its proof origin and recorded source: a session, a job (whoever created it) or one of their tasks never answers; a proven human does; anything else is unproven. */
export function structuredAnswerCallerOf(origin: { kind: string; job?: true } | undefined, source: string | undefined): StructuredAnswerCaller {
  if (origin?.kind === "session" || origin?.job === true || source?.startsWith("agent:") || isChildPromptSource(source)) return "session"
  if (origin?.kind === "human" && (source === undefined || source === "user" || source === "http:chat")) return "human"
  return "unproven"
}

/** Today's rule for an unproven caller is kept, except on a session that reserves its compaction. */
export function structuredAnswerAllowed(caller: StructuredAnswerCaller, compactRequiresOperator: boolean | undefined): boolean {
  return caller === "human" || (caller === "unproven" && compactRequiresOperator !== true)
}

/** Clear refusal for a structured-question answer that may not be given. */
export function structuredAnswerRefusalText(caller: StructuredAnswerCaller, sessionId: string): string {
  return caller === "session"
    ? `Refused: session "${sessionId}" does not accept an answer to its parked question from a session or one of its tasks; a person must answer it.`
    : `Refused: session "${sessionId}" reserves compaction to the operator, so an unverified caller may not answer its parked question; present the operator credential (or a paired device) to answer it.`
}

/** Why a compaction prompt is refused for this origin. */
export function compactionRefusalReason(origin: { kind: string; job?: true; operatorProven?: true; sessionId?: string } | undefined): string {
  if (origin?.kind === "session") return `a compaction prompt from ${origin.sessionId} is refused`
  if (origin?.kind === "unknown" && origin.job === true) return "a job created without a proven operator identity is refused; recreate it from the operator session or present the operator credential"
  if (origin?.kind === "unknown") return "an unverified caller is refused; present the operator credential (or a paired device) to compact it"
  return "a prompt with no proven origin is refused; present the operator credential (or a paired device) to compact it"
}

/** Throw the 403 refusal when a compaction prompt is not admitted for this origin. */
export function assertCompactionAdmitted(
  desc: { id: string; contextContinuity?: { compactRequiresOperator?: boolean } },
  message: unknown,
  caller: string,
  origin: { kind: string; job?: true; operatorProven?: true; sessionId?: string } | undefined,
): void {
  if (!desc.contextContinuity?.compactRequiresOperator || !isCompactPrompt(message)) return
  if (origin?.kind === "human" || origin?.kind === "daemon" || (origin?.kind === "unknown" && origin.job === true && origin.operatorProven === true)) return
  throw new PromptRefusedError("compaction_requires_operator", `${caller}: session "${desc.id}" requires the operator's agreement to compact its context — ${compactionRefusalReason(origin)}`)
}

/** Throw the 403 refusal when a matched structured-answer word may not be answered by this caller. */
export function assertStructuredAnswerAdmitted(
  desc: { id: string; contextContinuity?: { compactRequiresOperator?: boolean } },
  matched: boolean,
  caller: StructuredAnswerCaller,
): void {
  if (matched && !structuredAnswerAllowed(caller, desc.contextContinuity?.compactRequiresOperator)) {
    throw new PromptRefusedError("structured_answer_not_allowed", structuredAnswerRefusalText(caller, desc.id))
  }
}

/** Drain verdict for a queued item: run a turn, answer a parked question, or refuse it (never sending the word to the agent). */
export function queuedPromptGate(
  desc: { id: string; contextContinuity?: { compactRequiresOperator?: boolean } },
  item: QueuedPrompt,
  structuredMatch: boolean,
  compact: boolean,
): "run" | "answer" | { refuse: string; cause: "refused-question" | "refused-compaction" } {
  const answerCaller = item.answerCaller ?? (item.human === true && item.source === undefined ? "human" : structuredAnswerCallerOf(undefined, item.source))
  if (compact && desc.contextContinuity?.compactRequiresOperator) {
    const allowed = item.compactionAllowed === true || item.answerCaller === "human" || (item.human === true && item.source === undefined)
    if (!allowed) return { refuse: `[error] Refused: session "${desc.id}" requires the operator's agreement to compact its context — a queued compaction prompt was not admitted with a proven operator identity.`, cause: "refused-compaction" }
  }
  if (structuredMatch) {
    if (!structuredAnswerAllowed(answerCaller, desc.contextContinuity?.compactRequiresOperator)) return { refuse: `[error] ${structuredAnswerRefusalText(answerCaller, desc.id)}`, cause: "refused-question" }
    return "answer"
  }
  return "run"
}

/**
 * True for the runtime's OWN autocompact prompts (the compaction command
 * and the resume prompt that follows it). They never consume the pending
 * autocompact note: the compaction is the thing the note is about, and the
 * resume prompt already cites the transcript path and the lookup tools.
 */
export function isRuntimeAutoCompactSource(source: string | undefined): boolean {
  return source === "runtime:auto-compact" || source === "runtime:auto-compact-resume"
}

/** Source/origin stamped on notices migrated out of the retired
 *  `pendingChildCrashNotices` field — the sending child's id wasn't
 *  recorded there, only baked into the notice text. */
export const LEGACY_CHILD_NOTICE_SOURCE = "child:legacy"

/** Bound on `SessionDescriptor.inbox` (un-consumed messages). */
export const INBOX_CAP = 200
/** Absolute ceiling for the inbox when every entry is a protected
 *  (blocker/question) message — the soft cap may be exceeded up to here. */
export const INBOX_HARD_CAP = INBOX_CAP * 2

/** Bound on `SessionDescriptor.promptDedupe` (accepted prompt dedupe keys). */
export const PROMPT_DEDUPE_MAX = 128

/** Prompt dedupe keys older than this are ignored, and dropped on the next
 *  record (`SessionDescriptor.promptDedupe`). 24 hours. */
export const PROMPT_DEDUPE_TTL_MS = 86_400_000

/** R3 — a burst of `steer` messages must not thrash a recipient: at most
 *  one steer per recipient per this window; the excess is delivered as
 *  `next-turn` (and coalesces with its neighbours at turn-end). */
export const STEER_MIN_INTERVAL_MS = 10_000

/** Cap on how many queued prompts one drain fuses into a single turn (the
 *  head item included) — a burst typed while the agent worked should cost
 *  one turn, but not an unbounded prompt. */
export const MERGED_PROMPT_MAX_ITEMS = 10

/** Cap on the combined text (in characters) of the prompts one drain fuses
 *  into a single turn: the context-window check runs at turn admission, so a
 *  fused turn must stay a reasonable size. */
export const MERGED_PROMPT_MAX_CHARS = 20_000

/** Compaction slash commands a harness acts on: `/compact` (claude-code,
 *  opencode, codex) and `/compress` (hermes). Harness-specific aliases
 *  beyond these are not recognised. */
const COMPACT_PROMPT_RE = /^\s*\/(?:compact|compress)(?=\s|$)/i

export function isCompactPrompt(message: unknown): boolean {
  let text: unknown = message
  if (Array.isArray(text)) text = text[0]
  if (text && typeof text === "object") text = (text as { text?: unknown }).text
  return typeof text === "string" && COMPACT_PROMPT_RE.test(text)
}

/** True when the prompt's first text block opens with a slash command.
 *  Adapters dispatch on the leading `/`, so host decoration (sender envelope,
 *  inbox digest) must never sit in front of such a prompt. */
export function isSlashCommandPrompt(message: unknown): boolean {
  let text: unknown = message
  if (Array.isArray(text)) text = text[0]
  if (text && typeof text === "object") text = (text as { text?: unknown }).text
  return typeof text === "string" && text.trimStart().startsWith("/")
}

/** A queued item the drain may fuse into a plain-prompt turn: no typed
 *  envelope (it has its own batch rule), not flagged for steering (the
 *  steer flush owns those), text only, and never a slash command — adapters
 *  dispatch a leading `/` of the first text block as a command, so gluing
 *  anything to it would turn it into prose or feed it the wrong arguments. */
export function isFusablePrompt(item: QueuedPrompt): item is QueuedPrompt & { message: string } {
  return (
    !item.envelope &&
    !item.promptEnvelope &&
    item.steer !== true &&
    typeof item.message === "string" &&
    !item.message.trimStart().startsWith("/")
  )
}

/** The run of queued items one drain takes as a single turn: the head, plus
 *  a typed envelope's sibling envelopes, or a plain prompt's consecutive
 *  same-source run (same `source`, same `system` slice), bounded by
 *  {@link MERGED_PROMPT_MAX_ITEMS} / {@link MERGED_PROMPT_MAX_CHARS}. A
 *  targeted drain (`onlyId`, "Send now") never fuses. */
export function planDrainBatch(
  queue: readonly QueuedPrompt[],
  next: QueuedPrompt,
  onlyId?: string
): QueuedPrompt[] {
  const batch: QueuedPrompt[] = [next]
  if (onlyId) return batch
  if (next.envelope) {
    for (const item of queue.slice(1)) {
      if (!item.envelope) break
      batch.push(item)
    }
    return batch
  }
  if (!isFusablePrompt(next)) return batch
  let chars = next.message.length
  for (const item of queue.slice(1)) {
    if (batch.length >= MERGED_PROMPT_MAX_ITEMS) break
    if (!isFusablePrompt(item)) break
    if (item.source !== next.source || item.system !== next.system) break
    if (chars + item.message.length > MERGED_PROMPT_MAX_CHARS) break
    batch.push(item)
    chars += item.message.length
  }
  return batch
}

/** What one drain sends: a fused batch's messages joined in order, else the
 *  head's own message. */
export function drainPromptText(batch: readonly QueuedPrompt[]): unknown {
  return batch.length > 1 ? batch.map(p => p.message as string).join("\n\n") : batch[0]!.message
}

/** Poll cadence for a live session's usage reader (`armUsageRefresh`).
 *  Hermes' state.db and opencode's broker db refresh continuously while the
 *  CLI works, so a few seconds keeps `session_list` / `session_usage`
 *  near-real-time without hammering either store. */
export const USAGE_REFRESH_INTERVAL_MS = 5_000

/** True when `key` was accepted inside the window ending at `now`. */
export function findPromptDedupe(
  entries: Array<{ key: string; at: string }> | undefined,
  key: string,
  now: number,
): boolean {
  if (!entries?.length) return false
  return entries.some(entry => {
    if (entry.key !== key) return false
    const at = Date.parse(entry.at)
    return Number.isFinite(at) && now - at <= PROMPT_DEDUPE_TTL_MS
  })
}

/** Record an accepted key: drop TTL-expired entries, append, evict oldest
 *  past the bound, then replace the descriptor field with a NEW array. */
export function recordPromptDedupe(desc: SessionDescriptor, key: string, now: number): void {
  const kept = (desc.promptDedupe ?? []).filter(entry => {
    const at = Date.parse(entry.at)
    return Number.isFinite(at) && now - at <= PROMPT_DEDUPE_TTL_MS
  })
  kept.push({ key, at: new Date(now).toISOString() })
  while (kept.length > PROMPT_DEDUPE_MAX) kept.shift()
  desc.promptDedupe = kept
}

/** What `sendMessage` did with a message — truthful, per AIP-46. */
export interface SendMessageResult {
  messageId: string
  /** Set when the message already reached the recipient's context (a
   *  waiter, a dispatched turn, an interrupt, or an external Claude Code
   *  socket wake) or was parked for the hook (`via: "inbox"`); `null` while
   *  it's queued behind a busy turn. */
  delivered: { via: MessageDeliveryVia } | null
  queued: boolean
  urgencyApplied: MessageUrgency
  /** Set when the message was REFUSED and went nowhere (`delivered` is
   *  `null`, `queued` is `false`): the recipient's inbox is entirely
   *  un-consumed blocker/question messages and this one is noise. */
  refused?: "inbox-full"
  /** External Claude Code rows only: what the opt-in `claude-socket` wake
   *  adapter did with this message. Absent for every other kind, and when the
   *  feature is off. `written` means the socket delivered it (`delivered` is
   *  `via: "socket"`, nothing is parked); a skipped or failed wake falls back
   *  to the inbox and `reason` records why. */
  wake?: ClaudeSocketWakeOutcome
  /** The wake notification result; the actual message remains in the inbox. */
  desktopWake?: CodexDesktopWakeOutcome
  /** Why the Codex wake was `unavailable`, when known. */
  desktopWakeReason?: string
}

export interface WaitForMessagesResult {
  messages: SessionMessage[]
  timedOut: boolean
}

/**
 * Boot migration for the retired `SessionDescriptor.pendingChildCrashNotices`
 * field: a snapshot written by an older daemon can still carry notices that
 * were waiting to be string-prepended onto the next prompt. Move each onto
 * the END of `promptQueue` as its own child-sourced item (so it's delivered
 * as a separate turn like every live report now is) and drop the field.
 * Mutates `desc` in place; no-op when there's nothing to migrate.
 */
export function migratePendingChildNotices(desc: SessionDescriptor): void {
  const pending = desc.pendingChildCrashNotices
  if (pending === undefined) return
  delete desc.pendingChildCrashNotices
  if (!pending.length) return
  const queuedAt = new Date().toISOString()
  const migrated: QueuedPrompt[] = pending
    .filter((n): n is string => typeof n === "string" && n.length > 0)
    .map(message => ({
      id: `q_${randomUUID().slice(0, 8)}`,
      message,
      queuedAt,
      source: LEGACY_CHILD_NOTICE_SOURCE,
      origin: LEGACY_CHILD_NOTICE_SOURCE,
    }))
  desc.promptQueue = [...(desc.promptQueue ?? []), ...migrated]
}

/** One entry in the after-the-fact queue listing (`listQueuedPrompts` /
 *  `session_queue_list` / `GET /sessions/:id/queue`). `position` is the
 *  array index (0 = next to dispatch). */
export interface QueuedPromptView {
  id: string
  /** Human-readable origin — who queued this ("user", "agent <id>", "child <id>"). */
  origin: string
  /** Short single-line text preview of the message. */
  preview: string
  /** Full prompt text, preserving line breaks — lets a client reopen a
   *  queued item for editing. */
  text: string
  /** ISO 8601 timestamp the item was queued. */
  queuedAt: string
  position: number
  /** How many enqueues collapsed into this item — absent when it was never
   *  coalesced (a UI can show "x3"). */
  coalescedCount?: number
  /** Retry-safe key carried on the waiting item, when one was supplied. */
  dedupeKey?: string
}

/** One prompt still waiting to reach a session, with its age — the
 *  `pendingPrompts` field on `session_list` / `session_recap` so a sender (or
 *  a supervisor reading a truncated list) sees a stuck delivery. `stale` is
 *  set once it has waited past the staleness threshold. */
export interface PendingPromptView {
  id: string
  /** Same label as `QueuedPromptView.origin`. */
  origin: string
  preview: string
  queuedAt: string
  /** Milliseconds since `queuedAt` at read time. */
  ageMs: number
  stale?: true
  /** ISO 8601 `deliverWithin` deadline, when one was set. */
  deliverBy?: string
}

/** Tally of one `sweepPendingPrompts` pass. */
export interface PendingPromptSweepSummary {
  /** Prompts newly reported stale (sender notified). */
  stale: number
  /** Prompts force-delivered because their `deliverWithin` deadline passed. */
  forced: number
  ids: string[]
}

/** Daemon default for how long a prompt may sit queued before it is
 *  reported stuck (`defaults.messaging.pendingPromptStaleMinutes`). */
export const DEFAULT_PENDING_PROMPT_STALE_MS = 5 * 60_000

/** Default liveness window for an `external` session (one the daemon did not
 *  spawn): alive while its last MCP request / inbox poll is this recent. */
export const DEFAULT_EXTERNAL_SESSION_LIVENESS_MS = 30 * 60_000

/** Project a prompt queue into age-stamped {@link PendingPromptView}s. */
export function pendingPromptViews(
  queue: readonly QueuedPrompt[] | undefined,
  now: number = Date.now(),
  staleMs: number = DEFAULT_PENDING_PROMPT_STALE_MS,
): PendingPromptView[] {
  return (queue ?? []).map(p => {
    const ageMs = Math.max(0, now - Date.parse(p.queuedAt))
    return {
      id: p.id,
      origin: promptOriginLabel(p),
      preview: previewPrompt(p.message),
      queuedAt: p.queuedAt,
      ageMs,
      ...(ageMs >= staleMs ? { stale: true as const } : {}),
      ...(p.deliverBy ? { deliverBy: p.deliverBy } : {}),
    }
  })
}

export function isControllerPrompt(desc: SessionDescriptor, item: QueuedPrompt): boolean {
  if (item.envelope) {
    const relation = item.envelope.from.relation
    return relation === "parent" || relation === "human"
  }
  if (!item.source) return !item.origin || item.origin === "user"
  return !!desc.parentSessionId && item.source === `agent:${desc.parentSessionId}`
}

/** Preserve FIFO until a controller has waited past the stale threshold.
 * Move those instructions together, in order, just ahead of child wakes.
 * Keep the prefix ahead of the first wake intact. */
export function prioritizeStaleInstructions(desc: SessionDescriptor, now: number, staleMs: number): boolean {
  const queue = desc.promptQueue
  if (!queue?.length) return false
  const firstWake = queue.findIndex(p => p.envelope?.from.relation === "child" || isChildPromptSource(p.source))
  if (firstWake < 0) return false
  const priority: QueuedPrompt[] = []
  const rest: QueuedPrompt[] = []
  for (const p of queue.slice(firstWake)) {
    if (isControllerPrompt(desc, p) && now - Date.parse(p.queuedAt) >= staleMs) priority.push(p)
    else rest.push(p)
  }
  if (!priority.length) return false
  desc.promptQueue = [...queue.slice(0, firstWake), ...priority, ...rest]
  return true
}

/** A blocking caller waits for its own ticket, even when compaction makes
 * the prompt take the persisted queue path. Only the waiters are transient. */
export class BlockingPrompts {
  private readonly waiting = new Map<string, {
    sessionId: string
    resolve: () => void
    reject: (error: Error) => void
  }>()

  park(desc: SessionDescriptor, message: unknown, opts?: { source?: string; system?: string; promptEnvelope?: SessionMessage }, answerCaller?: StructuredAnswerCaller, compactionAllowed = false): Promise<void> {
    const id = `q_${randomUUID()}`
    const item: QueuedPrompt = {
      id, message, queuedAt: new Date().toISOString(),
      ...(opts?.source ? { source: opts.source } : {}),
      ...(answerCaller ? { answerCaller } : {}),
      ...(compactionAllowed ? { compactionAllowed: true as const } : {}),
      ...(opts?.system ? { system: opts.system } : {}),
      ...(opts?.promptEnvelope ? { promptEnvelope: opts.promptEnvelope } : {}),
    }
    desc.promptQueue = [...(desc.promptQueue ?? []), item]
    return new Promise<void>((resolve, reject) => {
      this.waiting.set(id, { sessionId: desc.id, resolve, reject })
    })
  }

  onTicket(event: PromptTicketEvent): void {
    if (event.type !== "ended" && event.type !== "dropped") return
    const waiter = this.waiting.get(event.promptId)
    if (!waiter || waiter.sessionId !== event.sessionId) return
    this.waiting.delete(event.promptId)
    if (event.type === "dropped" && event.cause !== "answered-question") {
      waiter.reject(new Error(`sendPrompt: queued prompt dropped (${event.cause})`))
    } else waiter.resolve()
  }

  onExit(sessionId: string): void {
    for (const [id, waiter] of this.waiting) {
      if (waiter.sessionId !== sessionId) continue
      this.waiting.delete(id)
      waiter.reject(new Error(`sendPrompt: session "${sessionId}" exited before delivery completed`))
    }
  }
}

/** Stamp the instruction a plain-prompt turn ran, so a retry can put it back in
 *  front of the model (`SessionDescriptor.lastPrompt`). An unchanged text keeps
 *  its original `ts`: that pair IS the prompt's identity, which is what makes a
 *  replay recognisable as the same instruction rather than a new one. Returns
 *  whether the row changed — the caller persists. */
export function stampLastPrompt(desc: SessionDescriptor, text: string, at: string): boolean {
  if (desc.lastPrompt?.text === text) return false
  desc.lastPrompt = { ts: at, text }
  return true
}

/** The messages still parked in a row's inbox, oldest first, filtered by a
 *  waiter's own filter. `null` when the row is gone. */
export function listInboxMessages(
  desc: SessionDescriptor | undefined,
  filter?: MessageFilter & { limit?: number },
): SessionMessage[] | null {
  if (!desc) return null
  const matched = (desc.inbox ?? []).filter(m => !filter || matchesMessageFilter(m, filter))
  return filter?.limit !== undefined ? matched.slice(-filter.limit) : matched
}

/** A message by id: the inbox first, then the daemon-lifetime
 *  `recentlyReceived` ring (consumed since the turn started, so its transcript
 *  record may still sit in the append stream's buffer), then the persisted
 *  transcript of the row's own event log. */
export function readReceivedMessage(
  desc: SessionDescriptor,
  recentlyReceived: readonly SessionMessage[] | undefined,
  messageId: string,
  eventsPath: string,
): SessionMessage | undefined {
  const inInbox = desc.inbox?.find(m => m.id === messageId)
  if (inInbox) return inInbox
  const recent = recentlyReceived?.find(m => m.id === messageId)
  if (recent) return recent
  let raw: string
  try {
    raw = readFileSync(eventsPath, "utf8")
  } catch {
    return undefined
  }
  // Cheap pre-filter before parsing: only lines naming the id.
  for (const line of raw.split("\n")) {
    if (!line.includes(messageId) || !line.includes('"session-message"')) continue
    try {
      const rec = JSON.parse(line) as { kind?: string; message?: SessionMessage }
      if (rec.kind === "session-message" && rec.message?.id === messageId) return rec.message
    } catch {
      // torn line — skip
    }
  }
  return undefined
}

/** Tell the session that SENT an instruction that nothing will run it: a typed
 *  `notice` into its inbox (urgency `steer`, so a parent busy on its own turn
 *  reads it there). No-op when the row has no live parent — a human sender has
 *  no inbox, and the transcript line stays the record for it. */
export async function deliverSenderNotice(
  deps: {
    parentOf(id: string): string | undefined
    has(id: string): boolean
    send(message: SessionMessage): Promise<unknown>
  },
  id: string,
  text: string,
): Promise<void> {
  const recipientId = deps.parentOf(id)
  if (!recipientId || recipientId === id || !deps.has(recipientId)) return
  try {
    await deps.send(
      createSessionMessage({
        to: recipientId,
        from: { relation: "system" },
        kind: "notice",
        urgency: "steer",
        text,
        data: { kind: "turn-retry-gave-up", sessionId: id },
      }),
    )
  } catch (err) {
    // Best-effort by contract: a sender that disappeared between `has()` and
    // the send (or an inbox at its cap) must not turn a give-up into an
    // unhandled rejection at the controller's fire-and-forget call site. The
    // transcript notice the caller already wrote is the record.
    console.warn(`[notify-prompt-sender] notice to ${recipientId} not delivered: ${err instanceof Error ? err.message : String(err)}`)
  }
}
