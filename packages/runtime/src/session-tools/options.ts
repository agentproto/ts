import type { DesktopListOptions } from "../conversations/desktop-conversations.js"
import type { ReviewRunner } from "../review/runner.js"
import type { SessionsRegistry } from "../sessions/types.js"
import type { SpawnDefaultsConfig } from "../config/spawn-defaults.js"
import { type SessionScreencastReader } from "../browser/session-screencast.js"
import type { RegisterAgentToolsOptions } from "../agent-tools.js"; import type { PermissionsCallerOptions } from "../permissions/permissions-tools.js"
import type { CronScheduler } from "../automation/cron-scheduler.js"
import type { RoutineRegistrar } from "../automation/routine-registrar.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import type { McpProxyRegistry } from "../mcp/proxy.js"
import type { McpObservationStore } from "../mcp/session-observer.js"
import type { AppRegistry } from "../apps/registry.js"
import type { RemoteController } from "../remote-controller.js"
import type { WorkflowSourcesDeps } from "../workflows/sources.js"
import type { TaskLedger } from "../orchestration/task-ledger.js"
import { type ProcessStatsService } from "../host/process-stats.js"
import { type HostLoadService } from "../host/load.js"
import type { SpawnAgentSessionDeps } from "../spawn/session-spawn.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import type { WebhookNotifier } from "../webhook-notifier.js"
import type { AgentAdapterResolver, AgentAdapterLister, AgentAdapterInstaller, CatalogModelsLister, AdapterCapabilitiesLister } from "../http/http-adapter-types.js"
import type { SandboxProviderResolver } from "../sandbox/adapters.js"
import { type WorktreeStatusLister } from "../git/status.js"
import { type WorktreeGcRunner } from "../git/gc.js"
import { type BranchGcRunner, type BranchGcVerdictRecorder, type BranchGcVerdictReader, type BranchGcRestorer } from "../git/branch-gc.js"
import { type SandboxCheckpointGcRunner } from "../sandbox/checkpoint-gc.js"


import type { SessionEventBus } from "../sessions/event-bus.js"
export interface RegisterSessionToolsOptions extends PermissionsCallerOptions {
  registry: SessionsRegistry
  /** Where `includeExternal` reads the Desktop conversation store (test seam). */
  desktopListOptions?: DesktopListOptions
  /** What each session's harness actually loaded from the daemon's `/mcp`
   *  mount; folded into `session_capabilities.mcpServers`. */
  mcpObservations?: McpObservationStore
  /** Absolute path to the workspace root the daemon is bound to — the
   *  SAME workspace `command_execute` gates against. Required (not
   *  optional) on purpose: `terminal_start` resolves its terminal-gate
   *  mode from this workspace's allowlist file, and an unconfigured
   *  host silently running ungated terminals is exactly the defect
   *  class the gate exists to close. */
  workspace: string
  /** Session event bus. Optional: when given, `inbox_wait` registers its detach wait adapter (a detached wait is
   *  woken by `session:message`). A registration without it leaves any adapter registered earlier untouched. */
  sessionEvents?: SessionEventBus
  /** Optional adapter resolver — required for `agent_start`
   *  (the others work with raw spawn sessions too). When unset the
   *  start tool returns a clear error pointing at the host wiring. */
  resolveAgentAdapter?: AgentAdapterResolver
  /** Optional adapter lister — when wired, exposes `adapter_list`
   *  MCP tool. Without it the tool returns a clear "not configured"
   *  error pointing at the host wiring. */
  listAgentAdapters?: AgentAdapterLister
  /** Optional harness capability-discovery lister — when wired, exposes
   *  `harness_capabilities` MCP tool. Without it the tool returns a clear
   *  "not configured" error pointing at the host wiring. */
  listHarnessCapabilities?: AdapterCapabilitiesLister
  /** Optional adapter installer — when wired, exposes `adapter_install`
   *  MCP tool. Without it the tool returns a clear "not configured" error
   *  pointing at the host wiring. */
  installAgentAdapter?: AgentAdapterInstaller
  /** Optional catalog lister — when wired, exposes the read-only
   *  `catalog_models` MCP tool. Without it the tool returns a clear "not
   *  configured" error pointing at the host wiring. */
  listCatalogModels?: CatalogModelsLister
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.ensureLlmEndpointRunning`. */
  ensureLlmEndpointRunning?: SpawnAgentSessionDeps["ensureLlmEndpointRunning"]
  /** Forwarded to `registerAgentTools`, see
   *  `RegisterAgentToolsOptions.loadCommandAllowlist`. */
  loadCommandAllowlist?: RegisterAgentToolsOptions["loadCommandAllowlist"]
  /** config.json `defaults` loader — same seam as
   *  `RestartAgentSessionOptions.loadDefaultsConfig` in session-restart-core.ts.
   *  Threaded into `session_restart`'s pty-native billing-auth re-resolution
   *  (`resolveResumeAuth`) so tests can inject a stub instead of touching the
   *  real `~/.agentproto/config.json`. Defaults to reading the real file via
   *  `loadConfig` when omitted, same as every other restart call site. */
  loadDefaultsConfig?: () => Promise<SpawnDefaultsConfig | undefined>
  /** Forwarded to `registerAgentTools` — the daemon's own plain `/mcp`
   *  gateway URL, defaulted onto `hermes` `agent_start` spawns that
   *  pass no `mcpServers`. See `RegisterAgentToolsOptions.daemonMcpUrl`. */
  daemonMcpUrl?: string
  /** Optional MCP proxy registry — when wired, exposes 3 tools that
   *  let the operator drive imported MCPs (chrome-devtools, goose-bridge,
   *  …) through the daemon as a single MCP entry point. */
  mcpProxy?: McpProxyRegistry
  /** Capability catalogue (`capabilities_catalog`) wiring: installed apps,
   *  remote tunnel status, the real registered-tool count, optional workflow
   *  definition sources and the daemon version. */
  appRegistry?: AppRegistry
  remote?: RemoteController
  listRegisteredToolIds?: () => Promise<string[]>
  workflowDefinitionSources?: WorkflowSourcesDeps
  daemonVersion?: string
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.deviceMirrorSync`. */
  deviceMirrorSync?: RegisterAgentToolsOptions["deviceMirrorSync"]
  /** Optional cron scheduler: used by `session_restart` to RE-ARM the
   *  cron jobs that targeted the restarted session: a restart continues the
   *  conversation under a NEW id, so a `prompt-session` job naming the old
   *  id would fail its next tick. Omitted → no re-arm (the restart still
   *  works; only the cron target goes stale). */
  cronScheduler?: CronScheduler
  /** Schedules reads for `capabilities_catalog` (routines via `inspect()`, without reconciling). */
  routineRegistrar?: RoutineRegistrar
  /** Workflow run history for `capabilities_catalog` (recent runs and last error). */
  workflowRunner?: WorkflowRunner
  /** Whether the registry was constructed with a PTY factory — when
   *  true, expose the four terminal session tools. When false, the
   *  tools return a clear "not configured" error. */
  ptyEnabled?: boolean
  /** Optional allowlist — when set, only tools whose name is in the
   *  set are registered (the scoped orchestrator sub-gateway, WP2).
   *  Omitted → register everything, today's behaviour. */
  toolSubset?: ReadonlySet<string>
  /** Optional orchestrator-injection builder (WP3). When wired, the
   *  `orchestrator` field on `agent_start` mints a scoped
   *  sub-gateway token, builds the `mcpServers` entry pointing the
   *  child at `/mcp/orchestrator?scope=<token>`, and returns a
   *  `bindLifecycle` hook the handler calls (with the spawned session
   *  id) so the token is revoked when that session exits. Closed over
   *  the gateway's scope-token registry + HTTP port + session-event
   *  bus in `createGateway`. Omitted → `orchestrator` is rejected with
   *  a clear "not enabled" error. */
  buildOrchestratorMcp?: RegisterAgentToolsOptions["buildOrchestratorMcp"]
  /** Calling orchestrator's scope (orchestrator WP4). Present ONLY on
   *  the scoped sub-gateway server (built per-request from a verified
   *  scope-token), absent on the root `/mcp` server. When present it is
   *  the identity of the orchestrator driving these tools, so:
   *    - spawns are attributed (`parentSessionId = ownerSessionId`,
   *      `depth = depth + 1`) and gated by the depth cap + child quota;
   *    - `session_list`/`agent_sessions_list`/`agent_kill` are
   *      restricted to the caller's subtree.
   *  Absent → full visibility, depth-0 spawns, no parent (today's root
   *  behaviour). */
  callerScope?: OrchestratorScope
  /** Forwarded to `registerAgentTools` — the trusted `?callerSessionId=` of
   *  this `/mcp` request, used as the implicit auto-parent for attach-by-
   *  default. See `RegisterAgentToolsOptions.callerSessionId`. */
  callerSessionId?: string
  /** The daemon's single screencast reader (the one behind `GET
   *  /sessions/:id/screencast.jpg`), backing `session_screencast_frame`.
   *  Omitted → the tool answers its normal miss message. */
  sessionScreencast?: SessionScreencastReader
  /** Forwarded to `registerAgentTools`: the session a valid session token on
   *  this `/mcp` request was minted for. See
   *  `RegisterAgentToolsOptions.credentialSessionId`. */
  credentialSessionId?: string
  /** Forwarded to `registerAgentTools` — the connecting client's source label
   *  from this `/mcp` request's `?origin=` query, used as the default origin
   *  for a spawn that doesn't set its own. See
   *  `RegisterAgentToolsOptions.mcpBridgeOrigin`. */
  mcpBridgeOrigin?: string
  /** Optional webhook notifier — when provided, per-session `notifyUrl`
   *  values from `agent_start` are registered on spawn and
   *  unregistered on exit via the session-event bus. */
  webhookNotifier?: WebhookNotifier
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.loadRoleRegistry`. */
  loadRoleRegistry?: RegisterAgentToolsOptions["loadRoleRegistry"]
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.resolveSandboxProvider`. */
  resolveSandboxProvider?: SandboxProviderResolver
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.provisionWorktree`. */
  provisionWorktree?: RegisterAgentToolsOptions["provisionWorktree"]
  /** Process-stats sampler behind `session_list({stats})` / `session_stats`.
   *  Defaults to the process-wide shared service; tests inject a fake table. */
  processStats?: ProcessStatsService
  /** Host-load collector behind `host_load`. Defaults to the process-wide
   *  shared service; tests inject fake probes. */
  hostLoad?: HostLoadService
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.resolveWorktreeIsolation`. */
  resolveWorktreeIsolation?: RegisterAgentToolsOptions["resolveWorktreeIsolation"]
  /** Forwarded to `registerAgentTools` — the completion-policy supervisor used
   *  to auto-attach a windowed cost-budget policy for an `agent_start` carrying
   *  `costBudget` (phase 4). See `RegisterAgentToolsOptions.supervisor`. */
  supervisor?: RegisterAgentToolsOptions["supervisor"]
  /** Task ledger — lets `session_checkpoint` / `session_continue_fresh` fill
   *  the checkpoint's `nextStep` from the session's open tasks. Optional:
   *  without it (and without `supervisor` for the last gate result) the
   *  checkpoint falls back to the transcript alone. */
  taskLedger?: TaskLedger
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.agentPromptInterrupt`, the unset-default for `interrupt` on
   *  `agent_prompt` / `message_parent`. See
   *  `RegisterAgentToolsOptions.defaultAgentPromptInterrupt`. */
  defaultAgentPromptInterrupt?: RegisterAgentToolsOptions["defaultAgentPromptInterrupt"]
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.messaging.allowSiblings`. */
  messagingAllowSiblings?: RegisterAgentToolsOptions["messagingAllowSiblings"]
  /** `defaults.messaging.allowSameWorkspace` - forwarded to
   *  `registerAgentTools`. */
  messagingAllowSameWorkspace?: RegisterAgentToolsOptions["messagingAllowSameWorkspace"]
  /** `defaults.messaging.peerGroups` - forwarded to
   *  `registerAgentTools`. */
  messagingPeerGroups?: RegisterAgentToolsOptions["messagingPeerGroups"]
  /** `defaults.messaging.grants` - forwarded to `registerAgentTools`. */
  messagingGrants?: RegisterAgentToolsOptions["messagingGrants"]
  /** `defaults.messaging.peerBinding` - forwarded to
   *  `registerAgentTools`. */
  messagingPeerBinding?: RegisterAgentToolsOptions["messagingPeerBinding"]
  /** Forwarded to `registerAgentTools` — config.json
   *  `defaults.messaging.agentInterrupt`. */
  messagingAgentInterrupt?: RegisterAgentToolsOptions["messagingAgentInterrupt"]
  /** `delivery.apply` - forwarded to `registerAgentTools`. */
  deliveryApply?: RegisterAgentToolsOptions["deliveryApply"]
  /** `defaults.messaging.anonymousSend` - forwarded to `registerAgentTools`. */
  messagingAnonymousSend?: RegisterAgentToolsOptions["messagingAnonymousSend"]
  messagingLabelAddressing?: RegisterAgentToolsOptions["messagingLabelAddressing"]
  /** `mcp.noCallerIdentity` - forwarded to `registerAgentTools`. */
  noCallerIdentity?: RegisterAgentToolsOptions["noCallerIdentity"]
  /** `mcp.noCallerIdentity: "ask"` - forwarded to `registerAgentTools`. */
  requestAnonymousMessageApproval?: RegisterAgentToolsOptions["requestAnonymousMessageApproval"]
  /**
   * Optional git-worktree status lister powering `worktree_status`.
   * Injected here (rather than defaulted inside the runtime) because the join
   * runs over `@agentproto/worktree`, a dependency the runtime deliberately
   * does NOT take. The CLI wires it. Omitted → `worktree_status` returns a
   * clear "not enabled" error.
   */
  listWorktreeStatuses?: WorktreeStatusLister
  /**
   * Optional git-worktree `gc` runner powering `worktree_gc`. Injected here
   * (rather than defaulted inside the runtime) for the same reason as
   * `listWorktreeStatuses`: the plan/apply engine runs over
   * `@agentproto/worktree`, a dependency the runtime deliberately does NOT
   * take. The CLI wires it. Omitted → `worktree_gc` returns a clear "not
   * enabled" error.
   */
  runWorktreeGc?: WorktreeGcRunner
  /**
   * Optional branch-`gc` runner powering `branch_gc` — same injection reason
   * as `runWorktreeGc` (the engine lives in `@agentproto/worktree`). Omitted
   * → `branch_gc` returns a clear "not enabled" error.
   */
  runBranchGc?: BranchGcRunner
  /**
   * Optional sandbox-checkpoint-`gc` runner powering
   * `sandbox_checkpoint_gc` — same injection reason as `runBranchGc` (the
   * engine lives in `@agentproto/worktree`). Omitted → the tool returns a
   * clear "not enabled" error.
   */
  runSandboxCheckpointGcSweep?: SandboxCheckpointGcRunner
  /** Optional verdict recorder powering `branch_gc_verdict`. Same injection reason. */
  recordBranchGcVerdict?: BranchGcVerdictRecorder
  /** Optional verdict reader powering `branch_gc_verdict_get`. Same injection reason. */
  readBranchGcVerdict?: BranchGcVerdictReader
  /** Optional restorer powering `branch_gc_restore`. Same injection reason. */
  restoreBranchGc?: BranchGcRestorer
  /** Directory `branch_gc`'s background jobs write their finished result to
   *  (the file `branch_gc_status`'s `resultPath` points at). Defaults to
   *  `~/.agentproto/branch-gc/jobs`. Injectable so tests can point it at a
   *  temp dir instead of the real home directory. */
  branchGcJobsDir?: string
  /** Same, for `sandbox_checkpoint_gc`'s background jobs
   *  (`sandbox_checkpoint_gc_status`). Defaults to
   *  `~/.agentproto/sandbox-checkpoint-gc/jobs`. */
  sandboxCheckpointGcJobsDir?: string
  /** Same, for `worktree_gc`'s background jobs (`worktree_gc_status`).
   *  Defaults to `~/.agentproto/worktree-gc/jobs`. */
  worktreeGcJobsDir?: string
  /** Same, for `session_wrapup_plan`'s background jobs
   *  (`session_wrapup_status`). Defaults to `~/.agentproto/session-wrapup/jobs`. */
  sessionWrapupJobsDir?: string
  /** Same, for `session_gc`'s background jobs (`session_gc_status`).
   *  Defaults to `~/.agentproto/session-gc/jobs`. */
  sessionGcJobsDir?: string
  /** Same, for `session_wrapup_apply`'s background jobs (polled through
   *  `session_wrapup_status`, ids `swa_…`). Defaults to
   *  `~/.agentproto/session-wrapup/apply-jobs`. */
  sessionWrapupApplyJobsDir?: string
  /** Forwarded to `registerAgentTools` — see
   *  `RegisterAgentToolsOptions.isSessionChatInstalled`. */
  isSessionChatInstalled?: RegisterAgentToolsOptions["isSessionChatInstalled"]
  /** The gateway-singleton review runner (review-runner.ts) — when wired,
   *  `session_tree` attaches a `reviews` badge (latest 3) to every node that
   *  has requested a review. Omitted ⇒ `session_tree` never carries
   *  `reviews`, same output as before this field existed. */
  reviewRunner?: ReviewRunner
}
