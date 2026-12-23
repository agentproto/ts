/**
 * MCP tools over the follow-up ledger:
 *   followup_open / followup_list / followup_get / followup_close / followup_redate
 *
 * Model-visible, like the approval tools: an agent may open, read, close
 * with evidence, and re-date within the bound. It can NEVER answer, snooze or
 * drop a wait, open or change a follow-up for another owner, or read an
 * unanswered wait as an agreement: no tool here has a path to `answered`,
 * `declined` or `dropped`, and the ledger refuses them at its own surface.
 *
 * The caller's identity is the operator-assigned label of its session
 * (`resolveAgentId(callerSessionId)`), never the session id. A caller without
 * `callerSessionId` is the operator (same rule as `approvals/tools.ts`).
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"

import { TestChannelFailure, type TestChannel } from "./test-channel.js"
import { normalizeAgentId, type DateInput, type DueInput, type FollowupLedger } from "./ledger.js"
import { FollowupError, FOLLOWUP_KINDS, FOLLOWUP_STATES, type FollowUp, type FollowupActor } from "./types.js"

export interface RegisterFollowupToolsOptions {
  /** Absent → the tools register but answer a structured "not available"
   *  error (handshake-safe, same convention as the approval tools). */
  ledger?: FollowupLedger
  /** `?callerSessionId=` on this `/mcp` connection. Absent ⇒ the operator. */
  callerSessionId?: string
  /** The agent identity of a session: its operator-assigned label only, never the mutable label. */
  resolveAgentId?: (sessionId: string) => string | undefined
  /** The test channel, or a function returning it (built after the tools).
   *  Absent or returning `undefined`: `followup_test_channel` answers that it
   *  is not enabled (`followups.testChannel.enabled`). */
  testChannel?: TestChannel | (() => TestChannel | undefined)
}

type McpTextResult = { content: Array<{ type: "text"; text: string }> }

const json = (payload: unknown): McpTextResult => ({ content: [{ type: "text", text: JSON.stringify(payload) }] })

const dateFields = {
  dueAt: z.iso.datetime().optional().describe("Absolute due instant (ISO 8601). Give this OR `dueIn`."),
  dueIn: z
    .string()
    .optional()
    .describe('Relative due, an ISO 8601 duration such as "PT4H" or "P3D", resolved by the daemon clock when you call. Give this OR `dueAt`.'),
}

function pickDate(at: string | undefined, rel: string | undefined, what: string): DateInput | undefined {
  if (at !== undefined && rel !== undefined) throw new FollowupError("invalid", `${what}: give an absolute instant or a duration, not both`)
  if (at !== undefined) return { at }
  if (rel !== undefined) return { in: rel }
  return undefined
}

/** What a follow-up looks like to a caller: the record, nothing derived. An
 *  unanswered wait has no `outcome`, here or anywhere. */
function view(f: FollowUp): FollowUp {
  return f
}

function summary(f: FollowUp): Record<string, unknown> {
  return {
    id: f.id,
    kind: f.kind,
    state: f.state,
    title: f.title,
    ...(f.owner ? { owner: f.owner } : {}),
    ...(f.principal ? { principal: f.principal } : {}),
    ...(f.due ? { due: f.due } : {}),
    ...(f.subject ? { subject: f.subject } : {}),
    ...(f.subjectExpiresAt ? { subjectExpiresAt: f.subjectExpiresAt } : {}),
    ...(f.unanswered ? { unanswered: f.unanswered } : {}),
    ...(f.represent
      ? {
          represent: {
            presentations: f.represent.ordinal,
            ...(f.represent.snoozedUntil ? { snoozedUntil: f.represent.snoozedUntil } : {}),
            ...(f.represent.reengagedAt ? { reengagedAt: f.represent.reengagedAt } : {}),
            ...(f.represent.review ? { review: f.represent.review } : {}),
          },
        }
      : {}),
    ...(f.flags?.length ? { flags: f.flags } : {}),
    ...(f.outcome ? { outcome: f.outcome } : {}),
    openedAt: f.openedAt,
  }
}

export function registerFollowupTools(server: McpServer, opts: RegisterFollowupToolsOptions): void {
  const { ledger, callerSessionId } = opts
  const notAvailable = json({ error: "followup ledger not available" })

  const actor = (): FollowupActor => {
    if (!callerSessionId) return { kind: "operator" }
    const id = normalizeAgentId(opts.resolveAgentId?.(callerSessionId))
    if (!id) {
      throw new FollowupError("no_agent_identity", "this session carries no agent identity (operator-assigned label); a follow-up belongs to an agent, never to a session")
    }
    return { kind: "agent", id, sessionId: callerSessionId }
  }

  const guarded = async (fn: () => unknown): Promise<McpTextResult> => {
    try {
      return json(fn())
    } catch (err) {
      if (err instanceof FollowupError) return json({ error: err.code, message: err.message })
      return json({ error: err instanceof Error ? err.message : String(err) })
    }
  }

  server.tool(
    "followup_open",
    "Record something owed at a date, so it survives this session. kind \"commitment\": YOU owe an act (the daemon " +
      "wakes you by agent identity when it comes due; give `dueAt` or `dueIn`, default 1 day). kind \"wait\": you need " +
      "an answer from a human to a question (give `options` and `ifUnanswered`, a state of the world, not an act). " +
      "An unanswered wait is never an approval. Approvals you raise are recorded as waits automatically; do not open " +
      "one for them. Opening twice with the same `dedupeKey` returns the existing record.",
    {
      kind: z.enum(FOLLOWUP_KINDS),
      title: z.string().min(1).max(200).describe("One line, human-readable."),
      detail: z.string().max(2000).optional().describe("What exactly is owed. Plain text."),
      ...dateFields,
      afterFollowupClosed: z
        .string()
        .optional()
        .describe("Commitment only: id of a follow-up whose closing makes this one due. `dueAt`/`dueIn` then become the deadline (required)."),
      options: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            label: z.string().min(1).max(200),
            consequence: z.string().max(300).optional(),
          }),
        )
        .max(8)
        .optional()
        .describe("Wait only: the answers the human can choose from."),
      recommended: z.string().optional().describe("Wait only: the id of the option you recommend."),
      ifUnanswered: z.string().max(300).optional().describe('Wait only: what stays true while nobody answers, e.g. "the message stays in drafts".'),
      dedupeKey: z.string().max(200).optional(),
      links: z.array(z.object({ rel: z.string().max(64), ref: z.string().max(500) })).max(10).optional(),
      owner: z.string().optional().describe("Operator only: the agent that owns it. An agent always owns its own."),
      principal: z.string().optional().describe("Operator only: the human a wait is addressed to."),
    },
    async input =>
      !ledger
        ? notAvailable
        : guarded(() => {
            const who = actor()
            let due: DueInput | undefined
            if (input.kind === "commitment") {
              const when = pickDate(input.dueAt, input.dueIn, "due")
              if (input.afterFollowupClosed !== undefined) {
                if (!when) throw new FollowupError("invalid", "afterFollowupClosed needs a deadline: give dueAt or dueIn")
                due = { onFollowupClosed: input.afterFollowupClosed, noLaterThan: when }
              } else if (when) {
                due = when
              }
            } else if (input.dueAt !== undefined || input.dueIn !== undefined || input.afterFollowupClosed !== undefined) {
              throw new FollowupError("invalid", "a wait carries no due date: its clock is its subject's expiry")
            }
            const record = ledger.open(
              {
                kind: input.kind,
                title: input.title,
                ...(input.detail !== undefined ? { detail: input.detail } : {}),
                ...(input.dedupeKey !== undefined ? { dedupeKey: input.dedupeKey } : {}),
                ...(input.links !== undefined ? { links: input.links } : {}),
                ...(input.owner !== undefined ? { owner: input.owner } : {}),
                ...(input.principal !== undefined ? { principal: input.principal } : {}),
                ...(callerSessionId ? { origin: { sessionId: callerSessionId } } : {}),
                ...(due ? { due } : {}),
                ...(input.kind === "wait"
                  ? {
                      ask: {
                        options: input.options ?? [],
                        ...(input.recommended !== undefined ? { recommended: input.recommended } : {}),
                        ifUnanswered: input.ifUnanswered ?? "",
                      },
                    }
                  : {}),
              },
              who,
            )
            return view(record)
          }),
  )

  server.tool(
    "followup_list",
    "List your follow-ups (commitments you owe and waits you opened, including the ones the daemon recorded for " +
      "your approvals). Closed ones are left out unless `includeClosed`. An unanswered wait shows `unanswered` and " +
      "no `outcome`.",
    {
      kind: z.enum(FOLLOWUP_KINDS).optional(),
      state: z.enum(FOLLOWUP_STATES).optional(),
      includeClosed: z.boolean().optional(),
      owner: z.string().optional().describe("Operator only: list one agent's follow-ups instead of all."),
      principal: z
        .string()
        .optional()
        .describe("Operator only: that human's open waits, ordered by the daemon: expires soonest, then blocks the most, then oldest."),
    },
    async input =>
      !ledger
        ? notAvailable
        : guarded(() => {
            const who = actor()
            if (who.kind === "agent" && (input.owner !== undefined || input.principal !== undefined)) {
              throw new FollowupError("forbidden", "an agent lists its own follow-ups only")
            }
            if (input.principal !== undefined) {
              const rows = ledger.listWaitsForPrincipal(input.principal)
              return { waits: rows.map(r => ({ ...summary(r.followup), blocks: r.blocks })) }
            }
            const owner = who.kind === "agent" ? who.id : normalizeAgentId(input.owner)
            const rows = ledger.list({
              ...(owner ? { owner } : {}),
              ...(input.kind ? { kind: input.kind } : {}),
              ...(input.state ? { state: input.state } : {}),
              ...(input.includeClosed ? { includeClosed: true } : {}),
            })
            return { followups: rows.map(summary) }
          }),
  )

  server.tool(
    "followup_get",
    "Read one follow-up with its history. An unanswered wait has no `outcome`: absence of an answer is never agreement.",
    { id: z.string().min(1) },
    async input =>
      !ledger
        ? notAvailable
        : guarded(() => {
            const record = ledger.get(input.id, actor())
            if (!record) throw new FollowupError("followup_not_found", `no follow-up ${input.id}`)
            return view(record)
          }),
  )

  server.tool(
    "followup_close",
    "Close a commitment of yours: `kept` (needs at least one `evidence` entry, kind and ref: a commit, a file, a " +
      "message id), `released` (no longer needed, `reason` required) or `broken` (not done and not going to be, " +
      "`reason` required). Or `withdrawn` a question-wait you no longer need answered. You cannot close a wait as " +
      "answered, declined or dropped: only the human can. A wait that stands for an approval closes when the " +
      "approval resolves; cancel the approval instead. Once that approval has expired unanswered, close the wait " +
      "`withdrawn` with a reason.",
    {
      id: z.string().min(1),
      outcome: z.enum(["kept", "released", "broken", "withdrawn"]),
      reason: z.string().max(500).optional(),
      evidence: z
        .array(z.object({ kind: z.string().min(1).max(64), ref: z.string().min(1).max(500) }))
        .max(10)
        .optional()
        .describe("Required for `kept`. Stored unverified unless the daemon can check that kind."),
    },
    async input =>
      !ledger
        ? notAvailable
        : guarded(() =>
            view(
              ledger.close(
                input.id,
                {
                  outcome: input.outcome,
                  ...(input.reason !== undefined ? { reason: input.reason } : {}),
                  ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
                },
                actor(),
              ),
            ),
          ),
  )

  server.tool(
    "followup_redate",
    "Push a commitment's due date, with a reason. Bounded: at most 2 re-dates, counted over the commitment's " +
      "lineage, so closing and reopening the same commitment, or doing it from another session, does not reset the " +
      "count. Past the bound, close it `kept` or `broken`.",
    {
      id: z.string().min(1),
      reason: z.string().min(1).max(500),
      ...dateFields,
    },
    async input =>
      !ledger
        ? notAvailable
        : guarded(() => {
            const to = pickDate(input.dueAt, input.dueIn, "new date")
            if (!to) throw new FollowupError("invalid", "give the new date: dueAt or dueIn")
            return view(ledger.redate(input.id, { to, reason: input.reason }, actor()))
          }),
  )
  server.tool(
    "followup_test_channel",
    "Prove the follow-up mechanics WITHOUT a human, on a TEST card delivered to your own session (never to a phone, " +
      "never to Telegram). action \"open\": raise a test card (title, optional detail; `owner` only if your session " +
      "carries no agent identity); its card arrives as a message in this session. action \"answer\": give the card's " +
      "answer yourself with `option`: approve, deny, snooze:<id> (the \"later\" buttons) or drop; the card lists what " +
      "is offered. action \"status\": read the card, its wait, its snooze date and the act-on-yes commitment a yes " +
      "opened (due after `followups.testChannel.actOnYesMs`, 2 min by default). Only a test card can be answered " +
      "here, only by the session that opened it; a real approval is never reachable. Off unless the operator " +
      "enabled `followups.testChannel`.",
    {
      action: z.enum(["open", "answer", "status"]),
      title: z.string().min(1).max(160).optional().describe("open: one line."),
      detail: z.string().max(1000).optional().describe("open: what is being tested."),
      owner: z.string().max(100).optional().describe("open: agent identity the test is for, only when your session carries none."),
      approvalId: z.string().optional().describe("answer / status: the card's approval id."),
      option: z.string().max(64).optional().describe("answer: approve | deny | snooze:<id> | drop."),
    },
    async input => {
      const channel = typeof opts.testChannel === "function" ? opts.testChannel() : opts.testChannel
      if (!channel) return json({ error: "test_channel_disabled", message: "the follow-up test channel is not enabled on this daemon (followups.testChannel.enabled)" })
      const caller = callerSessionId ? { sessionId: callerSessionId } : {}
      try {
        if (input.action === "open") {
          if (!input.title) return json({ error: "invalid", message: "open needs a title" })
          return json(await channel.open(caller, { title: input.title, ...(input.detail ? { detail: input.detail } : {}), ...(input.owner ? { owner: input.owner } : {}) }))
        }
        if (!input.approvalId) return json({ error: "invalid", message: `${input.action} needs approvalId` })
        if (input.action === "status") return json(channel.status(caller, input.approvalId))
        if (!input.option) return json({ error: "invalid", message: "answer needs option" })
        return json(await channel.answer(caller, input.approvalId, input.option))
      } catch (err) {
        if (err instanceof TestChannelFailure) return json({ error: err.code, message: err.message })
        return json({ error: err instanceof Error ? err.message : String(err) })
      }
    },
  )

}
