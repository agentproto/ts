/**
 * MCP tools for the daemon's cron scheduler: create, list, read, update, run
 * and delete scheduled jobs (see `automation/cron-scheduler.ts`).
 *
 * Split out of `orchestration-tools.ts` with no behaviour change; registered
 * only when the orchestrator is wired with a `cronScheduler`.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { catchErrors, paginated } from "@agentproto/tool"
import { cronCreatorOf } from "../automation/cron-creator.js"
import {
  cronActionSchema,
  cronJobHealth,
  isSelfSchedulingTool,
  type CronJob,
  type CronJobHealth,
  type CronScheduler,
} from "../automation/cron-scheduler.js"
import { appJobRefusal, appJobRunsRefusal, jobsForCaller } from "../apps/session-refusals/cron.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { detachedAgentStartSchema } from "../spawn/agent-start-schema.js"

export function registerCronTools(
  server: McpServer,
  opts: {
    cronScheduler: CronScheduler
    /** Scoped orchestrator sub-gateway allowlist (see `registerOrchestrationTools`). */
    toolSubset?: ReadonlySet<string>
    /** The calling agent session id, from `?callerSessionId=` on the `/mcp` self-ref URL. */
    callerSessionId?: string
    /** The calling orchestrator's scope (WP6 supervisor composition). */
    callerScope?: { ownerSessionId?: string }
    /** Session id proven by the presented credential (see `CronJob.createdBy`). */
    credentialSessionId?: string
    registry: SessionsRegistry
  },
): void {
  const { cronScheduler, callerScope, credentialSessionId, registry } = opts
  const caller = callerScope?.ownerSessionId ?? opts.callerSessionId
  /** Throws when the caller is the session of an app and the job is not one of that app. */
  const assertJobReachable = (jobId: string): void => {
    const why = appJobRefusal(caller, () => cronScheduler.get(jobId), registry)
    if (why !== undefined) throw new Error(why)
  }

  // ── Cron scheduler tools (optional — only registered when cronScheduler is provided) ──
  // NOT in DEFAULT_ORCHESTRATOR_TOOLS: installing host-level recurring jobs is a
  // materially bigger privilege than session/policy tools. Opt-in only via explicit
  // orchestrator.tools allowlist.
  server.tool(
    "cron_create",
    "Schedule a recurring or one-shot cron job on the daemon. " +
      "Accepts a 5-field cron expression (minute hour day-of-month month day-of-week, local time) " +
      "and a command, agent-spawn, session-reprompt, or daemon-tool action. " +
      "A session-reprompt action may target a session id OR an agent label ('agent:<label>'), " +
      "which is resolved to the live session carrying that label when the job fires — so the job " +
      "survives the agent being relaunched under a new id. " +
      "Returns the created job id and nextRunAt. " +
      "WARNING: this installs a persistent host-level job that survives daemon restarts.",
    {
      schedule: z.string().min(1).describe(
        "5-field cron expression in local time. e.g. '0 9 * * 1-5' (weekdays at 9am). " +
        "Fields: minute(0-59) hour(0-23) day-of-month(1-31) month(1-12) day-of-week(0-7,0=Sun).",
      ),
      recurring: z.boolean().optional().describe(
        "When false, fires once then deactivates. Default true.",
      ),
      label: z.string().optional().describe("Human-readable label for the job."),
      timezone: z.string().optional().describe("IANA timezone for interpreting the schedule. Defaults to host local time."),
      action: cronActionSchema.describe(
        "What to do when the job fires. 'command' runs an allowlisted shell command; " +
        "'agent' spawns a brand-new agent session and takes every agent_start field " +
        "(access.profileRef, role, worktree, …; not `wait`); 'prompt-session' re-prompts an " +
        "existing, already-running session in place (for durable check-in jobs) — targeted by " +
        "`sessionId`, or by `agent` (the 'agent:<label>' spelling), which is resolved to the live " +
        "session carrying that label AT FIRE TIME so the job survives the agent being relaunched " +
        "under a new id; " +
        "'tool' calls a registered daemon MCP tool in-process (cron_* refused).",
      ),
      notify: z.enum(["always", "onFailure"]).optional().describe(
        "How loudly a successful `kind:\"command\"` run is heard by followers. " +
          "`always` (default) wakes them; `onFailure` lands the success in the inbox as fyi and only " +
          "a non-zero exit wakes them.",
      ),
      maxConsecutiveFailures: z.number().int().min(1).optional().describe(
        "Health threshold: pause the job after this many consecutive non-productive runs. Default 2.",
      ),
      runTimeoutMs: z.number().int().positive().optional().describe(
        "Bound (ms) on following a spawned session's first turn before recording `timeout`. Default 30 min.",
      ),
      catchUp: z.boolean().optional().describe(
        "Missed-fire catch-up for a recurring job whose slot passed while the daemon was down: " +
          "unset means on for `command` / `tool` actions, off for agent-spawning actions; " +
          "`true` / `false` force it.",
      ),
      expiresAt: z.iso.datetime().optional().describe(
        "ISO timestamp after which the job stops firing (deactivated on the next tick). " +
        "A job created from a session is `ownedBy` that session and defaults to 7 days; " +
        "an operator job never expires unless this is set.",
      ),
    },
    async input => {
      try {
        // A scoped server (toolSubset) must not reach tools outside its
        // own subset by scheduling them: the fire runs on the daemon's
        // unscoped internal server.
        if (input.action.kind === "tool" && opts.toolSubset && !opts.toolSubset.has(input.action.tool)) {
          throw new Error(
            `cron action kind "tool" cannot dispatch '${input.action.tool}': not in this server's tool subset`,
          )
        }
        const createdBy = cronCreatorOf({
          callerSessionId: opts.callerSessionId,
          callerScopeOwnerId: callerScope?.ownerSessionId,
          credentialSessionId,
          registry,
        })
        const job = await cronScheduler.create({
          label: input.label,
          schedule: input.schedule,
          timezone: input.timezone,
          recurring: input.recurring ?? true,
          action: input.action,
          ...(input.notify !== undefined ? { notify: input.notify } : {}),
          ...(input.maxConsecutiveFailures !== undefined
            ? { maxConsecutiveFailures: input.maxConsecutiveFailures }
            : {}),
          ...(input.runTimeoutMs !== undefined ? { runTimeoutMs: input.runTimeoutMs } : {}),
          ...(input.catchUp !== undefined ? { catchUp: input.catchUp } : {}),
          // The job belongs to the calling session (from `?callerSessionId=`),
          // so a dead owner's re-arms are retired with it — absent for a
          // human/root call, whose jobs live until deleted or expired.
          ...(opts.callerSessionId ? { ownedBy: opts.callerSessionId } : {}),
          ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
          createdBy,
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                jobId: job.id,
                schedule: job.schedule,
                recurring: job.recurring,
                nextRunAt: job.nextRunAt,
                active: job.active,
                ownedBy: job.ownedBy,
                expiresAt: job.expiresAt,
                createdBy: job.createdBy,
              }),
            },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  // Migrated onto the AIP contract layer (defineTool + implementTool +
  // toMcpTool) so pagination/compact/fields are applied by the
  // `paginated()` transformer instead of hand-rolled in the handler.
  const cronListSchema = z.object({})
  type CronListInput = z.infer<typeof cronListSchema>
  const projectCronJobCompact = (j: CronJob) => ({
    id: j.id,
    label: j.label,
    schedule: j.schedule,
    recurring: j.recurring,
    active: j.active,
    notify: j.notify ?? "always",
    finished: j.finished ?? false,
    nextRunAt: j.nextRunAt,
    lastRunAt: j.lastRunAt,
    // Ownership/expiry are the self-scheduling lifetime guards — visible
    // without `full: true` (a job that silently expired must not look live).
    ownedBy: j.ownedBy,
    expiresAt: j.expiresAt,
    createdBy: j.createdBy,
    // A failed last run must be visible without `full: true`.
    lastOk: j.lastResult?.ok,
    // Real-run health: last outcome, consecutive non-productive count, and
    // (when auto-paused) the reason — see `CronJobHealth`.
    health: cronJobHealth(j),
  })
  registerBuiltinTool<CronListInput, CronJob[]>(server, {
    id: "cron_list",
    description: "List all cron jobs (active and inactive) with their schedule, last result, and next fire time. " +
        "COMPACT BY DEFAULT: each entry is a slim projection (id/label/schedule/" +
        "recurring/active/finished/nextRunAt/lastRunAt/lastOk/health); pass `full: true` (or `compact: false`) " +
        "for the complete job record including action/createdAt/lastResult. `health` carries the last real " +
        "run outcome (produced/empty/errored/timeout), the consecutiveFailures count, and pausedReason.",
    inputSchema: cronListSchema,
    // `health` is a computed projection, not persisted on the job — attach it
    // here so `full: true` surfaces it too.
    handler: async () => jobsForCaller(caller, cronScheduler.list(), registry).map(j => ({ ...j, health: cronJobHealth(j) })),
    transformers: [
      catchErrors(),
      paginated({
        project: projectCronJobCompact,
        keyOf: j => j.id,
        maxLimit: 200,
        itemKey: "jobs",
      }),
    ],
  })

  const cronGetSchema = z.object({
    jobId: z.string().min(1).describe("Job id returned by cron_create or cron_list."),
  })
  type CronGetInput = z.infer<typeof cronGetSchema>
  type CronGetOutput = CronJob & {
    health: CronJobHealth
    running: boolean
    runningSessionId?: string
  }
  registerBuiltinTool<CronGetInput, CronGetOutput>(server, {
    id: "cron_get",
    description: "Read ONE cron job by id: its complete record (every field cron_list returns with `full: true`), " +
        "its `health` projection, and its live run state — `running` while a spawn or an observation is in " +
        "progress, with `runningSessionId` the session the in-flight run acts on: the one it spawned, " +
        "or the one it re-prompts, as soon as it is known. " +
        "An unknown id is an error.",
    inputSchema: cronGetSchema,
    handler: async ({ jobId }) => {
      assertJobReachable(jobId)
      const job = cronScheduler.get(jobId)
      if (!job) throw new Error(`cron job not found: ${jobId}`)
      return {
        ...job,
        health: cronJobHealth(job),
        ...cronScheduler.runState(jobId),
      }
    },
    transformers: [catchErrors()],
  })

  // The update action is a PATCH: only `kind` is required. The scheduler
  // merges it onto the stored action (when the kind matches), then normalizes
  // it and checks the result is a COMPLETE action of its kind (parseCronAction).
  const cronActionPatchSchema = z.union([
    z.object({
      kind: z.literal("command"),
      command: z.string().min(1).optional(),
      args: z.array(z.string()).optional(),
      cwd: z.string().optional(),
      timeoutMs: z.number().int().positive().optional(),
    }),
    detachedAgentStartSchema.partial().extend({ kind: z.literal("agent") }),
    z.object({
      kind: z.literal("prompt-session"),
      sessionId: z.string().min(1).optional(),
      agent: z.string().min(1).optional(),
      prompt: z.string().min(1).optional(),
    }),
    z.object({
      kind: z.literal("tool"),
      tool: z.string().min(1)
        .refine(t => !isSelfSchedulingTool(t), {
          message:
            "cron jobs may not dispatch cron_* (self-scheduling) or create_*/delete_* authoring tools (unattended tool/agent minting)",
        })
        .optional(),
      inputs: z.record(z.string(), z.unknown()).optional(),
    }),
  ])

  server.tool(
    "cron_update",
    "Edit a cron job's schedule, label, timezone, recurrence, action, or active state. Set active false to pause and true to resume. " +
      "A partial `action` patch is merged onto the stored action when its `kind` is unchanged; a different kind replaces the action whole.",
    {
      jobId: z.string().min(1),
      schedule: z.string().min(1).optional(),
      label: z.string().nullable().optional(),
      timezone: z.string().nullable().optional(),
      recurring: z.boolean().optional(),
      active: z.boolean().optional(),
      action: cronActionPatchSchema.optional(),
      notify: z.enum(["always", "onFailure"]).nullable().optional().describe(
        "How loudly a successful command run is heard: `always`, `onFailure`, or `null` to clear it.",
      ),
      maxConsecutiveFailures: z.number().int().min(1).optional().describe(
        "Health threshold: pause after this many consecutive non-productive runs. Default 2.",
      ),
      runTimeoutMs: z.number().int().positive().optional().describe(
        "Bound (ms) on following a spawned session's first turn before recording `timeout`.",
      ),
      catchUp: z.boolean().optional().describe(
        "Force missed-fire catch-up on (`true`) or off (`false`) for a recurring job.",
      ),
      expiresAt: z.iso.datetime().nullable().optional().describe(
        "Set/replace the job's expiry (deactivated on the next tick); `null` clears it (never expires).",
      ),
    },
    async input => {
      try {
        if (input.action?.kind === "tool" && input.action.tool && opts.toolSubset && !opts.toolSubset.has(input.action.tool)) {
          throw new Error(`cron action kind "tool" cannot dispatch '${input.action.tool}': not in this server's tool subset`)
        }
        const { jobId, ...patch } = input
        assertJobReachable(jobId)
        const job = await cronScheduler.update(jobId, patch)
        return { content: [{ type: "text", text: JSON.stringify(job) }] }
      } catch (err) {
        return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true }
      }
    },
  )

  server.tool(
    "cron_runs",
    "Read cron fire history, newest first. Use nextCursor for the next page.",
    {
      jobId: z.string().min(1).optional(),
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).optional(),
    },
    async input => {
      try {
        const why = appJobRunsRefusal(caller, input.jobId === undefined ? undefined : cronScheduler.get(input.jobId), registry)
        if (why !== undefined) throw new Error(why)
        return { content: [{ type: "text", text: JSON.stringify(cronScheduler.runs(input)) }] }
      } catch (err) {
        return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true }
      }
    },
  )

  server.tool(
    "cron_delete",
    "Permanently remove a cron job. Throws if the job is not found.",
    {
      jobId: z.string().min(1).describe("Job id returned by cron_create or cron_list."),
    },
    async input => {
      try {
        assertJobReachable(input.jobId)
        cronScheduler.delete(input.jobId)
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, jobId: input.jobId }) }] }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "cron_run",
    "Manually fire a cron job immediately, bypassing its schedule. " +
      "Useful for testing and debugging. `wait` defaults to true and returns the job's lastResult; " +
      "`wait: false` returns as soon as the action is dispatched (`fired`, `sessionId`) and lets the " +
      "observation and the ledger write finish in the background. `fired` is false when a run is " +
      "already in progress: no second run is started.",
    {
      jobId: z.string().min(1).describe("Job id returned by cron_create or cron_list."),
      wait: z.boolean().optional().describe(
        "Wait for the run's outcome. Default true (carries `result`); false returns right after dispatch.",
      ),
    },
    async input => {
      try {
        assertJobReachable(input.jobId)
        const outcome = await cronScheduler.run(
          input.jobId,
          input.wait === undefined ? undefined : { wait: input.wait },
        )
        return {
          content: [{ type: "text", text: JSON.stringify({ jobId: input.jobId, ...outcome }) }],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
            },
          ],
          isError: true,
        }
      }
    },
  )
}
