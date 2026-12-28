/**
 * Daemon wiring for the cron scheduler, the routine registrar and the
 * workflow runner, extracted from `index.ts` (whose size is capped by the
 * runtime freeze). Behaviour is unchanged.
 */

import { withHiddenOutput } from "../automation/cron-redact.js"
import { routineJobGuards } from "./routine-job-app.js"
import { refreshedLauncher } from "../sessions/launcher-grants.js"
import { compileWorkflow } from "@agentproto/workflow-runtime"
import { callerAppEnv } from "../apps/app-call-caller.js"
import { declaringAppOfWorkflowFile, ownerAppOfWorkflowFile } from "../apps/workflow-file-owner.js"
import { launcherRefusal, listsRefusal } from "../tools/launcher-gate.js"
import { isWorkflowAsInstalled } from "../apps/install/workflow-digest.js"
import type { HostEventRegistration } from "@agentproto/lifecycle"
import type { CronAdapterCheckDeps } from "../automation/cron-action.js"
import { createCronScheduler, DEFAULT_OBSERVE_TIMEOUT_MS, type CronJob, type CronScheduler } from "../automation/cron-scheduler.js"
import { createSessionTurnObserver } from "../automation/cron-turn-observer.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"
import type { AppReadGrantResolver } from "../apps/read-grants.js"
import type { AppRegistry } from "../apps/registry.js"
import { defaultToolApprovalPolicy } from "../apps/exposed-tools.js"
import {
  resolveAgentRefsForWorkflow,
  resolveAppToolsForWorkflow,
  resolveWorkflowToolHostEnv,
} from "../apps/tools.js"
import type { ApprovalsEngine } from "../approvals/engine.js"
import type { GuardedToolCall } from "../tools/guarded-call/guarded-call.js"
import type { EventRing } from "../event-ring.js"
import type { AgentAdapterLister, AgentAdapterResolver } from "../http/http-adapter-types.js"
import { createLazyWorkflowRequests } from "../approvals/workflow-requests/requests.js"
import { createWorkflowRunner, type WorkflowRunner } from "../orchestration/workflow-runner.js"
import { createDaemonRoutineRegistrar } from "../routines/reconcile-supervisor.js"
import type { SandboxProviderResolver } from "../sandbox/adapters.js"
import type { SessionEventBus } from "../sessions/event-bus.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { WaitingOnSources } from "../sessions/waiting-on.js"
import { cronScheduleSources } from "../sessions/waiting-on-sources.js"
import { createDaemonToolRegistry, mergeAppAndDaemonToolRegistry } from "../tools/workflow-tool-registry.js"
import type { WebhookNotifier } from "../webhook-notifier.js"

/** Env overrides for the workflow runner's run-history bounds. Unset / invalid
 *  values keep the runner's defaults. */
function workflowRunnerEnvOptions(env: NodeJS.ProcessEnv): {
  outputLimits?: Partial<{ stepInlineBytes: number; previewChars: number; runBudgetBytes: number; runOutputInlineBytes: number; errorChars: number }>
  summaryMaxCount?: number
  summaryMaxAgeMs?: number
  approvalTtlMs?: number
} {
  const num = (key: string): number | undefined => {
    const n = Number.parseInt(env[key] ?? "", 10)
    return Number.isFinite(n) && n >= 0 ? n : undefined
  }
  const limits = {
    stepInlineBytes: num("AGENTPROTO_WORKFLOW_STEP_OUTPUT_BYTES"),
    previewChars: num("AGENTPROTO_WORKFLOW_OUTPUT_PREVIEW_CHARS"),
    runBudgetBytes: num("AGENTPROTO_WORKFLOW_RUN_OUTPUT_BUDGET_BYTES"),
    runOutputInlineBytes: num("AGENTPROTO_WORKFLOW_RUN_RESULT_BYTES"),
    errorChars: num("AGENTPROTO_WORKFLOW_ERROR_CHARS"),
  }
  const outputLimits = Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined))
  const summaryMaxCount = num("AGENTPROTO_WORKFLOW_SUMMARY_MAX")
  const summaryMaxAgeMs = num("AGENTPROTO_WORKFLOW_SUMMARY_MAX_AGE_MS")
  const approvalTtlMs = num("AGENTPROTO_WORKFLOW_APPROVAL_TTL_MS")
  return {
    ...(Object.keys(outputLimits).length > 0 ? { outputLimits } : {}),
    ...(summaryMaxCount !== undefined ? { summaryMaxCount } : {}),
    ...(summaryMaxAgeMs !== undefined ? { summaryMaxAgeMs } : {}),
    ...(approvalTtlMs !== undefined ? { approvalTtlMs } : {}),
  }
}

export interface CronAndRoutinesDeps {
  sessions: SessionsRegistry
  sessionEvents: SessionEventBus
  eventRing: EventRing
  daemonMcpUrl: string
  resolveAgentAdapter?: AgentAdapterResolver
  resolveSandboxProvider: SandboxProviderResolver
  listAgentAdapters?: AgentAdapterLister
  getAuthProfile: NonNullable<CronAdapterCheckDeps["getAuthProfile"]>
  dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
  toolGuard: GuardedToolCall
  workspace: string
  persist: boolean
  waitingOnSources: WaitingOnSources
  hostEvents: () => readonly HostEventRegistration[]
  getAppRegistry: () => AppRegistry
  onReconciled: () => Promise<{ active: string[]; refused: Array<{ bindingId: string; error: string }> } | void>
  onMissing: (ids: readonly string[]) => void
}

/**
 * Build the cron scheduler and the AIP-41 routine registrar. Set
 * `waitingOnSources.listScheduledPrompts` from the scheduler's jobs, then
 * start the reconcile supervisor.
 */
export function createCronAndRoutines(deps: CronAndRoutinesDeps): {
  cronScheduler: CronScheduler
  routineRegistrar: RoutineRegistrar
  stopRoutineReconcile: () => void
  /** The job as the scheduler itself holds it, with no view that hides output in between. */
  jobOf: (jobId: string) => CronJob | undefined
} {
  // Cron scheduler — singleton per daemon, persisted to
  // ~/.agentproto/cron-jobs.json. Jobs survive daemon restarts;
  // skipped fires during downtime are NOT backfilled (documented behaviour).
  // Agent jobs fire as `agent_start` calls through `dispatchTool`;
  // `resolveAgentAdapter` restarts a dead `prompt-session` target and, at
  // create time, refuses an agent job whose adapter doesn't resolve
  // (`getAuthProfile`/`listAgentAdapters` only word that error). Command
  // jobs need none of them.
  // Follow a cron-spawned session's first turn to a real outcome, reusing the
  // same `monitorSessionWait` core `agentproto sessions wait --until turn-end`
  // / `session_monitor` use. Injected so the scheduler stays unit-testable.
  const observeCronTurn = createSessionTurnObserver({
    registry: deps.sessions,
    sessionEvents: deps.sessionEvents,
    eventRing: deps.eventRing,
  })
  // A routine an app declares fires with no request: see `routine-job-app.ts` for whom its job acts for.
  let registrarRef: RoutineRegistrar | undefined
  const guards = routineJobGuards(() => registrarRef, id => innerScheduler.get(id))
  const innerScheduler = createCronScheduler({
    runForJob: guards.runForJob,
    keepOutput: guards.kept,
    sessionEvents: guards.announceOn(deps.sessionEvents),
    registry: deps.sessions,
    daemonMcpUrl: deps.daemonMcpUrl,
    ...(deps.resolveAgentAdapter ? { resolveAgentAdapter: deps.resolveAgentAdapter } : {}),
    resolveSandboxProvider: deps.resolveSandboxProvider,
    ...(deps.listAgentAdapters ? { listAgentAdapters: deps.listAgentAdapters } : {}),
    getAuthProfile: deps.getAuthProfile,
    dispatchTool: deps.dispatchTool,
    toolGuard: deps.toolGuard,
    workspace: deps.workspace,
    persist: deps.persist,
    observeTurn: observeCronTurn,
    observeTimeoutMs: DEFAULT_OBSERVE_TIMEOUT_MS,
  })
  // What a run of such a job returned is the app's data: a caller that may not reach the app does not read it back.
  const cronScheduler = withHiddenOutput(innerScheduler, guards.hidden)
  deps.waitingOnSources.listScheduledPrompts = () => cronScheduleSources(cronScheduler.list())

  // AIP-41 routine registrar — reads `.routines/*/ROUTINE.md`, validates, and
  // reconciles live CronScheduler jobs for every enabled cron-scheduled
  // routine. It also supervises missing jobs (periodic heal + alert); see
  // routines/reconcile-supervisor.ts.
  const { registrar: routineRegistrar, stop: stopRoutineReconcile } = createDaemonRoutineRegistrar({
    workspace: deps.workspace,
    hostEvents: deps.hostEvents,
    cronScheduler,
    dispatchTool: deps.dispatchTool,
    appRegistry: deps.getAppRegistry,
    onReconciled: deps.onReconciled,
    onMissing: deps.onMissing,
  })
  registrarRef = routineRegistrar
  return { cronScheduler, routineRegistrar, stopRoutineReconcile, jobOf: id => innerScheduler.get(id) }
}

export interface WorkflowRunnerForDeps {
  sessions: SessionsRegistry
  sessionEvents: SessionEventBus
  resolveAgentAdapter?: AgentAdapterResolver
  webhookNotifier: WebhookNotifier
  persist: boolean
  resolveSandboxProvider: SandboxProviderResolver
  daemonMcpUrl: string
  workspace: string
  appReadGrants: AppReadGrantResolver
  dispatchTool: (name: string, inputs: Record<string, unknown>) => Promise<unknown>
  getAppRegistry: () => AppRegistry
  getApprovalsEngine: () => ApprovalsEngine
  appToolApprovalTimeoutMs?: number
  resolveModelRoleId: (role: string) => Promise<string | undefined>
  /** The tool ids the daemon dispatches right now; throws while the daemon is still booting. */
  listRegisteredToolIds: () => Promise<string[]>
}

/**
 * Workflow runner — singleton per daemon, shared across all MCP
 * connections. Persists run state to ~/.agentproto/workflow-runs.json so
 * runs survive daemon restarts (interrupted runs are marked "failed" on
 * load). Only wired when `resolveAgentAdapter` is available (workflow steps
 * need to spawn agent sessions).
 */
export function createWorkflowRunnerFor(deps: WorkflowRunnerForDeps): WorkflowRunner | undefined {
  const resolveAgentAdapter = deps.resolveAgentAdapter
  if (!resolveAgentAdapter) return undefined
  const getAppRegistry = deps.getAppRegistry
  const getApprovalsEngine = deps.getApprovalsEngine
  // The approvals engine's view of each parked approval step: a second door to the same answer.
  const approvalRequests = createLazyWorkflowRequests(getApprovalsEngine)
  return createWorkflowRunner({
    approvalRequests,
    registry: deps.sessions,
    sessionEvents: deps.sessionEvents,
    resolveAgentAdapter,
    webhookNotifier: deps.webhookNotifier,
    persist: deps.persist,
    // Run-history bounds (see workflow-run-store.ts): env overrides for the
    // output ceilings, the in-memory summary window and the stale-approval TTL.
    ...workflowRunnerEnvOptions(process.env),
    // Sandbox-capable agent steps (`AgentStep.sandbox` / workflow_start's
    // step `sandbox`) resolve providers through the same resolver
    // `agent_start.sandbox` uses.
    resolveSandboxProvider: deps.resolveSandboxProvider,
    // Agent-step sessions get this gateway mounted (scoped to the agent's
    // declared tools) — same default `agent_start` applies.
    daemonMcpUrl: deps.daemonMcpUrl,
    // Hidden from app-workflow sessions (app-boundary.ts).
    daemonWorkspace: deps.workspace,
    appReadGrants: deps.appReadGrants,
    // Compile a loaded WORKFLOW.md handle into a runnable RuntimeWorkflow
    // for `workflow_run_file` / `startFromFile`. `tool` steps resolve
    // through `createDaemonToolRegistry` — a per-handle registry scanning
    // the step graph for referenced tool ids and routing each through
    // the same `dispatchTool` the routine registrar / cron scheduler use
    // (see `workflow-tool-registry.ts`). Agent-step workflows are
    // unaffected: an empty tool registry compiles them exactly as before.
    // `agentRefs` resolves a declarative agent-step's `agent.ref` against
    // whichever installed app bundles this workflow id (undefined when
    // none does — a plain `workflow_run_file` outside any app).
    //
    // `resolveAppToolsForWorkflow` loads the owning app's own
    // AIP-14/30 TOOL.md/DRIVER.md bundles (undefined for a workflow no
    // installed app bundles, or one whose app bundles neither) and
    // `mergeAppAndDaemonToolRegistry` merges them over the daemon
    // passthrough registry — an app tool id wins over a daemon tool of
    // the same id, logged here. The run's own `workflowMdPath` takes
    // priority over the `app_install` registry — see
    // `resolveAppToolsForWorkflow`'s doc.
    compileWorkflow: async (handle, workflowMdPath, launchers, callerApp) => {
      const appRegistry = getAppRegistry()
      // A workflow an installed app declares, as it was when the app was installed: the launcher's allow list and profile do not
      // refuse its steps (its deny list does). A declared file rewritten since is judged as a workflow the session supplied.
      const note = (line: string): void => console.warn(`[workflow ${handle.id}] ${line}`)
      const declaringId = declaringAppOfWorkflowFile(appRegistry, workflowMdPath)
      const declaringApp = declaringId === undefined ? undefined : appRegistry.getApp(declaringId)
      const declared = declaringApp !== undefined && isWorkflowAsInstalled(declaringApp, workflowMdPath, handle)
      if (declaringApp !== undefined && !declared && launchers !== undefined && launchers.length > 0) note(`differs from the workflow "${declaringApp.appId}" declared when it was installed (or was installed before this was recorded): its steps are judged by the launcher's allow list and profile; reinstall the app to sanction the change`)
      const daemonRegistry = createDaemonToolRegistry(handle, deps.dispatchTool, (tool, args) => { const listed = listsRefusal({ tool, launchers, sessions: deps.sessions, apps: () => appRegistry.listApps(), declared, note }); if (listed !== undefined) return Promise.resolve(listed); return launcherRefusal({ tool, args, launchers, sessions: deps.sessions }) }, launchers, ls => ls.map(l => ({ ...refreshedLauncher(l, deps.sessions), gone: deps.sessions.get(l.sessionId) === undefined })), ownerAppOfWorkflowFile(appRegistry, workflowMdPath))
      const appRegistryEntry = await resolveAppToolsForWorkflow(appRegistry, handle.id, workflowMdPath, {
        approvals: getApprovalsEngine(),
        approvalTimeoutMs: deps.appToolApprovalTimeoutMs,
        toolApprovalPolicy: defaultToolApprovalPolicy,
        ...(launchers !== undefined ? { launchers, sessions: deps.sessions, declared, note } : {}),
      })
      const merged = mergeAppAndDaemonToolRegistry(daemonRegistry, appRegistryEntry, {
        onOverride: toolId =>
          console.warn(
            `[workflow ${handle.id}] app-bundled tool '${toolId}' overrides the daemon tool of the same id`,
          ),
      })
      // AIP-53 data plan: a workflow an installed app owns runs its tool
      // steps with the app's RESOLVED data dir in the driver's hostEnv
      // (AGENTPROTO_APP_DATA_DIR) - the same path the app_data_* plane
      // resolves against. A workflow no installed app owns compiles
      // without one, exactly as before.
      // The app that called this run (`app_call`) is told to its app tools by two variables the daemon sets when an app called, and leaves absent when none did.
      const toolHostEnv = { ...resolveWorkflowToolHostEnv(appRegistry, handle.id, workflowMdPath), ...callerAppEnv(callerApp) }
      return compileWorkflow(handle, {
        ...merged,
        onWarn: line => console.warn(`[workflow] ${line}`),
        hostEnv: toolHostEnv,
        // Asked as an `optional` tool step starts: an app that arrives or leaves between runs is seen. A daemon not ready throws, which fails the step.
        isToolRegistered: async id => Object.hasOwn(appRegistryEntry?.tools ?? {}, id) || (await deps.listRegisteredToolIds()).includes(id),
        agentRefs: await resolveAgentRefsForWorkflow(
          appRegistry,
          handle.id,
          deps.resolveModelRoleId,
          resolveAgentAdapter,
          { workflowPath: workflowMdPath, steps: handle.steps },
        ),
      })
    },
    // App state ledger bridge: runs whose workflow belongs to an
    // installed app append stage-started/gate-report/stage-done/blocked
    // events to that app's ledger (see workflow-runner.ts, WP-Q).
    appRegistry: getAppRegistry(),
  })
}

export { registerWorkflowDefinitionTools } from "./definition-tools.js"
