/**
 * MCP tools for the conversation primitive (`@agentproto/conversation`).
 *
 * Step by step (the caller decides after every reply):
 *   conversation_open   open a conversation → `conversationId`
 *   conversation_turn   propose / accept / replace / revise / withdraw / say / hold / release
 *   conversation_close  end it and read the report
 * In one go:
 *   conversation_run     run to a stop reason (`wait: true` waits for the report)
 *   conversation_status  read a run: live progress, then the full report
 *   conversation_cancel  stop it (resumable)
 *
 * An error is `{ "error": "<message>", "code": "<code>" }` (CONTRACT.md,
 * section 10). The tools never carry a key.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { ConversationError, type ConversationRequest } from "@agentproto/conversation"
import { appOfCaller } from "../apps/session-refusals/refusal.js"
import type { ConversationRun, ConversationRunner, NamedFloorRule } from "./conversation-runner.js"

const jsonContent = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] })
const errorContent = (message: string, code?: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ error: message, ...(code ? { code } : {}) }) }],
  isError: true as const,
})
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))
const failure = (err: unknown) =>
  err instanceof ConversationError ? errorContent(err.message, err.code) : errorContent(`conversation failed: ${errMessage(err)}`)

/** The reply shape for a run: progress up front, the report once settled. */
export function conversationRunView(run: ConversationRun, opts: { full?: boolean } = {}): Record<string, unknown> {
  return {
    conversationId: run.conversationId,
    mode: run.mode,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.batchId ? { batchId: run.batchId } : {}),
    ...(run.resumed ? { resumed: true } : {}),
    turnsCompleted: run.turnsCompleted,
    spentUsd: run.spentUsd,
    ...(run.maxSpendUsd !== undefined ? { maxSpendUsd: run.maxSpendUsd } : {}),
    sessionIds: run.sessionIds,
    journalPath: run.journalPath,
    ...(run.error ? { error: run.error } : {}),
    ...(run.closeReason ? { closeReason: run.closeReason } : {}),
    ...(run.report ? { stopReason: run.report.stopReason } : {}),
    ...(run.report && opts.full !== false ? { report: run.report } : {}),
  }
}

const floorSchema = z.union([z.literal("least-spoken"), z.literal("round-robin"), z.object({ moderator: z.string() })])

export interface RegisterConversationToolsOptions {
  runner: ConversationRunner
  /** The calling session: seat sessions nest under it. */
  callerSessionId?: string
}

export function registerConversationTools(server: McpServer, opts: RegisterConversationToolsOptions): void {
  const { runner, callerSessionId } = opts
  const parent = callerSessionId ? { parentSessionId: callerSessionId } : {}
  // The seats of a conversation have the rights of the app that started it: the session of an app only reaches its app's.
  // One of no app, and one that does not exist, get the same answer.
  const appRefusal = async (conversationId: string | undefined) => {
    const app = appOfCaller(callerSessionId)?.appId
    if (app === undefined || conversationId === undefined || (await runner.get(conversationId))?.appId === app) return undefined
    return errorContent(`a session of app '${app}' only reaches the conversations of that app`, "app-session")
  }

  server.tool(
    "conversation_open",
    "Open a step-by-step conversation between agents (speaking turns on one shared thread). Nothing is " +
      "said yet: drive it with `conversation_turn` and end it with `conversation_close`. `request` is a " +
      "ConversationRequest (see @agentproto/conversation CONTRACT.md): `participants` (each with `instructions`, " +
      "`context`, a model behind `harness`/`model`/`profile` or a `spawnPreset`, and an `exposure`), `stop`, " +
      "`subject`; `order` defaults to `floor` here (you name each speaker). A Claude seat routed through " +
      "OpenRouter is refused; a `private` subject goes only to participants whose `exposure` is in `allowExposure`. " +
      "`resume: <conversationId>` reopens an interrupted or closed one from its journal, in fresh sessions.",
    {
      request: z.record(z.string(), z.unknown()).optional().describe("The ConversationRequest. Omit only with `resume` (then it may carry only a higher `stop`)."),
      resume: z.string().optional().describe("A `conversationId` to reopen from its journal."),
      maxSpendUsd: z.number().positive().optional().describe("Spending ceiling (USD, metered billing); with `resume` it replaces the first one."),
      maxRevisions: z.number().int().min(0).max(20).optional().describe("Most `revise` calls per turn (default 3; 0 turns revision off)."),
    },
    async (input) => {
      const refused = await appRefusal(input.resume)
      if (refused) return refused
      try {
        const run = await runner.open({
          ...(input.maxRevisions !== undefined ? { maxRevisionsPerTurn: input.maxRevisions } : {}),
          ...(input.request ? { request: input.request as unknown as ConversationRequest } : {}),
          ...(input.resume ? { resume: input.resume } : {}),
          ...(input.maxSpendUsd !== undefined ? { maxSpendUsd: input.maxSpendUsd } : {}),
          ...parent,
        })
        const request = run.request as ConversationRequest
        const held = new Set(runner.state(run.conversationId)?.held ?? [])
        const left = new Set(runner.state(run.conversationId)?.active ?? [])
        return jsonContent({
          conversationId: run.conversationId,
          status: "open",
          participants: (request.participants ?? []).map((p) => ({ id: p.id, exposure: p.exposure ?? "third-party", held: held.has(p.id) })),
          recipients: (request.participants ?? []).filter((p) => left.has(p.id)).map((p) => ({ id: p.id, exposure: p.exposure ?? "third-party" })),
          dropped: (request.participants ?? []).filter((p) => !left.has(p.id)).map((p) => p.id),
          journal: run.journalPath,
          spentUsd: run.spentUsd,
          turnsCompleted: run.turnsCompleted,
          ...(run.resumed ? { resumed: true } : {}),
        })
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.tool(
    "conversation_turn",
    "Drive an open conversation. `action` (default `propose`): `propose` makes the next speaker answer and " +
      "returns its reply WITHOUT entering it into the thread (name the `speaker` under `floor` order); " +
      "`accept` / `replace` (with `content`) / `withdraw` settle that proposal by `proposalId` (a replaced or " +
      "withdrawn original is kept in the journal as `retracted` and never shown to the others); `revise` (with " +
      "`proposalId` and `instruction`) asks the same participant, in the same session, to rewrite its proposal following " +
      "the instruction: you get a new `proposalId` to settle, the original is journalled `retracted` (`revised`); if the " +
      "rewrite fails (`revision-failed`) the original stays pending, and the number of revisions per turn is capped " +
      "(`revision-limit`, set by `maxRevisions` on `conversation_open`, default 3); `hold` takes over a " +
      "participant, `say` (with `speaker` and `content`) speaks for a held one, `release` gives it back. One " +
      "proposal at a time. Every answer carries `status`, `stopReason` when the conversation stopped, `spentUsd` " +
      "and the last replies.",
    {
      conversationId: z.string(),
      action: z.enum(["propose", "accept", "replace", "revise", "withdraw", "say", "hold", "release"]).optional(),
      speaker: z.string().optional(),
      proposalId: z.string().optional(),
      content: z.string().optional(),
      instruction: z.string().optional().describe("With `revise`: what the participant should change."),
    },
    async (input) => {
      const refused = await appRefusal(input.conversationId)
      if (refused) return refused
      try {
        return jsonContent(await runner.turn(input))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.tool(
    "conversation_close",
    "Close an open conversation (stop reason `caller-closed` unless a rule already ended it): the seat " +
      "sessions are killed and the full report (thread, cost per participant, dropped participants, stop reason) is returned.",
    { conversationId: z.string(), reason: z.string().optional().describe("Free text, kept in the run record (`closeReason`).") },
    async ({ conversationId, reason }) => {
      const refused = await appRefusal(conversationId)
      if (refused) return refused
      try {
        return jsonContent(conversationRunView(await runner.close(conversationId, reason)))
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.tool(
    "conversation_run",
    "Run a conversation to a stop reason (end marker, turn ceiling, spend ceiling, timeouts) without driving it. " +
      "Returns a `conversationId` at once (poll `conversation_status`); `wait: true` waits for the report, and a long wait " +
      "returns a job id instead (the report then arrives as a prompt; `tool_job_cancel` ends the job, not the run: use `conversation_cancel`). " +
      "`request` is a ConversationRequest (see @agentproto/conversation CONTRACT.md); `order` defaults to `alternate`; " +
      "for `order: \"floor\"` pass `floor`: `least-spoken` (default), `round-robin` or `{ moderator: <id> }`. " +
      "`resume: <conversationId>` continues an interrupted, cancelled, failed or stopped one from its journal, in fresh sessions.",
    {
      request: z.record(z.string(), z.unknown()).optional().describe("The ConversationRequest. Omit only with `resume` (then it may carry only a higher `stop`)."),
      resume: z.string().optional(),
      floor: floorSchema.optional(),
      maxSpendUsd: z.number().positive().optional().describe("Spending ceiling (USD, metered billing); with `resume` it replaces the first one."),
      batchMaxSpendUsd: z.number().positive().optional().describe("Spending ceiling (USD) for the whole `request.batchId`; lowers each conversation's own cap."),
      wait: z.boolean().optional().describe("Block until the conversation settles (default false)."),
    },
    async (input) => {
      const refused = await appRefusal(input.resume)
      if (refused) return refused
      try {
        const run = await runner.start({
          ...(input.request ? { request: input.request as unknown as ConversationRequest } : {}),
          ...(input.resume ? { resume: input.resume } : {}),
          ...(input.floor ? { floor: input.floor as NamedFloorRule } : {}),
          ...(input.maxSpendUsd !== undefined ? { maxSpendUsd: input.maxSpendUsd } : {}),
          ...(input.batchMaxSpendUsd !== undefined ? { batchMaxSpendUsd: input.batchMaxSpendUsd } : {}),
          ...parent,
        })
        if (!input.wait) return jsonContent({ conversationId: run.conversationId, status: run.status, journalPath: run.journalPath })
        const finished = (await runner.wait(run.conversationId)) ?? run
        const view = conversationRunView(finished)
        return finished.status === "failed" ? { ...jsonContent(view), isError: true as const } : jsonContent(view)
      } catch (err) {
        return failure(err)
      }
    },
  )

  server.tool(
    "conversation_status",
    "Read a conversation started with `conversation_run` or `conversation_open`: `status` (`running`, `open`, `done`, " +
      "`failed`, `cancelled`, `interrupted`), replies so far, spend, seat session ids, and once settled the full " +
      "report. Without `conversationId`, lists recent runs (compact). A run a daemon restart cut short reads " +
      "`interrupted`; resume it with `conversation_run { resume }` or `conversation_open { resume }`.",
    {
      conversationId: z.string().optional(),
      full: z.boolean().optional().describe("Include the full report when settled (default true)."),
      limit: z.number().int().positive().max(200).optional().describe("Rows when listing (default 20)."),
    },
    async ({ conversationId, full, limit }) => {
      const refused = await appRefusal(conversationId)
      if (refused) return refused
      if (!conversationId) {
        const app = appOfCaller(callerSessionId)?.appId
        const runs = (await runner.list()).filter((r) => app === undefined || r.appId === app).slice(0, limit ?? 20)
        return jsonContent({ runs: runs.map((r) => conversationRunView(r, { full: false })) })
      }
      const run = await runner.get(conversationId)
      if (!run) return errorContent(`conversation '${conversationId}' not found`, "unknown-conversation")
      return jsonContent(conversationRunView(run, { full: full !== false }))
    },
  )

  server.tool(
    "conversation_cancel",
    "Cancel a running or open conversation. Its seat sessions are killed; the journal is kept, so it can be " +
      "resumed later. The run ends `cancelled` (or `interrupted`).",
    { conversationId: z.string() },
    async ({ conversationId }) => {
      const refused = await appRefusal(conversationId)
      if (refused) return refused
      const before = await runner.get(conversationId)
      if (!before) return errorContent(`conversation '${conversationId}' not found`, "unknown-conversation")
      const wasLive = before.status === "running" || before.status === "open"
      const run = await runner.cancel(conversationId)
      return jsonContent({ conversationId, cancelled: wasLive && run?.status === "cancelled", status: run?.status ?? "not_found" })
    },
  )
}
