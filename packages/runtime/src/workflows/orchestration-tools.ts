/**
 * MCP tools for workflow runs (`workflow_start`, `workflow_run_file`,
 * `workflow_status`, `workflow_list`, `run_events`, `workflow_artifact_get`,
 * `workflow_publish`, `workflow_cancel`, `workflow_retry`,
 * `run_request_input`) and the compact run projections they return.
 *
 * Extracted from `orchestration/orchestration-tools.ts` so that file stays
 * under its freeze ceiling; behaviour is unchanged.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { isCompilableJsonSchema } from "@agentproto/workflow-runtime"
import type { RoutineStepState } from "@agentproto/run"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { pageParamsShape } from "../tools/tool-envelope.js"
import { ADAPTER_FIELD_DEPRECATION } from "../harness-alias.js"
import { registerWorkflowEscalationResolveTool, type AnswerToolsContext } from "../approvals/answer-tools.js"
import { legacyListEnvelope } from "../orchestration/legacy-list-envelope.js"
import type { WorkflowRun, WorkflowRunner } from "../orchestration/workflow-runner.js"
import { MAX_READ_ARTIFACT_BYTES } from "../orchestration/workflow-runner.js"
import { appOfCaller } from "../apps/session-refusals/refusal.js"
import { hideIsolatedRuns } from "../apps/isolated/reach.js"

/** COMPACT `workflow_list` row — the run summary; per-stage detail stays behind `full: true`. */
export const compactWorkflowRun = (r: WorkflowRun) => ({
  runId: r.runId,
  workflowId: r.workflowId,
  status: r.status,
  startedAt: r.startedAt,
  ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
  ...(r.error !== undefined ? { error: r.error } : {}),
  ...(r.awaitingApproval !== undefined ? { awaitingApproval: r.awaitingApproval } : {}),
  ...(r.awaitingSuspend !== undefined ? { awaitingSuspend: r.awaitingSuspend } : {}),
  ...(r.retryOf !== undefined ? { retryOf: r.retryOf } : {}),
})

/** F30: a compact error is capped here — a tool step's full stderr (KBs)
 *  stays available through `full: true` / `run_events`. */
export const COMPACT_ERROR_MAX_CHARS = 300

function truncateCompactError(error: string): string {
  if (error.length <= COMPACT_ERROR_MAX_CHARS) return error
  const dropped = error.length - COMPACT_ERROR_MAX_CHARS
  return `${error.slice(0, COMPACT_ERROR_MAX_CHARS)}… [${dropped} more chars — pass full: true]`
}

/** Compact `run.output`: a top-level value whose JSON exceeds this is cut (a
 *  string) or replaced by a size marker (anything else) — the maintain
 *  workflow's `branchGcApply` alone is ~150k chars. `full: true` has it all. */
export const COMPACT_OUTPUT_VALUE_MAX_CHARS = 8_000

function compactRunOutput(output: unknown): unknown {
  if (output === null || typeof output !== "object" || Array.isArray(output)) {
    return compactOutputValue(output)
  }
  return Object.fromEntries(Object.entries(output).map(([k, v]) => [k, compactOutputValue(v)]))
}

function compactOutputValue(v: unknown): unknown {
  if (typeof v === "string") {
    if (v.length <= COMPACT_OUTPUT_VALUE_MAX_CHARS) return v
    return `${v.slice(0, COMPACT_OUTPUT_VALUE_MAX_CHARS)}… [${v.length - COMPACT_OUTPUT_VALUE_MAX_CHARS} more chars — pass full: true]`
  }
  const json = v === undefined ? undefined : JSON.stringify(v)
  if (json === undefined || json.length <= COMPACT_OUTPUT_VALUE_MAX_CHARS) return v
  return `[${Array.isArray(v) ? "array" : typeof v}, ${json.length} chars — pass full: true]`
}

/** A compact step row: no `output`, no gate `report` body. A row standing for
 *  a run of consecutive skipped steps that share one `skipReason` carries
 *  `collapsedSteps` (how many) and a `first … last` label. */
export type CompactWorkflowStep = Omit<RoutineStepState, "output" | "gateReport"> & {
  gateReport?: { ok: boolean; exitCode: number; attempt: number; report: undefined }
  collapsedSteps?: number
}

export type CompactWorkflowRunStatus = Omit<WorkflowRun, "artifacts" | "startStages" | "stages"> & {
  artifacts?: { key: string; path: string; size: number }[]
  stages: Array<Omit<WorkflowRun["stages"][number], "steps"> & { steps: CompactWorkflowStep[] }>
}

/** Compact a stage's step rows. A spawn circuit breaker skips every step of
 *  every unstarted fan-out item with the SAME long reason (dogfood: 30 rows ×
 *  ~750 chars) — consecutive skipped rows sharing a reason fold into one row,
 *  and a reason already shown in full is not repeated further down. */
function compactSteps(steps: readonly RoutineStepState[]): CompactWorkflowStep[] {
  const out: CompactWorkflowStep[] = []
  /** skipReason → label of the row that shows it in full. */
  const shownAt = new Map<string, string>()
  let openRun: { row: CompactWorkflowStep; reason: string; firstLabel: string } | undefined
  for (const step of steps) {
    const { output: _output, gateReport, ...rest } = step
    if (rest.status === "skipped" && rest.skipReason !== undefined && openRun?.reason === rest.skipReason) {
      openRun.row.collapsedSteps = (openRun.row.collapsedSteps ?? 1) + 1
      openRun.row.label = `${openRun.firstLabel} … ${rest.label}`
      continue
    }
    const row: CompactWorkflowStep = {
      ...rest,
      ...(rest.error !== undefined ? { error: truncateCompactError(rest.error) } : {}),
      ...(gateReport !== undefined
        ? { gateReport: { ok: gateReport.ok, exitCode: gateReport.exitCode, attempt: gateReport.attempt, report: undefined } }
        : {}),
    }
    if (rest.skipReason !== undefined) {
      const firstLabel = shownAt.get(rest.skipReason)
      row.skipReason = firstLabel !== undefined ? `(same as ${firstLabel})` : truncateCompactError(rest.skipReason)
      if (firstLabel === undefined) shownAt.set(rest.skipReason, rest.label)
    }
    openRun =
      rest.status === "skipped" && rest.skipReason !== undefined
        ? { row, reason: rest.skipReason, firstLabel: rest.label }
        : undefined
    out.push(row)
  }
  return out
}

/**
 * AIP-58 §9 `run.get` compact boundary applied to `workflow_status`'s FULL
 * per-run detail (distinct from `compactWorkflowRun` above, which compacts
 * a `workflow_list` ROW summary): strips each step's raw `output` and a gate
 * step's full `report` body (the "big bodies" a UI polling for status
 * shouldn't pay for on every call), folds runs of identically-skipped steps
 * into one row (see {@link compactSteps}) and caps oversized `run.output`
 * values, while keeping status/timestamps/error (capped, F30)/sessionId/
 * suspend/hint — everything a caller needs to know WHAT happened, without
 * the full payload of what a step produced.
 */
export function compactWorkflowRunStatus(run: WorkflowRun): CompactWorkflowRunStatus {
  // `startStages` is pure internal plumbing (AIP-58 §6 `retry()`'s own
  // source-reconstruction record) — never useful to a caller polling status,
  // and potentially large (every step's full prompt text). Dropped even
  // under `full: true` (that flag skips `compactWorkflowRunStatus`
  // entirely and returns the raw `WorkflowRun`, same as today — this
  // function only governs the COMPACT default).
  const { startStages: _startStages, ...rest } = run
  return {
    ...rest,
    ...(run.error !== undefined ? { error: truncateCompactError(run.error) } : {}),
    ...(run.output !== undefined ? { output: compactRunOutput(run.output) } : {}),
    // AIP-58 §4 — compact projection of Run.artifacts[]: key/path/size only
    // (sha256/contentType/stepId are `full: true` detail).
    ...(run.artifacts !== undefined
      ? { artifacts: run.artifacts.map(a => ({ key: a.key, path: a.path, size: a.size })) }
      : {}),
    stages: run.stages.map(stage => ({ ...stage, steps: compactSteps(stage.steps) })),
  }
}

export interface RegisterWorkflowToolsOptions {
  workflowRunner: WorkflowRunner
  answerCtx: AnswerToolsContext
  callerSessionId?: string | undefined
}

/** Register the workflow-run tools. Only called when a runner is wired. */
export function registerWorkflowTools(server: McpServer, opts: RegisterWorkflowToolsOptions): void {
  const { workflowRunner, answerCtx, callerSessionId } = opts
  registerWorkflowEscalationResolveTool(server, answerCtx, workflowRunner)
  const workflowStepSchema = z.object({
    label: z.string(),
    harness: z.string().optional().describe("Harness slug to spawn a NEW session for this step."),
    adapter: z.string().optional().describe("Deprecated alias of `harness`; removed in the next major of @agentproto/runtime."),
    prompt: z.string().optional().describe("Prompt to send after spawning/reusing a session."),
    sessionRef: z
      .string()
      .optional()
      .describe(
        "Reuse the session spawned by an earlier step (any prior stage), by that step's `label`. " +
          "Ignored if `harness` is set. Lets a later-stage step act on an earlier stage's output " +
          "(e.g. a 'verify' step reusing a 'produce' step's session).",
      ),
    cacheable: z.boolean().optional().describe("Cache this step's output under the run's cacheKey (opt-in; for idempotent/pure steps only)."),
    sandbox: z
      .union([
        z
          .string()
          .min(1)
          .describe("Sandbox provider slug from `list_sandbox_providers` (e.g. 'local', 'e2b')."),
        z
          .object({ provider: z.string().min(1) })
          .passthrough()
          .describe("Inline AIP-36 SandboxSpec ({ provider, config?, env?, … })."),
      ])
      .optional()
      .describe(
        "Run this step's session inside a sandbox instead of on the host — " +
          "same semantics as `agent_start.sandbox`. Only meaningful with `harness`.",
      ),
    policy: z
      .discriminatedUnion("awaiting", [
        z.object({ awaiting: z.literal("auto-allow"), prompt: z.string() }),
        z.object({
          awaiting: z.literal("escalate"),
          webhookUrl: z.string().url().optional(),
          timeoutMs: z.number().int().positive().optional(),
        }),
        z.object({ awaiting: z.literal("fail") }),
      ])
      .optional()
      .describe("What to do when this step's session asks for input mid-stage."),
  })

  server.tool(
    "workflow_start",
    "Start a workflow — an ordered list of STAGES, each stage a group of steps " +
      "that spawn/reuse agent sessions and run CONCURRENTLY. An explicit barrier " +
      "gates entry into the next stage: stage N+1 does not start until every step " +
      "of stage N has finished (or failed). Returns a runId immediately; the " +
      "workflow executes in the background. A calling session is prompted when it " +
      "succeeds or fails; `workflow_status` reads progress, or serves a caller with no session.",
    {
      workflowId: z.string().describe("Arbitrary label for this workflow type (e.g. 'review-then-fix')."),
      stages: z
        .array(
          z.object({
            label: z.string().optional().describe("Optional label for this stage."),
            steps: z.array(workflowStepSchema).min(1).describe("Steps in this stage — all run in parallel."),
          }),
        )
        .min(1)
        .max(20)
        .describe("Ordered list of stages. Each stage's steps run concurrently; stages run sequentially."),
      workspaceSlug: z.string().optional().describe("Workspace slug passed to each spawned session."),
      cwd: z.string().optional().describe("Working directory for spawned sessions."),
      notifyUrl: z.string().url().optional().describe("Webhook URL to call on run completion or escalation."),
      cacheKey: z.string().optional().describe("Enable journal caching for this run. On a re-invocation with the same cacheKey, cacheable steps whose inputs are unchanged replay their cached output instead of re-spawning."),
      appId: z.string().optional().describe("App provenance — the installed app this run belongs to. Omit to let the runner resolve it from the app registry when the workflow id is owned by exactly one installed app."),
      appRunId: z.string().optional().describe("The app_run this run belongs to, when started through an app."),
      item: z.string().optional().describe("Optional ledger item - stamped as `item` on every app-ledger event this run appends, scoping them to one sub-key inside each stage."),
      supervisorSessionId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Supervising session every spawned step session nests under " +
            "(`parentSessionId`). Descriptor-only lineage: it never relaxes a " +
            "depth/role guard. Omit for anonymous root step sessions.",
        ),
    },
    async input => {
      // `harness` is canonical; the runner still reads `adapter`, so the
      // ONE resolved slug is handed over under that key.
      let usedAdapterAlias = false
      const stages = input.stages.map(stage => ({
        ...stage,
        steps: stage.steps.map(({ harness, ...step }) => {
          if (step.adapter !== undefined) usedAdapterAlias = true
          const slug = harness ?? step.adapter
          return { ...step, ...(slug !== undefined ? { adapter: slug } : {}) }
        }),
      }))
      const run = await workflowRunner.start({ ...input, stages, ...appOfCaller(callerSessionId), ...(callerSessionId ? { callerSessionId } : {}) })
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            runId: run.runId,
            status: run.status,
            ...(usedAdapterAlias ? { warnings: [`workflow_start: ${ADAPTER_FIELD_DEPRECATION}`] } : {}),
          }),
        }],
      }
    },
  )

  server.tool(
    "workflow_run_file",
    "Load an AIP-15 WORKFLOW.md (+ optional entry.mjs) via the workflow-loader " +
      "and run it in the background through the same runner as `workflow_start`. " +
      "A calling session is prompted when it succeeds or fails; `workflow_status` reads progress.",
    {
      path: z.string().describe("Absolute or workspace-relative path to a WORKFLOW.md file."),
      input: z.record(z.string(), z.unknown()).optional().describe("Workflow invocation input — bound to `$input` in the compiled workflow."),
      appId: z.string().optional().describe("Owning app id (provenance); omit to infer"),
      cwd: z.string().optional().describe("Working directory for spawned sessions."),
      workspaceSlug: z.string().optional().describe("Workspace slug passed to each spawned session."),
      cacheKey: z.string().optional().describe("Enable journal caching for this run. Cacheable steps replay unchanged outputs on re-invocation with the same key."),
      supervisorSessionId: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Supervising session every spawned step session nests under " +
            "(`parentSessionId`) - the parent of the reviewer/fixer children. " +
            "Descriptor-only lineage; omit for anonymous root step sessions.",
        ),
      concurrencyGroup: z
        .string()
        .min(1)
        .optional()
        .describe(
          "Cap how many runs of this group execute at once (with `concurrencyLimit`). A run over the cap " +
            "is created at once with status `queued` (its runId is returned) and starts, oldest first, when " +
            "a running run of the group ends. `workflow_cancel` drops a queued run; a daemon restart fails it.",
        ),
      concurrencyLimit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("Most runs of `concurrencyGroup` executing at once. Default 1. Ignored without `concurrencyGroup`."),
    },
    async input => {
      try {
        const { concurrencyGroup, concurrencyLimit, ...startInput } = input
        const run = await workflowRunner.startFromFile({
          ...startInput,
          ...appOfCaller(callerSessionId),
          ...(concurrencyGroup !== undefined
            ? { concurrency: { group: concurrencyGroup, limit: concurrencyLimit ?? 1 } }
            : {}),
          ...(callerSessionId ? { callerSessionId } : {}),
        })
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                runId: run.runId,
                status: run.status,
                ...(run.error !== undefined ? { error: run.error } : {}),
                ...(run.errorCode !== undefined ? { errorCode: run.errorCode } : {}),
              }),
            },
          ],
          // A rejected run (e.g. AIP-58 §3 `invalid-input`) is a
          // conforming terminal result, not a thrown exception — but it
          // must still read as a failure to the caller, never as `done`.
          ...(run.status === "failed" ? { isError: true } : {}),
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

  server.tool(
    "workflow_status",
    "Poll the status of a background workflow run started with `workflow_start` or " +
      "`workflow_run_file`. Each stage reports its REAL steps (every step that " +
      "actually ran — tool/gate/agent, map/pipeline items as `<id>[<index>]`), with " +
      "status/startedAt/endedAt/error/sessionId/suspend (a running agent step whose " +
      "session is still booting carries `phase: \"spawning\"`), so later work can inspect " +
      "what an earlier step produced (e.g. via `agent_output` on that sessionId). " +
      "COMPACT BY DEFAULT (AIP-58 §9): omits each step's raw `output` and a gate " +
      "step's full `report` body — pass `full: true` for everything. A `done` run's " +
      "own final `output` (the workflow's declared result) is always included. " +
      "Stored outputs are bounded: a step/run output over the daemon's ceiling is kept as " +
      "`{truncated, bytes, preview, ref}` and `full: true` resolves it back to the full " +
      "value (or fetch it with `workflow_artifact_get` using the `ref` as the key).",
    {
      runId: z.string().describe("Run id returned by `workflow_start`."),
      full: z.boolean().optional().describe("Include step outputs and full gate-report bodies. Defaults to false (compact)."),
    },
    async input => {
      const run = workflowRunner.status(input.runId, input.full === true ? { resolveOutputs: true } : undefined)
      if (!run) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "run not found", runId: input.runId }) }],
        }
      }
      const payload = input.full === true ? run : compactWorkflowRunStatus(run)
      return { content: [{ type: "text", text: JSON.stringify(payload) }] }
    },
  )

  const MAX_EVENTS_PER_PAGE = 500

  server.tool(
    "run_events",
    "AIP-58 §5/§9 `run.events` — page a workflow run's append-only event log " +
      "(the one true status interface: run.created/started/suspended/resumed/" +
      "succeeded/failed/cancelled, step.started/succeeded/failed/skipped/suspended/" +
      "resumed). Pass `sinceSeq` (the last `seq` you've already seen) to resume " +
      `from where you left off; omit it for the full log so far. Capped at ${MAX_EVENTS_PER_PAGE} events per call — use the returned \`nextSinceSeq\` to page further.`,
    {
      runId: z.string().describe("Run id returned by `workflow_start`/`workflow_run_file`."),
      sinceSeq: z.number().int().nonnegative().optional().describe("Return only events with seq > sinceSeq."),
    },
    async input => {
      const events = workflowRunner.events(input.runId, input.sinceSeq)
      if (events === undefined) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "run not found", runId: input.runId }) }],
        }
      }
      const page = events.slice(0, MAX_EVENTS_PER_PAGE)
      const nextSinceSeq = page.length > 0 ? page[page.length - 1]!.seq : input.sinceSeq
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              events: page,
              ...(nextSinceSeq !== undefined ? { nextSinceSeq } : {}),
              ...(events.length > page.length ? { hasMore: true } : {}),
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "workflow_artifact_get",
    "AIP-58 §4 — fetch a run artifact's file content back (see " +
      "`workflow_status`'s `artifacts[]`: {key, path, size}). Capped at " +
      `${MAX_READ_ARTIFACT_BYTES} bytes — a larger file still resolves ` +
      "(`truncated: true`) with its first bytes; read the full file directly " +
      "off `run.workspace + '/' + path` (`full: true` on `workflow_status`) " +
      "for everything.",
    {
      runId: z.string().describe("Run id from `workflow_start`/`workflow_run_file`."),
      key: z.string().describe("Artifact key, from `workflow_status`'s `artifacts[].key`."),
    },
    async input => {
      const result = await workflowRunner.readArtifact(input.runId, input.key)
      if (!result.ok) {
        return { content: [{ type: "text", text: JSON.stringify(result) }], isError: true }
      }
      const isText = result.entry.contentType?.startsWith("text/") || result.entry.contentType === "application/json"
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              entry: result.entry,
              truncated: result.truncated,
              ...(isText
                ? { text: result.content.toString("utf8") }
                : { base64: result.content.toString("base64") }),
            }),
          },
        ],
      }
    },
  )

  server.tool(
    "workflow_publish",
    "AIP-58 §4/§9 `run.publish` — copy a SUCCEEDED run's recorded artifact " +
      "out of its own workspace to a shared destination. Refused unless the " +
      "run has already finished successfully (never implicit at run end — " +
      "publishing mid-run or after a failure/cancel would resurrect the " +
      "exact 'two runs overwrite each other's files' race this verb exists " +
      "to close). `to` defaults to the workflow's declared " +
      "`outputsFiles.<key>.path` (with `<runId>`/`<workflowId>`/`<isoDate>` " +
      "interpolated), resolved relative to the run's own cwd.",
    {
      runId: z.string().describe("Run id from `workflow_start`/`workflow_run_file`."),
      artifactKey: z.string().describe("Artifact key, from `workflow_status`'s `artifacts[].key`."),
      to: z.string().optional().describe("Override destination path. Omit to use the declared outputsFiles.<key>.path."),
    },
    async input => {
      const result = await workflowRunner.publish(input.runId, { artifactKey: input.artifactKey, to: input.to })
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        ...(result.ok ? {} : { isError: true }),
      }
    },
  )

  server.tool(
    "workflow_cancel",
    "Cancel a running workflow. No further step is dispatched after this — " +
      "not a later stage, and not a sibling still queued in the same stage " +
      "or `map`/`pipeline` fan-out. A step already in flight is aborted: an " +
      "agent step's session is killed, a tool step's child process is " +
      "killed. Every step that didn't finish is marked terminal — `cancelled` " +
      "if it was running, `skipped` if it never started — never left " +
      "`running`. A step that was interrupted mid-flight is NOT recorded as " +
      "succeeded, so `workflow_retry` re-executes it rather than replaying " +
      "a partial result from the journal.",
    {
      runId: z.string().describe("Run id to cancel."),
    },
    async input => {
      workflowRunner.cancel(input.runId)
      const run = workflowRunner.status(input.runId)
      return { content: [{ type: "text", text: JSON.stringify({ runId: input.runId, status: run?.status ?? "not_found" }) }] }
    },
  )

  server.tool(
    "workflow_retry",
    "AIP-58 §6 `run.retry` — given a `failed` or `cancelled` runId, starts a NEW " +
      "run (its own runId + AIP-58 §4 workspace, `retryOf` pointing at the " +
      "original) that replays every step the original run already completed " +
      "from its own journal — no re-spawn, no re-execution — and re-executes " +
      "only from the first step that never succeeded onward. Works even when " +
      "the original run never passed a `cacheKey`: every run journals its own " +
      "steps internally for exactly this purpose. Refused on a `done` " +
      "(succeeded) or still in-flight run — there's nothing to retry FROM. " +
      "The new workspace starts as a copy of the original run's `scratch/` and " +
      "`artifacts/`, so files the replayed steps wrote are there — and so is any " +
      "fix you made in the original workspace after the failure (fix a file, retry). " +
      "An `input` override re-resolves every step against it; a step whose " +
      "resolved input changes as a result naturally misses the journal and " +
      "re-executes (same as any other downstream step it feeds).",
    {
      runId: z.string().describe("A failed or cancelled run id to retry, from `workflow_start`/`workflow_run_file`/`workflow_status`."),
      input: z.record(z.string(), z.unknown()).optional().describe("Override the workflow's `$input` binding for the new run (startFromFile-originated runs only). Omit to reuse the original run's input verbatim."),
    },
    async input => {
      // `retry()` itself never throws for a documented refusal (a moved/
      // broken WORKFLOW.md source surfaces as `not_retryable`) — this
      // try/catch is defense in depth for anything else, mirroring
      // `workflow_run_file`'s own handler above.
      try {
        const own = appOfCaller(callerSessionId)
        if (own !== undefined && workflowRunner.status(input.runId)?.appId !== own.appId) {
          return { content: [{ type: "text", text: JSON.stringify({ error: "not_retryable", message: `a session of app '${own.appId}' can only retry the runs of that app` }) }], isError: true }
        }
        const result = await workflowRunner.retry(input.runId, {
          ...(input.input !== undefined ? { input: input.input } : {}),
          ...(callerSessionId ? { callerSessionId } : {}),
        })
        if (!result.ok) {
          return {
            content: [{ type: "text", text: JSON.stringify({ error: result.error, message: result.message }) }],
            isError: true,
          }
        }
        return {
          content: [
            { type: "text", text: JSON.stringify({ runId: result.run.runId, status: result.run.status, retryOf: input.runId }) },
          ],
        }
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "not_retryable", message: err instanceof Error ? err.message : String(err) }),
            },
          ],
          isError: true,
        }
      }
    },
  )

  server.tool(
    "run_request_input",
    "AIP-58 §9 `run.requestInput` — called by an agent-backed workflow " +
      "step's OWN session, mid-turn, to explicitly signal that it needs " +
      "input it doesn't have. This is one of only two signals (the other " +
      "is a protocol-level awaiting-input event) that suspends the step " +
      "as `input-required`; the turn simply ending, or its final message " +
      "merely reading like a question, does NOT suspend it (AIP-58 §3 " +
      "Outcome rule — a heuristic read of the turn's text may only " +
      "annotate a `hint`, never suspend). Does NOT end the turn — call " +
      "it, then finish your reply normally. Only callable from inside a " +
      "session a currently-running workflow step spawned; called from " +
      "anywhere else, this is a tool error with no side effect. Resumed " +
      "with `workflow_escalation_resolve { runId, payload }` once " +
      "`workflow_status` shows the run `awaiting-input`.",
    {
      prompt: z.string().min(1).describe("What input is needed, in a form the resuming caller can act on."),
      schema: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("JSON Schema the eventual run.resume payload must validate against before the run transitions out of suspended."),
      stepId: z.string().optional().describe("Informational only — the step is resolved from the calling session itself, never from this field."),
    },
    async input => {
      if (!workflowRunner) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: "workflow_runner_unavailable" }) }],
          isError: true,
        }
      }
      if (!callerSessionId) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: "no_caller_session",
                message: "run_request_input must be called from inside a session a workflow step spawned",
              }),
            },
          ],
          isError: true,
        }
      }
      if (input.schema !== undefined && !isCompilableJsonSchema(input.schema)) {
        return {
          content: [
            { type: "text", text: JSON.stringify({ error: "invalid_schema", message: "schema must be a valid JSON Schema object" }) },
          ],
          isError: true,
        }
      }
      const result = workflowRunner.recordInputRequest(callerSessionId, {
        prompt: input.prompt,
        ...(input.schema !== undefined ? { schema: input.schema } : {}),
      })
      if (!result.ok) {
        return {
          content: [{ type: "text", text: JSON.stringify({ error: result.error }) }],
          isError: true,
        }
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: true, runId: result.runId, stepId: result.stepId }) }],
      }
    },
  )

  const workflowListSchema = z.object({ ...pageParamsShape })
  type WorkflowListInput = z.infer<typeof workflowListSchema>

  registerBuiltinTool<WorkflowListInput, WorkflowRun[]>(server, {
    id: "workflow_list",
    description: "List workflow runs (running, done, failed, cancelled) — active runs plus the " +
      "newest finished ones (older history is reachable by runId through `workflow_status`). " +
      "COMPACT BY DEFAULT: each entry is a slim projection (runId/" +
      "workflowId/status/startedAt/endedAt/error/awaitingApproval) — the " +
      "full per-stage step detail is behind `full: true` / `compact: false`.",
    inputSchema: workflowListSchema,
    handler: async () => hideIsolatedRuns(workflowRunner.list()),
    transformers: [
      catchErrors(),
      legacyListEnvelope(rows => rows),
      paginated({ project: compactWorkflowRun, keyOf: r => r.runId, maxLimit: 200 }),
    ],
  })
}
