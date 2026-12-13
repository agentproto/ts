/**
 * Host wiring of the follow-up answer paths, kept out of the daemon entry
 * point: the judges a human's "later" / "drop it" reaches, the Telegram
 * button handler built on them, and the test channel.
 */

import type { ApprovalsEngine } from "../approvals/engine.js"
import { createSessionMessage } from "../messaging/session-message.js"
import { applyReachAnswer, type ReachAnswerJudges } from "../reach/answer.js"
import { approvalDedupeKey } from "../reach/message.js"
import type { FollowupLedger } from "./ledger.js"
import type { Representation } from "./represent.js"
import { createTestChannel, type TestChannel } from "./test-channel.js"

interface SessionsLike {
  get(id: string): unknown
  sendMessage(msg: ReturnType<typeof createSessionMessage>, ctx: { source: string; origin: string }): Promise<unknown>
}

/** The judges of an approval's wait: snooze and drop go to the representation. */
export function waitAnswerJudges(opts: {
  approvals: Pick<ApprovalsEngine, "get" | "decideByChannel">
  ledger: () => FollowupLedger | undefined
  representation: () => Representation | undefined
}): ReachAnswerJudges {
  const waitOf = (approvalId: string) => opts.ledger()?.findApprovalWait(approvalId)
  return {
    approvals: { engine: opts.approvals },
    waits: {
      snooze: (approvalId, snoozeId) => {
        const w = waitOf(approvalId)
        const rep = opts.representation()
        return w && rep ? rep.snooze(w.id, snoozeId) : ({ ok: false, reason: "not_found" } as const)
      },
      drop: async approvalId => {
        const w = waitOf(approvalId)
        const rep = opts.representation()
        return w && rep ? rep.drop(w.id) : ({ ok: false, reason: "not_found" } as const)
      },
    },
  }
}

/** A tap on "later" / "drop it" in Telegram: applied like any adapter answer,
 *  to the judge of the subject, and acknowledged to the human in a line. */
export function createWaitChannelAnswerer(opts: {
  judges: ReachAnswerJudges
  ledger: () => FollowupLedger | undefined
  representation: () => Representation | undefined
  timezone: () => string
}): (waitId: string, optionId: string, fromId: string) => Promise<{ ok: boolean; message?: string }> {
  return async (waitId, optionId, fromId) => {
    const wait = opts.ledger()?.get(waitId)
    if (!wait || wait.subject?.kind !== "approval" || !opts.representation()) return { ok: false, message: "Already handled or expired." }
    const result = await applyReachAnswer(
      opts.judges,
      { channel: "telegram" },
      { dedupeKey: approvalDedupeKey(wait.subject.ref), option: optionId, actor: { kind: "telegram", id: fromId, verifiedBy: "telegram-allow-list" } },
    )
    if (result.ok && result.applied === "snooze") {
      const when = new Date(result.until).toLocaleString("en-GB", { timeZone: opts.timezone(), dateStyle: "medium", timeStyle: "short" })
      return { ok: true, message: `Reminder set for ${when}.${result.expiresBeforeSnooze ? " The request expires before that." : ""}` }
    }
    if (result.ok && result.applied === "drop") return { ok: true, message: "Dropped: the approval is cancelled." }
    if (!result.ok && result.reason === "snooze_limit") return { ok: false, message: "No more delays for this one: it is listed in the review." }
    return { ok: false, message: "Could not apply (already resolved?)" }
  }
}

/** The test channel: a card goes to the opening session, never out. */
export function createHostTestChannel(opts: {
  approvals: ApprovalsEngine
  ledger: FollowupLedger
  judges: ReachAnswerJudges
  representation: () => Representation | undefined
  sessions: SessionsLike
  agentIdOfSession: (sessionId: string) => string | undefined
  cardTtlMs?: number
}): TestChannel {
  return createTestChannel({
    approvals: opts.approvals,
    ledger: opts.ledger,
    ...(typeof opts.cardTtlMs === "number" ? { cardTtlMs: opts.cardTtlMs } : {}),
    agentIdOfSession: opts.agentIdOfSession,
    optionsFor: waitId => opts.representation()?.optionsFor(waitId) ?? [],
    judges: () => opts.judges,
    sendToSession: async (sessionId, text, provenance) => {
      if (!opts.sessions.get(sessionId)) return false
      await opts.sessions.sendMessage(
        createSessionMessage({ to: sessionId, from: { relation: "system" }, text, kind: "notice", urgency: "next-turn" }),
        { source: provenance, origin: provenance },
      )
      return true
    },
  })
}
