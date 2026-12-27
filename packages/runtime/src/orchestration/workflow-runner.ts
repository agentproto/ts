/**
 * In-process workflow runner — executes an ordered list of WorkflowStage[],
 * each stage containing one or more parallel WorkflowStep[], with an
 * explicit barrier between stages.
 *
 * As of the engine-unification refactor, the internals delegate to
 * `runWorkflow` from @agentproto/workflow-runtime via a translation layer:
 * each stage becomes a `ParallelStep` with one `AgentStep` branch per step;
 * stages are chained as a flat `steps[]`. The public API —
 * `WorkflowRunner.start()` / `status()` / `cancel()` — is preserved
 * unchanged.
 *
 * Persistence: one file per run under ~/.agentproto/workflow-runs/ (see
 * workflow-run-store.ts) — only DIRTY runs are written, asynchronously
 * (write-tmp + rename), and step outputs over a ceiling are stored as a
 * preview + pointer with the full value in a per-run artifact file. A legacy
 * ~/.agentproto/workflow-runs.json is split into that layout once at boot
 * (kept as `.bak`). Active runs stay resident; finished ones are summaries,
 * lazy-loaded on `status()`.
 *
 * On load, any run with status "running" or
 * "awaiting-input" is immediately marked "failed" with reason
 * "interrupted by daemon restart" — EXCEPT a run parked at a
 * `kind: "suspend"` step (status "awaiting-input" with a durable
 * `awaitingSuspend` record), which stays suspended and is re-registered so
 * a matching `resumeSuspend` still lands (AIP-15 conformance rule 7) — and a
 * run parked at an approval, kept as a slim envelope until it is decided or
 * its approval expires (`approvalTtlMs`).
 *
 * Persistence opt-in: disabled by default (persist defaults to false when
 * no persistPath is supplied) so unit tests never touch ~/.agentproto/.
 */

import { isSymlink, lexicallyWithin, withinWorkspace } from "./artifact-path.js"
import { agentprotoHome } from "../agentproto-home.js"
import { createHash, randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { join, dirname, basename, isAbsolute, resolve as resolvePath } from "node:path"
import { existsSync, cpSync, rmSync } from "node:fs"
import { buildAgentStep, runWorkflow, validateWorkflowInput, applyWorkflowInputDefaults, validateAgainstJsonSchema, StepOutcomeError, MissingArtifactError, SUSPEND_TIMED_OUT } from "@agentproto/workflow-runtime"
import type { AgentSandboxRef, ApprovalDecision, ArtifactEntry, Bindings, GateReportEvent, RuntimeWorkflow } from "@agentproto/workflow-runtime"
import type { StepCache } from "@agentproto/workflow-runtime"
import { loadWorkflowHandle } from "@agentproto/workflow-loader"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { SessionsRegistry } from "../sessions/types.js"
import type { SessionEvent, SessionEventBus } from "../sessions/event-bus.js"
import { createSessionMessage } from "../messaging/session-message.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import type { SandboxProviderResolver } from "../sandbox/adapters.js"
import type { WebhookNotifier } from "../webhook-notifier.js"
import type {
  RoutinePolicy,
  RoutineStepState,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStage,
  WorkflowStageState,
  WorkflowStep,
} from "@agentproto/run"
import {
  DEFAULT_OUTPUT_LIMITS,
  DEFAULT_RUNS_ROOT,
  RUN_OUTPUT_REF,
  STEP_OUTPUT_REF_PREFIX,
  boundOutput,
  clipError,
  createFileStepCache,
  createRunEventLog,
  ensureRunWorkspace,
  isBoundedOutputRef,
  listLeaseRunIds,
  listRunIds,
  migrateLegacyRuns,
  readRunEvents,
  readRunFull,
  readRunHeader,
  readSpillValue,
  removeLeaseFile,
  removeLeaseFileSync,
  runFilePath,
  runStoreDir,
  runWorkspacePaths,
  serializeRunFile,
  slimRun,
  spillFilePath,
  spillRelativePath,
  stepOutputRef,
  writeFileAtomic,
  writeFileAtomicSync,
  writeLeaseFile,
  writeSpill,
  type RunEventEnvelope,
  type RunEventLog,
  type RunWorkspacePaths,
  type WorkflowOutputLimits,
} from "@agentproto/run"
import { SessionsRegistryAgentHost } from "../sessions/registry-agent-host.js"
import { callerFields } from "./run-launchers.js"
import { appendAppStateEvent, type AppStateEventInput } from "../apps/state.js"
import { appDataDir } from "../apps/data.js"
import type { AppRegistry, InstalledApp } from "../apps/registry.js"
import { loadWorkspacesConfig, getActiveWorkspace } from "../config/workspaces-config.js"
import { buildAppBoundary, isPathWithin, type AppBoundary } from "../apps/boundary.js"
import type { AppReadGrantResolver } from "../apps/read-grants.js"
import { ownedAppWorkspaceSlug } from "../apps/workspace.js"
import { withDeclaringApp } from "../apps/workflow-file-owner.js"; import { runAppFacts } from "./run-app-facts.js"; import { assertAppsRecentEnough, retryAppProblem } from "../apps/install/minimum-release.js"
import { copyFile, mkdir, readFile } from "node:fs/promises"
import { ledgerActorOf } from "../approvals/delegated.js"
import { createApproveHook, maskedAwaiting, pendingOf, type PendingApproval } from "./workflow-approvals/hook.js"
import { cancelExecutingRun } from "./workflow-approvals/cancel-run.js"
import type { WorkflowRequests } from "../approvals/workflow-requests/requests.js"

export type {
  RoutinePolicy,
  RoutineStepState,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowStage,
  WorkflowStageState,
  WorkflowStep,
} from "@agentproto/run"

// ── Public types ─────────────────────────────────────────────────────

export interface WorkflowRunner {
  start(input: {
    workflowId: string
    stages: WorkflowStage[]
    workspaceSlug?: string
    cwd?: string
    notifyUrl?: string
    /** Enable journal caching for this run; cacheable steps replay unchanged outputs. */
    cacheKey?: string
    /** App provenance — the installed app this run belongs to. Omit to let
     *  the runner resolve it from the registry (workflow id owned by exactly
     *  one installed app). */
    appId?: string
    /** The app_run this run belongs to, when started through an app. */
    appRunId?: string
    /** Ledger `item` stamped on every ledger event this run appends. */
    item?: string
    /** Session to notify (inbox item) on success / failure / approval. */
    callerSessionId?: string
    /**
     * Supervising session every step session nests under. Recorded as each
     * spawned step session's `parentSessionId`, so a review/fix run reads as
     * ONE supervisor with children instead of a set of anonymous depth-0
     * roots. Descriptor-only lineage - it never relaxes a depth/role guard.
     */
    supervisorSessionId?: string
  }): Promise<WorkflowRun>

  startFromFile(input: {
    path: string
    input?: unknown
    cwd?: string
    workspaceSlug?: string
    cacheKey?: string
    /** App provenance — same resolution as `start`. */
    appId?: string
    appRunId?: string
    item?: string
    /** Session to notify (inbox item) on success / failure / approval. */
    callerSessionId?: string
    /** Supervising session step sessions nest under - see `start`'s doc. */
    supervisorSessionId?: string; callerApp?: WorkflowRun["callerApp"] // callerApp: the app that called this run (`app_call`), as the daemon resolved it
    /**
     * Cap how many runs of `group` execute at once in this runner. A run
     * over the cap is still created (its `runId` is returned at once) with
     * status `queued` and no `run.started` event; it starts, oldest first,
     * when a running run of the group ends. A queued run can be cancelled
     * like any other; a daemon restart fails it (`host-interrupted`), since
     * the queue lives in memory. Each run is admitted against its own
     * `limit` (>= 1). The group is recorded on the run (`concurrency`), so a
     * `retry()` of it, including a `resumeOnRestart` auto-resume, is admitted
     * through the same group.
     */
    concurrency?: { group: string; limit: number }
  }): Promise<WorkflowRun>

  /** The run record. A run that is no longer resident (older terminal runs)
   *  is lazy-loaded from its per-run file. Step outputs over the ceiling are
   *  {@link BoundedOutputRef}s (preview + pointer); `resolveOutputs: true`
   *  returns a COPY with each pointer replaced by the full value read back
   *  from its artifact file (values over {@link MAX_READ_ARTIFACT_BYTES}
   *  keep their pointer — fetch those through `readArtifact`). */
  status(runId: string, opts?: { resolveOutputs?: boolean }): WorkflowRun | undefined
  /** Every known run. Active runs and the newest terminal ones are the live
   *  records; older terminal runs are SUMMARIES (stages and steps, but no
   *  step outputs / final output / input) — use `status(runId)` for detail. */
  list(): WorkflowRun[]
  /** Resolves once every change made so far is on disk. Persistence is
   *  asynchronous and dirty-run-only; await this where a test or a shutdown
   *  path needs durability. */
  flush(): Promise<void>
  /** `flush()`, then wait for every resident run's app-ledger append queue
   *  (`apps/<app>/data/state`) to drain. A run's terminal status can be
   *  visible while its last ledger append is still in flight (persist first,
   *  ledger after): a caller about to remove an app's data dir (a shutdown
   *  path, a test cleanup) awaits this instead of racing that append. */
  flushAppLedgers(): Promise<void>
  /** Stop this runner and drain persistence: clears its trailing-flush and
   *  lease-heartbeat timers, unsubscribes its bus listeners, removes its
   *  process-exit drain, awaits every queued write, and removes lease
   *  sidecars. After it resolves, nothing more is written by this runner and
   *  further writes are dropped, so call it only when no run is actively
   *  executing (a shutdown path should stop or await those runs first).
   *  Concurrent calls share one disposal promise. Production daemons that
   *  live for the process lifetime need not call it; tests that delete a
   *  persist directory MUST. */
  dispose(): Promise<void>

  /** AIP-58 §5/§9 `run.events` — events with `seq > sinceSeq`, in order.
   *  `undefined` when `runId` is unknown; an empty array is a known run
   *  with nothing new to report. Reads straight from the on-disk log, so it
   *  works for a run from a prior daemon process too. */
  events(runId: string, sinceSeq?: number): RunEventEnvelope[] | undefined

  /** AIP-58 §2 owner-liveness sweep: marks every `running` run whose lease
   *  has expired (`now - lease.heartbeatAt > leaseTtlMs`, no live renewal —
   *  see `WorkflowRun.lease`) `failed { code: "orphaned" }`. A conservative
   *  TTL, not a restart check (that's `loadRuns`'s job) — this is what
   *  catches an owner that died WITHOUT the daemon itself restarting.
   *  `now` defaults to the real clock; a caller (or a test) MAY pass a fixed
   *  one instead of waiting on a real timer. Callable directly (tests) or on
   *  a caller-owned interval (the daemon composition root); this runner
   *  does not schedule it on its own. */
  sweep(now?: Date): { orphaned: string[]; expiredApprovals?: string[] }

  resolve(runId: string, stageIndex: number, stepIndex: number, response: string): void

  /** Resolve a `kind: "approval"` step's parked human decision (the
   *  "awaiting-approval" inbox). `who` records who decided (e.g. "jeremy");
   *  `approvalId`, when given, must match the parked request. */
  resolveApproval(
    runId: string,
    input: { approvalId?: string; approved: boolean; who: string; note?: string },
  ): { ok: true } | { ok: false; error: "run_not_found" | "not_awaiting_approval" | "approval_id_mismatch" | "approval_id_required"; message: string }

  /** Resolve a parked `kind: "suspend"` step OR an AIP-58 §3(a)
   *  `run.requestInput` suspend (AIP-15 rule 7 / AIP-58 §3). Works both for
   *  a live run and for a run re-registered after a daemon restart (in
   *  which case the recorded decision lands but the run's execution cannot
   *  resume). `stepId`, when given, must match the parked step. When the
   *  parked record carries a `schema` (the §3(a) case), `payload` MUST
   *  validate against it BEFORE the transition happens — an invalid
   *  payload is rejected and the run stays suspended. */
  resumeSuspend(
    runId: string,
    input: { stepId?: string; payload?: unknown },
  ):
    | { ok: true }
    | {
        ok: false
        error: "run_not_found" | "not_awaiting_suspend" | "step_id_mismatch" | "invalid_payload"
        message: string
      }

  /**
   * AIP-58 §9 `run.requestInput`, called by the executing step's OWN
   * session (via the `run_request_input` MCP tool) — records the signal
   * against whichever run/step spawned `sessionId`, resolved from this
   * runner's own spawn bookkeeping. Does not end the turn. A session not
   * owned by any running workflow step is a tool error with no side
   * effect.
   */
  recordInputRequest(
    sessionId: string,
    req: { prompt: string; schema?: Record<string, unknown> },
  ): { ok: true; runId: string; stepId: string } | { ok: false; error: "session_not_in_workflow_step" }

  cancel(runId: string): void

  /**
   * AIP-58 §6 Journal `run.retry` — given a `failed`/`cancelled` runId,
   * starts a NEW run (fresh runId, its own AIP-58 §4 workspace seeded with
   * a copy of the original's `scratch/` + `artifacts/` — including any fix
   * made there after the failure — `retryOf` pointing at the original)
   * that replays every step the original run
   * already completed from its own journal — no re-execution, no re-spawn —
   * and re-executes only from the first step that never succeeded onward.
   * "The original run's journal is the source": this works whether or not
   * the caller ever passed a `cacheKey` to the original `start`/
   * `startFromFile` call — every run journals its own steps internally,
   * ALWAYS (`internalJournal` below), independent of and in addition to
   * whatever the caller's own `cacheKey`/`cacheable` opted into (a run
   * started WITH a `cacheKey` keeps that cache's existing semantics
   * unchanged; its successful writes are additionally relayed into the
   * internal journal — see `teeIntoInternalJournal`). A step whose resolved
   * input changed (an explicit `input` override here, or an upstream step
   * producing different output because ITS input changed) naturally misses
   * the journal and re-executes — no separate invalidation logic; it's the
   * same resolved-input-hash comparison a cache hit always does
   * (`@agentproto/workflow-runtime`'s `readStepCache`).
   *
   * Refused (`not_retryable`) unless the original run's status is `failed`
   * or `cancelled` — a `done` (succeeded) run has nothing left to retry, an
   * in-flight run has no failure to retry FROM. Refused (`run_not_found`)
   * for an unknown runId, and (`not_retryable`) — never a thrown error —
   * for a run that predates this field (no `path`/`startStages` recorded —
   * a leftover pre-P5 record) or whose original source can no longer be
   * reloaded (e.g. the WORKFLOW.md file has since moved or no longer
   * compiles): reloading/recompiling is wrapped so a broken source is
   * always a documented refusal, never an unhandled rejection out of this
   * method.
   */
  retry(
    runId: string,
    input?: { input?: unknown; callerSessionId?: string },
  ): Promise<
    | { ok: true; run: WorkflowRun }
    | { ok: false; error: "run_not_found" | "not_retryable"; message: string }
  >

  /**
   * AIP-58 §4/§9 `run.publish { runId, artifactKey, to? }` — copy a
   * SUCCEEDED run's recorded artifact out of its own workspace to a
   * caller-visible destination. MUST be refused unless the run's `status`
   * is already `"succeeded"` (§4 "Publish is a separate, explicit,
   * post-success operation" — never implicit at run end, so two runs
   * racing to publish to the same shared path is always an explicit,
   * attributable act, not an accident of finishing order). `to`, when
   * omitted, defaults to the artifact's declared `outputsFiles.<key>.path`
   * (interpolated); relative destinations resolve against the run's own
   * `cwd` (F25's app-root default) — the "outer" workspace AIP-16 calls the
   * sync target. Fires `run.published` on success.
   */
  publish(
    runId: string,
    input: { artifactKey: string; to?: string },
  ): Promise<
    | { ok: true; publishedPath: string }
    | {
        ok: false
        error: "run_not_found" | "not_succeeded" | "artifact_not_found" | "no_destination"
        message: string
      }
  >

  /**
   * AIP-58 §4 "fetchable" — read a recorded artifact's file content back.
   * Capped at {@link MAX_READ_ARTIFACT_BYTES}; a larger file still resolves
   * (with `truncated: true`) rather than failing outright, so a caller can
   * at least confirm the artifact exists and inspect its start.
   */
  readArtifact(
    runId: string,
    key: string,
  ): Promise<
    | { ok: true; entry: ArtifactEntry; content: Buffer; truncated: boolean }
    | { ok: false; error: "run_not_found" | "artifact_not_found" | "file_missing"; message: string }
  >
}

/** Cap for `readArtifact`'s returned content — a caller wanting the FULL
 *  bytes of a large artifact should read `run.workspace + '/' + entry.path`
 *  directly off disk instead. */
export const MAX_READ_ARTIFACT_BYTES = 1_000_000

// ── Internal state per run ───────────────────────────────────────────

interface RunState {
  run: WorkflowRun
  cancelled: boolean
  cwd?: string
  workspaceSlug?: string
  abort: AbortController
  /** Original stages — retained so sessionRef lookups can resolve step labels. */
  stages: WorkflowStage[]
  /** The run's agent host, while it executes — `cancel()` releases its
   *  still-open step sessions through it. */
  agents?: SessionsRegistryAgentHost
  /**
   * Set while a step's `escalate` policy is suspended (`run.status ===
   * "awaiting-input"`), waiting for an external `resolve()` call —
   * `onEscalate` (below) fills this in and awaits its promise;
   * `WorkflowRunner.resolve()` fulfils it.
   */
  pendingResolve?: { stageIndex: number; stepIndex: number; resolver: (response: string) => void }
  /**
   * The `kind: "approval"` steps parked right now (run.status ===
   * "awaiting-approval"), by `approvalId`, each waiting for a decision through
   * `WorkflowRunner.resolveApproval()`. The oldest is mirrored by the run's
   * durable `awaitingApproval` record across a daemon restart.
   */
  pendingApprovals?: Map<string, PendingApproval>
  /** The approvals engine's view of parked steps (see `workflow-approvals/hook.ts`). */
  approvalRequests?: WorkflowRequests
  /**
   * Set while a `kind: "suspend"` step is parked (run.status ===
   * "awaiting-input"), waiting for an external event through
   * `WorkflowRunner.resumeSuspend()`. Survives a daemon restart via the
   * run's durable `awaitingSuspend` record.
   */
  pendingSuspend?: { stepId: string; resolve: (payload: unknown) => void }
  /** AIP-58 §5 per-run event log — undefined when persistence is off (tests). */
  eventLog?: RunEventLog
  /** AIP-58 §2 lease renewal timer, alive for as long as this process is
   *  actively driving the run (see `executeRunWorkflow`). `sweep()` clears
   *  it when orphaning a run so a heartbeat that fires just afterwards can't
   *  resurrect a fresh `lease` on an already-`failed` record. */
  heartbeatTimer?: ReturnType<typeof setInterval>
  /** Budget already spent on inline step outputs / previews of this run (see
   *  `WorkflowOutputLimits.runBudgetBytes`). */
  outputBytes?: number
  /** Output ceilings + the spill sink for this run (set only when
   *  persistence is on — a non-persisting runner keeps raw outputs). */
  bounds?: { limits: WorkflowOutputLimits; spill: (ref: string, text: string) => void }
  /** Last status written to disk — a change makes the next flush immediate. */
  persistedStatus?: WorkflowRunStatus
  /** Full outputs queued for a spill file and not yet on disk — flushed
   *  synchronously on process exit so a pointer never dangles. */
  spillQueue?: Map<string, string>
  /** `run` is the slim envelope loaded at boot for a parked approval /
   *  suspend: enough to approve/reject, NOT the full record. Anything that
   *  mutates the run first re-reads the full one (`ensureFull`). */
  envelope?: boolean
  /**
   * Drains this run's app-ledger append queue (`createLedgerAppender`). Set
   * only while a run attached to an installed app is executing. The ledger
   * is a SEPARATE async chain from the run-file write chain, so a run that
   * is still IN FLIGHT (not yet terminal) can still have a `stage-done`
   * append on the wire, and so can a run that just turned terminal (the
   * terminal transition is persisted before the last drain).
   * `flushAppLedgers()` awaits every resident run's `ledgerFlush` so a caller
   * that wants a clean barrier (a shutdown path removing an app's data dir)
   * can get one instead of racing a late `mkdir`/`open` into that dir.
   * Cleared once the run's execution ends (or, for a post-restart approval
   * append, once that append lands).
   */
  ledgerFlush?: () => Promise<void>
}

// ── Translation: WorkflowStage[] → RuntimeWorkflow ──────────────────

function translateStages(
  stages: WorkflowStage[],
  workflowId: string,
): RuntimeWorkflow {
  const steps = stages.map((stage, si): RuntimeWorkflow["steps"][number] => {
    const branches = stage.steps.map((step) => ({
      id: step.label,
      steps: [
        buildAgentStep(step.label, {
          prompt: (b: Bindings) => {
            const base = step.prompt ?? ""
            // Inject previous steps' text output into the prompt context
            const prevTexts: string[] = []
            if (b.steps && typeof b.steps === "object") {
              for (const [id, val] of Object.entries(b.steps as Record<string, unknown>)) {
                if (val && typeof val === "object" && "text" in val) {
                  const text = (val as { text?: string }).text
                  if (text) prevTexts.push(`[Output from step "${id}"]\n${text}`)
                }
              }
            }
            if (prevTexts.length > 0) return `${prevTexts.join("\n\n")}\n\n---\n\n${base}`
            return base
          },
          ...(step.adapter !== undefined ? { adapter: step.adapter } : {}),
          ...(step.model !== undefined ? { model: step.model } : {}),
          ...(step.sessionRef !== undefined ? { sessionRef: step.sessionRef } : {}),
          ...(step.sandbox !== undefined ? { sandbox: step.sandbox } : {}),
          ...(step.cacheable ? { cacheable: true } : {}),
          policy: step.policy,
        }),
      ],
    }))
    return {
      kind: "parallel" as const,
      id: `stage-${si}`,
      branches,
    }
  })

  return {
    id: workflowId,
    steps,
  }
}

// ── Reverse translation: RuntimeWorkflow → WorkflowStage[] ───────────
// `startFromFile` wraps a compiled WORKFLOW.md in a single outer run.
// Historically only `kind: "agent"` steps were surfaced here (everything
// else showed up as one opaque "workflow" step — F28), because the
// workflow-runtime's AgentSessionHost stores spawned sessions under the
// *inner* step ids (e.g. "review") and only agent steps have a session to
// resolve. AIP-58 §5 wants every REAL step visible, session or not: walk
// the compiled runtime workflow for every statically-enumerable leaf step
// (agent/tool/gate/transform/approval/suspend) so `workflow_status` shows
// fetch/dedup/clean, not "workflow". A `map`/`pipeline` body's per-item
// steps can't be enumerated here (the item list is only known at runtime) —
// those are discovered dynamically as they start (see `onStepStart` below),
// reported under `<bodyStepId>[<index>]` (see `withIndexedHooks` in
// `@agentproto/workflow-runtime`'s run-workflow.ts).

type RuntimeStep = RuntimeWorkflow["steps"][number]

interface CollectedStep {
  id: string
  adapter?: string
  sessionRef?: string
  /** Inside a `branch` arm — only runs if that arm is taken. */
  conditional: boolean
}

function collectStaticSteps(steps: readonly RuntimeStep[], conditional = false): CollectedStep[] {
  const collected: CollectedStep[] = []
  for (const step of steps) {
    if (step.kind === "agent") {
      const adapter = typeof step.adapter === "string" ? step.adapter : undefined
      collected.push({ id: step.id, adapter, sessionRef: step.sessionRef, conditional })
    } else if (step.kind === "parallel") {
      for (const branch of step.branches) collected.push(...collectStaticSteps(branch.steps, conditional))
    } else if (step.kind === "group") {
      collected.push(...collectStaticSteps(step.steps, conditional))
    } else if (step.kind === "map" || step.kind === "pipeline") {
      // Dynamic — the item list (and so the per-item step ids) is only known
      // once this step actually runs. See the module comment above.
    } else if (step.kind === "branch") {
      collected.push(...collectStaticSteps(step.then, true))
      if (step.otherwise) collected.push(...collectStaticSteps(step.otherwise, true))
    } else if (step.kind === "loop") {
      collected.push(...collectStaticSteps(step.body, conditional))
    } else if (step.kind === "subworkflow") {
      collected.push(...collectStaticSteps(step.workflow.steps, conditional))
    } else {
      // tool / gate / transform / approval / suspend — real, statically-known
      // leaf steps with no agent session of their own.
      collected.push({ id: step.id, conditional })
    }
  }
  return collected
}

/**
 * One synthetic stage whose steps are the workflow's statically-known leaf
 * steps, deduplicated by id (F31: the branch compiler copies a shared tail
 * into every arm, so the same id can appear once per arm).
 *
 * `includeConditional: false` (the `run.stages` projection) leaves out steps
 * that live only inside a `branch` arm — an arm that's never taken must not
 * show up as a step at all (F31: `skip-pdf` listed twice, never ran). Those
 * are discovered when they actually start, exactly like map items.
 * `includeConditional: true` (the step DEFS used for sessionId resolution)
 * keeps them, so a branch-arm step's `sessionRef` still resolves.
 */
function runtimeWorkflowToStages(
  workflow: RuntimeWorkflow,
  opts: { includeConditional?: boolean } = {},
): WorkflowStage[] {
  const all = collectStaticSteps(workflow.steps)
  const unconditional = new Set(all.filter(s => !s.conditional).map(s => s.id))
  const seen = new Set<string>()
  const steps = all.filter((s) => {
    if (seen.has(s.id)) return false
    if (opts.includeConditional !== true && !unconditional.has(s.id)) return false
    seen.add(s.id)
    return true
  })
  return [
    {
      steps: steps.map((a) => ({
        label: a.id,
        ...(a.adapter !== undefined ? { adapter: a.adapter } : {}),
        ...(a.sessionRef !== undefined ? { sessionRef: a.sessionRef } : {}),
      })),
    },
  ]
}

/** Map/pipeline item ids (`base[idx]`) don't appear in `defs` — recover the
 *  base step's def (for its `sessionRef`, if any) by stripping the suffix. */
const MAP_ITEM_ID_RE = /^(.*)\[\d+\]$/

/**
 * Every step id belonging to a COMPOSITE/control-flow kind
 * (parallel/group/branch/loop/map/pipeline/subworkflow) — `translateStages`'s
 * per-stage `kind: "parallel"` wrapper (id `stage-N`) for a `start()` call,
 * and `compileStepList`'s synthetic `kind: "group"` wrapper (id
 * `<id>__body`) for a multi-step map/pipeline body, both included. None of
 * these is "a real step" AIP-58 §5 cares about — the leaf steps inside them
 * each fire their own onStepStart/onStepComplete already (map/pipeline
 * items additionally indexed, `<id>[<idx>]`, by `withIndexedHooks` in
 * `@agentproto/workflow-runtime`) — so `onStepStart`/`onStepComplete` skip
 * any id in this set rather than recording a phantom extra row.
 */
function collectNonLeafStepIds(steps: readonly RuntimeStep[], acc: Set<string> = new Set()): Set<string> {
  for (const step of steps) {
    switch (step.kind) {
      case "parallel":
        acc.add(step.id)
        for (const branch of step.branches) collectNonLeafStepIds(branch.steps, acc)
        break
      case "group":
        acc.add(step.id)
        collectNonLeafStepIds(step.steps, acc)
        break
      case "map":
      case "pipeline":
        acc.add(step.id)
        break
      case "branch":
        acc.add(step.id)
        collectNonLeafStepIds(step.then, acc)
        if (step.otherwise) collectNonLeafStepIds(step.otherwise, acc)
        break
      case "loop":
        acc.add(step.id)
        collectNonLeafStepIds(step.body, acc)
        break
      case "subworkflow":
        acc.add(step.id)
        collectNonLeafStepIds(step.workflow.steps, acc)
        break
      default:
        break
    }
  }
  return acc
}

/**
 * AIP-58 §6 Journal — the always-on internal journal (see `internalJournal`
 * below) needs EVERY leaf `tool`/`agent` step to consult/populate the cache,
 * regardless of whatever `cacheable` value the caller (or a WORKFLOW.md
 * author) actually declared: a step nobody opted into caching still MUST
 * NOT be re-executed on `retry()` once it has already succeeded (README
 * "Re-running a failed run" / `run.retry`'s own doc comment — "no
 * re-execution" isn't conditional on the step's own `cacheable` flag). This
 * returns a STRUCTURAL COPY of `workflow` with `cacheable: true` forced onto
 * every `tool`/`agent` step (the only two kinds `isCacheEnabled` — in
 * `@agentproto/workflow-runtime`'s `run-workflow.ts` — ever consults);
 * composite/control-flow steps (`parallel`/`group`/`branch`/`loop`/
 * `subworkflow`/`map`/`pipeline`) have no `cacheable` concept of their own
 * (same posture the README's "Cache/replay interplay" section documents)
 * and are walked through unchanged, recursively. Only used for the
 * INTERNAL, per-run-lineage journal (see below) — a caller's OWN explicit
 * `cacheKey` keeps respecting each step's declared `cacheable` exactly as
 * before (this function is never applied to that path).
 */
function forceCacheableStep(step: RuntimeStep): RuntimeStep {
  switch (step.kind) {
    case "tool":
    case "agent":
      return { ...step, cacheable: true }
    case "parallel":
      return { ...step, branches: step.branches.map(b => ({ ...b, steps: b.steps.map(forceCacheableStep) })) }
    case "group":
      return { ...step, steps: step.steps.map(forceCacheableStep) }
    case "branch":
      return {
        ...step,
        then: step.then.map(forceCacheableStep),
        ...(step.otherwise ? { otherwise: step.otherwise.map(forceCacheableStep) } : {}),
      }
    case "loop":
      return { ...step, body: step.body.map(forceCacheableStep) }
    case "subworkflow":
      return { ...step, workflow: forceCacheableWorkflow(step.workflow) }
    case "map":
      return { ...step, body: (item, index, bindings) => forceCacheableStep(step.body(item, index, bindings)) }
    case "pipeline":
      return {
        ...step,
        stages: step.stages.map(
          stage => (item: unknown, index: number, prevOutput: unknown, bindings: Bindings) =>
            forceCacheableStep(stage(item, index, prevOutput, bindings)),
        ),
      }
    case "approval":
      return {
        ...step,
        ...(step.onApprove ? { onApprove: step.onApprove.map(forceCacheableStep) } : {}),
        ...(step.onReject ? { onReject: step.onReject.map(forceCacheableStep) } : {}),
      }
    default:
      // transform / artifact / suspend / gate — no cacheable concept.
      return step
  }
}

function forceCacheableWorkflow(workflow: RuntimeWorkflow): RuntimeWorkflow {
  return { ...workflow, steps: workflow.steps.map(forceCacheableStep) }
}

/**
 * AIP-58 §6 `run.retry` — copy a failed/cancelled run's `scratch/` and
 * `artifacts/` into its retry's (still non-existent) workspace, so steps
 * replayed from the journal find the files they wrote the first time
 * (a downstream gate reading `$run.workspace/draft.md` would otherwise fail
 * at once). The copy, not a shared directory, keeps §4's "two runs never
 * share a workspace": the original stays as it was. Symlinks are copied
 * verbatim so relative links inside `scratch/` stay inside the copy. A
 * failed copy removes the partial destination — the caller refuses the
 * retry rather than run it against half a workspace.
 */
function seedRetryWorkspace(
  origRoot: string | undefined,
  dest: RunWorkspacePaths,
): { ok: true } | { ok: false; message: string } {
  if (origRoot === undefined) return { ok: true }
  const src = runWorkspacePaths(dirname(origRoot), basename(origRoot))
  try {
    for (const [from, to] of [[src.scratch, dest.scratch], [src.artifactsDir, dest.artifactsDir]] as const) {
      if (existsSync(from)) cpSync(from, to, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true })
    }
    return { ok: true }
  } catch (err) {
    rmSync(dest.root, { recursive: true, force: true })
    return { ok: false, message: err instanceof Error ? err.message : String(err) }
  }
}

/**
 * AIP-58 §6 Journal lineage — a retry chain (a run, its retry, that retry's
 * own retry, …) shares ONE internal journal file, keyed by the chain's ROOT
 * runId, so a SECOND retry can still replay steps that only ever succeeded
 * in the very FIRST attempt. Walks `retryOf` pointers (persisted on
 * `WorkflowRun`, so this works after a daemon restart too, not just via the
 * in-memory `runs` map built fresh each process) up to a run with none.
 */
function resolveLineageRoot(retryOfOf: (runId: string) => string | undefined, runId: string): string {
  let current = runId
  const seen = new Set<string>([current])
  for (;;) {
    const next = retryOfOf(current)
    if (next === undefined || seen.has(next)) return current
    current = next
    seen.add(current)
  }
}

/**
 * AIP-58 §6 Journal — the always-on, per-run-lineage internal StepCache (see
 * `forceCacheableWorkflow` above): every `start()`/`startFromFile()` run
 * gets one, keyed by its own runId (a fresh lineage of one) — independent of
 * whether the caller ALSO supplied their own `cacheKey` (that existing,
 * caller-facing cache/cacheable mechanism is unaffected; see
 * `teeIntoInternalJournal` below for how the two coexist in one execution).
 * `retry()` reuses the SAME file (via `resolveLineageRoot`) so the entries a
 * `start()`/`startFromFile()` run already wrote are visible to its later
 * retries — REGARDLESS of whether that run used a caller `cacheKey`, a
 * forced-cacheable-everything internal-only pass, or neither (nothing
 * succeeded yet). Stored under the LINEAGE ROOT's own run-workspace
 * directory (`runWorkspacePaths(runsRoot, rootRunId).root/journal.json`) —
 * a sibling of that run's `scratch/`/`artifacts/`, sharing its "no
 * retention policy implemented yet" posture (`run-workspace.ts`'s own doc
 * comment). `undefined` only when persistence is off (no `runsRoot`/
 * workspace at all — most unit tests).
 */
function internalJournal(
  runsRoot: string | undefined,
  rootRunId: string,
): { cache: StepCache; cacheKey: string } | undefined {
  if (runsRoot === undefined) return undefined
  return {
    cache: createFileStepCache("journal", { dir: runWorkspacePaths(runsRoot, rootRunId).root }),
    cacheKey: "journal",
  }
}

/**
 * AIP-58 §6 Journal — when a caller ALSO supplies their own `cacheKey`, that
 * cache (`primary`) keeps governing GETs and the run's own cache-hit
 * behaviour exactly as before (unchanged semantics: only a step the author
 * declared `cacheable: true` ever reads/writes it — `workflow-runner.ts`
 * does NOT force `cacheable` in this branch, see `start`/`startFromFile`).
 * This wraps `primary` so every successful SET *also* lands in the
 * always-on `internal` journal (`internalJournal` above) — otherwise a run
 * started with an explicit `cacheKey` would write ONLY to that
 * caller-named, cross-run-shared cache file, and a later `retry()` (which
 * always addresses the internal journal, never the caller's named one)
 * would find nothing there and silently re-execute every step from
 * scratch, even ones that already succeeded.
 *
 * The incoming `key` is `@agentproto/workflow-runtime`'s own
 * `stepJournalKey` shape (`${cacheKey}\0${stepId}\0${kind}${suffix}`) — the
 * relayed write swaps everything up to the first NUL for `internal`'s own
 * cacheKey namespace (keeping `stepId`/`kind`/suffix identical), so
 * `retry()`'s fixed `cacheKey: "journal"` lookups land on it regardless of
 * what the caller's own cacheKey string was.
 */
function teeIntoInternalJournal(primary: StepCache, internal: { cache: StepCache; cacheKey: string }): StepCache {
  return {
    get: (key) => primary.get(key),
    set: async (key, entry) => {
      await primary.set(key, entry)
      const nul = key.indexOf("\u0000")
      const rest = nul === -1 ? key : key.slice(nul + 1)
      await internal.cache.set(`${internal.cacheKey}\u0000${rest}`, entry)
    },
  }
}

function findStepDef(defs: readonly WorkflowStage[], stepId: string): WorkflowStep | undefined {
  for (const def of defs) {
    const found = def.steps.find(s => s.label === stepId)
    if (found) return found
  }
  const m = MAP_ITEM_ID_RE.exec(stepId)
  return m ? findStepDef(defs, m[1]!) : undefined
}

// ── Factory ──────────────────────────────────────────────────────────

const DEFAULT_PERSIST_PATH = (): string =>
  join(agentprotoHome(), "workflow-runs.json")

// AIP-58 §2 owner-liveness — see `createWorkflowRunner`'s `leaseTtlMs`/
// `heartbeatIntervalMs` doc comments for the rationale behind these values.
/** Default {@link createWorkflowRunner}'s `resumeInterruptedDelayMs`. */
export const DEFAULT_RESUME_INTERRUPTED_DELAY_MS = 30_000
/** Default {@link createWorkflowRunner}'s `maxAutoResumes`. */
export const DEFAULT_MAX_AUTO_RESUMES = 3
const DEFAULT_LEASE_TTL_MS = 60_000
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
/** Floor between two full rewrites of the runs file for non-status changes. */
const DEFAULT_PERSIST_MIN_INTERVAL_MS = 2_000
/** Terminal runs kept as in-memory summaries (newest N / younger than the age). */
const DEFAULT_SUMMARY_MAX_COUNT = 500
const DEFAULT_SUMMARY_MAX_AGE_MS = 30 * 24 * 3_600_000
/** A parked approval older than this when the daemon restarts (or at a later
 *  sweep) is expired instead of kept forever. `0` disables expiry. */
const DEFAULT_APPROVAL_TTL_MS = 7 * 24 * 3_600_000
/** Finished runs of THIS process kept fully resident (newest N / younger than
 *  the age) before they are demoted to a summary + their per-run file. */
const DEFAULT_HOT_TERMINAL_MAX = 32
const DEFAULT_HOT_TERMINAL_AGE_MS = 10 * 60_000
const HYDRATED_CACHE_MAX = 16
/** Upper bound for resolving one spilled output back into `status full:true`. */
const RESOLVE_OUTPUT_MAX_BYTES = 64 * 1024 * 1024

// ── Persistence helpers (mirrors routine-runner.ts exactly) ──────────

/**
 * A stage's terminal status once every one of its steps has been resolved
 * to done/cancelled/skipped/failed on a CANCELLED run — `cancelled` unless
 * one of its steps genuinely `failed` (e.g. before the cancel landed), in
 * which case the stage stays `failed`: a cancel doesn't erase an earlier
 * real failure. Bug: both finalization paths below used to hardcode
 * `stage.status = "failed"` for a cancelled run's touched stage, so
 * `workflow_status` reported a `failed` stage under a `cancelled` run even
 * though every step in it was done/cancelled/skipped — nothing in the stage
 * had actually failed.
 */
function cancelledStageStatus(stage: WorkflowStageState): "cancelled" | "failed" {
  return stage.steps.some(s => s.status === "failed") ? "failed" : "cancelled"
}

/**
 * F44b: a run reload finds in a terminal status (already `cancelled` on
 * disk — e.g. `cancel()`'s synchronous status flip + `persist()` landed but
 * the daemon died before the run's own promise chain unwound into
 * `executeRunWorkflow`'s catch block, which is the only other place that
 * finalizes a `running`/`pending` step on cancel — or just corrected to
 * `failed` by the host-interrupted check above) must never leave a step
 * behind still `running`/`pending`: `workflow_status` would show a
 * cancelled/failed/done run with a step stuck forever (the reported bug).
 * Mirrors `executeRunWorkflow`'s own cancel finalization: `cancelled` ⇒
 * running→cancelled / pending→skipped; `failed`/`done` ⇒ both→failed with a
 * `host-interrupted` error, since neither ran to completion under a live
 * owner. Returns whether anything changed (so the caller knows to persist).
 */
function finalizeStuckSteps(run: WorkflowRun): boolean {
  if (run.status !== "cancelled" && run.status !== "failed" && run.status !== "done") return false
  const cancelled = run.status === "cancelled"
  const endedAt = run.endedAt ?? new Date().toISOString()
  let anyTouched = false
  for (const stage of run.stages) {
    let stageTouched = false
    for (const step of stage.steps) {
      if (step.status === "running") {
        delete step.phase
        step.endedAt = endedAt
        if (cancelled) {
          step.status = "cancelled"
        } else {
          step.status = "failed"
          step.error = "interrupted by daemon restart"
        }
        stageTouched = true
      } else if (step.status === "pending") {
        if (cancelled) {
          step.status = "skipped"
          step.skipReason = "run-cancelled"
        } else {
          step.status = "failed"
          step.endedAt = endedAt
          step.error = "interrupted by daemon restart"
        }
        stageTouched = true
      }
    }
    if (stageTouched) {
      anyTouched = true
      if (stage.status !== "done" && stage.status !== "failed") {
        stage.status = cancelled ? cancelledStageStatus(stage) : "failed"
      }
    }
  }
  return anyTouched
}

const isActiveStatus = (status: WorkflowRunStatus): boolean =>
  status === "running" || status === "awaiting-input" || status === "awaiting-approval" || status === "queued"

/** A terminal run with a step still `running`/`pending` — `finalizeStuckSteps`
 *  has something to fix. Checked on the slim header so a clean run is never
 *  loaded in full at boot. */
function hasStuckSteps(run: WorkflowRun): boolean {
  if (run.status !== "cancelled" && run.status !== "failed" && run.status !== "done") return false
  return run.stages.some(st => st.steps.some(s => s.status === "running" || s.status === "pending"))
}

/** Terminal-state a parked approval whose decision window has lapsed. */
function expireApprovalRecord(run: WorkflowRun, nowMs: number, ttlMs: number): void {
  const aa = run.awaitingApproval
  run.awaitingApproval = undefined
  run.status = "failed"
  run.errorCode = "approval-expired"
  run.error =
    `approval${aa ? ` "${aa.approvalId}" at step "${aa.stepId}"` : ""} expired: ` +
    `no decision within ${Math.round(ttlMs / 3_600_000)}h of being requested, and its execution cannot resume after a daemon restart`
  run.endedAt = run.endedAt ?? new Date(nowMs).toISOString()
  run.lease = undefined
  finalizeStuckSteps(run)
}

const approvalRequestedMs = (run: WorkflowRun): number =>
  Date.parse(run.awaitingApproval?.since ?? run.startedAt)

interface LoadedStore {
  /** Runs that stay resident: parked approvals / suspends (as slim envelopes). */
  runs: Map<string, RunState>
  /** Runs this boot just failed as `host-interrupted` whose workflow opted
   *  into `resumeOnRestart`, oldest first: the factory retries them. */
  resumable: string[]
  /** Every other run, as slim summaries — insertion order is oldest first. */
  summaries: Map<string, WorkflowRun>
}

/**
 * Boot: migrate the legacy single-file registry if present, then index the
 * per-run files from their one-line headers. Only a run that needs correcting
 * (interrupted by the restart, terminal with a stuck step) is read in full
 * and rewritten; every other run costs one small read and stays a summary.
 */
function loadStore(args: {
  persistPath: string
  dir: string
  runsRoot: string
  limits: WorkflowOutputLimits
  summaryMaxCount: number
  summaryMaxAgeMs: number
  approvalTtlMs: number
  nowMs: number
}): LoadedStore {
  const { persistPath, dir, runsRoot, limits } = args
  const runs = new Map<string, RunState>()
  const loaded: WorkflowRun[] = []
  const resumable: Array<{ runId: string; startedAt: string }> = []

  try {
    const migration = migrateLegacyRuns({ persistPath, dir, runsRoot, limits })
    if (migration) {
      console.warn(
        `[workflow-runner] migrated legacy ${persistPath}: ${migration.migrated} runs split into ${dir} ` +
          `(${(migration.legacyBytes / 1048576).toFixed(1)} MB -> ${(migration.newBytes / 1048576).toFixed(1)} MB, ` +
          `${migration.outputsSpilled} full outputs kept as artifact files` +
          `${migration.skipped > 0 ? `, ${migration.skipped} unusable records only in the backup` : ""}); ` +
          `original kept at ${migration.bakPath}`,
      )
    }
  } catch (err) {
    console.warn(
      `[workflow-runner] legacy runs migration failed (${err instanceof Error ? err.message : String(err)}); ` +
        `${persistPath} is left in place and will be retried on the next start`,
    )
  }

  for (const runId of listRunIds(dir)) {
    const file = runFilePath(dir, runId)!
    let run = readRunHeader(file)
    if (!run) continue
    // AIP-15 conformance rule 7 / AIP-58 §2 host-restart rule: a run parked
    // at a `kind: "suspend"` step carries a durable `awaitingSuspend` record
    // — keep it suspended so a matching resume can still land (the pending
    // entry is re-registered by the factory). Any other in-flight run
    // (running / awaiting-input without a suspend record) is `failed { code:
    // "host-interrupted" }` — the daemon restarted while it was running and
    // it was not durably parked.
    const parkedAtSuspend = run.status === "awaiting-input" && run.awaitingSuspend !== undefined
    // A `queued` run (concurrency cap) waited in this process's memory: the
    // restart dropped its place in the queue, so it never starts.
    const wasQueued = run.status === "queued"
    const interrupted =
      wasQueued || (!parkedAtSuspend && (run.status === "running" || run.status === "awaiting-input"))
    if (interrupted || hasStuckSteps(run)) {
      const full = readRunFull(file) ?? run
      if (interrupted) {
        full.status = "failed"
        full.error = wasQueued
          ? "queued run dropped by daemon restart before it started"
          : "interrupted by daemon restart"
        full.errorCode = "host-interrupted"
        full.endedAt = full.endedAt ?? new Date(args.nowMs).toISOString()
        full.lease = undefined
        createRunEventLog(full.runId, runsRoot).append({
          type: "run.failed",
          data: { code: "host-interrupted", message: full.error },
        })
        if (full.resumeOnRestart === true) resumable.push({ runId: full.runId, startedAt: full.startedAt })
      }
      // F44b: whether the run was ALREADY terminal on disk (e.g. `cancelled` —
      // see `finalizeStuckSteps`'s doc) or just corrected to `failed` above,
      // its steps must not be left `running`/`pending`.
      // No event is appended for the step correction: it is not a type of the
      // AIP-58 closed set, and the persisted run file carries the result.
      finalizeStuckSteps(full)
      try {
        writeFileAtomicSync(file, dir, serializeRunFile(full))
      } catch {
        // Best-effort — the correction is re-derived on the next boot.
      }
      run = slimRun(full)
    }
    // P1: a parked approval older than the TTL is expired at boot instead of
    // being kept (and re-registered) forever.
    if (
      run.status === "awaiting-approval" &&
      args.approvalTtlMs > 0 &&
      args.nowMs - approvalRequestedMs(run) > args.approvalTtlMs
    ) {
      const full = readRunFull(file) ?? run
      expireApprovalRecord(full, args.nowMs, args.approvalTtlMs)
      createRunEventLog(full.runId, runsRoot).append({
        type: "run.failed",
        data: { code: "approval-expired", message: full.error },
      })
      try {
        writeFileAtomicSync(file, dir, serializeRunFile(full))
      } catch {
        // Best-effort — expiry is re-derived on the next boot.
      }
      run = slimRun(full)
    }
    // WP-S: a run parked awaiting a human approval is NOT failed on reload —
    // its `awaitingApproval` record is durable. The runner re-registers the
    // pending item so the decision is still taken and ledgered (the run's
    // in-flight execution itself can't resume; see the reload resolver).
    // Only the slim envelope stays resident; the full record is re-read from
    // its per-run file when the decision lands.
    if (isActiveStatus(run.status)) {
      runs.set(run.runId, { run: maskedAwaiting(run), cancelled: false, abort: new AbortController(), stages: [], envelope: true })
    } else {
      loaded.push(maskedAwaiting(run))
    }
  }
  // A lease sidecar means nothing to a fresh process: no run is `running`
  // under an old owner any more.
  for (const runId of listLeaseRunIds(dir)) removeLeaseFileSync(dir, runId)

  loaded.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  const summaries = new Map<string, WorkflowRun>()
  const cutoff = args.summaryMaxAgeMs > 0 ? args.nowMs - args.summaryMaxAgeMs : Number.NEGATIVE_INFINITY
  for (const run of loaded.slice(Math.max(0, loaded.length - args.summaryMaxCount))) {
    if (Date.parse(run.endedAt ?? run.startedAt) < cutoff) continue
    summaries.set(run.runId, run)
  }
  resumable.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))
  return { runs, summaries, resumable: resumable.map(r => r.runId) }
}

function fireNotifyUrl(run: WorkflowRun): void {
  if (!run.notifyUrl) return
  void fetch(run.notifyUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: run.status === "cancelled" ? "workflow:cancelled" : run.status === "done" ? "workflow:done" : "workflow:failed",
      runId: run.runId,
      result: run.result,
    }),
    signal: AbortSignal.timeout(10_000),
  }).catch(() => undefined)
}

// ── Escalate suspend/resume ───────────────────────────────────────────

/** Locate a step by label across a run's stages — `-1, -1` when not found
 *  (e.g. `stepId` is undefined because the session wasn't spawned by a
 *  labelled step). `stepIndex` is the step's stable `index` field, not its
 *  array position: `markStepStarted` reorders steps into execution order
 *  (F31), so the two can differ. */
function findStepPosition(
  stages: readonly WorkflowStageState[],
  label: string | undefined,
): { stageIndex: number; stepIndex: number } {
  if (label !== undefined) {
    for (let si = 0; si < stages.length; si++) {
      const step = stages[si]!.steps.find(s => s.label === label)
      if (step) return { stageIndex: si, stepIndex: step.index }
    }
  }
  return { stageIndex: -1, stepIndex: -1 }
}

/**
 * F31: a step that starts moves ahead of every still-pending step, so the
 * steps array reads in EXECUTION order (started steps in start order, then
 * the not-yet-started ones in declaration order) — not declaration order
 * with dynamically-discovered map items tacked on at the end. The step's
 * `index` stays what it was (its stable handle, see `findStepPosition`).
 */
function moveToExecutionOrder(stage: WorkflowStageState, step: RoutineStepState): void {
  const from = stage.steps.indexOf(step)
  if (from === -1) return
  const firstPending = stage.steps.findIndex(s => s !== step && s.status === "pending")
  if (firstPending === -1 || firstPending > from) return
  stage.steps.splice(from, 1)
  stage.steps.splice(firstPending, 0, step)
}

/**
 * F34: attach a spawned agent session to its step row the moment the host
 * labels it, so a RUNNING agent step exposes its sessionId (previously only
 * filled once the whole run ended). A map/pipeline item spawns under its
 * body step's plain id (`clean`), while its row is indexed (`clean[0]`) —
 * the first running item row without a session yet takes it (items start
 * before they spawn, in order).
 */
function attachStepSession(run: WorkflowRun, stepId: string, sessionId: string): boolean {
  for (const stage of run.stages) {
    const exact = stage.steps.find(s => s.label === stepId)
    if (exact) {
      exact.sessionId = sessionId
      delete exact.phase
      return true
    }
  }
  for (const stage of run.stages) {
    const item = stage.steps.find(
      s =>
        s.status === "running" &&
        s.sessionId === undefined &&
        MAP_ITEM_ID_RE.exec(s.label)?.[1] === stepId,
    )
    if (item) {
      item.sessionId = sessionId
      delete item.phase
      return true
    }
  }
  return false
}

/** F34b: flag a running step row as `spawning` while its agent session is
 *  still coming up — `attachStepSession` clears it once the id lands. */
function markStepSpawning(run: WorkflowRun, stepKey: string): boolean {
  for (const stage of run.stages) {
    const row = stage.steps.find(s => s.label === stepKey)
    if (row) {
      if (row.status !== "running" || row.sessionId !== undefined) return false
      row.phase = "spawning"
      return true
    }
  }
  return false
}

/**
 * Build the `onEscalate` handler `SessionsRegistryAgentHost` calls instead of
 * failing an `escalate`-policy step fast: marks the run `awaiting-input`,
 * parks a resolver on `state.pendingResolve` for `WorkflowRunner.resolve()`
 * to fulfil, and times out the same way the retired RoutineRunner engine did.
 */
function createOnEscalate(
  state: RunState,
  persist: () => void,
): (
  sessionId: string,
  policy: Extract<RoutinePolicy, { awaiting: "escalate" }>,
  stepId: string | undefined,
) => Promise<string> {
  return async (sessionId, policy, stepId) => {
    const { stageIndex, stepIndex } = findStepPosition(state.run.stages, stepId)
    state.run.status = "awaiting-input"
    persist()
    try {
      return await new Promise<string>((resolve, reject) => {
        const timeoutMs = policy.timeoutMs ?? 300_000
        const timer = setTimeout(() => {
          state.pendingResolve = undefined
          reject(new Error(`step '${stepId ?? sessionId}' escalate timeout`))
        }, timeoutMs)
        state.pendingResolve = {
          stageIndex,
          stepIndex,
          resolver: (response: string) => {
            clearTimeout(timer)
            state.pendingResolve = undefined
            resolve(response)
          },
        }
      })
    } finally {
      if (state.run.status === "awaiting-input") state.run.status = "running"
      persist()
    }
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

function resolveStepSessionId(
  step: WorkflowStep,
  agents: SessionsRegistryAgentHost,
): string | undefined {
  if (step.sessionRef) {
    return agents.resolveByLabel(step.sessionRef)
  }
  // Fall through to the step's own label even when `adapter` is unset: a
  // compiled WORKFLOW.md whose entry declares `adapter` as a SELECTOR
  // function is erased to `adapter: undefined` in the stage mapping
  // (`collectStaticSteps` only keeps string adapters), but the host still
  // registered the spawned session under this step id — without this, such
  // steps reported no sessionId and callers fell back to fuzzy recovery.
  return agents.resolveByLabel(step.label)
}

/** Resolve every step's sessionId by LABEL rather than by (stage, index)
 *  position — a step discovered dynamically at run time (a map/pipeline
 *  item, or any step `runtimeWorkflowToStages` couldn't enumerate ahead of
 *  time) has no positional counterpart in `defs`, only a matching label. */
function fillStepStates(
  stages: WorkflowStageState[],
  defs: WorkflowStage[],
  agents: SessionsRegistryAgentHost,
): string[] {
  const sessionIds: string[] = []
  for (const stage of stages) {
    for (const stepState of stage.steps) {
      const stepDef = findStepDef(defs, stepState.label)
      const resolved = stepDef ? resolveStepSessionId(stepDef, agents) : agents.resolveByLabel(stepState.label)
      // Keep a session `attachStepSession` already recorded at spawn time
      // (F34) — a map item's indexed label never resolves here on its own.
      if (resolved !== undefined) stepState.sessionId = resolved
      if (stepState.sessionId) sessionIds.push(stepState.sessionId)
    }
  }
  return sessionIds
}

// ── App state ledger bridge (WP-Q) ───────────────────────────────────

/**
 * Resolve an app run's provenance: an explicit `appId` wins; otherwise the
 * workflow id is looked up across the installed-app registry and adopted
 * only when EXACTLY ONE installed app owns it (ambiguous/unknown ids stay
 * unattributed — a generic workflow id like "review" must not silently pin
 * itself to whichever app happens to be installed).
 */
function resolveAppProvenance(
  appRegistry: Pick<AppRegistry, "getApp" | "listApps"> | undefined,
  workflowId: string,
  explicit: { appId?: string; appRunId?: string; item?: string },
): { appId?: string; appRunId?: string; item?: string } {
  if (explicit.appId !== undefined || appRegistry === undefined) return explicit
  const owners = appRegistry.listApps().filter(a => a.workflows.some(w => w.id === workflowId))
  if (owners.length !== 1) return explicit
  return { ...explicit, appId: owners[0]!.appId }
}

/**
 * F25: `startFromFile`'s `cwd` default. An explicit caller `cwd` always
 * wins. Otherwise, when the workflow is owned by EXACTLY ONE installed app
 * (same ambiguity rule as {@link resolveAppProvenance}), agent steps (and
 * the run itself) default to that app's root — the same root #1395's
 * app-bundled cli drivers spawn under (`packages/app/src/
 * load-app-tools.ts`'s `resolveCliCwd`), so a workflow mixing `tool` and
 * `agent` steps sees one consistent cwd regardless of step kind.
 *
 * No owning app (or the workflow id is ambiguous/unowned) falls back to the
 * daemon's own active workspace (`~/.agentproto/workspaces.json`) — NEVER
 * straight to `process.cwd()` first, since a daemon started under a service
 * manager can have that at `/` (the original F25 bug: an agent step spawned
 * with cwd "/" and ran `find /`). `process.cwd()` is only the very last
 * resort, when no workspace is registered either, and even then a literal
 * "/" is swapped for the user's home directory rather than handed to a
 * spawn.
 */
async function resolveRunCwd(
  appRegistry: Pick<AppRegistry, "getApp" | "listApps"> | undefined,
  workflowId: string,
  explicitCwd: string | undefined,
): Promise<string> {
  if (explicitCwd !== undefined) return explicitCwd
  if (appRegistry !== undefined) {
    const owners = appRegistry.listApps().filter(a => a.workflows.some(w => w.id === workflowId))
    if (owners.length === 1) return owners[0]!.dir
  }
  try {
    const active = getActiveWorkspace(await loadWorkspacesConfig())
    if (active) return active.path
  } catch {
    // Unreadable/corrupt workspaces.json — fall through to the daemon's own
    // cwd rather than failing the run over a config-file read.
  }
  const daemonCwd = process.cwd()
  return daemonCwd === "/" ? homedir() : daemonCwd
}

/** Same `<runId>`/`<workflowId>`/`<isoDate>` interpolation
 *  `@agentproto/workflow-runtime`'s `checkOutputsFiles` applies — duplicated
 *  here because `publish()`'s destination default is resolved at the HOST
 *  layer, from the persisted `WorkflowRun.outputsFiles`, not from a live
 *  `RuntimeWorkflow` object. */
function interpolateFileContractPath(path: string, workflowId: string, runId: string): string {
  return path
    .replace(/<runId>/g, runId)
    .replace(/<workflowId>/g, workflowId)
    .replace(/<isoDate>/g, new Date().toISOString().slice(0, 10))
}

/** Static step-kind lookup for the `stage-started` payload — walks the
 *  compiled step graph by id. `map`/`pipeline` bodies are runtime
 *  functions with no static step list (see `collectAgentSteps`), so steps
 *  they produce resolve to `undefined` and the `kind` key is omitted. */
function findStepKind(steps: readonly RuntimeStep[], id: string): string | undefined {
  for (const step of steps) {
    if (step.id === id) return step.kind
    if (step.kind === "parallel") {
      for (const branch of step.branches) {
        const found = findStepKind(branch.steps, id)
        if (found !== undefined) return found
      }
    } else if (step.kind === "group") {
      const found = findStepKind(step.steps, id)
      if (found !== undefined) return found
    } else if (step.kind === "branch") {
      const thenKind = findStepKind(step.then, id)
      if (thenKind !== undefined) return thenKind
      if (step.otherwise) {
        const elseKind = findStepKind(step.otherwise, id)
        if (elseKind !== undefined) return elseKind
      }
    } else if (step.kind === "loop") {
      const found = findStepKind(step.body, id)
      if (found !== undefined) return found
    } else if (step.kind === "subworkflow") {
      const found = findStepKind(step.workflow.steps, id)
      if (found !== undefined) return found
    }
  }
  return undefined
}

/**
 * Best-effort app state ledger appender for one workflow run — the
 * runner-written side of the trame rule ("state is written only by the
 * daemon's ledger from gate results and approvals"): every append is
 * serialized through a promise chain so ledger order matches emission
 * order, and ANY failure (unknown app, invalid payload, fs error) logs a
 * warning and never fails the run.
 */
function createLedgerAppender(
  app: Pick<InstalledApp, "appId" | "dir" | "dataDir" | "stateDir">,
  appRunId: string | undefined,
  runId: string,
  item: string | undefined,
): {
  append: (input: Omit<AppStateEventInput, "by" | "appRunId" | "item"> & { by?: AppStateEventInput["by"] }) => void
  flush: () => Promise<void>
} {
  let chain: Promise<void> = Promise.resolve()
  const append = (
    input: Omit<AppStateEventInput, "by" | "appRunId" | "item"> & { by?: AppStateEventInput["by"] },
  ): void => {
    chain = chain
      .then(async () => {
        await appendAppStateEvent(app, {
          ...input,
          by: input.by ?? "runner",
          ...(appRunId !== undefined ? { appRunId } : {}),
          ...(item !== undefined ? { item } : {}),
        })
      })
      .catch((err: unknown) => {
        console.warn(
          `[workflow-runner] app ledger append failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
  }
  return { append, flush: () => chain }
}

// ── Output ceilings ──────────────────────────────────────────────────

/** Bound one value for the run record (per-step + per-run budget); the full
 *  serialized value goes to the spill sink. A run without `bounds` (persistence
 *  off) keeps its raw value. */
function boundForRun(state: RunState, value: unknown, ref: string, kind: "step" | "run"): unknown {
  const bounds = state.bounds
  if (!bounds || value === undefined) return value
  const { limits } = bounds
  const spent = state.outputBytes ?? 0
  const r = boundOutput(value, ref, {
    inlineBytes: kind === "run" ? limits.runOutputInlineBytes : limits.stepInlineBytes,
    previewChars: limits.previewChars,
    budgetLeft: kind === "run" ? limits.runOutputInlineBytes : Math.max(0, limits.runBudgetBytes - spent),
  })
  if (kind === "step") state.outputBytes = spent + r.spent
  if (r.spill !== undefined) bounds.spill(ref, r.spill)
  return r.stored
}

const clipForRun = (state: RunState, text: string): string =>
  state.bounds ? clipError(text, state.bounds.limits.errorChars) : text

// ── Background execution ─────────────────────────────────────────────

/**
 * Run one workflow execution and, whatever happens, stop advertising its
 * ledger drain afterwards: a stale `ledgerFlush` (an early throw before the
 * final drain) would keep `flushAppLedgers()` awaiting a finished run.
 */
async function executeRunWorkflow(...args: Parameters<typeof executeRunWorkflowBody>): Promise<void> {
  try {
    await executeRunWorkflowBody(...args)
  } finally {
    args[0].ledgerFlush = undefined
  }
}

async function executeRunWorkflowBody(
  state: RunState,
  runtimeWf: RuntimeWorkflow,
  agents: SessionsRegistryAgentHost,
  signal: AbortSignal,
  sessionEvents: SessionEventBus,
  cache?: StepCache,
  cacheKey?: string,
  input?: unknown,
  persist?: () => void,
  appRegistry?: Pick<AppRegistry, "getApp" | "listApps">,
  eventLog?: RunEventLog,
  lease?: { ownerId: string; heartbeatIntervalMs: number; now: () => Date; onRenew?: (state: RunState) => void },
  runsRoot?: string,
): Promise<void> {
  // AIP-58 §2 owner liveness: renew this run's lease on a timer for as long
  // as THIS process is actually driving it — `sweep()` orphans a run once
  // its lease goes stale, which (for a single in-process runner) only
  // happens once this interval stops firing, i.e. execution ended one way
  // or another. Cleared unconditionally below once execution is done.
  if (lease) {
    const renew = (): void => {
      if (!isActiveStatus(state.run.status)) return
      state.run.lease = { ownerId: lease.ownerId, heartbeatAt: lease.now().toISOString() }
      lease.onRenew?.(state)
    }
    renew()
    state.heartbeatTimer = setInterval(renew, lease.heartbeatIntervalMs)
  }

  // AIP-58 §4 — this run's own workspace paths (undefined `runsRoot` ⇒ no
  // workspace wired at all, e.g. a non-persisting test runner; `$run.workspace`
  // and `kind: "artifact"` steps are simply unavailable for that run).
  const workspacePaths = runsRoot !== undefined ? runWorkspacePaths(runsRoot, state.run.runId) : undefined
  const onArtifact = (entry: ArtifactEntry): void => {
    const list = state.run.artifacts ?? (state.run.artifacts = [])
    const idx = list.findIndex((a) => a.key === entry.key)
    if (idx === -1) list.push(entry)
    else list[idx] = entry
    persist?.()
    eventLog?.append({ stepId: entry.stepId, type: "step.artifact", data: entry })
  }

  // App state ledger bridge (WP-Q): when the run belongs to an installed
  // app, mirror the run's progress onto the app's ledger with `by: "runner"`
  // — stage-started / gate-report / stage-done / blocked — so the app's
  // stage board (`app_state_get`) reflects reality without any agent
  // self-certifying state. Best-effort: failures warn, never fail the run.
  const ledgerApp = state.run.appId !== undefined ? appRegistry?.getApp(state.run.appId) : undefined
  const ledger = ledgerApp
    ? createLedgerAppender(ledgerApp, state.run.appRunId, state.run.runId, state.run.item)
    : undefined
  const ledgerAppend = ledger?.append.bind(ledger)
  // Expose the ledger drain on the run state so `flush()` can wait it out:
  // the ledger is a separate async chain from the run files, so a caller
  // that wants "no app-ledger write is in flight" (a shutdown path, a test
  // cleanup) must be able to wait for it explicitly.
  if (ledger) state.ledgerFlush = ledger.flush
  // Steps that started but never completed — the blocked-event candidates
  // when the run throws (step failed / gate retries exhausted / aborted).
  const runningSteps = new Set<string>()
  const nonLeafStepIds = collectNonLeafStepIds(runtimeWf.steps)

  try {
    const { output: runOutput } = await runWorkflow({
      workflow: runtimeWf,
      agents,
      signal,
      cwd: state.cwd,
      workspaceSlug: state.workspaceSlug,
      ...(workspacePaths
        ? { workspace: workspacePaths.scratch, artifactsDir: workspacePaths.artifactsDir, runId: state.run.runId, onArtifact }
        : {}),
      input,
      ...(cache ? { cache, cacheKey } : {}),
      // WP-S — human-resolved approval steps: a `kind: "approval"` step parks
      // the run as "awaiting-approval" with a pending inbox entry, instead of
      // the engine's silent auto-approve. A human answers through
      // `resolveApproval` (wired to `workflow_escalation_resolve`'s approval
      // form); the decision lands on the app ledger (`kind: "approval"`,
      // `by: "human"`) per the trame rule.
      approve: createApproveHook({
        state,
        signal,
        sessionEvents,
        ...(persist ? { persist } : {}),
        ...(ledgerAppend ? { ledgerAppend } : {}),
        ...(state.approvalRequests ? { requests: state.approvalRequests } : {}),
        requester: state.run.callerSessionId !== undefined ? { sessionId: state.run.callerSessionId } : { operator: true },
      }),

      // AIP-15 rule 7 — durable suspend points: a `kind: "suspend"` step
      // parks the run as "awaiting-input" with a durable `awaitingSuspend`
      // record (persisted like `awaitingApproval`), instead of throwing
      // `WorkflowSuspendedError` and failing the run. An external event
      // resumes through `resumeSuspend` (workflow_escalation_resolve's
      // suspend form); after a daemon restart the run stays suspended and
      // the pending entry is re-registered below.
      resume: (req) =>
        new Promise<unknown>((resolve) => {
          const since = new Date().toISOString()
          state.run.status = "awaiting-input"
          state.run.awaitingSuspend = {
            stepId: req.stepId,
            on: [...req.on],
            since,
            ...(req.timeoutMs !== undefined ? { timeoutMs: req.timeoutMs } : {}),
            ...(req.onTimeout !== undefined ? { onTimeout: req.onTimeout } : {}),
          }
          persist?.()
          sessionEvents.emit({
            type: "workflow:suspended",
            runId: state.run.runId,
            stepId: req.stepId,
            on: [...req.on],
            ts: since,
          })
          eventLog?.append({ stepId: req.stepId, type: "step.suspended", data: { on: [...req.on] } })
          eventLog?.append({ type: "run.suspended", data: { stepId: req.stepId } })

          const onAbort = (): void => {
            finish(undefined)
          }
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          let unsubscribeEvents: (() => void) | undefined
          const finish = (payload: unknown): void => {
            if (settled) return
            settled = true
            if (timer !== undefined) clearTimeout(timer)
            unsubscribeEvents?.()
            signal.removeEventListener("abort", onAbort)
            state.pendingSuspend = undefined
            if (state.run.awaitingSuspend?.stepId === req.stepId) {
              state.run.awaitingSuspend = undefined
            }
            if (state.run.status === "awaiting-input") state.run.status = "running"
            persist?.()
            const ts = new Date().toISOString()
            sessionEvents.emit({
              type: "workflow:suspend-resumed",
              runId: state.run.runId,
              stepId: req.stepId,
              ts,
            })
            eventLog?.append({ stepId: req.stepId, type: "step.resumed", data: {} })
            eventLog?.append({ type: "run.resumed", data: { stepId: req.stepId } })
            resolve(payload)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          state.pendingSuspend = { stepId: req.stepId, resolve: finish }
          // AIP-15: resume only on an event matching `resume.on`.
          unsubscribeEvents = sessionEvents.onAny((ev) => {
            const matched = matchResumeOn(ev, req.on)
            if (matched) finish({ eventName: matched.eventName, eventPayload: matched.eventPayload })
          })
          if (req.timeoutMs !== undefined) {
            timer = setTimeout(() => finish(SUSPEND_TIMED_OUT), req.timeoutMs)
            timer.unref?.()
          }
        }),

      // AIP-58 §3(a) — an agent-backed step's session called
      // `run.requestInput` (the `run_request_input` MCP tool) before its
      // turn ended. Reuses the exact same durable-suspend mechanics as the
      // `resume` hook above (`state.pendingSuspend`/`awaitingSuspend`,
      // `workflow_escalation_resolve`'s suspend form, daemon-restart
      // re-registration) — only the STEP's own `suspend` record differs:
      // `{ reason: "input-required", prompt, schema? }` instead of `on[]`,
      // taken verbatim from the signal's own payload (never a heuristic
      // read of the turn's text). On resume, `execAgentStep` sends the
      // validated payload back to the SAME session as its next prompt and
      // re-applies the outcome rule — this hook only parks and resolves.
      onInputRequired: (req) =>
        new Promise<unknown>((resolve) => {
          const since = new Date().toISOString()
          const suspend = {
            reason: "input-required" as const,
            prompt: req.prompt,
            ...(req.schema !== undefined ? { schema: req.schema } : {}),
          }
          state.run.status = "awaiting-input"
          state.run.awaitingSuspend = { stepId: req.stepId, since, ...suspend }
          for (const stage of state.run.stages) {
            const step = stage.steps.find((s) => s.label === req.stepId)
            if (step) {
              step.suspend = suspend
              break
            }
          }
          persist?.()
          sessionEvents.emit({
            type: "workflow:suspended",
            runId: state.run.runId,
            stepId: req.stepId,
            ...suspend,
            ts: since,
          })
          eventLog?.append({ stepId: req.stepId, type: "step.suspended", data: suspend })
          eventLog?.append({ type: "run.suspended", data: { stepId: req.stepId, ...suspend } })

          const onAbort = (): void => {
            finish(undefined)
          }
          const finish = (payload: unknown): void => {
            signal.removeEventListener("abort", onAbort)
            state.pendingSuspend = undefined
            if (state.run.awaitingSuspend?.stepId === req.stepId) {
              state.run.awaitingSuspend = undefined
            }
            for (const stage of state.run.stages) {
              const step = stage.steps.find((s) => s.label === req.stepId)
              if (step) {
                step.suspend = undefined
                break
              }
            }
            if (state.run.status === "awaiting-input") state.run.status = "running"
            persist?.()
            const ts = new Date().toISOString()
            sessionEvents.emit({
              type: "workflow:suspend-resumed",
              runId: state.run.runId,
              stepId: req.stepId,
              ts,
            })
            eventLog?.append({ stepId: req.stepId, type: "step.resumed", data: {} })
            eventLog?.append({ type: "run.resumed", data: { stepId: req.stepId } })
            resolve(payload)
          }
          signal.addEventListener("abort", onAbort, { once: true })
          state.pendingSuspend = { stepId: req.stepId, resolve: finish }
        }),

      onGateReport: (ev: GateReportEvent) => {
        sessionEvents.emit({
          type: "workflow:gate-report",
          runId: state.run.runId,
          stepId: ev.stepId,
          ok: ev.ok,
          exitCode: ev.exitCode,
          report: ev.report,
          attempt: ev.attempt,
          ts: new Date().toISOString(),
        })
        ledgerAppend?.({
          stage: ev.stepId,
          kind: "gate-report",
          payload: {
            ok: ev.ok,
            exitCode: ev.exitCode,
            ...(ev.report !== undefined ? { report: ev.report } : {}),
            attempt: ev.attempt,
            runId: state.run.runId,
          },
        })
        // Best-effort: keep a matching WorkflowStageState row (if one is
        // ever surfaced for a gate step id) in sync too.
        for (const stage of state.run.stages) {
          const step = stage.steps.find((s) => s.label === ev.stepId)
          if (step) {
            step.gateReport = {
              ok: ev.ok,
              exitCode: ev.exitCode,
              report: boundForRun(state, ev.report, stepOutputRef(step.label, "gate"), "step") as typeof ev.report,
              attempt: ev.attempt,
            }
            persist?.()
            break
          }
        }
      },
      onAgentRetry: (ev) => {
        // An agent step's session died under it (transport, not content) and
        // the runtime is re-spawning a fresh one — AIP-58 `step.retrying`.
        eventLog?.append({
          stepId: ev.stepId,
          type: "step.retrying",
          data: {
            attempt: ev.attempt,
            maxAttempts: ev.maxAttempts,
            error: ev.error,
            delayMs: ev.delayMs,
            ...(ev.sessionId !== undefined ? { sessionId: ev.sessionId } : {}),
          },
        })
      },
      onStepStart: (stepId, info) => {
        const cached = info?.cached === true
        if (nonLeafStepIds.has(stepId)) return
        runningSteps.add(stepId)
        ledgerAppend?.({
          stage: stepId,
          kind: "stage-started",
          payload: {
            runId: state.run.runId,
            ...(() => {
              const kind = findStepKind(runtimeWf.steps, stepId)
              return kind !== undefined ? { kind } : {}
            })(),
          },
        })
        // Find and mark the step as running — or, for a step
        // `collectStaticSteps` couldn't enumerate ahead of time (a
        // map/pipeline fan-out item, id `base[idx]`), append it as a newly
        // DISCOVERED real step (AIP-58 §5 / F28: `workflow_status` shows
        // every step that actually ran, not just the statically-known ones).
        let found = false
        for (const stage of state.run.stages) {
          const step = stage.steps.find((s) => s.label === stepId)
          if (step) {
            found = true
            if (step.status === "pending") {
              step.status = "running"
              step.startedAt = new Date().toISOString()
              moveToExecutionOrder(stage, step)
            }
            if (cached) step.cached = true
            // Update stage status if it's still pending
            if (stage.status === "pending") {
              stage.status = "running"
            }
            break
          }
        }
        if (!found) {
          const stage = state.run.stages[state.run.stages.length - 1]
          if (stage) {
            const step: RoutineStepState = {
              index: stage.steps.reduce((max, s) => Math.max(max, s.index + 1), 0),
              label: stepId,
              status: "running",
              startedAt: new Date().toISOString(),
              ...(cached ? { cached: true } : {}),
            }
            stage.steps.push(step)
            moveToExecutionOrder(stage, step)
            if (stage.status === "pending") stage.status = "running"
          }
        }
        persist?.()
        eventLog?.append({ stepId, type: "step.started", data: cached ? { cached: true } : {} })
      },
      onStepComplete: (stepId, output, info) => {
        const cached = info?.cached === true
        if (nonLeafStepIds.has(stepId)) return
        runningSteps.delete(stepId)
        // Find and mark the step as done
        let doneStep: (typeof state.run.stages)[number]["steps"][number] | undefined
        for (const stage of state.run.stages) {
          const step = stage.steps.find((s) => s.label === stepId)
          if (step) {
            doneStep = step
            step.status = "done"
            delete step.phase
            step.endedAt = new Date().toISOString()
            step.output = boundForRun(state, output, stepOutputRef(step.label), "step")
            if (cached) step.cached = true
            // Extract sessionId from output if present
            if (output && typeof output === "object" && "sessionId" in output) {
              step.sessionId = (output as { sessionId: string }).sessionId
            }
            // Check if all steps in stage are done
            const allDone = stage.steps.every((s) => s.status === "done" || s.status === "skipped")
            if (allDone) {
              stage.status = "done"
            }
            persist?.()
            break
          }
        }
        // Ledger append regardless of whether the step is tracked in
        // `run.stages` — gate steps have no tracked row (collectStaticSteps
        // skips them) but must still reach the app's stage board.
        ledgerAppend?.({
          stage: stepId,
          kind: "stage-done",
          payload: {
            runId: state.run.runId,
            ...(() => {
              if (doneStep?.startedAt === undefined || doneStep?.endedAt === undefined) return {}
              const durationMs = Date.parse(doneStep.endedAt) - Date.parse(doneStep.startedAt)
              return Number.isFinite(durationMs) && durationMs >= 0 ? { durationMs } : {}
            })(),
          },
        })
        eventLog?.append({ stepId, type: "step.succeeded", data: cached ? { cached: true } : {} })
      },
      onStepSkipped: (stepId, info) => {
        // An untaken branch arm's step: surface it as `skipped` right when
        // the branch decides — never invisible, never a fabricated `done`.
        // Arm steps aren't listed up front (`collectStaticSteps` leaves
        // conditional steps out), so this usually appends a new row.
        // A fan-out item the spawn circuit breaker never started carries
        // why on its row — without it the skip reads like a branch decision.
        const skipReason = info.reason === "circuit-open" ? `circuit-open: ${info.message ?? ""}` : undefined
        let row: RoutineStepState | undefined
        for (const stage of state.run.stages) {
          row = stage.steps.find((s) => s.label === stepId)
          if (row) break
        }
        if (row) {
          if (row.status === "pending") {
            row.status = "skipped"
            if (skipReason !== undefined) row.skipReason = skipReason
          }
        } else {
          const stage = state.run.stages[state.run.stages.length - 1]
          if (stage) {
            row = {
              index: stage.steps.reduce((max, s) => Math.max(max, s.index + 1), 0),
              label: stepId,
              status: "skipped",
              ...(skipReason !== undefined ? { skipReason } : {}),
            }
            // Ahead of the still-pending steps, so the list keeps reading in
            // execution order (same placement a starting step gets).
            const firstPending = stage.steps.findIndex((s) => s.status === "pending")
            if (firstPending === -1) stage.steps.push(row)
            else stage.steps.splice(firstPending, 0, row)
          }
        }
        persist?.()
        eventLog?.append({
          stepId,
          type: "step.skipped",
          data: {
            reason: info.reason,
            branchId: info.branchId,
            ...(info.message !== undefined ? { message: info.message } : {}),
          },
        })
      },
      onStepFailed: (stepId, info) => {
        // A step inside a tolerant (`onError: "collect"`) fan-out item threw:
        // the run goes on, so this is the step's only terminal signal — fail
        // its row with the error instead of leaving it `running` until the
        // run's success close-out calls it `done`.
        runningSteps.delete(stepId)
        if (!nonLeafStepIds.has(stepId)) {
          let row: RoutineStepState | undefined
          for (const stage of state.run.stages) {
            row = stage.steps.find((s) => s.label === stepId)
            if (row) break
          }
          if (!row) {
            const stage = state.run.stages[state.run.stages.length - 1]
            if (stage) {
              row = {
                index: stage.steps.reduce((max, s) => Math.max(max, s.index + 1), 0),
                label: stepId,
                status: "failed",
              }
              stage.steps.push(row)
            }
          }
          if (row) {
            row.status = "failed"
            delete row.phase
            row.endedAt = new Date().toISOString()
            row.error = info.error
          }
          persist?.()
        }
        ledgerAppend?.({
          stage: stepId,
          kind: "blocked",
          payload: { reason: info.error, runId: state.run.runId },
        })
        eventLog?.append({ stepId, type: "step.failed", data: { message: info.error } })
      },
    })

    // A tolerant fan-out returns what it has when the run is cancelled: as the
    // last step, it must not turn the cancelled run into a success.
    if (signal.aborted) throw new Error("run cancelled")

    // Success — close out every stage/step. A step that started but whose
    // completion was never observed is done (fallback for any missed hook);
    // one that never started at all (an untaken branch arm, F31/F22) is
    // `skipped`, never a fabricated `done`; one a tolerant fan-out already
    // failed (`onStepFailed`) stays `failed`.
    for (const stage of state.run.stages) {
      if (stage.status !== "done") stage.status = "done"
      for (const step of stage.steps) {
        if (step.status === "pending") {
          step.status = "skipped"
        } else if (step.status === "running") {
          step.status = "done"
          step.endedAt = new Date().toISOString()
        }
      }
    }
    state.run.status = "done"
    state.run.endedAt = new Date().toISOString()
    if (runOutput !== undefined) state.run.output = boundForRun(state, runOutput, RUN_OUTPUT_REF, "run")

    const sessionIds = fillStepStates(state.run.stages, state.stages, agents)
    if (sessionIds.length > 0) state.run.result = { sessionIds }
    eventLog?.append({ type: "run.succeeded", data: {} })
  } catch (err) {
    const blockedReason = signal.aborted ? "run aborted" : err instanceof Error ? err.message : String(err)
    for (const stepId of runningSteps) {
      ledgerAppend?.({
        stage: stepId,
        kind: "blocked",
        payload: { reason: blockedReason, runId: state.run.runId },
      })
    }
    if (signal.aborted) {
      // `run.cancelled` is emitted by `cancel()` itself (the only caller
      // that ever aborts `signal`) — not here, to avoid a duplicate event.
      //
      // The engine stops dispatching new steps once cancelled
      // (`run-workflow.ts`'s entry guard on every step, `WorkflowCancelledError`)
      // but a step already `running` when the abort landed doesn't always
      // call back into `onStepFailed` on its way out (a tolerant fan-out
      // item does; a top-level step's rejection just unwinds straight to
      // THIS catch) — so this is the one place a `running` row is ever
      // resolved to a terminal status on a cancelled run. Without it the
      // row (and its stage) stays `running` forever: the reported bug,
      // `workflow_status` showing a `cancelled` run with a step that never
      // stops. A `pending` row (never even started — the entry guard caught
      // it, or a later stage was never reached) is `skipped`, not `cancelled`
      // — it never ran at all.
      const endedAt = new Date().toISOString()
      for (const stage of state.run.stages) {
        let stageTouched = false
        for (const step of stage.steps) {
          if (step.status === "running") {
            step.status = "cancelled"
            step.endedAt = endedAt
            delete step.phase
            stageTouched = true
            eventLog?.append({ stepId: step.label, type: "step.failed", data: { message: "run cancelled", code: "cancelled" } })
          } else if (step.status === "pending") {
            step.status = "skipped"
            step.skipReason = "run-cancelled"
            stageTouched = true
            eventLog?.append({ stepId: step.label, type: "step.skipped", data: { reason: "run-cancelled" } })
          }
        }
        if (stageTouched || stage.status === "running") stage.status = cancelledStageStatus(stage)
      }
      runningSteps.clear()
      state.run.status = "cancelled"
      state.run.endedAt = endedAt
    } else {
      const errMsg = clipForRun(state, err instanceof Error ? err.message : String(err))
      state.run.status = "failed"
      state.run.error = errMsg
      state.run.endedAt = new Date().toISOString()
      // AIP-58 §10: a structured outcome-rule failure carries its own error
      // code onto the run record, and — when the heuristic matched — a
      // `hint` onto the specific step that failed (never onto every step in
      // the stage; the hint is per-step evidence, not a run-wide fact).
      let errorCode: string | undefined
      if (err instanceof StepOutcomeError) {
        errorCode = err.code
        state.run.errorCode = err.code
        if (err.hint) {
          for (const stage of state.run.stages) {
            const step = stage.steps.find((s) => s.label === err.stepId)
            if (step) {
              step.hint = err.hint
              break
            }
          }
        }
      } else if (err instanceof MissingArtifactError) {
        // AIP-58 §4/§10 — a declared `outputsFiles.<key>` never materialized.
        errorCode = err.code
        state.run.errorCode = err.code
      }

      // A structured outcome failure (StepOutcomeError / MissingArtifactError)
      // names exactly which step failed; any other error fails every step
      // that was still running when it landed (`runningSteps`, above).
      const failedStepIds =
        err instanceof StepOutcomeError
          ? [err.stepId]
          : err instanceof MissingArtifactError && err.stepId !== undefined
            ? [err.stepId]
            : [...runningSteps]

      // F29: project the failure onto the steps it actually hit — the SAME
      // steps the event log records `step.failed` for below. A step that
      // already succeeded stays `done`; one that never started stays
      // `pending` (a later stage never reached is untouched). Only a failed
      // step carries the error; an in-flight sibling of a structured
      // outcome failure is failed WITHOUT a copy of someone else's error.
      const failedSet = new Set(failedStepIds)
      const endedAt = new Date().toISOString()
      for (const stage of state.run.stages) {
        let stageFailed = false
        for (const step of stage.steps) {
          const itemBase = MAP_ITEM_ID_RE.exec(step.label)?.[1]
          const hit =
            failedSet.has(step.label) ||
            (step.status === "running" && itemBase !== undefined && failedSet.has(itemBase))
          if (hit) {
            step.status = "failed"
            step.endedAt = endedAt
            step.error = errMsg
            stageFailed = true
          } else if (step.status === "running") {
            step.status = "failed"
            step.endedAt = endedAt
            stageFailed = true
          }
        }
        if (stageFailed || stage.status === "running") stage.status = "failed"
      }

      // Resolve step sessionIds on FAILURE too — previously only the success
      // path did this, so a run whose agent session spawned and then errored
      // reported failed steps with NO sessionId, leaving callers (e.g. the CI
      // driver) blind: no handle to `agent_output` the dead session's last
      // words. The host's label map is populated at spawn time, so any
      // session that got as far as spawning resolves here.
      const sessionIds = fillStepStates(state.run.stages, state.stages, agents)
      if (sessionIds.length > 0) state.run.result = { sessionIds }

      for (const stepId of failedStepIds) {
        eventLog?.append({
          stepId,
          type: "step.failed",
          data: { message: errMsg, ...(errorCode !== undefined ? { code: errorCode } : {}) },
        })
      }
      runningSteps.clear()
      eventLog?.append({
        type: "run.failed",
        data: { message: errMsg, ...(errorCode !== undefined ? { code: errorCode } : {}) },
      })
    }
  }

  // Execution is over one way or another — the lease is no longer this
  // process's to renew (a terminal run has no owner; §2 only requires one
  // for `running`).
  if (state.heartbeatTimer) {
    clearInterval(state.heartbeatTimer)
    state.heartbeatTimer = undefined
  }
  state.run.lease = undefined
  // A spawn the run ended under (cancel, failure) never attached a session —
  // don't leave its row claiming it's still `spawning`.
  for (const stage of state.run.stages) {
    for (const step of stage.steps) delete step.phase
  }

  // Persist the terminal transition BEFORE the (possibly slow) ledger drain:
  // `status()`/`waitStatus` can observe the in-memory terminal status as soon
  // as it is set, and `flush()` must then see the run-file write and lease
  // removal already queued. Persisting only in the caller's `.then()` left a
  // window where `flush()` resolved with the lease sidecar still present.
  persist?.()

  // Drain the ledger append queue so the persisted record reflects it too.
  // Until it lands, `flushAppLedgers()` waits on it through `ledgerFlush`.
  if (ledger) await ledger.flush()

  fireNotifyUrl(state.run)
}

/**
 * AIP-15 `resume.on`: an event matches when its bus `type` is named in `on`.
 * Matching is by event name only (no run or session correlation), so every run
 * waiting on the same name resumes on the same event. `eventPayload` is the
 * event's `data` when it has one, else the event without its `type` and `ts`.
 */
function matchResumeOn(
  ev: SessionEvent,
  on: readonly string[],
): { eventName: string; eventPayload: unknown } | undefined {
  if (!on.includes(ev.type)) return undefined
  const { type: _type, ts: _ts, ...rest } = ev as SessionEvent & { ts?: unknown; data?: unknown }
  return { eventName: ev.type, eventPayload: "data" in rest && rest.data !== undefined ? rest.data : rest }
}

export function createWorkflowRunner(opts: {
  registry: SessionsRegistry
  sessionEvents: SessionEventBus
  resolveAgentAdapter: AgentAdapterResolver
  webhookNotifier?: WebhookNotifier
  /** Sandbox provider resolver for `sandbox`-carrying agent steps — the same
   *  resolver `agent_start.sandbox` uses. Omitted ⇒ a sandbox step fails
   *  loudly (never a silent host spawn). */
  resolveSandboxProvider?: SandboxProviderResolver
  /** The daemon's own plain `/mcp` gateway URL — agent-step sessions get it
   *  mounted (scoped to the agent's declared tools when it declares any), so
   *  a step can call daemon tools the same way an `agent_start` child can.
   *  See `agentStepMcpServers`. Omitted ⇒ no gateway mount. */
  daemonMcpUrl?: string
  /** The daemon's own workspace root — kept out of reach of app-workflow
   *  sessions (their fs boundary hides it; see `app-boundary.ts`). */
  daemonWorkspace?: string
  /** Operator-granted read-only paths per app id (`apps.readGrants`). Omitted ⇒ none. */
  appReadGrants?: AppReadGrantResolver
  /** Absolute path for the persistence file. Defaults to ~/.agentproto/workflow-runs.json */
  persistPath?: string
  /** Enable filesystem persistence. Defaults to `true` when `persistPath` is
   *  explicitly supplied, `false` otherwise — mirrors routine-runner.ts. */
  persist?: boolean
  /** Root directory for AIP-58 §5 per-run event logs
   *  (`<runsRoot>/<runId>/events.jsonl`). Defaults to `~/.agentproto/runs`.
   *  Only written when persistence (above) is on — mirrors `persistPath`'s
   *  own opt-in-for-tests posture. */
  runsRoot?: string
  /**
   * Compile a loaded {@link WorkflowHandle} into a {@link RuntimeWorkflow}.
   * Required for `startFromFile` when the WORKFLOW.md contains declarative
   * tool/map/parallel/etc steps; omitted/unsupported workflows return an error.
   * `workflowMdPath` is `startFromFile`'s own `args.path` — the WORKFLOW.md
   * file actually loaded for this run (F40: lets the callback resolve a
   * `kind:"tool"` step's driver scripts from THIS file's own location
   * instead of always the `app_install` registry's dir, so a WORKFLOW.md run
   * from a worktree copy of an app doesn't silently execute the installed
   * copy's scripts).
   */
  compileWorkflow?: (handle: WorkflowHandle, workflowMdPath: string, launchers?: WorkflowRun["launchers"], callerApp?: WorkflowRun["callerApp"]) => RuntimeWorkflow | Promise<RuntimeWorkflow>
  /**
   * Installed-app registry — enables the app state ledger bridge: when a
   * run's workflow id is owned by exactly one installed app (or `appId` is
   * passed explicitly), the runner mirrors stage progress onto that app's
   * ledger (`<stateDir>/events.jsonl`, `by: "runner"`). Omitted ⇒ no
   * ledger writes, behaviour unchanged.
   */
  appRegistry?: Pick<AppRegistry, "getApp" | "listApps" | "hostRelease">
  /** Stable id for THIS process/instance, stamped onto every lease this
   *  runner takes out (`WorkflowRun.lease.ownerId`). Defaults to a fresh
   *  `randomUUID()` per runner — override only to simulate a specific owner
   *  in a test. */
  ownerId?: string
  /** AIP-58 §2 lease TTL — a `running` run's lease older than this with no
   *  renewal is `orphaned` by `sweep()`. Defaults to 60s: long enough that a
   *  couple of missed heartbeats (see `heartbeatIntervalMs`) don't
   *  false-positive on ordinary scheduling jitter, short enough that a
   *  genuinely dead owner doesn't stay "running" for hours (open question in
   *  the spec itself — this is the reference implementation's deliberate
   *  choice, not a normative value). */
  leaseTtlMs?: number
  /** How often an in-flight run's lease is renewed. Defaults to 15s — a
   *  quarter of the default TTL, so a run survives one or two missed
   *  renewals before `sweep()` would call it orphaned. */
  heartbeatIntervalMs?: number
  /** Minimum gap between two full rewrites of the runs file for changes that
   *  don't alter any run's status (step progress, lease renewals). Status
   *  changes always flush at once. Default 2s; `0` writes on every change. */
  persistMinIntervalMs?: number
  /** Output ceilings applied before a run record is persisted / kept in
   *  memory (see {@link WorkflowOutputLimits}). Persisting runners only. */
  outputLimits?: Partial<WorkflowOutputLimits>
  /** Terminal runs kept as in-memory summaries: newest N … */
  summaryMaxCount?: number
  /** … and no older than this. Older runs stay on disk and are lazy-loaded
   *  by `status()`. */
  summaryMaxAgeMs?: number
  /** Expire a parked approval older than this (ms) after a restart. 0 = never. */
  approvalTtlMs?: number
  /** The approvals engine's view of parked approval steps (a request the same answer can come through). Absent: the tool door only. */
  approvalRequests?: WorkflowRequests
  /** Finished runs kept fully resident (count / age) before demotion. */
  hotTerminalMax?: number
  hotTerminalAgeMs?: number
  /** Clock override for lease timestamps AND `sweep()`'s "now" — tests only;
   *  defaults to `() => new Date()`. */
  now?: () => Date
  /** Retry, after boot, every run the restart interrupted whose workflow set
   *  `resumeOnRestart: true` (see {@link WorkflowRun.resumeOnRestart}).
   *  Default true; persisting runners only (nothing is reloaded otherwise). */
  resumeInterruptedRuns?: boolean
  /** Wait this long after boot before those retries, so the host finishes
   *  wiring its tools first. Default {@link DEFAULT_RESUME_INTERRUPTED_DELAY_MS}. */
  resumeInterruptedDelayMs?: number
  /** Stop auto-resuming a lineage once this many runs in a row ended
   *  `host-interrupted` (a run that dies with the daemon every time must not
   *  loop). Default {@link DEFAULT_MAX_AUTO_RESUMES}. */
  maxAutoResumes?: number
}): WorkflowRunner {
  const { registry, sessionEvents, resolveAgentAdapter, compileWorkflow } = opts
  const persistPath = opts.persistPath ?? DEFAULT_PERSIST_PATH()
  const shouldPersist = opts.persist ?? (opts.persistPath !== undefined)
  const runsRoot = opts.runsRoot ?? DEFAULT_RUNS_ROOT()
  const ownerId = opts.ownerId ?? randomUUID()
  const leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS
  const heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
  const now = opts.now ?? (() => new Date())

  // App boundary for a run's agent-step sessions: only runs attributed to an
  // installed app get one (read-only app source, writable run workspace +
  // app data dir). An operator-chosen `cwd` outside the app is readable.
  const boundaryForRun = (run: WorkflowRun): AppBoundary | undefined => {
    if (run.appId === undefined || opts.appRegistry === undefined) return undefined
    const app = opts.appRegistry.getApp(run.appId)
    if (!app) return undefined
    const appDir = resolvePath(app.dir)
    // A cwd that merely defaulted to the daemon workspace (F25 fallback) is
    // never widened into a readable zone.
    const extraReadOnly =
      run.cwd !== undefined &&
      !isPathWithin(resolvePath(run.cwd), appDir) &&
      (opts.daemonWorkspace === undefined || resolvePath(run.cwd) !== resolvePath(opts.daemonWorkspace))
        ? [resolvePath(run.cwd)]
        : []
    return buildAppBoundary({
      app,
      ...(run.workspace !== undefined ? { runWorkspace: run.workspace } : {}),
      extraReadOnly,
      ...(opts.appReadGrants !== undefined ? { readGrants: opts.appReadGrants(app.appId) } : {}),
      ...(opts.daemonWorkspace !== undefined ? { daemonWorkspace: opts.daemonWorkspace } : {}),
    })
  }

  // The owning app's RESOLVED data dir for a run's step sessions (AIP-53
  // data plan): stamped as AGENTPROTO_APP_DATA_DIR on every agent-step
  // session the run spawns - the same path the `app_data_*` plane resolves
  // against, never a hard-coded `<appDir>/data`. Same conditions as
  // `boundaryForRun`: only a run an installed app owns gets one.
  const appDataDirForRun = (run: WorkflowRun): string | undefined => {
    if (run.appId === undefined || opts.appRegistry === undefined) return undefined
    const app = opts.appRegistry.getApp(run.appId)
    if (!app) return undefined
    return appDataDir(app)
  }

  // ── Persistence: one file per run, dirty-only, asynchronous ─────────
  //
  // `<persistPath minus .json>/<runId>.jsonl` (see workflow-run-store.ts).
  // Resident: active runs, parked-approval envelopes, the newest few finished
  // runs (`runs`); everything else is a slim summary (`summaries`, count/age
  // capped) and is lazy-loaded from its file on `status()`.
  const outputLimits: WorkflowOutputLimits = { ...DEFAULT_OUTPUT_LIMITS, ...(opts.outputLimits ?? {}) }
  const storeDir = runStoreDir(persistPath)
  const summaryMaxCount = opts.summaryMaxCount ?? DEFAULT_SUMMARY_MAX_COUNT
  const summaryMaxAgeMs = opts.summaryMaxAgeMs ?? DEFAULT_SUMMARY_MAX_AGE_MS
  const approvalTtlMs = opts.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS
  const hotTerminalMax = opts.hotTerminalMax ?? DEFAULT_HOT_TERMINAL_MAX
  const hotTerminalAgeMs = opts.hotTerminalAgeMs ?? DEFAULT_HOT_TERMINAL_AGE_MS

  const loaded = shouldPersist
    ? loadStore({
        persistPath,
        dir: storeDir,
        runsRoot,
        limits: outputLimits,
        summaryMaxCount,
        summaryMaxAgeMs,
        approvalTtlMs,
        nowMs: now().getTime(),
      })
    : { runs: new Map<string, RunState>(), summaries: new Map<string, WorkflowRun>(), resumable: [] }
  const runs = loaded.runs
  const summaries = loaded.summaries
  const hydrated = new Map<string, WorkflowRun>()

  const isTerminalStatus = (status: WorkflowRunStatus): boolean => !isActiveStatus(status)

  // Serial async write chain: spills, then run files, then lease sidecars,
  // then compaction — a pointer never lands before its target.
  let writeChain: Promise<void> = Promise.resolve()
  let disposed = false
  let disposal: Promise<void> | undefined
  const enqueue = (job: () => Promise<void> | void): void => {
    if (disposed) return
    writeChain = writeChain.then(job).catch((err: unknown) => {
      console.warn(`[workflow-runner] persist failed: ${err instanceof Error ? err.message : String(err)}`)
    })
  }
  const dirty = new Map<string, RunState>()
  /** Run-file snapshots queued on the write chain and not yet on disk, so the
   *  exit handler can land them synchronously. */
  const pendingWrites = new Map<string, string>()
  const persistMinIntervalMs = opts.persistMinIntervalMs ?? DEFAULT_PERSIST_MIN_INTERVAL_MS
  let lastFlushAt = 0
  let trailingFlush: ReturnType<typeof setTimeout> | undefined

  const spillSinkFor = (state: RunState) => (ref: string, text: string): void => {
    const queue = state.spillQueue ?? (state.spillQueue = new Map())
    queue.set(ref, text)
    const runId = state.run.runId
    enqueue(async () => {
      try {
        await writeSpill(runsRoot, runId, ref, text)
      } finally {
        queue.delete(ref)
      }
    })
  }
  const attachBounds = (state: RunState): void => {
    if (shouldPersist) state.bounds = { limits: outputLimits, spill: spillSinkFor(state) }
  }

  /** Lease heartbeat: rewrite ONLY the run's tiny sidecar — never the run file. */
  const writeLeaseSidecar = (state: RunState): void => {
    if (!shouldPersist) return
    const lease = state.run.lease
    if (!lease) return
    const runId = state.run.runId
    enqueue(() => {
      if (isTerminalStatus(state.run.status) || !state.run.lease) return
      return writeLeaseFile(storeDir, runId, { ownerId: lease.ownerId, heartbeatAt: lease.heartbeatAt })
    })
  }

  const demote = (state: RunState): void => {
    runs.delete(state.run.runId)
    summaries.delete(state.run.runId)
    summaries.set(state.run.runId, slimRun(state.run))
  }
  const trimSummaries = (): void => {
    const cutoff = summaryMaxAgeMs > 0 ? now().getTime() - summaryMaxAgeMs : Number.NEGATIVE_INFINITY
    for (const [id, run] of summaries) {
      if (summaries.size > summaryMaxCount || Date.parse(run.endedAt ?? run.startedAt) < cutoff) summaries.delete(id)
      else break
    }
  }
  /** Demote finished runs beyond the hot window. Runs on the write chain, i.e.
   *  after the files it demotes have landed. */
  const compactMemory = (): void => {
    const nowMs = now().getTime()
    const finished: RunState[] = []
    for (const state of runs.values()) {
      if (!isTerminalStatus(state.run.status) || dirty.has(state.run.runId)) continue
      if (state.heartbeatTimer || state.agents || state.persistedStatus !== state.run.status) continue
      finished.push(state)
    }
    finished.sort((a, b) => Date.parse(b.run.endedAt ?? b.run.startedAt) - Date.parse(a.run.endedAt ?? a.run.startedAt))
    finished.forEach((state, i) => {
      const age = nowMs - Date.parse(state.run.endedAt ?? state.run.startedAt)
      if (i >= hotTerminalMax || age > hotTerminalAgeMs) demote(state)
    })
    trimSummaries()
  }

  const flushDirty = (): void => {
    if (trailingFlush) {
      clearTimeout(trailingFlush)
      trailingFlush = undefined
    }
    if (dirty.size === 0) return
    lastFlushAt = Date.now()
    const batch = [...dirty.values()]
    dirty.clear()
    for (const state of batch) {
      const run = state.run
      const file = runFilePath(storeDir, run.runId)
      if (file === undefined) continue
      // Serialized NOW (a consistent snapshot, bounded in size); written later.
      const text = serializeRunFile(run)
      state.persistedStatus = run.status
      const parkedOrDone = run.status !== "running"
      pendingWrites.set(file, text)
      enqueue(async () => {
        try {
          await writeFileAtomic(file, storeDir, text)
          if (parkedOrDone) await removeLeaseFile(storeDir, run.runId)
        } finally {
          if (pendingWrites.get(file) === text) pendingWrites.delete(file)
        }
      })
    }
    enqueue(compactMemory)
  }

  /** Make sure a record that was loaded as a slim envelope is the full one
   *  before anything mutates (and re-persists) it. */
  const ensureFull = (state: RunState): void => {
    if (!state.envelope) return
    state.envelope = false
    hydrated.delete(state.run.runId)
    const file = runFilePath(storeDir, state.run.runId)
    const full = maskedAwaiting(file !== undefined ? readRunFull(file) : undefined)
    if (full) state.run = full
  }

  const markDirty = (state: RunState): void => {
    if (!shouldPersist) return
    ensureFull(state)
    dirty.set(state.run.runId, state)
    if (persistMinIntervalMs <= 0 || state.persistedStatus !== state.run.status) return flushDirty()
    const wait = lastFlushAt + persistMinIntervalMs - Date.now()
    if (wait <= 0) return flushDirty()
    if (!trailingFlush) {
      trailingFlush = setTimeout(flushDirty, wait)
      trailingFlush.unref?.()
    }
  }

  let onExit: (() => void) | undefined
  if (shouldPersist) {
    // Last-chance synchronous drain: dirty runs and any spill still queued.
    onExit = () => {
      try {
        for (const [file, text] of pendingWrites) writeFileAtomicSync(file, storeDir, text)
        for (const state of dirty.values()) {
          const file = runFilePath(storeDir, state.run.runId)
          if (file !== undefined) writeFileAtomicSync(file, storeDir, serializeRunFile(state.run))
        }
        for (const state of runs.values()) {
          for (const [ref, text] of state.spillQueue ?? []) {
            const target = spillFilePath(runsRoot, state.run.runId, ref)
            if (target !== undefined) writeFileAtomicSync(target, dirname(target), text)
          }
        }
      } catch {
        // Best-effort at exit.
      }
    }
    process.once("exit", onExit)
  }

  const loadFull = (runId: string): WorkflowRun | undefined => {
    const state = runs.get(runId)
    if (state && !state.envelope) return state.run
    const slim = state?.run ?? summaries.get(runId)
    if (!shouldPersist) return slim
    const cached = hydrated.get(runId)
    if (cached) {
      hydrated.delete(runId)
      hydrated.set(runId, cached)
      return cached
    }
    const file = runFilePath(storeDir, runId)
    const full = maskedAwaiting(file !== undefined ? readRunFull(file) : undefined)
    if (!full) return slim
    hydrated.set(runId, full)
    while (hydrated.size > HYDRATED_CACHE_MAX) hydrated.delete(hydrated.keys().next().value as string)
    return full
  }
  const knowsRun = (runId: string): boolean => {
    if (runs.has(runId) || summaries.has(runId)) return true
    const file = shouldPersist ? runFilePath(storeDir, runId) : undefined
    return file !== undefined && existsSync(file)
  }
  /** Re-attach every spilled output to a (cloned) run for `status full:true`. */
  const resolveRunOutputs = (run: WorkflowRun): WorkflowRun => {
    const resolve = (value: unknown): unknown => {
      if (!isBoundedOutputRef(value)) return value
      return readSpillValue(runsRoot, run.runId, value.ref, RESOLVE_OUTPUT_MAX_BYTES)?.value ?? value
    }
    return {
      ...run,
      ...(run.output !== undefined ? { output: resolve(run.output) } : {}),
      stages: run.stages.map(stage => ({
        ...stage,
        steps: stage.steps.map(step => ({
          ...step,
          ...(step.output !== undefined ? { output: resolve(step.output) } : {}),
          ...(step.gateReport !== undefined
            ? { gateReport: { ...step.gateReport, report: resolve(step.gateReport.report) } }
            : {}),
        })),
      })),
    }
  }

  const newEventLog = (runId: string): RunEventLog | undefined =>
    shouldPersist ? createRunEventLog(runId, runsRoot) : undefined

  // AIP-58 §4 — gated on persistence exactly like the event log above: a
  // non-persisting caller (most unit tests) gets no `run.workspace` at all,
  // never a real `mkdir` under a default `~/.agentproto/runs` it never
  // opted into.
  const workspaceRunsRoot = (): string | undefined => (shouldPersist ? runsRoot : undefined)

  // Gated on persistence like the event log above — without it there's no
  // other process that could ever observe a lease, and skipping the
  // heartbeat timer entirely keeps a non-persisting caller (most unit
  // tests) free of a recurring interval it never asked for.
  const leaseOpts = shouldPersist ? { ownerId, heartbeatIntervalMs, now, onRenew: writeLeaseSidecar } : undefined

  // AIP-58 §9 `run.requestInput` (the `run_request_input` MCP tool): a
  // sessionId → (runId, stepId, host) index spanning every run this runner
  // has ever dispatched an agent step for, populated by each run's
  // `SessionsRegistryAgentHost`'s `onSessionLabeled` callback and pruned
  // once that run reaches a terminal state (see the `.then()` after each
  // `executeRunWorkflow` call below).
  const sessionToRun = new Map<string, { runId: string; stepId: string; host: SessionsRegistryAgentHost }>()

  // runId → the supervising session the caller named at start time (AIP-58
  // `supervisorSessionId`). Threaded into each run's agent host so its step
  // sessions nest under that parent; also carried onto `retry()` so a
  // retried run keeps the same supervisor instead of orphaning its children.
  const supervisorByRun = new Map<string, string>()

  // `startFromFile({ concurrency })` groups: the runs of a group executing
  // now, and the `queued` ones waiting for a slot (FIFO). In memory only: a
  // restart fails a queued run (see `loadStore`).
  interface ConcurrencyGroup {
    active: Set<string>
    waiting: Array<{ runId: string; limit: number; launch: () => void }>
  }
  const concurrencyGroups = new Map<string, ConcurrencyGroup>()
  const concurrencyGroup = (name: string): ConcurrencyGroup => {
    let group = concurrencyGroups.get(name)
    if (!group) {
      group = { active: new Set(), waiting: [] }
      concurrencyGroups.set(name, group)
    }
    return group
  }
  /** Start waiting runs while the head of the queue fits its own limit. */
  const drainConcurrencyGroup = (name: string): void => {
    const group = concurrencyGroups.get(name)
    if (!group) return
    while (group.waiting.length > 0 && group.active.size < group.waiting[0]!.limit) {
      const next = group.waiting.shift()!
      try {
        next.launch()
      } catch (err) {
        console.warn(`[workflow-runner] starting queued run ${next.runId} failed:`, err)
        group.active.delete(next.runId)
      }
    }
    if (group.active.size === 0 && group.waiting.length === 0) concurrencyGroups.delete(name)
  }
  const releaseConcurrencySlot = (name: string, runId: string): void => {
    concurrencyGroups.get(name)?.active.delete(runId)
    drainConcurrencyGroup(name)
  }
  /**
   * Run `execute` now, or park the run `queued` in its concurrency group until
   * a slot frees (FIFO). Shared by `startFromFile` and `retry()`, so a retried
   * or auto-resumed run (`resumeOnRestart`) is admitted through the same cap as
   * the run it replaces (`WorkflowRun.concurrency` is carried over). The
   * caller has already appended `run.created`; `run.started` is appended here,
   * when the run really starts.
   */
  const admitRun = (
    state: RunState,
    concurrency: WorkflowRun["concurrency"],
    persist: () => void,
    execute: () => Promise<unknown>,
  ): void => {
    const runId = state.run.runId
    const launch = (): void => {
      if (concurrency !== undefined) concurrencyGroup(concurrency.group).active.add(runId)
      if (state.run.status === "queued") {
        state.run.status = "running"
        state.run.startedAt = new Date().toISOString()
        persist()
      }
      state.eventLog?.append({ type: "run.started", data: {} })
      const done = execute()
      if (concurrency !== undefined) {
        const release = (): void => releaseConcurrencySlot(concurrency.group, runId)
        void done.then(release, release)
      }
    }
    if (concurrency === undefined) return launch()
    const group = concurrencyGroup(concurrency.group)
    const limit = Math.max(1, Math.floor(concurrency.limit))
    if (group.active.size < limit && group.waiting.length === 0) return launch()
    state.run.status = "queued"
    persist()
    group.waiting.push({ runId, limit, launch })
  }
  /** Take a `queued` run out of its group's queue; true when it was waiting. */
  const dequeueQueuedRun = (runId: string): boolean => {
    for (const [name, group] of concurrencyGroups) {
      const at = group.waiting.findIndex(w => w.runId === runId)
      if (at < 0) continue
      group.waiting.splice(at, 1)
      drainConcurrencyGroup(name)
      return true
    }
    return false
  }

  // ── Reload re-registration (WP-S restart safety) ────────────────────
  //
  // A run parked at "awaiting-approval" survives the restart as a slim
  // envelope. The live approve hook died with the old process, so re-register
  // a pending item here: a decision still resolves (emit + ledger `approval`
  // event, exactly once — the live hook is gone, so no double write), but the
  // run itself can't resume execution and is marked failed with a clear
  // reason (the full record is re-read from its file first). An approval left
  // unanswered past `approvalTtlMs` is expired by `sweep()` the same way,
  // with `errorCode: "approval-expired"`.
  const reRegisterReloadedApprovals = (): void => {
    for (const state of runs.values()) {
      const aa = maskedAwaiting(state.run).awaitingApproval
      if (state.run.status !== "awaiting-approval" || !aa) continue
      const settle = (decision: ApprovalDecision, expired: boolean): void => {
        // Only the FIRST decision wins — the pending entry is cleared before
        // anything else runs.
        if (!state.pendingApprovals?.delete(aa.approvalId)) return
        ensureFull(state)
        const run = state.run
        if (expired) {
          expireApprovalRecord(run, now().getTime(), approvalTtlMs)
          state.eventLog?.append({ type: "run.failed", data: { code: "approval-expired", message: run.error } })
        } else {
          run.awaitingApproval = undefined
          run.status = "failed"
          run.error =
            "approval resolved after daemon restart — the run's execution could not resume"
          run.endedAt = run.endedAt ?? new Date().toISOString()
        }
        markDirty(state)
        sessionEvents.emit({
          type: "workflow:approval-resolved",
          runId: run.runId,
          approvalId: aa.approvalId,
          stepId: aa.stepId,
          approved: decision.approved,
          who: decision.who,
          ...(decision.note !== undefined ? { note: decision.note } : {}),
          ts: new Date().toISOString(),
        })
        if (run.appId !== undefined && opts.appRegistry) {
          const app = opts.appRegistry.getApp(run.appId)
          if (app) {
            const ledger = createLedgerAppender(app, run.appRunId, run.runId, run.item)
            ledger.append({
              stage: aa.stepId,
              kind: "approval",
              by: ledgerActorOf(decision.who),
              payload: {
                approved: decision.approved,
                who: decision.who,
                ...(decision.note !== undefined ? { note: decision.note } : {}),
                runId: run.runId,
              },
            })
            // Registered like an executing run's drain, so `flushAppLedgers()`
            // also waits for this append (the run is already terminal here).
            const drain = ledger.flush
            state.ledgerFlush = drain
            void drain()
              .catch((err: unknown) => {
                console.warn(
                  `[workflow-runner] post-restart approval ledger append failed for run ${run.runId}: ${err instanceof Error ? err.message : String(err)}`,
                )
              })
              .finally(() => {
                if (state.ledgerFlush === drain) state.ledgerFlush = undefined
              })
          }
        }
      }
      state.eventLog = state.eventLog ?? newEventLog(state.run.runId)
      state.pendingApprovals = new Map([[aa.approvalId, {
        approvalId: aa.approvalId,
        stepId: aa.stepId,
        prompt: aa.prompt,
        since: aa.since,
        resolve: (decision: ApprovalDecision) => settle(decision, false),
        expire: () => settle({ approved: false, who: "timeout", note: "approval expired" }, true),
      }]])
    }
  }
  reRegisterReloadedApprovals()

  // ── Reload re-registration (AIP-15 rule 7, suspend points) ───────────
  //
  // A run parked at a `kind: "suspend"` step survives the restart with its
  // durable `awaitingSuspend` record intact (loadStore keeps it suspended).
  // The live resume hook died with the old process, so re-register the
  // pending entry here: a matching resume still resolves (event emitted
  // exactly once), but the run's execution can't resume and it is marked
  // failed with a clear reason — never a silent loss, never a pre-restart
  // failure.
  const reloadedSuspendUnsubscribers: Array<() => void> = []
  const reRegisterReloadedSuspends = (): void => {
    for (const state of runs.values()) {
      const as = state.run.awaitingSuspend
      if (state.run.status !== "awaiting-input" || !as) continue
      const resolveAfterRestart = (_payload: unknown, reason?: string): void => {
        if (state.pendingSuspend?.stepId !== as.stepId) return
        state.pendingSuspend = undefined
        ensureFull(state)
        const run = state.run
        run.awaitingSuspend = undefined
        run.status = "failed"
        run.error =
          reason ?? "suspend resolved after daemon restart — the run's execution could not resume"
        run.endedAt = run.endedAt ?? new Date().toISOString()
        markDirty(state)
        sessionEvents.emit({
          type: "workflow:suspend-resumed",
          runId: run.runId,
          stepId: as.stepId,
          ts: new Date().toISOString(),
        })
      }
      state.pendingSuspend = { stepId: as.stepId, resolve: resolveAfterRestart }
      // R4b (replay after a restart) is not implemented: a matching event
      // settles the run failed, the same as a manual resume does. The
      // `timeout_ms` deadline (since + timeoutMs) is re-armed with the time
      // left; it fails the run too, since `on_timeout: continue` cannot run.
      // Diverges from the in-process path (run-workflow.ts, SUSPEND_TIMED_OUT):
      // see the restart limit in tool-docs/workflows.ts.
      if (as.timeoutMs !== undefined) {
        const left = Math.max(0, Date.parse(as.since) + as.timeoutMs - Date.now())
        const t = setTimeout(
          () => resolveAfterRestart(undefined, `suspend timed out after ${as.timeoutMs}ms (daemon restarted while waiting)`),
          left,
        )
        t.unref?.()
        reloadedSuspendUnsubscribers.push(() => clearTimeout(t))
      }
      if (as.on && as.on.length > 0) {
        const unsubscribe = sessionEvents.onAny((ev) => {
          if (state.pendingSuspend?.stepId !== as.stepId) {
            unsubscribe()
            return
          }
          if (matchResumeOn(ev, as.on ?? [])) {
            unsubscribe()
            resolveAfterRestart(undefined)
          }
        })
        reloadedSuspendUnsubscribers.push(unsubscribe)
      }
    }
  }
  reRegisterReloadedSuspends()

  // ── Caller notifications ───────────────────────────────────────────
  //
  // One notice per milestone to the session that asked for the run (only
  // `workflow_start`, `workflow_run_file` and their retries stamp one). The
  // OUTCOME (succeeded / failed) is `next-turn`: it starts a turn for an idle
  // caller and queues behind a busy one. Approval and input pauses stay `fyi`
  // (durable inbox, no wake). A delivery failure (caller gone / reaped) must
  // never affect the run, so it is swallowed.
  const notifyCaller = (
    runId: string,
    milestone: "succeeded" | "failed" | "approval" | "input",
    detail: { text: string; data?: Record<string, unknown> },
  ): void => {
    const run = runs.get(runId)?.run ?? summaries.get(runId)
    const to = run?.callerSessionId
    if (!run || !to) return
    try {
      const msg = createSessionMessage({
        to,
        from: { relation: "system" },
        kind: "notice",
        urgency: milestone === "succeeded" || milestone === "failed" ? "next-turn" : "fyi",
        correlationId: `workflow:${runId}`,
        text: detail.text,
        data: { runId, workflowId: run.workflowId, milestone, ...(detail.data ?? {}) },
      })
      void registry.sendMessage(msg, { source: "workflow", origin: runId }).catch(() => {})
    } catch {
      /* oversized data / bad message — best-effort */
    }
  }

  const clip = (v: string, max = 500): string => (v.length > max ? `${v.slice(0, max)}…` : v)

  const notifyCallerOfOutcome = (runId: string): void => {
    const run = runs.get(runId)?.run ?? summaries.get(runId)
    if (!run || !run.callerSessionId) return
    if (run.status === "done") {
      notifyCaller(runId, "succeeded", {
        text: `Workflow "${run.workflowId}" (run ${runId}) succeeded.`,
      })
    } else if (run.status === "failed") {
      notifyCaller(runId, "failed", {
        text: `Workflow "${run.workflowId}" (run ${runId}) failed${run.error ? `: ${clip(run.error)}` : "."}`,
        ...(run.error !== undefined ? { data: { error: clip(run.error, 2000) } } : {}),
      })
    }
  }

  const unsubscribers = [
    sessionEvents.on("workflow:approval-requested", (ev) => {
      notifyCaller(ev.runId, "approval", {
        text: `Workflow run ${ev.runId} is waiting for approval at step "${ev.stepId}": ${clip(ev.prompt)}`,
        data: { stepId: ev.stepId, approvalId: ev.approvalId },
      })
    }),
    sessionEvents.on("workflow:suspended", (ev) => {
      notifyCaller(ev.runId, "input", {
        text:
          `Workflow run ${ev.runId} is suspended at step "${ev.stepId}"` +
          (ev.prompt ? `, waiting for input: ${clip(ev.prompt)}` : ev.on?.length ? `, waiting for: ${ev.on.join(", ")}` : "."),
        data: { stepId: ev.stepId },
      })
    }),
  ]

  // ── Public interface ───────────────────────────────────────────────

  const runner: WorkflowRunner = {
    start: async (input) => {
      assertAppsRecentEnough(opts.appRegistry, resolveAppProvenance(opts.appRegistry, input.workflowId, input).appId)
      const runId = `wfrun_${randomUUID()}`
      // AIP-58 §4 — allocated BEFORE the run record so `workspace` is
      // recorded even though execution hasn't started yet (mirrors F25's
      // `cwd` default).
      const workspace = workspaceRunsRoot()
      if (workspace !== undefined) ensureRunWorkspace(workspace, runId)
      const run: WorkflowRun = {
        runId,
        workflowId: input.workflowId,
        status: "running",
        startedAt: new Date().toISOString(),
        stages: input.stages.map((stage, si) => ({
          index: si,
          ...(stage.label !== undefined ? { label: stage.label } : {}),
          status: "pending" as const,
          steps: stage.steps.map((s, i) => ({
            index: i,
            label: s.label,
            status: "pending" as const,
          })),
        })),
        ...(input.notifyUrl ? { notifyUrl: input.notifyUrl } : {}),
        ...(workspace !== undefined ? { workspace: runWorkspacePaths(workspace, runId).root } : {}),
        // AIP-58 §6 — persisted so `retry()` can rebuild this exact run after
        // a daemon restart (see `WorkflowRun.startStages`'s own doc comment).
        startStages: input.stages,
        ...(input.workspaceSlug !== undefined ? { workspaceSlug: input.workspaceSlug } : {}),
        ...callerFields(registry, undefined, undefined, input.callerSessionId),
        ...resolveAppProvenance(opts.appRegistry, input.workflowId, {
          ...(input.appId !== undefined ? { appId: input.appId } : {}),
          ...(input.appRunId !== undefined ? { appRunId: input.appRunId } : {}),
          ...(input.item !== undefined ? { item: input.item } : {}),
        }),
      }
      const abort = new AbortController()
      const eventLog = newEventLog(runId)
      const state: RunState = {
        run,
        cancelled: false,
        abort,
        stages: input.stages,
        ...(eventLog !== undefined ? { eventLog } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
        ...(input.workspaceSlug !== undefined ? { workspaceSlug: input.workspaceSlug } : {}),
      }
      runs.set(runId, state)
      if (input.supervisorSessionId !== undefined) supervisorByRun.set(runId, input.supervisorSessionId)
      attachBounds(state)
      const persist = (): void => markDirty(state)
      persist()
      eventLog?.append({ type: "run.created", data: { workflowId: input.workflowId } })
      eventLog?.append({ type: "run.started", data: {} })

      // Translate stages → RuntimeWorkflow and launch. AIP-58 §6 — the
      // internal, always-on journal is active REGARDLESS of whether the
      // caller supplied their own `cacheKey`. Without one, every step is
      // forced cacheable so a later `retry()` can replay whatever succeeds
      // here even though the caller never opted into caching at all. WITH
      // one, existing per-step `cacheable` behaviour is preserved exactly
      // (no forcing) — only the steps the caller already opted in write
      // anywhere — but those writes are ALSO relayed into the internal
      // journal (`teeIntoInternalJournal`, below), so `retry()` still finds
      // them without needing to know the caller's own cacheKey.
      const journal = internalJournal(workspace, runId)
      const workflow = journal && input.cacheKey === undefined
        ? forceCacheableWorkflow(translateStages(input.stages, input.workflowId))
        : translateStages(input.stages, input.workflowId)
      const boundary = boundaryForRun(run)
      const runAppDataDir = appDataDirForRun(run)
      const agents: SessionsRegistryAgentHost = new SessionsRegistryAgentHost(
        registry,
        sessionEvents,
        resolveAgentAdapter,
        {
          workspaceSlug: input.workspaceSlug,
          cwd: input.cwd,
          notifyUrl: input.notifyUrl,
          run: { runId, workflowId: input.workflowId, ...runAppFacts(opts.appRegistry, run), launchers: run.launchers },
          ...(input.supervisorSessionId !== undefined
            ? { parentSessionId: input.supervisorSessionId }
            : {}),
          onEscalate: createOnEscalate(state, persist),
          onSessionLabeled: (stepId, sessionId) => {
            sessionToRun.set(sessionId, { runId, stepId, host: agents })
            if (attachStepSession(state.run, stepId, sessionId)) persist()
          },
          onSpawnStarted: stepKey => {
            if (markStepSpawning(state.run, stepKey)) persist()
          },
          // Closes the "cancelled while spawning" race (see
          // `killIfCancelledDuringSpawn`'s doc): `cancel()`'s own
          // `releaseAll()` call only reaches sessions already tracked at
          // the moment it runs.
          signal: abort.signal,
          ...(opts.resolveSandboxProvider
            ? { resolveSandboxProvider: opts.resolveSandboxProvider }
            : {}),
          ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
          ...(boundary ? { boundary } : {}),
          ...(runAppDataDir !== undefined ? { appDataDir: runAppDataDir } : {}),
        },
      )
      state.agents = agents

      const cache = input.cacheKey
        ? (journal ? teeIntoInternalJournal(createFileStepCache(input.cacheKey), journal) : createFileStepCache(input.cacheKey))
        : journal?.cache
      const effectiveCacheKey = input.cacheKey ?? journal?.cacheKey

      state.approvalRequests = opts.approvalRequests
      void executeRunWorkflow(state, workflow, agents, abort.signal, sessionEvents, cache, effectiveCacheKey, undefined, persist, opts.appRegistry, eventLog, leaseOpts, workspace).then(() => {
        for (const [sid, binding] of sessionToRun) {
          if (binding.runId === runId) sessionToRun.delete(sid)
        }
        delete state.agents
        persist()
        notifyCallerOfOutcome(runId)
      })

      return run
    },

    startFromFile: async (given) => {
      const args = withDeclaringApp(given, opts.appRegistry); assertAppsRecentEnough(opts.appRegistry, args.appId, args.path)
      if (!compileWorkflow) {
        throw new Error(
          "workflow file execution requires a compileWorkflow callback to be configured on the runner",
        )
      }
      const handle = await loadWorkflowHandle(args.path)

      // AIP-58 §3 Outcome rule: invalid/missing required input is rejected
      // BEFORE any step runs — never a `compileWorkflow` call, never an
      // `executeRunWorkflow` dispatch, so zero steps execute and zero
      // sessions spawn on a rejected run.
      // Declared `default`s fill the keys the caller left out, so the prompts'
      // `{{input.x}}` resolve instead of staying literal placeholders.
      const input = applyWorkflowInputDefaults(handle.inputs, args.input)
      const validation = validateWorkflowInput(handle.inputs, input)
      if (!validation.valid) {
        const runId = `wfrun_${randomUUID()}`
        const now = new Date().toISOString()
        const run: WorkflowRun = {
          runId,
          workflowId: handle.id,
          status: "failed",
          startedAt: now,
          endedAt: now,
          stages: [],
          error: validation.message,
          errorCode: validation.code,
          // AIP-58 §6 — recorded even on a rejected run so `retry()` (e.g.
          // with a CORRECTED `input`) has a source to reconstruct from
          // instead of hitting "no retryable source recorded".
          path: args.path,
          ...(args.input !== undefined ? { input: args.input } : {}),
          ...(args.workspaceSlug !== undefined ? { workspaceSlug: args.workspaceSlug } : {}),
          ...resolveAppProvenance(opts.appRegistry, handle.id, {
            ...(args.appId !== undefined ? { appId: args.appId } : {}),
            ...(args.appRunId !== undefined ? { appRunId: args.appRunId } : {}),
            ...(args.item !== undefined ? { item: args.item } : {}),
          }),
        }
        const eventLog = newEventLog(runId)
        const rejected: RunState = { run, cancelled: false, abort: new AbortController(), stages: [], ...(eventLog !== undefined ? { eventLog } : {}) }
        runs.set(runId, rejected)
        markDirty(rejected)
        // AIP-58 §3/V1: rejected before dispatch — `run.created` then
        // `run.failed` ONLY. `run.started` MUST NOT appear; the run never
        // entered the running state.
        eventLog?.append({ type: "run.created", data: { workflowId: handle.id } })
        eventLog?.append({ type: "run.failed", data: { code: validation.code, message: validation.message } })
        return run
      }

      const workflow = await compileWorkflow(handle, args.path, callerFields(registry, undefined, undefined, args.callerSessionId).launchers, args.callerApp)
      // Visible rows leave out untaken-until-proven branch-arm steps (F31);
      // the defs keep them for sessionId resolution.
      const fileStages = runtimeWorkflowToStages(workflow)
      const fileStepDefs = runtimeWorkflowToStages(workflow, { includeConditional: true })
      const runId = `wfrun_${randomUUID()}`
      // F25: resolved BEFORE the run record so `cwd` is recorded even when
      // defaulted (never a silent "/" — see resolveRunCwd).
      const cwd = await resolveRunCwd(opts.appRegistry, handle.id, args.cwd ?? opts.appRegistry?.getApp(args.appId ?? "")?.dir)
      // App-attributed run with no caller cwd/workspace: its agent-step
      // sessions belong to the app's own workspace (`app-<slug>`), never
      // "default". Only an already-registered workspace is used.
      const runAppId = args.appId ?? resolveAppProvenance(opts.appRegistry, handle.id, {}).appId
      const workspaceSlug =
        args.workspaceSlug ??
        (args.cwd === undefined && runAppId !== undefined ? await ownedAppWorkspaceSlug(runAppId) : undefined)
      // AIP-58 §4 — same eager allocation as `start()`.
      const workspaceRoot = workspaceRunsRoot()
      if (workspaceRoot !== undefined) ensureRunWorkspace(workspaceRoot, runId)
      const outputsFiles = (
        handle as { outputsFiles?: Record<string, { path: string; required?: boolean; contentType?: string }> }
      ).outputsFiles
      const run: WorkflowRun = {
        runId,
        workflowId: handle.id,
        status: "running",
        startedAt: new Date().toISOString(),
        stages: fileStages.map((stage, si) => ({
          index: si,
          ...(stage.label !== undefined ? { label: stage.label } : {}),
          status: "pending" as const,
          steps: stage.steps.map((s, i) => ({
            index: i,
            label: s.label,
            status: "pending" as const,
          })),
        })),
        cwd,
        ...(workspaceRoot !== undefined ? { workspace: runWorkspacePaths(workspaceRoot, runId).root } : {}),
        ...(outputsFiles !== undefined ? { outputsFiles } : {}),
        // AIP-58 §6 — persisted so `retry()` can reload + recompile this
        // exact WORKFLOW.md after a daemon restart (see `WorkflowRun.path`'s
        // own doc comment).
        path: args.path,
        ...(workflow.resumeOnRestart === true ? { resumeOnRestart: true } : {}),
        ...(args.input !== undefined ? { input: args.input } : {}),
        ...(workspaceSlug !== undefined ? { workspaceSlug } : {}),
        ...callerFields(registry, undefined, undefined, args.callerSessionId, args.callerApp),
        ...(args.concurrency !== undefined
          ? { concurrency: { group: args.concurrency.group, limit: Math.max(1, Math.floor(args.concurrency.limit)) } }
          : {}),
        ...resolveAppProvenance(opts.appRegistry, handle.id, {
          ...(args.appId !== undefined ? { appId: args.appId } : {}),
          ...(args.appRunId !== undefined ? { appRunId: args.appRunId } : {}),
          ...(args.item !== undefined ? { item: args.item } : {}),
        }),
      }
      const abort = new AbortController()
      const eventLog = newEventLog(runId)
      const state: RunState = {
        run,
        cancelled: false,
        abort,
        stages: fileStepDefs,
        ...(eventLog !== undefined ? { eventLog } : {}),
        // ...(args.cwd !== undefined ? { cwd: args.cwd } : {}),
        cwd,
        ...(workspaceSlug !== undefined ? { workspaceSlug } : {}),
      }
      runs.set(runId, state)
      if (args.supervisorSessionId !== undefined) supervisorByRun.set(runId, args.supervisorSessionId)
      attachBounds(state)
      const persist = (): void => markDirty(state)
      persist()
      eventLog?.append({ type: "run.created", data: { workflowId: handle.id } })

      // Everything that makes the run actually execute. Deferred for a
      // `queued` run: no step session, lease or journal exists before it.
      const launchFileRun = (): Promise<void> => {
        const boundary = boundaryForRun(run)
        const runAppDataDir = appDataDirForRun(run)
        const agents: SessionsRegistryAgentHost = new SessionsRegistryAgentHost(
          registry,
          sessionEvents,
          resolveAgentAdapter,
          {
            workspaceSlug,
            cwd,
            run: { runId, workflowId: handle.id, ...runAppFacts(opts.appRegistry, run), launchers: run.launchers },
            ...(args.supervisorSessionId !== undefined
              ? { parentSessionId: args.supervisorSessionId }
              : {}),
            onEscalate: createOnEscalate(state, persist),
            onSessionLabeled: (stepId, sessionId) => {
              sessionToRun.set(sessionId, { runId, stepId, host: agents })
              if (attachStepSession(state.run, stepId, sessionId)) persist()
            },
            onSpawnStarted: stepKey => {
              if (markStepSpawning(state.run, stepKey)) persist()
            },
            // Closes the "cancelled while spawning" race (see
            // `killIfCancelledDuringSpawn`'s doc): `cancel()`'s own
            // `releaseAll()` call only reaches sessions already tracked at
            // the moment it runs.
            signal: abort.signal,
            ...(opts.resolveSandboxProvider
              ? { resolveSandboxProvider: opts.resolveSandboxProvider }
              : {}),
            ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
            ...(boundary ? { boundary } : {}),
            ...(runAppDataDir !== undefined ? { appDataDir: runAppDataDir } : {}),
          },
        )
        state.agents = agents

        // AIP-58 §6 — same internal-journal posture as `start()` above: always
        // active, forcing cacheable only when the caller didn't supply their
        // own `cacheKey`; when they did, their own cache's writes are teed
        // into the internal journal instead (`teeIntoInternalJournal`).
        const journal = internalJournal(workspaceRoot, runId)
        const cache = args.cacheKey
          ? (journal ? teeIntoInternalJournal(createFileStepCache(args.cacheKey), journal) : createFileStepCache(args.cacheKey))
          : journal?.cache
        const effectiveCacheKey = args.cacheKey ?? journal?.cacheKey
        const execWorkflow = journal && args.cacheKey === undefined ? forceCacheableWorkflow(workflow) : workflow

        state.approvalRequests = opts.approvalRequests
        return executeRunWorkflow(
          state,
          execWorkflow,
          agents,
          abort.signal,
          sessionEvents,
          cache,
          effectiveCacheKey,
          input,
          persist,
          opts.appRegistry,
          eventLog,
          leaseOpts,
          workspaceRoot,
        ).then(() => {
          for (const [sid, binding] of sessionToRun) {
            if (binding.runId === runId) sessionToRun.delete(sid)
          }
          delete state.agents
          persist()
          notifyCallerOfOutcome(runId)
        })
      }

      admitRun(state, run.concurrency, persist, launchFileRun)
      return run
    },

    status: (runId, statusOpts) => {
      const run = loadFull(runId)
      return run && statusOpts?.resolveOutputs ? resolveRunOutputs(run) : run
    },

    list: () => [...summaries.values(), ...Array.from(runs.values(), s => s.run)],

    events: (runId, sinceSeq) => (knowsRun(runId) ? readRunEvents(runId, runsRoot, sinceSeq) : undefined),

    flush: async () => {
      flushDirty()
      await writeChain
    },

    flushAppLedgers: async () => {
      flushDirty()
      await writeChain
      // Snapshot first: a finishing run clears its `ledgerFlush`.
      const drains = Array.from(runs.values(), s => s.ledgerFlush).filter(
        (f): f is () => Promise<void> => f !== undefined,
      )
      await Promise.all(drains.map(f => f()))
    },

    dispose: () => {
      if (disposal) return disposal
      disposal = (async () => {
        if (trailingFlush) {
          clearTimeout(trailingFlush)
          trailingFlush = undefined
        }
        for (const state of runs.values()) {
          if (state.heartbeatTimer) {
            clearInterval(state.heartbeatTimer)
            state.heartbeatTimer = undefined
          }
        }
        for (const unsubscribe of unsubscribers) unsubscribe()
        for (const unsubscribe of reloadedSuspendUnsubscribers) unsubscribe()
        if (onExit) process.removeListener("exit", onExit)
        // Queue whatever is still dirty BEFORE closing the enqueue gate, so it
        // lands in the chain we await below.
        flushDirty()
        disposed = true
        await writeChain
        // A run's lease sidecar outlives its heartbeat timer; remove it so a
        // restart cannot observe a live-looking lease from a stopped runner.
        await Promise.all(
          [...runs.values()]
            .filter(state => state.run.lease !== undefined)
            .map(state => removeLeaseFile(storeDir, state.run.runId)),
        )
      })()
      return disposal
    },

    // AIP-58 §2 owner liveness — see the interface doc comment. A run this
    // SAME process is actively driving always has a fresh lease (the
    // heartbeat interval in `executeRunWorkflow` keeps renewing it), so
    // staleness alone is sufficient to identify one whose owner is gone —
    // no separate ownerId comparison needed for a single-process runner.
    sweep: (sweepNow) => {
      const nowMs = (sweepNow ?? now()).getTime()
      const orphaned: string[] = []
      const expiredApprovals: string[] = []
      if (approvalTtlMs > 0) {
        for (const state of [...runs.values()]) {
          const expire = pendingOf(state)[0]?.expire
          if (!expire || state.run.status !== "awaiting-approval") continue
          if (nowMs - approvalRequestedMs(state.run) <= approvalTtlMs) continue
          expiredApprovals.push(state.run.runId)
          expire()
        }
      }
      for (const state of runs.values()) {
        const run = state.run
        if (run.status !== "running" || !run.lease) continue
        const staleMs = nowMs - Date.parse(run.lease.heartbeatAt)
        if (!(staleMs > leaseTtlMs)) continue
        // Not `state.abort.abort()`: an in-flight `executeRunWorkflow` for
        // THIS run would race this write with its own catch block's
        // `status = "cancelled"`, clobbering the "orphaned" verdict moments
        // later. Marking the record and killing the renewal timer is
        // sufficient — a genuinely orphaned owner (the premise this exists
        // for) isn't running in THIS process to race with anyway.
        if (state.heartbeatTimer) {
          clearInterval(state.heartbeatTimer)
          state.heartbeatTimer = undefined
        }
        run.status = "failed"
        run.error = `run orphaned — owner "${run.lease.ownerId}"'s lease expired ${staleMs}ms ago (ttl ${leaseTtlMs}ms)`
        run.errorCode = "orphaned"
        run.endedAt = new Date(nowMs).toISOString()
        run.lease = undefined
        markDirty(state)
        state.eventLog?.append({ type: "run.failed", data: { code: "orphaned", message: run.error } })
        orphaned.push(run.runId)
      }
      if (shouldPersist) enqueue(compactMemory)
      return { orphaned, ...(expiredApprovals.length > 0 ? { expiredApprovals } : {}) }
    },

    // Fulfils the promise `onEscalate` (createOnEscalate) is awaiting for a
    // suspended `escalate`-policy step — a no-op if no step at
    // (stageIndex, stepIndex) is currently escalated.
    resolve: (runId, stageIndex, stepIndex, response) => {
      const state = runs.get(runId)
      if (!state) return
      const pr = state.pendingResolve
      if (pr && pr.stageIndex === stageIndex && pr.stepIndex === stepIndex) {
        pr.resolver(response)
      }
    },

    // Resolve a parked `kind: "approval"` decision (WP-S). Works both for a
    // live run (the approve hook's resolver) and for a run re-registered
    // after a daemon restart.
    resolveApproval: (runId, input) => {
      const state = runs.get(runId)
      if (!state) {
        return {
          ok: false,
          error: "run_not_found",
          message: `no workflow run "${runId}"`,
        }
      }
      const parked = pendingOf(state)
      if (parked.length === 0) {
        return {
          ok: false,
          error: "not_awaiting_approval",
          message: `run "${runId}" is not awaiting an approval (status: ${state.run.status})`,
        }
      }
      // Several steps parked at once: an answer must say which one it is for.
      if (input.approvalId === undefined && parked.length > 1) {
        return {
          ok: false,
          error: "approval_id_required",
          message: `run "${runId}" is awaiting ${parked.length} approvals (${parked.map(p => `"${p.approvalId}" at step "${p.stepId}"`).join(", ")}): pass the approvalId`,
        }
      }
      const pa = input.approvalId === undefined ? parked[0] : state.pendingApprovals?.get(input.approvalId)
      if (!pa) {
        return {
          ok: false,
          error: "approval_id_mismatch",
          message: `run "${runId}" is awaiting ${parked.map(p => `"${p.approvalId}"`).join(", ")}, not "${input.approvalId}"`,
        }
      }
      pa.resolve({
        approved: input.approved,
        who: input.who,
        ...(input.note !== undefined ? { note: input.note } : {}),
      })
      return { ok: true }
    },

    // Resolve a parked `kind: "suspend"` step (AIP-15 rule 7). Works both
    // for a live run (the resume hook's resolver) and for a run
    // re-registered after a daemon restart.
    resumeSuspend: (runId, input) => {
      const state = runs.get(runId)
      if (!state) {
        return {
          ok: false,
          error: "run_not_found",
          message: `no workflow run "${runId}"`,
        }
      }
      const ps = state.pendingSuspend
      if (!ps) {
        return {
          ok: false,
          error: "not_awaiting_suspend",
          message: `run "${runId}" is not awaiting a suspend event (status: ${state.run.status})`,
        }
      }
      if (input.stepId !== undefined && input.stepId !== ps.stepId) {
        return {
          ok: false,
          error: "step_id_mismatch",
          message: `run "${runId}" is suspended at step "${ps.stepId}", not "${input.stepId}"`,
        }
      }
      // AIP-58 §3/§9: when the parked record carries a `schema` (the
      // `run.requestInput` case — a plain `kind: "suspend"` step's
      // `awaitingSuspend` never has one), the resume payload MUST validate
      // against it BEFORE the transition happens. An invalid payload is
      // rejected and the run stays suspended — `ps.resolve` is never called.
      const schema = state.run.awaitingSuspend?.schema
      if (schema !== undefined) {
        const validation = validateAgainstJsonSchema(schema, input.payload)
        if (!validation.valid) {
          return { ok: false, error: "invalid_payload", message: `resume payload ${validation.message}` }
        }
      }
      ps.resolve(input.payload)
      return { ok: true }
    },

    // AIP-58 §9 `run.requestInput`: resolve `sessionId` (the calling
    // session) → the run/step that spawned it, via the sessionToRun index
    // every `SessionsRegistryAgentHost` maintains through `onSessionLabeled`.
    recordInputRequest: (sessionId, req) => {
      const binding = sessionToRun.get(sessionId)
      if (!binding) {
        return { ok: false, error: "session_not_in_workflow_step" }
      }
      binding.host.recordInputRequest(sessionId, req)
      return { ok: true, runId: binding.runId, stepId: binding.stepId }
    },

    cancel: (runId) => {
      const state = runs.get(runId)
      if (!state) return
      state.cancelled = true
      state.abort.abort()
      // A `queued` run never started: drop it from its group's queue and end
      // it here (nothing else will, no `executeRunWorkflow` is pending).
      if (state.run.status === "queued") {
        dequeueQueuedRun(runId)
        ensureFull(state)
        state.run.status = "cancelled"
        state.run.endedAt = new Date().toISOString()
        finalizeStuckSteps(state.run)
        markDirty(state)
        state.eventLog?.append({ type: "run.cancelled", data: {} })
        notifyCallerOfOutcome(runId)
        return
      }
      cancelExecutingRun(state, () => markDirty(state), () => ensureFull(state))
    },

    retry: async (originalRunId, retryInput) => {
      const orig = loadFull(originalRunId)
      if (!orig) {
        return { ok: false, error: "run_not_found", message: `no workflow run "${originalRunId}"` }
      }
      if (orig.status !== "failed" && orig.status !== "cancelled") {
        const label = orig.status === "done" ? "succeeded" : orig.status
        return { ok: false, error: "not_retryable", message: `run "${originalRunId}" is ${label} — only a failed or cancelled run can be retried` }
      }
      // The agents of an app's run get their boundary from the installed app: without it they would have none.
      const appProblem = retryAppProblem(opts.appRegistry, orig)
      if (appProblem !== undefined) return { ok: false, error: "not_retryable", message: `run "${originalRunId}" ${appProblem}` }

      // Rebuild the SAME runtime workflow the original run executed —
      // either a recompiled WORKFLOW.md (`startFromFile`) or a re-translated
      // `WorkflowStage[]` (`start()`). Reads only fields persisted on `orig`
      // (never the in-memory `origState.stages`), so this works identically
      // whether `origState` is the live record from the SAME process or one
      // reconstructed by `loadRuns` after a daemon restart.
      let runtimeWorkflow: RuntimeWorkflow
      let stepDefs: WorkflowStage[]
      let displayStages: WorkflowStageState[]
      let effectiveInput: unknown
      if (orig.path !== undefined) {
        if (!compileWorkflow) {
          return {
            ok: false,
            error: "not_retryable",
            message: "workflow file execution requires a compileWorkflow callback to be configured on the runner",
          }
        }
        // AIP-58 §6 — the original source MUST NOT throw `retry()` itself: a
        // WORKFLOW.md moved/deleted/broken since the original run is a
        // documented refusal (`not_retryable`), not an unhandled rejection.
        try {
          const handle = await loadWorkflowHandle(orig.path)
          runtimeWorkflow = await compileWorkflow(handle, orig.path, callerFields(registry, orig.launchers, orig.callerSessionId, retryInput?.callerSessionId).launchers, orig.callerApp)
        } catch (err) {
          return {
            ok: false,
            error: "not_retryable",
            message: `could not reload "${orig.path}" to retry run "${originalRunId}": ${err instanceof Error ? err.message : String(err)}`,
          }
        }
        stepDefs = runtimeWorkflowToStages(runtimeWorkflow, { includeConditional: true })
        effectiveInput = retryInput && "input" in retryInput ? retryInput.input : orig.input
        displayStages = runtimeWorkflowToStages(runtimeWorkflow).map((stage, si) => ({
          index: si,
          ...(stage.label !== undefined ? { label: stage.label } : {}),
          status: "pending" as const,
          steps: stage.steps.map((s, i) => ({ index: i, label: s.label, status: "pending" as const })),
        }))
      } else if (orig.startStages !== undefined) {
        runtimeWorkflow = translateStages(orig.startStages, orig.workflowId)
        stepDefs = orig.startStages
        effectiveInput = undefined
        displayStages = orig.startStages.map((stage, si) => ({
          index: si,
          ...(stage.label !== undefined ? { label: stage.label } : {}),
          status: "pending" as const,
          steps: stage.steps.map((s, i) => ({ index: i, label: s.label, status: "pending" as const })),
        }))
      } else {
        return {
          ok: false,
          error: "not_retryable",
          message: `run "${originalRunId}" has no retryable source recorded (started before retry support existed)`,
        }
      }

      const rootRunId = resolveLineageRoot(id => (runs.get(id)?.run ?? summaries.get(id) ?? loadFull(id))?.retryOf, originalRunId)
      const runId = `wfrun_${randomUUID()}`
      const workspace = workspaceRunsRoot()
      if (workspace !== undefined) {
        // Replayed steps are NOT re-executed, so whatever files they wrote
        // never reappear on their own — seed the new workspace from the
        // ORIGINAL run's `scratch/` + `artifacts/` (not the lineage root's:
        // the parent already carries everything its own ancestors left, plus
        // any fix a supervisor made in it between the failure and this
        // retry — the main reason to retry at all).
        const seeded = seedRetryWorkspace(orig.workspace, runWorkspacePaths(workspace, runId))
        if (!seeded.ok) {
          return {
            ok: false,
            error: "not_retryable",
            message: `could not copy run "${originalRunId}"'s workspace into the retry: ${seeded.message}`,
          }
        }
        ensureRunWorkspace(workspace, runId)
      }

      // Always the internal journal, keyed to the LINEAGE ROOT so a
      // retry-of-a-retry still sees every step any earlier attempt in the
      // chain already completed — REGARDLESS of whether that earlier
      // attempt used its own caller `cacheKey` (see `teeIntoInternalJournal`
      // and `internalJournal`'s own doc comments).
      const journal = internalJournal(workspace, rootRunId)
      const execWorkflow = journal ? forceCacheableWorkflow(runtimeWorkflow) : runtimeWorkflow

      const run: WorkflowRun = {
        runId,
        workflowId: orig.workflowId,
        status: "running",
        startedAt: new Date().toISOString(),
        retryOf: originalRunId,
        ...(orig.resumeOnRestart === true || runtimeWorkflow.resumeOnRestart === true ? { resumeOnRestart: true } : {}),
        stages: displayStages,
        ...(orig.cwd !== undefined ? { cwd: orig.cwd } : {}),
        ...(workspace !== undefined ? { workspace: runWorkspacePaths(workspace, runId).root } : {}),
        ...(orig.outputsFiles !== undefined ? { outputsFiles: orig.outputsFiles } : {}),
        ...(orig.path !== undefined ? { path: orig.path } : {}),
        ...(orig.startStages !== undefined ? { startStages: orig.startStages } : {}),
        ...(effectiveInput !== undefined ? { input: effectiveInput } : {}),
        ...(orig.workspaceSlug !== undefined ? { workspaceSlug: orig.workspaceSlug } : {}),
        ...(orig.appId !== undefined ? { appId: orig.appId } : {}),
        ...(orig.appRunId !== undefined ? { appRunId: orig.appRunId } : {}),
        ...(orig.item !== undefined ? { item: orig.item } : {}),
        ...callerFields(registry, orig.launchers, orig.callerSessionId, retryInput?.callerSessionId, orig.callerApp),
        ...(orig.concurrency !== undefined ? { concurrency: orig.concurrency } : {}),
      }
      const abort = new AbortController()
      const eventLog = newEventLog(runId)
      const state: RunState = {
        run,
        cancelled: false,
        abort,
        stages: stepDefs,
        ...(eventLog !== undefined ? { eventLog } : {}),
        ...(orig.cwd !== undefined ? { cwd: orig.cwd } : {}),
        ...(orig.workspaceSlug !== undefined ? { workspaceSlug: orig.workspaceSlug } : {}),
      }
      runs.set(runId, state)
      {
        const supervisor = supervisorByRun.get(originalRunId)
        if (supervisor !== undefined) supervisorByRun.set(runId, supervisor)
      }
      attachBounds(state)
      const persist = (): void => markDirty(state)
      persist()
      // AIP-58 §6 — the vector's own worked example (V7) names the linkage
      // on `run.created`'s `data` (`replayOf`); this host's equivalent field
      // is `retryOf` (see the `run.created` payload below) — there is no
      // such field on the spec's own Run resource, mirrored onto the
      // top-level `WorkflowRun.retryOf` too (see its doc comment).
      eventLog?.append({ type: "run.created", data: { workflowId: orig.workflowId, retryOf: originalRunId } })

      // Deferred like `startFromFile`'s launch: a retry over its group's cap
      // waits `queued` (see `admitRun`).
      const launchRetry = (): Promise<void> => {
        const boundary = boundaryForRun(run)
        const runAppDataDir = appDataDirForRun(run)
        const agents: SessionsRegistryAgentHost = new SessionsRegistryAgentHost(
          registry,
          sessionEvents,
          resolveAgentAdapter,
          {
            workspaceSlug: orig.workspaceSlug,
            cwd: orig.cwd,
            run: { runId, workflowId: orig.workflowId, ...runAppFacts(opts.appRegistry, run), launchers: run.launchers },
            ...(supervisorByRun.get(originalRunId) !== undefined
              ? { parentSessionId: supervisorByRun.get(originalRunId)! }
              : {}),
            onEscalate: createOnEscalate(state, persist),
            onSessionLabeled: (stepId, sessionId) => {
              sessionToRun.set(sessionId, { runId, stepId, host: agents })
              if (attachStepSession(state.run, stepId, sessionId)) persist()
            },
            onSpawnStarted: stepKey => {
              if (markStepSpawning(state.run, stepKey)) persist()
            },
            // Closes the "cancelled while spawning" race (see
            // `killIfCancelledDuringSpawn`'s doc): `cancel()`'s own
            // `releaseAll()` call only reaches sessions already tracked at
            // the moment it runs.
            signal: abort.signal,
            ...(opts.resolveSandboxProvider
              ? { resolveSandboxProvider: opts.resolveSandboxProvider }
              : {}),
            ...(opts.daemonMcpUrl ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
            ...(boundary ? { boundary } : {}),
            ...(runAppDataDir !== undefined ? { appDataDir: runAppDataDir } : {}),
          },
        )
        state.agents = agents

        state.approvalRequests = opts.approvalRequests
        return executeRunWorkflow(
          state,
          execWorkflow,
          agents,
          abort.signal,
          sessionEvents,
          journal?.cache,
          journal?.cacheKey,
          effectiveInput,
          persist,
          opts.appRegistry,
          eventLog,
          leaseOpts,
          workspace,
        ).then(() => {
          for (const [sid, binding] of sessionToRun) {
            if (binding.runId === runId) sessionToRun.delete(sid)
          }
          delete state.agents
          persist()
          notifyCallerOfOutcome(runId)
        })
      }

      admitRun(state, run.concurrency, persist, launchRetry)
      return { ok: true, run }
    },

    publish: async (runId, input) => {
      const run = loadFull(runId)
      if (!run) {
        return { ok: false, error: "run_not_found", message: `no run '${runId}'` }
      }
      // AIP-58 §4 — the hard invariant: publishing mid-run, or a run that
      // went on to fail/cancel, would resurrect the exact race this
      // deferred-publish model exists to close.
      if (run.status !== "done") {
        return {
          ok: false,
          error: "not_succeeded",
          message: `run '${runId}' is '${run.status}' (AIP-58 "succeeded"), not done — publish is refused until it is (AIP-58 §4)`,
        }
      }
      const entry = run.artifacts?.find((a) => a.key === input.artifactKey)
      if (!entry || run.workspace === undefined) {
        return {
          ok: false,
          error: "artifact_not_found",
          message: `run '${runId}' has no artifact keyed '${input.artifactKey}'`,
        }
      }
      const declared = run.outputsFiles?.[input.artifactKey]
      const toRaw =
        input.to ?? (declared ? interpolateFileContractPath(declared.path, run.workflowId, runId) : undefined)
      if (toRaw === undefined) {
        return {
          ok: false,
          error: "no_destination",
          message: `no 'to' given and no outputsFiles.${input.artifactKey}.path declared to default from`,
        }
      }
      // `entry.path`/declared paths are workspace-relative (or a bare
      // filename); the destination they sync to is the run's OWN outer
      // workspace (F25's app-root cwd) — never the daemon process cwd.
      const destBase = run.cwd ?? process.cwd()
      const destAbs = isAbsolute(toRaw) ? toRaw : resolvePath(destBase, toRaw)
      const srcAbs = join(run.workspace, entry.path)
      try {
        await mkdir(dirname(destAbs), { recursive: true })
        await copyFile(srcAbs, destAbs)
      } catch (err) {
        return {
          ok: false,
          error: "artifact_not_found",
          message: `failed to read/copy artifact file: ${err instanceof Error ? err.message : String(err)}`,
        }
      }
      ;(runs.get(runId)?.eventLog ?? newEventLog(runId))?.append({ type: "run.published", data: { artifactKey: input.artifactKey, to: destAbs } })
      return { ok: true, publishedPath: destAbs }
    },

    readArtifact: async (runId, key) => {
      const run = loadFull(runId)
      if (!run) return { ok: false, error: "run_not_found", message: `no run '${runId}'` }
      if (key === RUN_OUTPUT_REF || key.startsWith(STEP_OUTPUT_REF_PREFIX)) {
        // A bounded step/run output: the full value was spilled to a per-run file.
        const spill = shouldPersist ? spillFilePath(runsRoot, runId, key) : undefined
        if (spill === undefined || !existsSync(spill)) {
          return { ok: false, error: "artifact_not_found", message: `run '${runId}' has no stored output '${key}'` }
        }
        const bytes = await readFile(spill)
        const stepId = key === RUN_OUTPUT_REF ? "" : key.slice(STEP_OUTPUT_REF_PREFIX.length)
        const outputEntry: ArtifactEntry = {
          key,
          path: spillRelativePath(runsRoot, runId, key) ?? "",
          sha256: createHash("sha256").update(bytes).digest("hex"),
          size: bytes.length,
          stepId,
          contentType: "application/json",
        }
        const clipped = bytes.length > MAX_READ_ARTIFACT_BYTES
        return { ok: true, entry: outputEntry, content: clipped ? bytes.subarray(0, MAX_READ_ARTIFACT_BYTES) : bytes, truncated: clipped }
      }
      const entry = run.artifacts?.find((a) => a.key === key)
      if (!entry || run.workspace === undefined) {
        return { ok: false, error: "artifact_not_found", message: `run '${runId}' has no artifact keyed '${key}'` }
      }
      const abs = join(run.workspace, entry.path)
      // One answer for every escape: a path that climbs out, a link that leaves, a link that dangles. Only a plain missing file says file_missing.
      const refused = { ok: false as const, error: "artifact_not_found" as const, message: `run '${runId}' has no artifact keyed '${key}'` }
      if (!lexicallyWithin(run.workspace, abs)) return refused
      if (!existsSync(abs)) {
        if (await isSymlink(abs)) return refused
        return { ok: false, error: "file_missing", message: `artifact '${key}' is recorded but its file is gone (${abs})` }
      }
      if (!(await withinWorkspace(run.workspace, abs))) return refused
      const full = await readFile(abs)
      const truncated = full.length > MAX_READ_ARTIFACT_BYTES
      return { ok: true, entry, content: truncated ? full.subarray(0, MAX_READ_ARTIFACT_BYTES) : full, truncated }
    },
  }

  // ── Auto-resume of interrupted runs ─────────────────────────────────
  //
  // A run the restart interrupted (loadStore failed it `host-interrupted`)
  // whose workflow set `resumeOnRestart` is retried once the host had time
  // to wire its tools: `retry()` replays every step the run completed and
  // runs the interrupted one onward again. A lineage that keeps dying with
  // the daemon stops after `maxAutoResumes` interrupted runs in a row.
  const maxAutoResumes = opts.maxAutoResumes ?? DEFAULT_MAX_AUTO_RESUMES
  const interruptedInARow = (runId: string): number => {
    let n = 0
    const seen = new Set<string>()
    let current: string | undefined = runId
    while (current !== undefined && !seen.has(current)) {
      seen.add(current)
      const r: WorkflowRun | undefined = runs.get(current)?.run ?? summaries.get(current) ?? loadFull(current)
      if (!r || r.errorCode !== "host-interrupted") break
      n++
      current = r.retryOf
    }
    return n
  }
  if (shouldPersist && opts.resumeInterruptedRuns !== false && loaded.resumable.length > 0) {
    const resumeAll = async (): Promise<void> => {
      for (const runId of loaded.resumable) {
        if (disposed) return
        // Per run: one unreadable lineage (or a throwing retry) must not stop
        // the runs after it from being resumed.
        try {
          const streak = interruptedInARow(runId)
          if (streak > maxAutoResumes) {
            console.warn(
              `[workflow-runner] not resuming ${runId}: ${streak} runs in a row of this lineage were interrupted by a daemon restart (limit ${maxAutoResumes}); retry it by hand with workflow_retry`,
            )
            continue
          }
          const res = await runner.retry(runId)
          if (res.ok) console.warn(`[workflow-runner] resumed ${runId} (interrupted by daemon restart) as ${res.run.runId}`)
          else console.warn(`[workflow-runner] could not resume ${runId}: ${res.message}`)
        } catch (err) {
          console.warn(`[workflow-runner] could not resume ${runId}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    }
    const delay = opts.resumeInterruptedDelayMs ?? DEFAULT_RESUME_INTERRUPTED_DELAY_MS
    const timer = setTimeout(() => void resumeAll(), Math.max(0, delay))
    timer.unref?.()
    unsubscribers.push(() => clearTimeout(timer))
  }

  return runner
}
