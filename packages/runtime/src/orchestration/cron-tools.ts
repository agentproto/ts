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
import { describeCronTarget } from "../cron/named-target.js"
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
import { currentDetachContext } from "../tool-jobs/detach-context.js"

// `cron_create` returns `jobId` but a `cron_list` / `cron_get` row carries `id`:
// the tools that take a job accept either, as the session tools do with `sessionId` / `id`.
const jobIdShape = {
  jobId: z.string().min(1).optional().describe("Job id returned by cron_create or cron_list. Alias: `id`."),
  id: z.string().min(1).optional().describe("Alias for `jobId`: the `id` field of a cron_list row."),
}

/** Coalesce the `jobId` / `id` pair; throws when they name different jobs. */
function jobIdArg(tool: string, input: { jobId?: string; id?: string }): string | undefined {
  if (input.jobId !== undefined && input.id !== undefined && input.jobId !== input.id) {
    throw new Error(`${tool}: \`jobId\` and \`id\` name different jobs; pass only one of them.`)
  }
  return input.jobId ?? input.id
}

/** The same, for a tool that needs a job. */
function requiredJobId(tool: string, input: { jobId?: string; id?: string }): string {
  const jobId = jobIdArg(tool, input)
  if (jobId === undefined) throw new Error(`${tool}: missing job id, pass \`jobId\` (or its alias \`id\`).`)
  return jobId
}

/** Longest a `cron_run` call blocks: under the 60 s at which MCP clients usually give up. */
const retrySchema = z.object({
  attempts: z.number().int().min(1).max(5),
  delayMs: z.number().int().min(0).max(3_600_000),
})
const RETRY_DESCRIBE =
  "Re-run a failed `tool` or `command` action in the same run: up to `attempts` more times (1-5), waiting `delayMs` before each. Recorded once, with the last attempt's outcome, so a transient failure that a retry clears does not count toward `maxConsecutiveFailures`. Ignored for `agent` and `prompt-session` actions."

const NOTIFY_TO_DESCRIBE =
  "Who is told when a run fails (`notify: \"onFailure\"`, `tool` and `command` jobs) or the job auto-pauses, before its owner or creator: a session id, or `label:<label>` resolved at send time to the live session carrying that label."

const CRON_RUN_WAIT_MS = 45_000

const RUN_IN_PROGRESS_HINT =
  "The run is still in progress in the daemon: do not call cron_run again for it. " +
  "Read cron_get until `running` is false, then cron_runs with this jobId for the outcome."

/** `run`, or undefined when it outlives the bound. The run itself is never stopped. */
async function settledInTime<T>(run: Promise<T>): Promise<T | undefined> {
  // Under the detach wrapper a long call becomes a tool job that reports the real outcome.
  if (currentDetachContext() !== undefined) return await run
  let timer: NodeJS.Timeout | undefined
  const bound = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), CRON_RUN_WAIT_MS)
  })
  try {
    return await Promise.race([run, bound])
  } finally {
    clearTimeout(timer)
  }
}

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
      "survives the agent being relaunched under a new id. PREFER the label over a session id for any " +
      "reminder or check-in meant for an agent, yourself included; a named agent's id is recorded as " +
      "its label, and `target` in the answer says what was kept. " +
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
        "How loudly a successful `kind:\"command\"` run is heard by followers. On a `kind:\"tool\"` or `kind:\"command\"` job, `onFailure` tells the owner or creator session when a run fails, after its last retry; with nobody to tell, the failure goes to the global notify URL. " +
          "`always` (default) wakes them; `onFailure` lands the success in the inbox as fyi and only " +
          "a non-zero exit wakes them.",
      ),
      maxConsecutiveFailures: z.number().int().min(1).optional().describe(
        "Health threshold: pause the job after this many consecutive non-productive runs. Default 2.",
      ),
      notifyTo: z.string().min(1).optional().describe(NOTIFY_TO_DESCRIBE),
      retry: retrySchema.optional().describe(RETRY_DESCRIBE),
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
          ...(input.notifyTo !== undefined ? { notifyTo: input.notifyTo } : {}),
          ...(input.retry !== undefined ? { retry: input.retry } : {}),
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
                ...(job.action.kind === "prompt-session" ? { target: describeCronTarget(job.action) } : {}),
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

  const cronGetSchema = z.object(jobIdShape)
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
    handler: async input => {
      const jobId = requiredJobId("cron_get", input)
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
      ...jobIdShape,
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
      notifyTo: z.string().min(1).nullable().optional().describe(NOTIFY_TO_DESCRIBE + " `null` clears it."),
      retry: retrySchema.nullable().optional().describe(RETRY_DESCRIBE + " `null` clears it."),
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
        const { jobId: _jobId, id: _id, ...patch } = input
        const jobId = requiredJobId("cron_update", input)
        assertJobReachable(jobId)
        const editor = cronCreatorOf({
          callerSessionId: opts.callerSessionId,
          callerScopeOwnerId: callerScope?.ownerSessionId,
          credentialSessionId,
          registry,
        })
        const job = await cronScheduler.update(jobId, patch, editor)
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
      ...jobIdShape,
      limit: z.number().int().min(1).max(200).optional(),
      cursor: z.string().min(1).optional(),
    },
    async input => {
      try {
        const { id: _id, ...query } = input
        const jobId = jobIdArg("cron_runs", input)
        const why = appJobRunsRefusal(caller, jobId === undefined ? undefined : cronScheduler.get(jobId), registry)
        if (why !== undefined) throw new Error(why)
        return { content: [{ type: "text", text: JSON.stringify(cronScheduler.runs({ ...query, jobId })) }] }
      } catch (err) {
        return { content: [{ type: "text", text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }], isError: true }
      }
    },
  )

  server.tool(
    "cron_delete",
    "Permanently remove a cron job. Throws if the job is not found.",
    jobIdShape,
    async input => {
      try {
        const jobId = requiredJobId("cron_delete", input)
        assertJobReachable(jobId)
        cronScheduler.delete(jobId)
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, jobId }) }] }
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
      "already in progress: no second run is started. A run that outlasts the call (45 s) goes on: the " +
      "answer then carries `running: true` and no outcome. Do not fire it again; read it with `cron_runs`.",
    {
      ...jobIdShape,
      wait: z.boolean().optional().describe(
        "Wait for the run's outcome, 45 s at most. Default true (carries `result`); false returns right after dispatch.",
      ),
    },
    async input => {
      try {
        const jobId = requiredJobId("cron_run", input)
        assertJobReachable(jobId)
        const outcome = await settledInTime(
          cronScheduler.run(jobId, input.wait === undefined ? undefined : { wait: input.wait }),
        )
        const { running, runningSessionId } = cronScheduler.runState(jobId)
        const body = {
          jobId,
          // Only a run this call started can outlive the bound: a refused one answers at once.
          ...(outcome ?? { fired: true, ...(runningSessionId ? { sessionId: runningSessionId } : {}) }),
          ...(outcome === undefined || running ? { running: true, hint: RUN_IN_PROGRESS_HINT } : {}),
        }
        return { content: [{ type: "text", text: JSON.stringify(body) }] }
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
