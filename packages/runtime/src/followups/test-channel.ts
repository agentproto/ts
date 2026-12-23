/**
 * The follow-up TEST channel: lets an agent prove, end to end and without a
 * human, the three things only a human tap can trigger in production: "later"
 * (snooze), "drop it", and "yes" followed by the act-on-yes commitment.
 *
 * It is a REACH-like surface whose human is the requesting session itself:
 *
 *  - `open` raises a TEST approval on behalf of the caller (kind
 *    {@link TEST_APPROVAL_KIND}, declared channel `["test"]` ONLY, never
 *    announced on Telegram or any REACH route) and delivers its card, as a
 *    message, to the caller's own session;
 *  - the ledger projects it as a wait like any approval, and the
 *    re-presentation clock presents it again through {@link TestChannel.present}
 *    (to the same session, never to a phone);
 *  - `answer` applies `approve` / `deny` / `snooze:<id>` / `drop` through the
 *    same inbound path as any adapter answer (`reach/answer.ts`), as the
 *    `test` surface.
 *
 * It cannot be used to decide a real approval: an answer is applied only to an
 * approval of the test kind whose declared channels are exactly `["test"]`,
 * and `test` is never part of the default channels of a request (the engine's
 * `explicitOnlyChannels`). Only the session that opened a card, or the
 * operator, may answer it. Nothing here sends anything outside the daemon.
 */

import type { ApprovalsEngine } from "../approvals/engine.js"
import type { ApprovalRecord } from "../approvals/types.js"
import { applyReachAnswer, type ReachAnswerJudges, type ReachAnswerResult } from "../reach/answer.js"
import { approvalDedupeKey } from "../reach/message.js"
import type { FollowupLedger } from "./ledger.js"
import type { FollowUp } from "./types.js"

/** The decision channel of the test surface. */
export const TEST_CHANNEL = "test"

/** The channel options of the approvals engine: the test channel joins the list only when enabled, and only a request naming it ever gets it. */
export function approvalChannelOptions<C extends string>(channels: readonly C[], testChannelOn: boolean): { channels: readonly (C | typeof TEST_CHANNEL)[]; explicitOnlyChannels?: readonly string[] } {
  return testChannelOn ? { channels: [...channels, TEST_CHANNEL], explicitOnlyChannels: [TEST_CHANNEL] } : { channels }
}
/** The approval kind a test card carries. */
export const TEST_APPROVAL_KIND = "followup.test-card"
/** Default lifetime of a test card: it must not linger in a human's list. */
export const DEFAULT_TEST_CARD_TTL_MS = 60 * 60 * 1000
/** Default delay of the act-on-yes commitment of a test card (a real one is 24 h). */
export const DEFAULT_TEST_ACT_ON_YES_MS = 2 * 60 * 1000

/** True for an approval opened through the test channel, and only for those. */
export function isTestApproval(record: Pick<ApprovalRecord, "kind" | "channels"> | undefined): boolean {
  return (
    !!record &&
    record.kind === TEST_APPROVAL_KIND &&
    record.channels.length === 1 &&
    record.channels[0] === TEST_CHANNEL
  )
}

/** The agent identity a test card was opened for, when the opener named one
 *  (only a caller that has no identity of its own may). */
export function testCardOwner(record: Pick<ApprovalRecord, "preview">): string | undefined {
  const p = record.preview
  if (p && typeof p === "object" && typeof (p as { owner?: unknown }).owner === "string") {
    const owner = (p as { owner: string }).owner.trim()
    return owner || undefined
  }
  return undefined
}

export interface TestChannelOptions {
  approvals: Pick<ApprovalsEngine, "request" | "get" | "cancel" | "decideByChannel">
  ledger: FollowupLedger
  /** Deliver a card to a session as a message. Resolves false when the session
   *  is gone. */
  sendToSession(sessionId: string, text: string, provenance: string): Promise<boolean>
  /** The answer judges (waits, approvals) the host wired for the human path. */
  judges(): ReachAnswerJudges
  /** Buttons offered on a wait right now (the representation's own list). */
  optionsFor(waitId: string): { id: string; label: string }[]
  /** Agent identity of the caller's session, or `undefined`. */
  agentIdOfSession(sessionId: string): string | undefined
  cardTtlMs?: number
  now?: () => number
}

export interface TestCaller {
  /** Absent: the operator. */
  sessionId?: string
}

export type TestChannelError =
  | "not_test_card"
  | "not_found"
  | "not_your_card"
  | "no_session"
  | "owner_not_allowed"
  | "invalid"

export class TestChannelFailure extends Error {
  constructor(
    readonly code: TestChannelError,
    message: string,
  ) {
    super(message)
    this.name = "TestChannelFailure"
  }
}

export interface TestCardView {
  approvalId: string
  waitId?: string
  waitState?: string
  owner?: string
  approval: string
  snoozedUntil?: string
  snoozes: number
  presentations: number
  nextPresentationOptions: string[]
  commitments: Array<{ id: string; state: string; dueAt?: string; title: string; outcome?: string }>
  expiresAt?: string
}

export interface TestChannel {
  /** True for an approval this channel owns. */
  handles(record: ApprovalRecord | undefined): boolean
  open(caller: TestCaller, input: { title: string; detail?: string; owner?: string }): Promise<TestCardView & { delivered: boolean }>
  /** The re-presentation clock's hook: send the card again to its session. */
  present(req: { approvalId: string; ordinal: number; reminder?: string }): Promise<"sent" | "skipped" | "failed">
  answer(caller: TestCaller, approvalId: string, option: string): Promise<{ result: ReachAnswerResult; card: TestCardView }>
  status(caller: TestCaller, approvalId: string): TestCardView
}

export function createTestChannel(opts: TestChannelOptions): TestChannel {
  const now = opts.now ?? Date.now
  const ttl = opts.cardTtlMs ?? DEFAULT_TEST_CARD_TTL_MS

  const cardOf = (caller: TestCaller, approvalId: string): ApprovalRecord => {
    const record = opts.approvals.get(approvalId)
    if (!record) throw new TestChannelFailure("not_found", `no approval ${approvalId}`)
    if (!isTestApproval(record)) throw new TestChannelFailure("not_test_card", `${approvalId} is not a test card: only a card opened with followup_test_channel can be answered here`)
    if (caller.sessionId !== undefined && record.originSessionId !== caller.sessionId) {
      throw new TestChannelFailure("not_your_card", "only the session that opened a test card may answer it")
    }
    return record
  }

  const waitOf = (approvalId: string): FollowUp | undefined => opts.ledger.findApprovalWait(approvalId)

  const viewOf = (record: ApprovalRecord): TestCardView => {
    const wait = waitOf(record.id)
    const commitments = opts.ledger
      .list({ kind: "commitment", includeClosed: true })
      .filter(c => c.dedupeKey === `act-on-yes:${record.id}`)
      .map(c => ({
        id: c.id,
        state: c.state,
        title: c.title,
        ...(c.due && "at" in c.due ? { dueAt: c.due.at } : {}),
        ...(c.outcome ? { outcome: c.outcome } : {}),
      }))
    return {
      approvalId: record.id,
      approval: record.status,
      ...(wait ? { waitId: wait.id, waitState: wait.state } : {}),
      ...(wait?.owner ? { owner: wait.owner } : {}),
      ...(wait?.represent?.snoozedUntil ? { snoozedUntil: wait.represent.snoozedUntil } : {}),
      snoozes: wait?.represent?.snoozes ?? 0,
      presentations: wait?.represent?.presentations?.length ?? 0,
      nextPresentationOptions: wait ? opts.optionsFor(wait.id).map(o => o.id) : [],
      commitments,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    }
  }

  const renderCard = (record: ApprovalRecord, ordinal: number, reminder?: string): string => {
    const wait = waitOf(record.id)
    const buttons = wait ? opts.optionsFor(wait.id) : []
    const lines = [
      `[TEST CARD #${ordinal}] ${record.title}`,
      ...(reminder ? [reminder] : []),
      `approval ${record.id}${wait ? ` · wait ${wait.id}` : ""}. Nothing real depends on it.`,
      "Answer it yourself with followup_test_channel { action: \"answer\", approvalId, option }, option being one of:",
      `  approve | deny${buttons.map(b => ` | ${b.id} (${b.label})`).join("")}`,
    ]
    return lines.join("\n")
  }

  const deliver = async (record: ApprovalRecord, ordinal: number, reminder?: string): Promise<boolean> => {
    if (!record.originSessionId) return false
    return opts.sendToSession(record.originSessionId, renderCard(record, ordinal, reminder), `followup-test-card:${record.id}`)
  }

  return {
    handles: record => isTestApproval(record),

    async open(caller, input) {
      const title = input.title.trim()
      if (!title) throw new TestChannelFailure("invalid", "a title is required")
      if (!caller.sessionId) throw new TestChannelFailure("no_session", "a test card is opened by a session: it is delivered to it")
      const own = opts.agentIdOfSession(caller.sessionId)
      const named = input.owner?.trim() || undefined
      if (named && own) throw new TestChannelFailure("owner_not_allowed", "a session that carries an agent identity owns its own cards: `owner` is for callers without one")
      const record = opts.approvals.request(
        {
          kind: TEST_APPROVAL_KIND,
          target: "action:approval-card:test",
          facts: { attested: true, source: { type: "host", id: "followups", verified: true }, control: "none" },
          title: `[TEST] ${title}`.slice(0, 200),
          preview: { test: true, ...(input.detail ? { detail: input.detail } : {}), ...(named ? { owner: named } : {}) },
          payload: { test: true, title },
          channels: [TEST_CHANNEL],
          // Never announced anywhere: the card goes to the session only.
          reach: false,
          expiresAt: new Date(now() + ttl).toISOString(),
        },
        { sessionId: caller.sessionId },
      )
      const delivered = await deliver(record, 1)
      return { ...viewOf(record), delivered }
    },

    async present(req) {
      const record = opts.approvals.get(req.approvalId)
      if (!record || record.status !== "pending" || !isTestApproval(record)) return "skipped"
      return (await deliver(record, req.ordinal, req.reminder)) ? "sent" : "failed"
    },

    async answer(caller, approvalId, option) {
      const record = cardOf(caller, approvalId)
      const result = await applyReachAnswer(
        opts.judges(),
        { channel: TEST_CHANNEL },
        {
          dedupeKey: approvalDedupeKey(approvalId),
          option,
          actor: { kind: "test", id: caller.sessionId ?? "operator", verifiedBy: "test-channel" },
        },
      )
      return { result, card: viewOf(opts.approvals.get(approvalId) ?? record) }
    },

    status(caller, approvalId) {
      return viewOf(cardOf(caller, approvalId))
    },
  }
}
