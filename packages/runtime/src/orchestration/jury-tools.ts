/**
 * MCP tools for the jury primitive (`@agentproto/jury`):
 *
 *   jury_run     start a jury (or resume an interrupted one) → `juryId`;
 *                `wait: true` waits for the report
 *   jury_status  read a run: live progress, then the full report
 *   jury_cancel  stop a running jury (its juror sessions are killed)
 *
 * The request names a jury defined in `~/.agentproto/juries.json` (`jury`) or
 * lists jurors inline (`jurors`). The tools never carry a key.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { JuryRequestError, type JuryRequest } from "@agentproto/jury"
import { JuryConfigError } from "../config/jury-config.js"
import type { JuryRun, JuryRunner } from "./jury-runner.js"

const jsonContent = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] })
const errorContent = (message: string) => ({
  content: [{ type: "text" as const, text: JSON.stringify({ error: message }) }],
  isError: true as const,
})
const errMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err))

/** The reply shape for a run: progress up front, the report once settled. */
export function juryRunView(run: JuryRun, opts: { full?: boolean } = {}): Record<string, unknown> {
  return {
    juryId: run.juryId,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    ...(run.batchId ? { batchId: run.batchId } : {}),
    ...(run.resumed ? { resumed: true } : {}),
    roundsCompleted: run.roundsCompleted,
    sessionIds: run.sessionIds,
    journalPath: run.journalPath,
    ...(run.maxCostUsd !== undefined ? { maxCostUsd: run.maxCostUsd } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.report ? { juryStatus: run.report.status } : {}),
    ...(run.report && opts.full !== false ? { report: run.report } : {}),
  }
}

export interface RegisterJuryToolsOptions {
  runner: JuryRunner
  /** The calling session — juror sessions nest under it. */
  callerSessionId?: string
}

export function registerJuryTools(server: McpServer, opts: RegisterJuryToolsOptions): void {
  const { runner, callerSessionId } = opts

  server.tool(
    "jury_run",
    "Run a jury: independent jurors score a subject against criteria, blind first, then see each " +
      "other's anonymised scores and debate for a bounded number of rounds. Returns a `juryId` at " +
      "once (poll `jury_status`); `wait: true` waits for the report, and a long wait returns a job id " +
      "instead (the report then arrives as a prompt; `tool_job_cancel` ends the job, not the run: use `jury_cancel`). `request` is a JuryRequest " +
      "(see @agentproto/jury CONTRACT.md): `subject`, `criteria`, and either `jury` (a name from " +
      "~/.agentproto/juries.json) or inline `jurors`. `resume: <juryId>` continues an interrupted, " +
      "cancelled or failed run from its last complete round, in fresh juror sessions.",
    {
      request: z.record(z.string(), z.unknown()).optional().describe(
        "The jury request ({ subject, criteria, jury | jurors, protocol?, facts?, exclude?, batchId? }; validated by the core after the jury name is resolved). Omit only with `resume`. A Claude juror routed through OpenRouter is refused; a `private` subject goes only to jurors whose `exposure` is in `protocol.allowExposure`.",
      ),
      resume: z.string().optional().describe("A `juryId` to continue from its journal."),
      maxCostUsd: z
        .number()
        .positive()
        .optional()
        .describe("Per-jury spending ceiling (USD). With `resume` it replaces the ceiling the run was first granted: how a run stopped by `cost-cap` is continued."),
      batchMaxCostUsd: z
        .number()
        .positive()
        .optional()
        .describe("Spending ceiling (USD, metered billing) for the whole `request.batchId`; lowers each jury's own cap."),
      wait: z.boolean().optional().describe("Block until the jury settles (default false: return the `juryId`)."),
    },
    async (input) => {
      try {
        const run = await runner.start({
          ...(input.request ? { request: input.request as unknown as JuryRequest } : {}),
          ...(input.resume ? { resume: input.resume } : {}),
          ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
          ...(input.batchMaxCostUsd !== undefined ? { batchMaxCostUsd: input.batchMaxCostUsd } : {}),
          ...(callerSessionId ? { parentSessionId: callerSessionId } : {}),
        })
        if (!input.wait) return jsonContent({ juryId: run.juryId, status: run.status, journalPath: run.journalPath })
        const finished = (await runner.wait(run.juryId)) ?? run
        const view = juryRunView(finished)
        return finished.status === "failed" ? { ...jsonContent(view), isError: true as const } : jsonContent(view)
      } catch (err) {
        const kind = err instanceof JuryRequestError || err instanceof JuryConfigError ? "" : "jury_run failed: "
        return errorContent(`${kind}${errMessage(err)}`)
      }
    },
  )

  server.tool(
    "jury_status",
    "Read a jury run started with `jury_run`: `status` (`running`, `done`, `failed`, `cancelled`, " +
      "`interrupted`), rounds completed, juror session ids, and once settled the full JuryReport. " +
      "Without `juryId`, lists recent runs (compact). A run a daemon restart cut short reads " +
      "`interrupted`; resume it with `jury_run { resume }`.",
    {
      juryId: z.string().optional().describe("Run id returned by `jury_run`."),
      limit: z.number().int().positive().max(200).optional().describe("Rows when listing (default 20)."),
    },
    async ({ juryId, limit }) => {
      if (!juryId) {
        const runs = (await runner.list()).slice(0, limit ?? 20)
        return jsonContent({ runs: runs.map((r) => juryRunView(r, { full: false })) })
      }
      const run = await runner.get(juryId)
      if (!run) return errorContent(`jury '${juryId}' not found`)
      return jsonContent(juryRunView(run))
    },
  )

  server.tool(
    "jury_cancel",
    "Cancel a running jury. Its juror sessions are killed; the journal is kept, so the run can be " +
      "resumed later with `jury_run { resume }`. The run ends `cancelled`.",
    { juryId: z.string().describe("Run id to cancel.") },
    async ({ juryId }) => {
      const before = await runner.get(juryId)
      if (!before) return errorContent(`jury '${juryId}' not found`)
      const wasRunning = before.status === "running"
      const run = await runner.cancel(juryId)
      return jsonContent({ juryId, cancelled: wasRunning && run?.status === "cancelled", status: run?.status ?? "not_found" })
    },
  )
}
