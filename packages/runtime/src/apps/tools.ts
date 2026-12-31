import type { OwnerAppApproval } from "./tool-approval.js"
import { runBundledAppTool } from "./bundled-tool.js"
import { installedUiRecord } from "./install/installed-ui.js"
import { registerAppInstallTool } from "./install/app-install-tool.js"
import { removeInstalledApp, type RemoveAppDeps } from "./install/remove-app.js"
import { errorResult, installPayload, textResult } from "./install/tool-result.js"
export { errorResult, textResult }
import { createRemoteCatalogEntryLoader } from "./install/catalog-entries.js"
import { PANEL_CONFIRMED_INSTALL_TOOLS, guardPanelInstall } from "./install/panel-confirm.js"
export { appInstallConfirmationClass, buildAppInstallPreview, type AppInstallPreview } from "./install/panel-confirm.js"
import { registerInstallPlanTools } from "./install/plan-tools.js"
import { registerAppUpdateTools } from "./install/update-tools.js"
import { createInstallLicensing } from "./entitled/licensing.js"
import type { EntitlementStore } from "./entitled/store.js"
/**
 * MCP tools that install and run `@agentproto/app` apps — a bundle of
 * one or more AIP-42 agents plus the AIP-15 workflows they run, emitted
 * under `<dir>/.agentproto/` by `defineApp().emit(dir)`.
 *
 * Tools:
 *   app_install   loadAppHandle(dir) → validate → persist an installed-app record
 *   app_list      installed apps + a runs summary
 *   app_run       spawn a session per selected agent (each agent resolves its
 *                 own adapter/harness; model is pass-through, optional
 *                 `sequence` runs agents one-at-a-time under one appRunId)
 *   app_status    fan out an app_run's sessions + the app's workflow runs
 *   app_stop      kill an app_run's sessions
 *
 * `app_install` moves workflow-step tool-id validation from STEP-DISPATCH
 * time (where it used to surface, deep into a run — see
 * `output/phase-a-findings.md` A2: `unknown daemon tool "apply_patch"`) to
 * install time, listing every missing id at once instead of failing one
 * step at a time.
 */

import { resolveInstalledAppId } from "@agentproto/apps"
import { agentprotoHome, expandHomePath } from "../agentproto-home.js"; import { asAppCall } from "../operator-proof/app-call.js"
import { executeWithSecrets, type AppSecretSource } from "./secret-resolution.js"
import { registerAppLinkMintTool } from "../tunnels/app-link-mint-tool.js"
import type { AppShareDefaults } from "../tunnels/app-links.js"
import { existsSync } from "node:fs"; import { dispatchForLink, type LinkOwnerFacts } from "./link-owner-answer.js"
import { cp, mkdir, readFile, readdir, stat } from "node:fs/promises"

import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import { readFrontMatter } from "@agentproto/manifest/front-matter"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { dataDictionaryPath, dataDirEnvWarning, exposedToolName, loadAppHandle, loadAppBundledTools, parseDataDictionary, parseExposedTools, peekAppUi, scanDataDirEnvUsage, type AppExposedTool, type AppUiBuildConfig, type OpenAIAppUiExtension } from "@agentproto/app"
import { isAppConfigPending, seedAppConfigExample } from "../config/app-config.js"
import { ensureAppUiBuilt } from "./ui-build.js"
import { gatewayToolRefusal } from "../tools/tool-deny-gate.js"; import { grantsOfCaller, type CallerRefusals } from "../tools/inherit-deny.js"; import { dispatchDaemonToolFor, type DaemonToolHint } from "./daemon-tool-door.js"
import type { ToolLists } from "../tools/tool-subset.js"
import { noAdapterError, resolveAgentModelRef, resolveAgentSpawnAdapter, type ModelRoleResolver } from "./agent-harness.js"
import { collectAgentRefs } from "./agent-ref-graph.js"
import { appRunChoosesHarness, chooseHarnessForStep, runOnPresentAgent, type PresentAgent, type PresentAgentDeps, type PresentAgentStart } from "./present-agent.js"
import { loadAgent } from "@agentproto/agent"
import type { AgentHandle, ToolRef } from "@agentproto/agent"
import { exposedToolOptInFor } from "../spawn/agent-manifest.js"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { AgentRefResolution } from "@agentproto/workflow-runtime"
import type { ToolHandle } from "@agentproto/tool"
import { normalizeToolId, runTool } from "@agentproto/driver"
import { authorizeAppTool, type AppToolApprovals, type ToolApprovalPolicy } from "./tool-approval.js"
import { appToolCallRefusal } from "./tool-call-refusal.js"
import { importedLinkGate, LINK_REFUSED_HOST_TOOLS } from "./imported-link-gate.js"; import { AccessWithdrawnError, importedCallGateOf, recheckBeforeRunning, seamRefusal, unnamedImportRefusal, blankIdentityRefusal, type AppCallSeams, type ImportedCallGate } from "./call-seams.js"; import { createDaemonToolRegistry, type AppToolRegistry } from "../tools/workflow-tool-registry.js"; import { missingWorkflowTools } from "./install/workflow-tool-need.js"; import { importedToolLookup, installUiToolWarnings, type ImportedToolLookup } from "./install/ui-tool-check.js"; import { appCallVia } from "./app-call-caller.js"; import { registerModuleTools } from "./modules/register.js"; import { runProviderWorkflow, DEFAULT_APP_CALL_TIMEOUT_MS, MAX_APP_CALL_TIMEOUT_MS, type RunCallResult } from "./app-call/run.js"; import { declaredWorkflowDigests } from "./install/workflow-digest.js"; import { assertHostRecentEnough, minimumReleaseProblem, earlyMinimumReleaseProblem, hostProblemOf } from "./install/minimum-release.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import {
  killServiceProcess, startAppServiceProcess, stopAppServiceSupervisor, cleanupLegacyServicePidFile,
  appServiceLogPath, assessRecordedServicePid, isAppServicePendingRestart, isAppServiceSupervised,
} from "./service-process.js"
import { isOnDemandService, onDemandServiceState, startOnDemandService } from "./service-on-demand.js"
import { applyAppImportBinding, type ImportStore } from "./import-binding.js"
import { approvalsInstallError } from "./approval-manifest.js"
import { keptRoutineState } from "./kept-routine-state.js"
import { prefixPrompt, projectAgentToSpawn, withToolsDeclared, type AgentProjectionCaps } from "../agent-projection.js"
import { declaredNativeTools } from "../tools/native-tools/declared.js"
import { buildAppBoundary } from "./boundary.js"
import type { AppReadGrantResolver } from "./read-grants.js"; import type { Grant } from "@agentproto/policy"
import { ensureAppWorkspace, registerAppWorkspace } from "./workspace.js"
import { resolveMainRepoPath, resolveWorktreeIdentity } from "../git/identity.js"
import { loadWorkspacesConfig } from "../config/workspaces-config.js"
import {
  createAppServiceStore,
  ensureAppServiceOwners,
  parseAppServices,
  reensureAppServiceOwners,
  removeAppServiceOwners,
  serviceActivationMode,
  serviceDisplayEntry,
  serviceOwnerLabel,
  type AppService,
  type EnsureAppServiceOwnersResult,
  type AppServiceOwner,
  type AppServiceStore,
  type SpawnServiceOwner,
  type SpawnServiceOwnerResult,
} from "./services.js"
import { APP_SERVICE_PUBLIC_URL_ENV, isExposedService, type AppServiceExposer, type AppServiceExposure } from "./service-expose.js"
import type { SessionsRegistry } from "../sessions/types.js"
import { APP_DATA_DIR_ENV } from "../sessions/contract.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import { appManifestMtime, resyncLocalApp, resyncStaleLocalApps, type LocalInstaller } from "./local-resync.js"
import { linkRouteNote, type LinkRouteNote } from "./install/owner-opens.js"
import { createAppRegistry, type AppRegistry, type AppSource, type AppRunSession, type InstalledApp, type InstalledAppLicense, type InstalledAppRef } from "./registry.js"
import { appDataPlanDir, configuredAppDataDir } from "./data-plan.js"
import { checkDataLocation } from "./data-location.js"
import { appUiToolAllowlist, pageToolsDaemonProblem, withoutPageTools, isPageOnly, pageOnlyRefusal } from "./page-only/index.js"
import { exposedCallRefusal } from "./exposed-call-refusal.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"
import {
  appVersionProblem, planExposedTools, unexposedRequiredTools, unmetRequires, unmetRequiresField,
  type ExposedToolCaller, type ExposedToolsMode, type UnmetRequirement,
} from "../tools/exposed-tools-policy.js"
import { checkInstallBindings, resolveServiceBindings, resolveToolBindings, serviceStartEnvironment, withToolBindings, type AppBindContext } from "./data-bindings.js"
import { withAppSetupState } from "./setup/tools.js"
import { findAppRootFromFile, isInside } from "./path-helpers.js"
import { appDataDir, appDataPlaneDir, assertAppDataAvailable, auditAppDataAvailability } from "./data.js"
import { AppDataAvailabilityError } from "./data-markers.js"
import { reconcileAppRunStatus } from "./run-liveness.js"
import { readRunActivity, trackSequence } from "./run-activity.js"
import { isSessionTerminal, runSequentially, sequenceEnd, waitForSessionTerminal } from "./run-sequence.js"
import { currentDetachContext } from "../tool-jobs/detach-context.js"
import { compactWorkflowRunStatus } from "../orchestration/orchestration-tools.js"
import { appStateLedgerExists, appStateSnapshot } from "./state.js"
import {
  loadAppCatalogFile, createRemoteCatalogClient, isCatalogUpdate,
  type AppCatalogEntry, type RemoteCatalogClient,
} from "./catalog.js"
import { appendRemoteRows, showcaseListing, sourceAnnouncements } from "./catalog-listing.js"
import { FIRST_PARTY_CATALOG_ENTRIES } from "../first-party-catalog.js"
import { loadConfig, type CatalogConfig } from "../config/config.js"
import { builtinPanelCatalogEntries } from "./builtin-apps.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { repairIncomplete } from "./install/repair.js"
import { registerAppProvisionTool } from "./install/provision-tool.js"
import { ADAPTER_FIELD_DEPRECATION } from "../harness-alias.js"; import { earlyInstallRefusal, installRefusal } from "./isolated/reach.js"

/** Most recent runs `app_list` ships per app (the rest is counted in
 *  `runCount`; `app_status` reads any run by id). */
export const APP_LIST_RUNS_KEPT = 20

/** Data-plane tools an app UI may only point at its own app (`args.appId`). */
const APP_DATA_PLANE_TOOLS: ReadonlySet<string> = new Set([
  "app_data_read",
  "app_data_write",
  "app_data_list",
  "app_data_migrate",
  "app_state_append",
  "app_state_get",
  "app_state_list",
])

/** The `serviceAdapter` deprecation warning fires once per process, not on
 *  every `registerAppTools` call. */
let serviceAdapterWarned = false

/** True when a stringified output carries no substantive content — guards the
 *  empty-text-block case (`content: [{type:"text", text:""}]`) from surfacing
 *  as a truthy-but-blank output downstream (D). */
export function isBlankText(line: string): boolean {
  return line === undefined || line.trim().length === 0
}

/** Drop `{type:"text"}` content blocks whose `text` is empty/whitespace so a
 *  session ending with a blank block is never forwarded/echoed as truthy. */
export function sanitizeOutputBlocks(
  blocks: ReadonlyArray<{ type: string; text?: string }> | undefined,
): Array<{ type: string; text: string }> {
  if (!blocks) return []
  return blocks.filter(b => !(b.type === "text" && isBlankText(b.text ?? ""))).map(b => ({
    type: b.type,
    text: b.text ?? "",
  }))
}

/** The shared failure for an installed app's AGENT.md that cannot be read at
 *  run time. When the app's install `dir` itself is gone (an app installed
 *  from a worktree that was later removed), say so and how to fix it. */
function agentManifestReadError(app: InstalledApp, agentId: string, agentPath: string, err: unknown): string {
  const cause = err instanceof Error ? err.message : String(err)
  const dirGone = existsSync(app.dir)
    ? ""
    : `; installed app dir "${app.dir}" no longer exists, re-run app_install for "${app.appId}" from a live checkout`
  return `agent "${agentId}": could not read AGENT.md "${agentPath}": ${cause}${dirGone}`
}

/**
 * The installed app that owns a workflow. A known WORKFLOW.md path wins:
 * resolve its app root ({@link findAppRootFromFile}) and match an installed
 * app by `dir`. No match (a WORKFLOW.md outside the registry) falls back to
 * the workflow-id lookup, with one warning (unlike F40's tool lookup, that
 * fallback IS the historical behaviour for a workflow the registry does not
 * know.
 */
function resolveOwningApp(
  appRegistry: AppRegistry,
  workflowId: string,
  workflowPath: string | undefined,
): InstalledApp | undefined {
  if (workflowPath !== undefined) {
    const root = findAppRootFromFile(dirname(resolve(workflowPath)))
    const byDir =
      root !== undefined ? appRegistry.listApps().find(a => resolve(a.dir) === root) : undefined
    if (byDir !== undefined) return byDir
    console.warn(
      `[workflow ${workflowId}] WORKFLOW.md at ${workflowPath} belongs to no installed app dir; resolved by workflow id`,
    )
  }
  return appRegistry.listApps().find(a => a.workflows.some(w => w.id === workflowId))
}

/**
 * Build `compileWorkflow`'s `agentRefs` map for a workflow bundled by an
 * installed app — every agent id the app bundles resolves to a spawn adapter
 * chosen in order (F26, see {@link resolveAgentSpawnAdapter}): the agent's OWN
 * AGENT.md `metadata.adapter`/`metadata.harness` override > a model-based
 * route (see {@link defaultAdapterForModel}). An agent that resolves to
 * nothing throws ({@link noAdapterError}) — there is no silent
 * mastra-agent fallback. A step's own `adapter:` still wins
 * over all of this — `compileAgentStep` only applies `resolved.adapter` when
 * the step itself sets none. AGENT.md's declared `model` is forwarded too
 * (`AgentRefResolution.model`), so a step that sets no `model` of its own
 * still gets the agent's.
 *
 * Everything else the AGENT.md declares travels through the same
 * projection `app_run` uses (`projectAgentToSpawn`, agent-projection.ts):
 * an adapter whose manifest names an AGENT.md-path option
 * (`agentManifestOption`, mastra-agent) gets the path as that option;
 * every other adapter gets the rendered instructions (body + persona +
 * boundaries + traits — prepended to the step's prompt), the declared
 * skills, the declared tools (gateway scope) and the warnings for what the
 * harness can't honour.
 *
 * Returns undefined when no installed app bundles `workflowId` (a plain
 * `workflow_run_file` outside any app), so a `kind:"agent"` step using
 * `agent.ref` fails compilation naming "no agent refs are configured"
 * rather than a silently-empty map producing the same message either way.
 *
 * Pass `opts.steps` (the run's own step graph) to resolve ONLY the agents
 * those steps reference; a `subworkflow` step has no loaded sub-graph here,
 * so it keeps resolving every agent of the app. Pass `opts.workflowPath` to
 * find the owning app by its WORKFLOW.md path first (falling back to the
 * workflow-id lookup for a path outside the installed registry).
 */
export async function resolveAgentRefsForWorkflow(
  appRegistry: AppRegistry,
  workflowId: string,
  resolveRole?: ModelRoleResolver,
  resolveAgentAdapter?: AgentAdapterResolver,
  opts?: { workflowPath?: string; steps?: WorkflowHandle["steps"]; presentAgents?: PresentAgentDeps },
): Promise<Record<string, AgentRefResolution> | undefined> {
  const app = resolveOwningApp(appRegistry, workflowId, opts?.workflowPath)
  if (!app) return undefined
  // When the caller knows the workflow's step graph, resolve only the agents
  // those steps reference: an unroutable agent the workflow never uses must
  // not break the whole app. An unknown step shape (subworkflow) keeps the
  // old "every agent" behaviour.
  let referencedAgentIds: Set<string> | undefined
  if (opts?.steps !== undefined) {
    const ids = new Set<string>()
    if (collectAgentRefs(opts.steps, ids)) referencedAgentIds = ids
  }
  const refs: Record<string, AgentRefResolution> = {}
  const caps = new Map<string, Promise<AgentProjectionCaps>>()
  for (const agent of app.agents) {
    if (referencedAgentIds !== undefined && !referencedAgentIds.has(agent.id)) continue
    let loaded: LoadedAgentManifest
    try {
      loaded = await loadAgentPromptDefaults(agent.path, resolveRole)
    } catch (err) {
      // AGENT.md unreadable/invalid at run time (validated at install, so
      // usually the install's `dir` vanished under it). Name the real cause:
      // with no manifest there is no adapter either, and a bare no-adapter
      // error sends the reader to edit a file that is not there.
      throw new Error(agentManifestReadError(app, agent.id, agent.path, err))
    }
    // `model: auto` with no harness leaves it to this machine: the step takes the choice `app_run` makes.
    const declared = resolveAgentSpawnAdapter(loaded.model, loaded.metadata)
    const pick = declared === undefined && resolveAgentAdapter !== undefined ? await chooseHarnessForStep(agent.id, loaded, resolveAgentAdapter, opts?.presentAgents) : undefined
    const chosen = pick?.ok ? pick : undefined
    const adapter = declared ?? chosen?.harness
    if (adapter === undefined) {
      const failure = pick && !pick.ok ? pick.error : noAdapterError(agent.id)
      // Not known to be used (the graph has a subworkflow, which hides its steps): only a step that uses it fails. Without a graph, as before, it fails here.
      if (opts?.steps === undefined || referencedAgentIds !== undefined) throw new Error(failure)
      refs[agent.id] = { adapter: "", unavailable: failure }
      continue
    }
    let adapterCaps = caps.get(adapter)
    if (adapterCaps === undefined) {
      adapterCaps = projectionCapsFor(resolveAgentAdapter, adapter)
      caps.set(adapter, adapterCaps)
    }
    const projected = projectAgentToSpawn(await withToolsDeclared(loaded), await adapterCaps)
    refs[agent.id] = {
      adapter,
      ...(projected.options !== undefined ? { options: projected.options } : {}),
      ...(projected.model !== undefined ? { model: projected.model } : {}),
      ...(chosen?.model !== undefined ? { hostModel: chosen.model } : {}),
      ...(chosen?.access !== undefined ? { access: chosen.access } : {}),
      ...(chosen?.auth !== undefined ? { auth: chosen.auth } : {}),
      ...(chosen?.turnRetry !== undefined ? { turnRetry: chosen.turnRetry } : {}),
      ...(projected.tools !== undefined ? { tools: projected.tools } : {}),
      ...(projected.nativeTools !== undefined ? { nativeTools: projected.nativeTools } : {}),
      ...(projected.skills !== undefined ? { skills: projected.skills } : {}),
      ...(projected.instructions !== undefined ? { instructions: projected.instructions } : {}),
      ...(projected.systemPrompt !== undefined ? { systemPrompt: projected.systemPrompt } : {}),
      ...(projected.warnings.length > 0 || chosen !== undefined ? { warnings: [...(chosen ? [`agent "${agent.id}" leaves its harness to this machine: running on ${chosen.harness} (${chosen.reason})`] : []), ...projected.warnings] } : {}),
    }
  }
  return refs
}

export { resolveAppToolsForWorkflow } from "./workflow-tools.js"
export { MODEL_ROUTED_ADAPTER, resolveAgentModelRef, type ModelRoleResolver } from "./agent-harness.js"

/**
 * The owning app's resolved data dir as `runTool`'s `hostEnv` for a
 * workflow's `kind:"tool"` steps (AIP-53 data plan): the daemon's
 * `compileWorkflow` closure passes this so every driver a tool step
 * dispatches receives `AGENTPROTO_APP_DATA_DIR` (a CLI driver delivers it
 * only when its `sandbox.env.pass` declares the name - the same contract
 * `app_tool_call`'s bundled tools use, see `runBundledAppTool`). The owner
 * resolves exactly like `resolveAppToolsForWorkflow`'s: a known
 * WORKFLOW.md path first (its app root), else the workflow-id registry
 * lookup. Returns undefined when no installed app owns the workflow - a
 * plain `workflow_run_file` outside any app compiles without a hostEnv,
 * exactly as before.
 */
export function resolveWorkflowToolHostEnv(
  appRegistry: AppRegistry,
  workflowId: string,
  workflowMdPath?: string,
): Record<string, string> | undefined {
  const app = resolveOwningApp(appRegistry, workflowId, workflowMdPath)
  if (!app) return undefined
  return { [APP_DATA_DIR_ENV]: appDataDir(app) }
}

/** One AGENT.md read for both adapter selection ({@link
 *  resolveAgentSpawnAdapter}) and the spawn projection
 *  (`projectAgentToSpawn`): the parsed handle, its body, its declared model
 *  (string form only — a structured `ModelRef` has no single id to pass as
 *  `agent_start.model`) after role resolution, and its raw frontmatter
 *  `metadata`. */
export async function loadAgentPromptDefaults(
  agentPath: string,
  resolveRole?: ModelRoleResolver,
): Promise<LoadedAgentManifest> {
  const { handle, body } = await loadAgent(agentPath)
  // A wrong value is a broken card.
  declaredNativeTools(handle, (await withToolsDeclared({ path: agentPath })).toolsDeclared)
  const model = await resolveAgentModelRef(typeof handle.model === "string" ? handle.model : undefined, resolveRole)
  return {
    path: agentPath,
    handle,
    ...(model !== undefined ? { model } : {}),
    ...(handle.metadata !== undefined ? { metadata: handle.metadata } : {}),
    body,
  }
}

export interface LoadedAgentManifest {
  path: string
  handle: AgentHandle
  body: string
  model?: string
  metadata?: { [k: string]: unknown }
}

/** The resolver facts `projectAgentToSpawn` needs, read once per adapter
 *  slug. An unresolvable adapter projects as a plain harness (the spawn then
 *  fails on its own with `adapter_not_found`). */
async function projectionCapsFor(
  resolveAgentAdapter: AgentAdapterResolver | undefined,
  slug: string,
): Promise<AgentProjectionCaps> {
  const resolved = resolveAgentAdapter ? await resolveAgentAdapter(slug) : null
  if (!resolved) return {}
  return {
    ...(resolved.agentManifestOption !== undefined ? { agentManifestOption: resolved.agentManifestOption } : {}),
    ...(resolved.deliversSessionSkills ? { deliversSessionSkills: true } : {}),
    ...(resolved.supportsSystemPrompt ? { supportsSystemPrompt: true } : {}),
    ...(resolved.systemPromptMaxChars !== undefined ? { systemPromptMaxChars: resolved.systemPromptMaxChars } : {}),
    ...(resolved.declaredOptions !== undefined ? { declaredOptions: resolved.declaredOptions } : {}),
  }
}

function notEnabled(tool: string): ReturnType<typeof errorResult> {
  return errorResult(
    `${tool} is not enabled — the daemon was started without an adapter resolver. ` +
      "Re-run the daemon with the `@agentproto/cli` shim wired (see playground/scripts/gateway.ts).",
  )
}

export interface AppToolCallDeps extends AppCallSeams {
  signal?: AbortSignal
  approvalTimeoutMs?: number
  approvals?: AppToolApprovals
  toolApprovalPolicy?: ToolApprovalPolicy
  /** Why the app's own and imported tools cannot run on this host (`requires.agentproto`). The daemon tools of its page still do. */
  hostProblem?: string | undefined
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>; dispatchToolHint?: DaemonToolHint // the hint of a daemon tool, beside `dispatchTool` (see DaemonToolHint)
  /** `callerSessionId` is the calling session, forwarded to the imported MCP
   *  server (Bureau binds tab ownership to it). */
  callImportedTool?: (
    alias: string,
    tool: string,
    args: Record<string, unknown>,
    callerSessionId?: string, ownerOpening?: string, ownerPage?: ImportedCallGate,
  ) => Promise<unknown>
  /** Who is calling: the session (forwarded to an imported tool), its AGENT.md
   *  opt-in and its app's `requires.apps` grants. A `write`/`approve` exposed
   *  tool on the HTTP twin needs a caller session plus an opt-in or a grant
   *  (or mode `all`), like on the gateway. */
  caller?: ExposedToolCaller
  /** Set only by the page's own route: the request names no session. Without it a `ui.pageTools` id is refused (apps/page-only). */
  pageCall?: boolean
  ownerPageImport?: true // the owner door admitted the named imported gateway under its guarded import subject
  /** The owner page's approval recheck; the cross-app route held the exposed entry's approval. */
  ownerApproval?: OwnerAppApproval; crossAppApproved?: true
  /** `defaults.apps.exposedTools`, resolved by the caller. Set only by the HTTP
   *  twin of `app_tool_call`: it then also accepts an installed app's
   *  `exposes.tools` ids that are not in `ui.tools` (what `agentproto mcp-app`
   *  forwards), under the kill-switch's access limit. Absent = `ui.tools` only. */
  exposedToolsMode?: ExposedToolsMode
  /** The request's `?denyTools=` / `?allowTools=` composed with the session's record: they filter out `exposes.tools` as on `/mcp`; a denied name also refuses any `ui.tools` id. */
  toolLists?: ToolLists
  /** The daemon's pending-permission inbox lookup (the same source
   *  `permissions_list` reads, `SessionsRegistry.listPendingPermissions`),
   *  used by `LINK_OWNERSHIP_CHECKS` to check a `permissions_respond` under a
   *  link token. Absent = that check fails closed. */
  findPendingPermission?: (id: string) => { sessionId: string } | undefined; linkOwner?: LinkOwnerFacts // absent: an app link never answers a permission as the owner (`link-owner-answer.ts`)
  /** Scoped secrets to forward to bundled app tools (`runTool({ secrets })`)
   *  without exposing them in the daemon's global `process.env`. */
  secrets?: Record<string, string>
  /** Optional lazy secret resolver invoked per bundled tool dispatch. Takes
   *  precedence over static `secrets` when provided. */
  resolveSecrets?: (
    toolId: string,
    appId: string,
  ) => Promise<Record<string, string> | undefined> | Record<string, string> | undefined
  appSecrets?: AppSecretSource; unidentifiedCaller?: string; pinnedRunner?: "app" | "host" // pinnedRunner: who the owner opening decided runs the tool (an "app" tool never falls through to a daemon tool, a "host" tool never runs a bundled one); secret source + audit sink (absent = keychain + JSONL audit); who an app tool is judged for when no session made the call and it is not the operator: the owner opening, `owner-opening:<account>`
}

/**
 * A verified AIP-53 link-SESSION token's claims, paired with the app's own
 * `ui.toolScope` declaration — everything `dispatchAllowlistedAppTool` needs
 * to run in SCOPED mode instead of its normal `ui.tools` allowlist check.
 * Resolved by http-server.ts (`appLinkToolCallAuth`) from the request, never
 * trusted from anywhere else.
 */
export interface AppLinkScope {
  toolScope: Readonly<Record<string, Readonly<Record<string, string>>>>
  claims: Readonly<Record<string, string>>
}

/**
 * Per-tool ownership checks for scoped mode, run after the claim-pinned
 * arguments are resolved and before dispatch. For a tool addressed by an
 * opaque id rather than a session argument, `ui.toolScope` has nothing to
 * pin, so the daemon resolves the id itself and refuses one that does not
 * belong to the link's session. Returns an error message, or `undefined`
 * to let the call through. Keys must equal `@agentproto/app`'s
 * `TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS` (the tools allowed an empty
 * `toolScope` entry); an empty entry for any other tool is refused.
 */
const LINK_OWNERSHIP_CHECKS: Readonly<
  Record<string, (args: Record<string, unknown>, claims: AppLinkScope["claims"], deps: AppToolCallDeps) => string | undefined>
> = {
  // Stricter than the retired session-chat mini-app, which let any pending
  // permission id through: the id must be parked by the linked session.
  // Unknown and foreign ids get the same message, so a link can't probe
  // which ids exist elsewhere.
  permissions_respond: (args, claims, deps) => {
    const id = args.id
    if (typeof id !== "string" || id === "") return `"permissions_respond" needs a string \`id\` under a scoped link token.`
    if (!claims.sessionId) return `scoped link token carries no "$link.sessionId" claim (required by "permissions_respond").`
    if (!deps.findPendingPermission) return `"permissions_respond" is not enabled under a scoped link token (no permission lookup wired).`
    if (deps.findPendingPermission(id)?.sessionId !== claims.sessionId) {
      return `permission "${id}" is not a pending permission of this link's session, refused.`
    }
    return undefined
  },
}

/** Tool ids `LINK_OWNERSHIP_CHECKS` covers (exported for the drift test
 *  against `@agentproto/app`'s `TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS`). */
export const LINK_OWNERSHIP_CHECKED_TOOL_IDS: readonly string[] = Object.freeze(Object.keys(LINK_OWNERSHIP_CHECKS))

function parseLinkClaimRef(claimRef: string): string | undefined {
  return claimRef.startsWith("$link.") ? claimRef.slice("$link.".length) : undefined
}

async function dispatchAllowlistedAppTool(
  declaredAllowlist: readonly string[],
  input: { appId: string; tool: string; args?: Record<string, unknown> },
  deps: AppToolCallDeps,
  appDir?: string,
  linkScope?: AppLinkScope,
  appDataDir?: string,
  installed?: InstalledApp, appRegistry?: AppRegistry,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  const denied = gatewayToolRefusal(input.tool, { denyTools: deps.toolLists?.denyTools })
  const refused = appToolCallRefusal(input.tool) ?? (denied && `app_tool_call: tool "${input.tool}" of app "${input.appId}" ${denied}`)
  if (refused) return errorResult(refused)

  let args: Record<string, unknown>
  if (linkScope) {
    // Scoped mode (a Telegram-authorized link-session token): the token's
    // own `ui.toolScope` entries are the WHOLE allowlist — no
    // `APP_UI_DISCOVERY_TOOLS` union, no bundled/imported-tool exemption
    // beyond what's declared. A link proves identity for one session; it
    // must not become a parallel allowlist shaped differently from the
    // UI's own.
    const argMap = linkScope.toolScope[input.tool]
    if (!argMap || LINK_REFUSED_HOST_TOOLS.has(input.tool)) {
      return errorResult(
        `app_tool_call: tool "${input.tool}" is not in app "${input.appId}"'s ui.toolScope — refused under a scoped link token.`,
      )
    }
    const scopedArgs: Record<string, unknown> = { ...(input.args ?? {}) }
    for (const [argName, claimRef] of Object.entries(argMap)) {
      const claimName = parseLinkClaimRef(claimRef)
      const claimValue = claimName ? linkScope.claims[claimName] : undefined
      if (claimValue === undefined) {
        return errorResult(
          `app_tool_call: scoped link token carries no claim for "${claimRef}" (required by "${input.tool}"'s "${argName}" argument).`,
        )
      }
      if (scopedArgs[argName] === undefined) {
        scopedArgs[argName] = claimValue
      } else if (scopedArgs[argName] !== claimValue) {
        return errorResult(
          `app_tool_call: argument "${argName}" does not match this link's "${claimRef}" claim — refused.`,
        )
      }
    }
    const ownershipCheck = Object.hasOwn(LINK_OWNERSHIP_CHECKS, input.tool) ? LINK_OWNERSHIP_CHECKS[input.tool] : undefined
    if (ownershipCheck) {
      const refusal = ownershipCheck(scopedArgs, linkScope.claims, deps)
      if (refusal) return errorResult(`app_tool_call: ${refusal}`)
    } else if (Object.keys(argMap).length === 0) {
      // `defineApp` only lets an ownership-checked tool declare `{}`; an
      // empty entry reaching here otherwise would grant the tool with no
      // constraint at all, so fail closed.
      return errorResult(
        `app_tool_call: tool "${input.tool}" has an empty ui.toolScope entry and no daemon ownership check, refused under a scoped link token.`,
      )
    }
    args = scopedArgs
  } else {
    const effectiveAllowlist = appUiToolAllowlist(declaredAllowlist, installed, deps.pageCall)
    if (!effectiveAllowlist.includes(input.tool)) {
      return errorResult(
        `app_tool_call: tool "${input.tool}" is not in app "${input.appId}"'s ui.tools allowlist: ` +
          `${declaredAllowlist.length > 0 ? declaredAllowlist.join(", ") : "(empty)"}`,
      )
    }
    args = input.args ?? {}
  }
  if (APP_DATA_PLANE_TOOLS.has(input.tool) && args.appId !== undefined && args.appId !== input.appId) {
    return errorResult(
      `app_tool_call: app "${input.appId}" may only address its own data; ` +
        `"${input.tool}" named app "${String(args.appId)}".`,
    )
  }
  // App-UI install guard: an `app_install` routed through an app panel's
  // tool-call surface (`window.McpApp` bridge → this dispatcher) needs an
  // EXPLICIT confirmation — first call (no `confirm`) answers a preview
  // and installs nothing; only a second call echoing the preview's
  // `confirm` token proceeds (then stripped before dispatch — the tool's
  // own schema is strict and doesn't know the nonce key). Direct MCP/CLI
  // callers enter through the registered `server.tool("app_install")`
  // handler, never this dispatcher, and are unaffected.
  let dispatchArgs = args
  const pageOnly = isPageOnly(installed, input.tool) // only the app's own bundled tool runs: no daemon tool, no imported id, no install preview
  if (PANEL_CONFIRMED_INSTALL_TOOLS.has(input.tool) && !pageOnly) {
    const guarded = guardPanelInstall(input.tool, args)
    if ("preview" in guarded) return textResult(guarded.preview)
    args = guarded.args
    dispatchArgs = guarded.dispatchArgs
  }
  try {
    if (input.tool === "mcp_imported_call" && deps.ownerPageImport && deps.importedCallSubject) {
      const { alias, toolName, args: importedArgs } = dispatchArgs
      if (typeof alias !== "string" || !alias || typeof toolName !== "string" || !toolName ||
          (importedArgs !== undefined && (importedArgs === null || typeof importedArgs !== "object" || Array.isArray(importedArgs)))) {
        return errorResult("mcp_imported_call needs an alias, a tool name and optional arguments.")
      }
      if (deps.hostProblem !== undefined) return errorResult(deps.hostProblem)
      if (!deps.callImportedTool) return notEnabled(input.tool)
      if (deps.recheckEveryRun) await recheckBeforeRunning(deps.recheckBeforeRun, deps.signal); return textResult(await deps.callImportedTool(alias, toolName, (importedArgs ?? {}) as Record<string, unknown>, undefined, deps.importedCallSubject, ...importedCallGateOf(deps)))
    }
    if (input.tool.startsWith("imported:") && !pageOnly) {
      if (deps.hostProblem !== undefined) return errorResult(`app_tool_call: ${deps.hostProblem}`)
      if (!deps.callImportedTool) return notEnabled("app_tool_call"); const unnamed = unnamedImportRefusal(input.tool, deps); if (unnamed !== undefined) return errorResult(unnamed)
      const rest = input.tool.slice("imported:".length)
      const slash = rest.indexOf("/")
      if (slash === -1) return errorResult(`app_tool_call: malformed imported tool id "${input.tool}" — expected "imported:<alias>/<toolName>".`)
      const link = await importedLinkGate(input, deps.unidentifiedCaller, linkScope?.claims) // a link token: the alias is the app's, and the call is judged as a phone call
      if ("refusal" in link) return errorResult(link.refusal); const subject = link.subject ?? deps.importedCallSubject // a link's own identity and checks come first
      if (deps.recheckEveryRun) await recheckBeforeRunning(deps.recheckBeforeRun, deps.signal); const result = await deps.callImportedTool(
        rest.slice(0, slash), rest.slice(slash + 1),
        dispatchArgs,
        deps.caller?.sessionId, ...(subject === undefined ? [] : [subject] as [string]), ...(subject === undefined ? [] : importedCallGateOf(deps)), // 5th argument only for an owner opening, a link token or an imported-call subject
      )
      return textResult(result)
    }
    // G1: an allowlisted id that names one of the app's OWN bundled TOOL.md
    // contracts runs through the app's DRIVER.md implementations (AIP-30
    // runTool), the same pair `resolveAppToolsForWorkflow` hands workflows.
    // Re-read from disk per call, like the workflow path: the compiled
    // handles are not persisted on the InstalledApp record.
    if (appDir !== undefined && deps.pinnedRunner !== "host") {
      const resolvedSecrets = deps.resolveSecrets ? await deps.resolveSecrets(input.tool, input.appId) : deps.secrets
      const bundled = await runBundledAppTool(
        appDir,
        input.tool,
        args,
        appDataDir,
        resolvedSecrets,
        deps.caller?.sessionId,
        { appId: input.appId, hostProblem: deps.hostProblem, approvals: deps.approvals, policy: deps.toolApprovalPolicy, signal: deps.signal, timeoutMs: deps.approvalTimeoutMs, installed, ...(deps.unidentifiedCaller !== undefined ? { unidentified: deps.unidentifiedCaller } : {}), ...(deps.caller?.denyGrants ? { callerDenyGrants: deps.caller.denyGrants } : {}), ...(deps.caller?.inherited ? { callerInherited: deps.caller.inherited } : {}), ...(deps.appSecrets ? { appSecrets: deps.appSecrets } : {}), recheckBeforeRun: deps.recheckBeforeRun, ...(deps.recheckEveryRun ? { recheckEveryRun: true as const } : {}), ...(deps.ownerApproval ? { ownerApproval: deps.ownerApproval } : {}) },
      )
      if (bundled.found) return textResult(bundled.output)
    }
    if (pageOnly || deps.pinnedRunner === "app") return errorResult(`app_tool_call: tool "${input.tool}" is not bundled by app "${input.appId}".`, pageOnly ? undefined : "runner_changed") // `errorCode` runner_changed only when the owner opening pinned the runner: it reads the code, never the text
    if (!deps.dispatchTool) return notEnabled("app_tool_call"); const unchecked = seamRefusal(input.tool, deps, appRegistry); if (unchecked !== undefined) return errorResult(unchecked)
    const dispatch = deps.dispatchTool, result = await dispatchForLink(input.tool, linkScope?.claims, deps.linkOwner, () => dispatchDaemonToolFor(deps.caller, dispatch, input.tool, dispatchArgs, deps.dispatchToolHint, { recheck: deps.recheckBeforeRun, signal: deps.signal })) // judged once, on the payload that runs
    // `result` is usually already an MCP envelope, so this wraps it a second
    // time. Installed apps and the builtin panel bridge
    // (packages/apps/src/panel-bridge.ts `_unwrapToolResult`) unwrap
    // recursively and depend on this shape — don't flatten it here.
    return textResult(result)
  } catch (err) {
    return errorResult((err instanceof Error ? err.message : String(err)).replace(/^(?!app_tool_call:)/, "app_tool_call: "), err instanceof AccessWithdrawnError || deps.unidentifiedCaller !== undefined || deps.recheckBeforeRun !== undefined ? (err as { errorCode?: string }).errorCode : undefined) // remote callers read the code without relying on the error text
  }
}

/**
 * Shared app-page and MCP dispatch. Both surfaces return the original MCP envelope.
 * Builtin panels share allowlist enforcement below without an installed app record.
 */
export async function performAppToolCall(
  appRegistry: AppRegistry,
  input: { appId: string; tool: string; args?: Record<string, unknown> },
  deps: AppToolCallDeps,
  /** Claims from a verified link-SESSION token (http-server.ts's
   *  `appLinkToolCallAuth`), when the request carried one. Combined here
   *  with the installed app's OWN `ui.toolScope` declaration — the caller
   *  never supplies the scope map itself. */
  linkClaims?: Readonly<Record<string, string>>,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  const blank = blankIdentityRefusal(input.tool, deps); if (blank !== undefined) return errorResult(blank)
  const installed = appRegistry.getApp(input.appId); const reserved = pageOnlyRefusal(installed, input.tool, deps.pageCall && linkClaims === undefined); if (reserved !== undefined) return errorResult(reserved)
  // AIP-53 availability guard: the UI bridge is the app acting for the user,
  // and its allowlisted tools may write (an `app_data_*` call, a bundled
  // TOOL.md driver with the data dir in its env), so the app's roots must be
  // the ones the host knows before anything is dispatched - an unavailable
  // app refuses every bridge call and creates nothing. A builtin panel has
  // no registry record and no data plane; its twin below never runs this.
  if (installed !== undefined) {
    try {
      await assertAppStartable(appRegistry, installed)
    } catch (err) {
      return errorResult(`app_tool_call: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const exposedEntry = installed?.exposes?.tools?.find(t => t.id === input.tool)
  if (installed && exposedEntry?.access === "approve" && deps.crossAppApproved && linkClaims === undefined) {
    const out = await asAppCall(() => dispatchExposedEntry(appRegistry, { appId: input.appId, id: input.tool, args: input.args ?? {} }, deps, true))
    return "imported" in out ? textResult(out.imported) : out.result
  }
  if (
    installed &&
    exposedEntry &&
    deps.exposedToolsMode !== undefined &&
    linkClaims === undefined &&
    !(installed.ui?.tools ?? []).includes(input.tool)
  ) {
    const refusal = exposedCallRefusal(installed, exposedEntry, deps.exposedToolsMode, deps.caller, deps.toolLists)
    if (refusal !== undefined) return errorResult(`app_tool_call: tool "${input.tool}" of app "${input.appId}" ${refusal}`)
    // The app_tool_call surfaces (UI bridge, REST) keep their JSON-in-text
    // envelope for an imported result, like an imported `ui.tools` id.
    const out = await asAppCall(() => dispatchExposedEntry(appRegistry, { appId: input.appId, id: input.tool, args: input.args ?? {} }, deps))
    return "imported" in out ? textResult(out.imported) : out.result
  }
  if (!installed || !installed.ui) {
    return errorResult(`app_tool_call: app "${input.appId}" is not installed or has no UI.`)
  }
  const linkScope: AppLinkScope | undefined = linkClaims
    ? { toolScope: installed.ui.toolScope ?? {}, claims: linkClaims }
    : undefined
  const hostProblem = hostProblemOf(appRegistry, installed)
  return asAppCall(() => dispatchAllowlistedAppTool(installed.ui?.tools ?? [], input, { ...deps, hostProblem }, installed.dir, linkScope, installed.dataDir, installed, appRegistry))
}

/**
 * Run one entry of an installed app's `exposes.tools`: a bundled TOOL.md
 * through its driver, or an `imported:<alias>/<tool>` id through the imported
 * MCP server. Unlike `app_tool_call` it never falls through to the daemon's own
 * tools, and `ui.tools` plays no part: the entry must be declared in
 * `exposes.tools`. Who may call (access class, opt-in, kill-switch) is decided
 * where the tool is registered or routed, not here.
 *
 * An imported result is the import's own `CallToolResult`, returned as is
 * (content blocks, `structuredContent`, `isError`, `_meta`), so the exposed
 * tool behaves like the original one; a bundled tool's output is wrapped as
 * JSON text like everywhere else.
 */
export async function performExposedToolCall(
  appRegistry: AppRegistry,
  input: { appId: string; id: string; args?: Record<string, unknown> },
  deps: Pick<AppToolCallDeps, "callImportedTool" | "caller" | "secrets" | "resolveSecrets" | "approvals" | "toolApprovalPolicy" | "signal" | "approvalTimeoutMs" | "appSecrets" | "unidentifiedCaller" | "ownerApproval" | keyof AppCallSeams>, opts?: { yesGiven?: boolean },
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult> | CallToolResult> {
  const blank = blankIdentityRefusal(input.id, deps); if (blank !== undefined) return errorResult(blank); const out = await dispatchExposedEntry(appRegistry, input, deps, opts?.yesGiven)
  if (!("imported" in out)) return out.result
  return asCallToolResult(out.imported) ?? textResult(out.imported)
}

/** `value` when it has the shape of an MCP `CallToolResult` (a `content` array). */
function asCallToolResult(value: unknown): CallToolResult | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return Array.isArray((value as { content?: unknown }).content) ? (value as CallToolResult) : undefined
}

/**
 * `args` without the keys `inputSchema` does not declare, so an exposed entry
 * can narrow the imported tool (e.g. drop a `path` that writes a file). No
 * declared `properties`, or `additionalProperties: true`: `args` unchanged.
 */
function argsDeclaredBy(
  inputSchema: Readonly<Record<string, unknown>> | undefined,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const properties = inputSchema?.properties
  if (typeof properties !== "object" || properties === null || Array.isArray(properties)) return args
  if (inputSchema?.additionalProperties === true) return args
  return Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(properties, key)))
}

async function dispatchExposedEntry(
  appRegistry: AppRegistry,
  input: { appId: string; id: string; args?: Record<string, unknown> },
  deps: Pick<AppToolCallDeps, "callImportedTool" | "caller" | "secrets" | "resolveSecrets" | "approvals" | "toolApprovalPolicy" | "signal" | "approvalTimeoutMs" | "appSecrets" | "unidentifiedCaller" | "ownerApproval" | keyof AppCallSeams>, yesGiven?: boolean,
): Promise<{ result: ReturnType<typeof textResult> | ReturnType<typeof errorResult> } | { imported: unknown }> {
  const installed = appRegistry.getApp(input.appId)
  const entry = installed?.exposes?.tools?.find(t => t.id === input.id)
  if (!installed || !entry) {
    return { result: errorResult(`exposed tool "${input.id}" is not declared in app "${input.appId}"'s exposes.tools.`) }
  }
  if (isPageOnly(installed, entry.id)) return { result: errorResult(pageOnlyRefusal(installed, entry.id, false) ?? "") } // never served as an exposed tool
  const args = input.args ?? {}
  try {
    assertHostRecentEnough(appRegistry, installed)
    if (entry.id.startsWith("imported:")) {
      if (!deps.callImportedTool) return { result: notEnabled("exposed tool") }; const unnamed = unnamedImportRefusal(entry.id, deps); if (unnamed !== undefined) return { result: errorResult(unnamed) }
      const rest = entry.id.slice("imported:".length)
      const slash = rest.indexOf("/")
      if (slash === -1) return { result: errorResult(`malformed imported tool id "${entry.id}".`) }; const subject = deps.unidentifiedCaller ?? deps.importedCallSubject
      if (yesGiven || deps.recheckEveryRun) await recheckBeforeRunning(deps.recheckBeforeRun, deps.signal); const imported = await deps.callImportedTool(
        rest.slice(0, slash),
        rest.slice(slash + 1),
        argsDeclaredBy(entry.inputSchema, args),
        deps.caller?.sessionId, ...(subject === undefined ? [] : [subject] as [string]), ...(subject === undefined ? [] : importedCallGateOf(deps)),
      )
      return { imported }
    }
    const resolvedSecrets = deps.resolveSecrets ? await deps.resolveSecrets(entry.id, input.appId) : deps.secrets
    const bundled = await runBundledAppTool(
      installed.dir,
      entry.id,
      args,
      installed.dataDir,
      resolvedSecrets,
      deps.caller?.sessionId,
      { appId: input.appId, approvals: deps.approvals, policy: deps.toolApprovalPolicy, signal: deps.signal, timeoutMs: deps.approvalTimeoutMs, installed, ...(deps.unidentifiedCaller !== undefined ? { unidentified: deps.unidentifiedCaller } : {}), ...(deps.caller?.denyGrants ? { callerDenyGrants: deps.caller.denyGrants } : {}), ...(deps.caller?.inherited ? { callerInherited: deps.caller.inherited } : {}), ...(deps.appSecrets ? { appSecrets: deps.appSecrets } : {}), recheckBeforeRun: deps.recheckBeforeRun, ...(deps.recheckEveryRun ? { recheckEveryRun: true as const } : {}), ...(deps.ownerApproval ? { ownerApproval: deps.ownerApproval } : {}), yesGiven },
    )
    if (!bundled.found) return { result: errorResult(`app "${input.appId}" bundles no TOOL.md "${entry.id}" any more.`) }
    return { result: textResult(bundled.output) }
  } catch (err) {
    return { result: errorResult(err instanceof Error ? err.message : String(err), err instanceof AccessWithdrawnError ? err.errorCode : undefined) }
  }
}

/**
 * The builtin-panel twin of `performAppToolCall`, for `POST
 * /apps/:appId/tool-call` (http-server.ts) when the appId names a builtin
 * panel instead of an installed app — a builtin is never persisted to
 * `AppRegistry` (builtin-apps.ts), so there is no `installed.ui.tools` to
 * read there. The caller resolves the allowlist itself (`
 * resolveBuiltinPanelUi(appId, ...)?.tools`, builtin-apps.ts) and hands it
 * in — `tools === undefined` means "no such builtin", kept distinct from a
 * real builtin declaring an empty allowlist (`[]`, which still refuses
 * every non-discovery tool rather than 404ing). Reuses the exact same
 * enforcement + dispatch as `performAppToolCall` via
 * `dispatchAllowlistedAppTool`, so a builtin's tool-call route is exactly as
 * locked down as an installed app's.
 */
export async function performBuiltinPanelToolCall(
  tools: readonly string[] | undefined,
  input: { appId: string; tool: string; args?: Record<string, unknown> },
  deps: AppToolCallDeps,
  /** See `performAppToolCall`'s same parameter. A builtin panel never
   *  declares a `ui.toolScope` (`resolveBuiltinPanelUi` carries no such
   *  field), so a scoped call here always fails closed with "not in
   *  ui.toolScope" — there is no scope map to grant against. */
  linkClaims?: Readonly<Record<string, string>>, appRegistry?: AppRegistry,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  if (tools === undefined) {
    return errorResult(`app_tool_call: app "${input.appId}" is not installed or has no UI.`)
  }
  const blank = blankIdentityRefusal(input.tool, deps); if (blank !== undefined) return errorResult(blank); const linkScope: AppLinkScope | undefined = linkClaims ? { toolScope: {}, claims: linkClaims } : undefined
  return asAppCall(() => dispatchAllowlistedAppTool(tools, input, deps, undefined, linkScope, undefined, undefined, appRegistry))
}

/**
 * App→app calls (`app_call`) — a consumer app invokes a workflow that one of
 * its `requires.apps` entries both declares AND allowlists, on a provider
 * app that exposes that workflow.
 *
 * WHO CALLS: the app of a valid call token (the header `x-agentproto-app-call` on `/mcp`), or the app that owns the calling workflow's
 * file, is the calling app, proved; a `callerAppId` that names another is refused, a token that is not valid is refused. With neither,
 * `callerAppId` is a declaration: accepted under `tools.appCallDeclared` = `report` (counted, written once per pair), refused under
 * `on`. The session behind a token stays behind the run the call starts (`app-call-caller.ts`). The check below enforces declared
 * dependencies (an app cannot call providers it never declared, or workflows its dependency did not allowlist).
 *
 * Check order (each failure gets a distinct `errorCode`):
 *   1. caller app installed            → `caller-not-installed`
 *   2. caller declares a dependency on `appId` (requires.apps) → `not-declared`
 *   3. workflow ∈ the caller's declared `workflows` for that dependency → `workflow-not-allowed`
 *   4. provider app installed           → `provider-not-installed`
 *   4a. provider runs on this agentproto release (`requires.agentproto`) → `host-too-old`
 *   4b. provider's data/state roots are the ones the host knows → `data-unavailable` (AIP-53 markers)
 *   5. workflow ∈ provider `exposes.workflows` → `workflow-not-exposed`
 *   6. provider's installed version satisfies the declared `version` range, when both are present → `version-mismatch`
 *   7. dispatch through the SAME `workflowRunner` path `workflow_run_file` uses for a bundled WORKFLOW.md (`app-call/run.ts`) and,
 *      unless `wait: false`, await the result: failed/cancelled → `workflow-failed`; a bound reached with the run still going
 *      returns `{ runId, status: "running" }`, not an error
 */
export type AppCallErrorCode =
  | "caller-not-installed"
  | "not-declared"
  | "workflow-not-allowed"
  | "provider-not-installed"
  | "host-too-old"
  | "data-unavailable"
  | "workflow-not-exposed"
  | "version-mismatch"
  | "workflow-failed"
  /** @deprecated no longer emitted: a bound reached with the run still going returns `{ runId, status: "running" }`. Kept so an exhaustive switch still compiles. */
  | "timeout"
  | "not-enabled"
  | "token-invalid"
  | "caller-mismatch"
  | "caller-missing" | "declaration-refused" | "session-refused"

export type AppCallResult =
  | Extract<RunCallResult, { ok: true }>
  | { readonly ok: false; readonly error: string; readonly errorCode: AppCallErrorCode }

export interface PerformAppCallDeps {
  /** The daemon's workflow runner — the same dispatch `workflow_run_file`
   *  uses for a bundled WORKFLOW.md. Omitted → `app_call` reports
   *  `not-enabled` (mirrors `app_run`'s adapter-resolver posture). */
  workflowRunner?: WorkflowRunner
  /** The calling app as the daemon resolved it (`resolveAppCaller`). Absent: `input.callerAppId` is taken as it is. */
  caller?: { appId: string; proved: boolean }
}

export { DEFAULT_APP_CALL_TIMEOUT_MS, MAX_APP_CALL_TIMEOUT_MS }

function appCallLog(input: { callerAppId: string; appId: string; workflow: string }, durationMs: number, ok: boolean): void {
  console.error(
    `app_call: caller=${input.callerAppId} provider=${input.appId} workflow=${input.workflow} durationMs=${durationMs} ok=${ok}`,
  )
}

export async function performAppCall(
  appRegistry: AppRegistry,
  raw: { callerAppId?: string; appId: string; workflow: string; input?: unknown; timeoutMs?: number; wait?: boolean },
  deps: PerformAppCallDeps,
): Promise<AppCallResult> {
  const input = { ...raw, callerAppId: deps.caller?.appId ?? raw.callerAppId ?? "" }
  // 1. The caller must be an installed app.
  const caller = appRegistry.getApp(input.callerAppId)
  if (!caller) {
    return {
      ok: false,
      errorCode: "caller-not-installed",
      error: `app_call: caller app "${input.callerAppId}" is not installed.`,
    }
  }
  // 2. The caller must declare a dependency on the provider (requires.apps,
  //    either entry form — both normalize onto `requiresApps`).
  const declared = caller.requiresApps?.find(e => e.id === input.appId)
  if (!declared) {
    return {
      ok: false,
      errorCode: "not-declared",
      error:
        `app_call: app "${input.callerAppId}" does not declare a dependency on "${input.appId}" ` +
        `(requires.apps).`,
    }
  }
  // 3. The workflow must be in the caller's declared allowlist for that
  //    dependency. Omitted/empty `workflows` = dependency only, no calls.
  if (declared.workflows === undefined || !declared.workflows.includes(input.workflow)) {
    return {
      ok: false,
      errorCode: "workflow-not-allowed",
      error:
        `app_call: app "${input.callerAppId}"'s dependency on "${input.appId}" does not allow ` +
        `calling workflow "${input.workflow}"${declared.workflows !== undefined ? ` (allowed: ${declared.workflows.join(", ") || "none"})` : ""}.`,
    }
  }
  // 4. The provider must be installed.
  const provider = appRegistry.getApp(input.appId)
  if (!provider) {
    return {
      ok: false,
      errorCode: "provider-not-installed",
      error: `app_call: provider app "${input.appId}" is not installed.`,
    }
  }
  // 4a. The provider must run on this release of agentproto.
  const hostProblem = hostProblemOf(appRegistry, provider)
  if (hostProblem !== undefined) return { ok: false, errorCode: "host-too-old", error: `app_call: ${hostProblem}` }
  // 4b. AIP-53 availability guard: the workflow runs on the provider, so
  // the provider's data root and state root must be the ones the host
  // knows - a start through an unavailable root is refused and creates
  // nothing (APP_DATA_UNAVAILABLE / APP_DATA_MISSING / APP_DATA_CONFLICT).
  try {
    await assertAppStartable(appRegistry, provider)
  } catch (err) {
    return {
      ok: false,
      errorCode: "data-unavailable",
      error: `app_call: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  // 5. The provider must expose the workflow.
  if (!provider.exposes?.workflows.includes(input.workflow)) {
    return {
      ok: false,
      errorCode: "workflow-not-exposed",
      error:
        `app_call: app "${input.appId}" does not expose workflow "${input.workflow}" ` +
        `(exposes.workflows: ${provider.exposes?.workflows.join(", ") || "none"}).`,
    }
  }
  // 6. The provider's installed version must satisfy the declared range.
  if (declared.version !== undefined) {
    const problem = appVersionProblem(provider.version, declared.version)
    if (problem !== undefined) {
      return {
        ok: false,
        errorCode: "version-mismatch",
        error:
          `app_call: app "${input.appId}" ${problem}, which does not ` +
          `satisfy the range "${declared.version}" app "${input.callerAppId}" declared.`,
      }
    }
  }

  const runner = deps.workflowRunner
  if (!runner) {
    return {
      ok: false,
      errorCode: "not-enabled",
      error:
        "app_call is not enabled — the daemon was started without a workflow runner. " +
        "Re-run the daemon with the `@agentproto/cli` shim wired (see playground/scripts/gateway.ts).",
    }
  }

  // 7. Dispatch through the same runner path `workflow_run_file` uses for a bundled WORKFLOW.md, then hold the call for the
  //    run (`wait`, default true) under a bound; a bound reached with the run still going returns its reference.
  return runProviderWorkflow({
    runner, provider, workflow: input.workflow, input: input.input, label: "app_call",
    ...(deps.caller ? { callerApp: { appId: deps.caller.appId, proved: deps.caller.proved } } : {}),
    ...(raw.wait !== undefined ? { wait: raw.wait } : {}),
    ...(raw.timeoutMs !== undefined ? { timeoutMs: raw.timeoutMs } : {}),
    log: (durationMs, ok) => appCallLog(input, durationMs, ok),
  })
}

function refIdOf(ref: ToolRef): string {
  if (typeof ref === "string") return ref
  if ("kind" in ref) return `mcp:${ref.server}`
  return ref.ref ?? ref.file ?? "inline"
}

function resolveRef(dir: string, path: string): string {
  return isAbsolute(path) ? path : join(dir, path)
}

/**
 * `loadAppHandle`'s returned `AppHandle` carries parsed agent/workflow
 * handles but NOT the on-disk paths it read them from (they're discarded
 * inside the loader's own closures) — re-read the frontmatter's raw
 * `{ id, path }` refs directly. Only called after `loadAppHandle` already
 * validated the file, so this stays a plain best-effort re-parse.
 */
interface AppRefsUi {
  readonly path: string
  readonly title?: string
  readonly description?: string
  readonly tools?: readonly string[]
  readonly hidden?: boolean
  readonly csp?: {
    readonly connectDomains?: readonly string[]
    readonly resourceDomains?: readonly string[]
    readonly frameDomains?: readonly string[]
  }
  readonly build?: AppUiBuildConfig
  /** Raw APP.md `ui.extensions` frontmatter — structurally preserved here;
   *  the normalized OpenAI projection (`handle.ui.extensions`, already
   *  validated by app) is what actually persists. */
  readonly extensions?: { readonly openai?: OpenAIAppUiExtension }
}

interface AppRefsArtifact {
  readonly path: string
  readonly title?: string
  readonly description?: string
}

interface AppRefsSkill {
  readonly path: string
  readonly title?: string
  readonly description?: string
}

export async function readAppRefs(
  dir: string,
): Promise<{ id?: unknown; agents: InstalledAppRef[]; workflows: InstalledAppRef[]; ui?: AppRefsUi; artifact?: AppRefsArtifact; skill?: AppRefsSkill; services?: unknown }> {
  const appPath = join(dir, ".agentproto", "APP.md")
  const source = await readFile(appPath, "utf8")
  const { data } = readFrontMatter(source) as { data: { id?: unknown; agents?: unknown; workflows?: unknown; ui?: unknown; artifact?: unknown; skill?: unknown; services?: unknown } }
  const toRefs = (v: unknown): InstalledAppRef[] =>
    Array.isArray(v)
      ? v
          .filter(
            (e): e is { id: string; path: string } =>
              typeof e === "object" &&
              e !== null &&
              typeof (e as { id?: unknown }).id === "string" &&
              typeof (e as { path?: unknown }).path === "string",
          )
          .map(e => ({ id: e.id, path: resolveRef(dir, e.path) }))
      : []
  let ui: AppRefsUi | undefined
  if (typeof data.ui === "object" && data.ui !== null && typeof (data.ui as { path?: unknown }).path === "string") {
    const uiData = data.ui as AppRefsUi
    ui = { ...uiData, path: resolveRef(dir, uiData.path) }
  }
  let artifact: AppRefsArtifact | undefined
  if (typeof data.artifact === "object" && data.artifact !== null && typeof (data.artifact as { path?: unknown }).path === "string") {
    const artData = data.artifact as AppRefsArtifact
    artifact = { ...artData, path: resolveRef(dir, artData.path) }
  }
  let skill: AppRefsSkill | undefined
  if (typeof data.skill === "object" && data.skill !== null && typeof (data.skill as { path?: unknown }).path === "string") {
    const skillData = data.skill as AppRefsSkill
    skill = { ...skillData, path: resolveRef(dir, skillData.path) }
  }
  return { id: data.id, agents: toRefs(data.agents), workflows: toRefs(data.workflows), ...(ui ? { ui } : {}), ...(artifact ? { artifact } : {}), ...(skill ? { skill } : {}), ...(data.services !== undefined ? { services: data.services } : {}) }
}

export interface RegisterAppToolsOptions {
  approvalTimeoutMs?: number
  approvals?: AppToolApprovals
  toolApprovalPolicy?: ToolApprovalPolicy
  /** The daemon's own workspace root — hidden from `app_run` sessions (see
   *  `app-boundary.ts`). */
  daemonWorkspace?: string
  /** Operator-granted read-only paths per app id (`apps.readGrants`). Omitted ⇒ none. */
  appReadGrants?: AppReadGrantResolver
  /** The daemon's own plain `/mcp` gateway URL — lets an `app_run` session
   *  get the gateway mount `agent_start` gives (scoped to the agent's
   *  declared tools, see `SpawnAgentSessionInput.allowTools`). Omitted ⇒ no
   *  gateway mount, and declared tools are reported as not applied. */
  daemonMcpUrl?: string
  registry: SessionsRegistry
  /** Required for `app_install`'s adapter-resolves check and `app_run`'s
   *  spawn. Omitted → both return a clear "not enabled" error, mirroring
   *  `agent_start`. */
  resolveAgentAdapter?: AgentAdapterResolver
  /**
   * Every daemon tool id currently dispatchable in-process (the internal
   * registered tool names — `inProcessTools`). `app_install` cross-checks every WORKFLOW.md `tool` step's id
   * against this set, listing every unknown one at once instead of
   * failing one step at a time deep into a run.
   */
  listRegisteredToolIds: () => Promise<string[]>
  /** Resolves an AGENT.md `model: role:<name>` at `app_run` time. */
  resolveModelRole?: ModelRoleResolver
  /** Test seam for the reads behind the harness choice (`present-agent.ts`). */
  presentAgentDeps?: PresentAgentDeps
  /** When wired, `app_status` folds in workflow runs whose `workflowId`
   *  belongs to the app — any run of one of its bundled WORKFLOW.md files,
   *  however it was started (`workflow_run_file`, `workflow_start`, …).
   *  Omitted → `app_status` reports sessions only. */
  workflowRunner?: WorkflowRunner
  /** `workspaces.json` that app-owned workspaces (`app-<slug>`) are registered
   *  in at install and removed from at uninstall. Defaults to
   *  `~/.agentproto/workspaces.json`. */
  workspacesConfigPath?: string
  /** Absolute path for the persistence file. Defaults to `~/.agentproto/apps.json`. */
  persistPath?: string
  /** Service-owner ownership store (Orchestrator phase 1b item 2). Defaults to
   *  `app-services.json` beside `persistPath` (`~/.agentproto/app-services.json`
   *  in the daemon). Tests inject their own to inspect/seed owner records. */
  serviceStore?: AppServiceStore
  /** Overrides the service-owner store's persistence path (ignored when
   *  `serviceStore` is supplied). */
  serviceStorePath?: string
  /** Spawn seam for a service owner. Defaults to the deterministic managed
   *  process (`startAppServiceProcess` — no adapter, no PTY, no prompt, see
   *  `defaultSpawnServiceOwner` inside `buildAppServiceEnsurer`); tests
   *  inject a stub. */
  spawnServiceOwner?: SpawnServiceOwner
  /** Legacy adapter slug for a service owner (unused by the deterministic
   *  process spawn; accepted for compatibility). */
  serviceAdapter?: string
  /** Kill seam for an uninstalled/replaced service owner. Defaults to
   *  `killServiceProcess(pid)` (process group) + `registry.kill(sessionId)`;
   *  tests inject a spy. */
  killServiceOwner?: (owner: AppServiceOwner) => void | Promise<void>
  /** AIP-53 `services[].expose` tunnels (the daemon's TunnelRegistry, see
   *  `createTunnelRegistryExposer`). Omitted: `expose` publishes nothing. */
  serviceExposer?: AppServiceExposer
  /** Root for remote-installed apps (`<appsDir>/<slug>`, `app_install {url|file}`).
   *  Defaults to `apps/` next to `persistPath` (the daemon state dir). */
  appsDir?: string
  /** Enable filesystem persistence. Defaults to `true` when `persistPath` is
   *  explicitly supplied, `false` otherwise — mirrors workflow-runner.ts. */
  persist?: boolean
  /** Sequential-run termination waiter — awaited after each `sequence` agent
   *  spawn so the next agent only starts once the previous is done. Defaults
   *  to `waitForSessionTerminal`'s bounded poll (up to 60 × 2s). Tests inject
   *  a stub to drive session termination deterministically without sleeping. */
  waitForSessionTerminal?: (sessionId: string) => Promise<void>
  /** Share an already-built `AppRegistry` instead of creating a private one
   *  — the host wires the same instance into `WorkflowRunner`'s
   *  `compileWorkflow` closure so `resolveAgentRefsForWorkflow` sees every
   *  installed app (see `@agentproto/runtime`'s daemon composition root).
   *  Omitted ⇒ creates its own (this module's prior behaviour). */
  appRegistry?: AppRegistry
  /** Invoked whenever the installed-app set changes (`app_install`,
   *  `app_resync` with changes, `app_uninstall`) so the host can invalidate
   *  cached internal tool servers. */
  onAppsChanged?: () => void
  /** Where the imported MCP servers live. When set, an install binds the app to the imports it names
   *  (`app-import-binding.ts`) and an uninstall releases them. Absent = no binding. */
  importStore?: ImportStore
  /** Dispatch a daemon tool call by name — same in-process caller
   *  `dispatchTool` in index.ts wires to routines/cron. Backs `app_tool_call`
   *  for every tool id NOT prefixed `imported:`. Omitted → `app_tool_call`
   *  errors "not enabled" for those ids, mirroring `notEnabled` above. */
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>; dispatchToolHint?: DaemonToolHint // its hint, passed on to `app_tool_call`
  /** Call a tool on an imported MCP server — backs `app_tool_call` for
   *  `imported:<alias>/<toolName>` ids (see `mcp_imported_call` in
   *  session-tools.ts, same `mcpProxy.callTool` underneath). Omitted →
   *  `app_tool_call` errors "not enabled" for those ids. */
  callImportedTool?: (alias: string, tool: string, args: Record<string, unknown>) => Promise<unknown>; listImportedTools?: (alias: string) => Promise<readonly { name: string }[] | undefined> // an import's tools, for the install-time ui.tools check
  /** The session calling over this `/mcp` connection (`?callerSessionId=`,
   *  same trust rules as the other tools). `app_tool_call` hands it to a
   *  bundled TOOL.md driver as `AGENTPROTO_CALLER_SESSION_ID`. Absent ⇒ the
   *  operator, and no such variable. */
  callerSessionId?: string
  /** The app call token header of the `/mcp` request, as sent: read by `app_call` only. */
  appCallToken?: string
  denyTools?: ReadonlySet<string>; callerDenyGrantsNow?: () => Promise<CallerRefusals>; callerDenyGrants?: readonly Grant[] // the mount's denied names, the session's record included; the session's own explicit refusals, as the server was built; `callerDenyGrantsNow` is read at each call instead (own, and inherited when the setting is `on`)
  /** Absolute path to the app catalog JSON file read by `app_catalog`.
   *  Defaults to `~/.agentproto/app-catalog.json`. Missing file → empty
   *  catalog (never an error). */
  catalogPath?: string
  /** Remote-catalog fetcher (5 min in-memory cache + disk cache under
   *  `catalogCacheDir`). Defaults to a fresh client per `registerAppTools`
   *  call; tests inject one. */
  remoteCatalog?: RemoteCatalogClient
  /** Loads the daemon config for `catalog.sources`. Defaults to `loadConfig`. */
  loadCatalogConfig?: () => Promise<{ catalog?: CatalogConfig }>
  /** Where entitlements are kept and how a paid package is requested. Tests set both. */
  entitlements?: { store?: EntitlementStore; fetchImpl?: typeof fetch }
  /** Disk cache for remote catalogs (last good copy per source). Defaults to
   *  `<dir of apps.json>/cache/catalog` (`~/.agentproto/cache/catalog`). */
  catalogCacheDir?: string
  /** Offline fallback for the default catalog source. Defaults to the
   *  embedded `FIRST_PARTY_CATALOG_ENTRIES`; tests inject their own. */
  fallbackCatalogEntries?: readonly AppCatalogEntry[]
  /** Defaults for `app_link_mint`'s permanent device route (its public base
   *  and, when a device is paired, the route id). Absent → token fallback. */
  share?: AppShareDefaults | undefined
}

/** Expand a leading `~` (bare or `~/…`) against `os.homedir()`. Any other
 *  string passes through untouched — `resolve()` below handles relative
 *  segments. */
function expandHome(raw: string): string {
  if (raw === "~" || raw.startsWith("~/")) return expandHomePath(raw)
  return raw
}

/**
 * Normalize `handle.externalReadRoots` (declared in APP.md frontmatter /
 * `defineApp()`) into absolute, `~`-expanded paths, and fail fast — rather
 * than storing a bad root — if any entry doesn't exist as a real directory
 * at install time. This is the only place these roots are ever written to
 * an `InstalledApp` record; `app_external_list`/`app_external_read`
 * (app-external.ts) and the `GET /apps/:appId/external-blob` HTTP route
 * trust `InstalledApp.externalReadRoots` as already-validated.
 */
async function normalizeExternalReadRoots(
  roots: readonly string[],
): Promise<{ ok: true; roots: string[] } | { ok: false; error: string }> {
  const normalized: string[] = []
  for (const raw of roots) {
    const abs = resolve(expandHome(raw))
    let st: Awaited<ReturnType<typeof stat>>
    try {
      st = await stat(abs)
    } catch (err) {
      return {
        ok: false,
        error: `externalReadRoots entry "${raw}" (resolved "${abs}") does not exist: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    if (!st.isDirectory()) {
      return {
        ok: false,
        error: `externalReadRoots entry "${raw}" (resolved "${abs}") is not a directory.`,
      }
    }
    normalized.push(abs)
  }
  return { ok: true, roots: normalized }
}

/** The availability guard (app-data.ts) across BOTH planes, as every
 *  start/write entry point in this file runs it: `app_run`, `app_call`
 *  (the provider), `app_tool_call` (the MCP verb and the HTTP UI twin share
 *  `performAppToolCall`) and the service-owner ensurer. Write mode: a
 *  never-initialized app is first-initialized when its root is available,
 *  so by the time anything runs the marker scheme's facts are recorded; a
 *  refusal carries `APP_DATA_UNAVAILABLE` / `APP_DATA_MISSING` /
 *  `APP_DATA_CONFLICT` in the message and names the expected marker. */
/** Why an app cannot run on this host now (`requires.agentproto`, AIP-53 availability guard), or undefined. */
export async function appRunProblem(appRegistry: AppRegistry, app: InstalledApp): Promise<{ code: "host-too-old" | "data-unavailable"; message: string } | undefined> {
  const hostProblem = hostProblemOf(appRegistry, app)
  if (hostProblem !== undefined) return { code: "host-too-old", message: hostProblem }
  try {
    await assertAppStartable(appRegistry, app)
  } catch (err) {
    return { code: "data-unavailable", message: err instanceof Error ? err.message : String(err) }
  }
  return undefined
}

async function assertAppStartable(appRegistry: AppRegistry, app: InstalledApp): Promise<void> {
  await assertAppDataAvailable(appRegistry, app, { plane: "data", mode: "write" })
  await assertAppDataAvailable(appRegistry, app, { plane: "state", mode: "write" })
}

export interface PerformInstallOptions {
  /** Explicit data root for the `app_data_*` plane. Absolute or `~`-relative;
   *  a relative path is taken relative to the app dir. Wins over every other
   *  source (level 1 of the AIP-53 data plan). */
  readonly dataDir?: string
  /** Provenance recorded on the installed-app record (remote installs). */
  readonly source?: AppSource
  /** May `performInstall` run the APP.md `ui.build` command (and persist it
   *  so later UI requests may re-run it)? Default true — a local `{dir}`
   *  install is the user's own code. Remote installs pass false unless the
   *  caller opted in (`app_install {url, allowBuild: true}` for git; never
   *  for a `.agentapp`): the bundle must then already be on disk, and
   *  `ui.build` is dropped from the persisted record so no later request
   *  (`GET /apps/:id/ui`, the MCP panel cache) runs it either. */
  readonly allowUiBuild?: boolean
  /** Catalog this remote install comes from (`app_install {catalogUrl}`):
   *  recorded as `source.catalogId = {url, appId}` so `app_updates` /
   *  `app_resync` follow that catalog's entry. Ignored for a local source. */
  readonly catalogUrl?: string
  /** The license a paid app was obtained under: recorded as it is. */
  readonly license?: InstalledAppLicense
  /** Skip the two checks that need a running daemon — every `tool` step id is
   *  a registered daemon tool, and the default agent adapter resolves. For
   *  `agentproto app install <dir>` with no daemon up: the record written is
   *  otherwise identical to the one `app_install {dir}` writes, and those two
   *  checks are redone by whoever runs the app. */
  readonly skipDaemonChecks?: boolean
  /** `workspaces.json` the app-owned workspace is registered in. Default `~/.agentproto/workspaces.json`. */
  readonly workspacesConfigPath?: string; readonly importedTools?: ImportedToolLookup // checks `imported:` ui.tools entries at install (absent = they read "could not verify")
  /** Allow re-pointing an already-installed app, whose current `dir` still
   *  exists, at a `dir` inside a linked git worktree. Default false: that
   *  install is refused ({@link APP_INSTALL_WORKTREE_REPOINT_REFUSED}),
   *  because the worktree is removed with its branch and the global record
   *  would then break the app for every caller. A first install, a re-install
   *  from the same dir, or one replacing a dir that is already gone is never
   *  refused. */
  readonly allowWorktreeRepoint?: boolean
  /**
   * Reconciles service owners after the record and workspace are registered.
   * Each install calls it when wired, including an empty list to retire old
   * owners and tunnels. Reinstalls keep live owners for unchanged services.
   * Offline installs validate the declaration and leave ownership to the daemon.
   */
  readonly ensureServices?: (input: {
    app: InstalledApp
    dir: string
    services: readonly AppService[]
    /** Boot mode: treat every recorded owner as stale and replace it (see
     *  `reensureAppServiceOwners`), instead of keeping a live one. Omitted by
     *  every install path; set only by the boot re-ensure. */
    force?: boolean
  }) => Promise<EnsureAppServiceOwnersResult>
}

/**
 * Resolve the data dir persisted on the `InstalledApp` record (see
 * `InstalledApp.dataDir`), by the AIP-53 data plan's precedence, strongest
 * first: an explicit install argument > the operator's
 * `apps.dataDirs.<appId>` config key > the previously persisted `dataDir`
 * of the same appId (so a bare re-install never silently moves an app's
 * data) > the global data root (`apps.dataRoot`, else
 * `AGENTPROTO_APP_DATA_ROOT`, else `<daemon dir>/app-data`), the app's
 * own directory being `<root>/<encoded appId>`. The APP.md `data.dir`
 * hint no longer places data — it names the legacy location inside the
 * code dir for a future relocation, nothing else. Always absolute. A path
 * that exists but is not a directory is rejected; a missing one is fine —
 * `app_data_write` creates it lazily. Whatever level produced it, the
 * resolved dir then goes through the AIP-53 forbidden-locations control
 * (`checkDataLocation`): inside the app's code dir, inside a git working
 * tree or inside a temporary directory is refused, with the violated rule
 * named in the error.
 */
export async function resolveInstallDataDir(input: {
  appId: string
  dir: string
  explicit?: string
  previous?: string
}): Promise<{ ok: true; dataDir: string } | { ok: false; error: string }> {
  const raw = input.explicit ?? configuredAppDataDir(input.appId) ?? input.previous
  const dataDir =
    raw !== undefined ? resolve(input.dir, expandHome(raw)) : appDataPlanDir(input.appId)
  try {
    const st = await stat(dataDir)
    if (!st.isDirectory()) {
      return { ok: false, error: `dataDir "${dataDir}" exists but is not a directory.` }
    }
  } catch {
    // Missing is fine — created on first write.
  }
  const location = await checkDataLocation(dataDir, { appDir: input.dir })
  if (!location.ok) return { ok: false, error: location.message }
  return { ok: true, dataDir }
}

/** Stable marker in the error `performInstall` returns when it refuses to
 *  re-point an installed app into a linked git worktree (see
 *  `PerformInstallOptions.allowWorktreeRepoint`). Callers that install
 *  implicitly (`agentproto maintain` / `steward`) match on it to keep the
 *  installed copy and carry on. */
export const APP_INSTALL_WORKTREE_REPOINT_REFUSED = "worktree-repoint-refused"

/** Error-message prefix when a second app asks for an `exposes.prefix` another installed app holds. */
export const APP_INSTALL_EXPOSED_PREFIX_TAKEN = "exposed-prefix-taken"

export async function performInstall(
  dir: string,
  appRegistry: AppRegistry,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
  opts?: PerformInstallOptions,
): Promise<
  | ({
      ok: true
      record: Awaited<ReturnType<typeof appRegistry.upsertApp>>
      services?: AppServiceInstallReport
      /** `requires.apps` entries that do not hold yet; each grants nothing until it does. */
      unmetRequires?: UnmetRequirement[]
      /** Non-fatal install alerts (e.g. an existing app whose DATA.md is not readable yet). */
      warnings?: string[]
    } & LinkRouteNote)
  | { ok: false; error: string }
> {
  // `loadAppHandle` reads `ui.path` eagerly and throws when it's missing —
  // exactly the case a declared `ui.build` exists to recover from. Peek the
  // frontmatter first (no html read) and build BEFORE the real load, so a
  // missing-but-buildable bundle installs instead of failing.
  const manifestMtimeMs = await appManifestMtime(dir); let uiPeek: Awaited<ReturnType<typeof peekAppUi>>; const early = await earlyInstallRefusal(dir, id => appRegistry.getApp(id)?.dir) ?? await earlyMinimumReleaseProblem(dir, appRegistry); if (early) return { ok: false, error: `app_install: ${early}` }
  try {
    uiPeek = await peekAppUi(dir)
  } catch (err) {
    return { ok: false, error: `${err instanceof Error ? err.message : String(err)}` }
  }
  const allowUiBuild = opts?.allowUiBuild !== false
  if (uiPeek) {
    if (uiPeek.build !== undefined && !allowUiBuild) {
      let present = false
      try {
        present = (await stat(uiPeek.path)).isFile()
      } catch {
        present = false
      }
      if (!present) {
        return {
          ok: false,
          error:
            `app_install: this app's UI bundle "${uiPeek.path}" is missing and would have to be built by ` +
            `running \`${uiPeek.build.command}\` from the downloaded sources. The daemon does not run build ` +
            "commands from remote sources by default: re-run with allowBuild: true (CLI: --allow-build) " +
            "for a git URL you trust. A .agentapp never runs ui.build — ship it with the UI prebuilt " +
            "(`agentproto app pack --release`).",
        }
      }
    } else {
      const ensured = await ensureAppUiBuilt({ dir, uiPath: uiPeek.path, build: uiPeek.build })
      if (!ensured.ok) return { ok: false, error: `app_install: ${ensured.error}` }
    }
  }

  let handle: Awaited<ReturnType<typeof loadAppHandle>>
  try {
    handle = await loadAppHandle(dir)
  } catch (err) {
    return { ok: false, error: `${err instanceof Error ? err.message : String(err)}` }
  }

  if (!handle.id) return { ok: false, error: "the app has no `id` — set one in defineApp()/APP.md frontmatter to install it." }
  const takeover = installRefusal(handle.id, dir, appRegistry.getApp(handle.id)?.dir)
  const tooOld = takeover ?? minimumReleaseProblem({ appId: handle.id, minimum: handle.requirements.agentproto, release: appRegistry.hostRelease })
  if (tooOld) return { ok: false, error: `app_install: ${tooOld}` }

  // AIP-53 `data.config`: the EXAMPLE belongs in code and must exist there;
  // the REAL file is resolved in the data dir (seeded below). Refuse the
  // install with a clear message when the example is missing.
  const dataConfig = handle.data?.config
  if (dataConfig !== undefined) {
    const examplePath = join(dir, dataConfig.example)
    if (!existsSync(examplePath)) {
      return {
        ok: false,
        error:
          `app_install: data.config.example "${dataConfig.example}" is declared but "${examplePath}" is missing. ` +
          `Ship the example in the app's code dir (the real data.config.file "${dataConfig.file}" belongs in the data dir, never in code).`,
      }
    }
  }

  // AIP-53 Requirements rule 1: every requires.apps[].tools name must be
  // exposed by its provider when that provider is installed.
  const unexposed = unexposedRequiredTools(appRegistry, handle.appRequirements)
  if (unexposed !== undefined) return { ok: false, error: `app_install: ${unexposed}` }

  const pageProblem = pageToolsDaemonProblem(handle.ui?.pageTools, DAEMON_TOOL_NAMES); if (pageProblem !== undefined) return { ok: false, error: `app_install: ${pageProblem}` }
  const exposedPrefix = handle.exposes.prefix
  if (exposedPrefix !== undefined && (handle.exposes.tools?.length ?? 0) > 0) {
    try {
      parseExposedTools(
        handle.exposes.tools,
        exposedPrefix,
        m => new Error(m),
        { daemonToolNames: DAEMON_TOOL_NAMES },
        handle.exposes.resources,
      )
    } catch (err) {
      return { ok: false, error: `app_install: ${err instanceof Error ? err.message : String(err)}` }
    }
    const holder = appRegistry
      .listApps()
      .find(a => a.appId !== handle.id && a.exposes?.prefix === exposedPrefix && (a.exposes.tools?.length ?? 0) > 0)
    if (holder) {
      return {
        ok: false,
        error:
          `${APP_INSTALL_EXPOSED_PREFIX_TAKEN}: exposes.prefix "${exposedPrefix}" is already used by installed app ` +
          `"${holder.appId}". Two apps cannot share an MCP prefix; change 'exposes.prefix' or uninstall "${holder.appId}". ` +
          "Reinstalling the same appId is unaffected.",
      }
    }
  }

  const installed = appRegistry.getApp(handle.id)

  // AIP-53 data dictionary: an app that declares a `data` block must ship a
  // readable DATA.md. A NEW install is refused when it does not; an app that
  // is ALREADY installed keeps its installation and only gets an alert
  // (`warn`), because the dictionary rollout must not brick existing apps
  // whose DATA.md has not been written yet (re-run them into compliance by
  // writing the file and reinstalling). No `data` block = no requirement.
  const installWarnings: string[] = []
  if (handle.data !== undefined) {
    const dictionaryRel = dataDictionaryPath(handle.data)
    let dictionaryProblem: string | undefined
    try {
      const dictionarySource = await readFile(join(dir, dictionaryRel), "utf8")
      const parsed = parseDataDictionary(dictionarySource)
      if (!parsed.ok) dictionaryProblem = parsed.error
    } catch {
      dictionaryProblem = `${dictionaryRel} is missing or unreadable`
    }
    if (dictionaryProblem !== undefined) {
      if (installed === undefined) {
        return {
          ok: false,
          error:
            `app_install: this app declares a 'data' block but its data dictionary '${dictionaryRel}' ` +
            `is not readable (${dictionaryProblem}). Ship a readable DATA.md, or remove the 'data' block.`,
        }
      }
      const warning =
        `data dictionary '${dictionaryRel}' is not readable (${dictionaryProblem}); ` +
        "keeping the existing installation and leaving writes unchecked until it is written."
      installWarnings.push(warning)
      console.warn(`app_install: ${handle.id}: ${warning}`)
    }
    // Same data plane, other half: the app's scripts must read the data dir
    // the daemon hands them, or a relocation leaves them writing elsewhere.
    const envWarning = dataDirEnvWarning(await scanDataDirEnvUsage(dir))
    if (envWarning !== undefined) {
      installWarnings.push(envWarning)
      console.warn(`app_install: ${handle.id}: ${envWarning}`)
    }
  }

  if (
    installed !== undefined &&
    opts?.allowWorktreeRepoint !== true &&
    resolve(installed.dir) !== resolve(dir) &&
    existsSync(installed.dir)
  ) {
    const linked = resolveWorktreeIdentity(dir)
    if (linked !== undefined) {
      return {
        ok: false,
        error:
          `${APP_INSTALL_WORKTREE_REPOINT_REFUSED}: "${handle.id}" is installed from "${installed.dir}"; ` +
          `"${dir}" is inside the linked git worktree "${linked.worktreePath}", which goes away with its branch. ` +
          "Not re-pointing the installed app there implicitly: pass repoint: true (CLI: --repoint) to install from the worktree on purpose.",
      }
    }
  }

  // A workflow `tool` step id is satisfied by either a registered daemon
  // tool OR one of the app's OWN bundled TOOL.md ids (BRIEF-D) — the same
  // id-coverage `mergeAppAndDaemonToolRegistry` applies at compile time
  // (workflow-tool-registry.ts), checked here with just the id set since
  // install-time validation doesn't need live driver dispatch.
  const skipDaemonChecks = opts?.skipDaemonChecks === true
  const appToolIds = new Set(handle.tools.map(t => t.id))
  const missingByWorkflow: Record<string, string[]> = {}
  const registeredIds = new Set(skipDaemonChecks ? [] : await listRegisteredToolIds())
  for (const workflow of skipDaemonChecks ? [] : handle.workflows) {
    const { tools } = createDaemonToolRegistry(workflow, async () => undefined)
    const { missing, warnings } = missingWorkflowTools(workflow, Object.keys(tools), id => registeredIds.has(id) || appToolIds.has(id)); installWarnings.push(...warnings)
    if (missing.length > 0) missingByWorkflow[workflow.id] = missing
  }
  if (Object.keys(missingByWorkflow).length > 0) {
    return {
      ok: false,
      error: `unknown daemon tool id(s) referenced by workflow step(s) — would otherwise fail at STEP-DISPATCH time: ${JSON.stringify(missingByWorkflow)}`,
    }
  }

  const refs = await readAppRefs(dir); installWarnings.push(...(await installUiToolWarnings(handle, skipDaemonChecks ? undefined : registeredIds, opts?.importedTools))) // never refuses
  const approvalsProblem = approvalsInstallError(handle)
  if (approvalsProblem) return { ok: false, error: `app_install: ${approvalsProblem}` }
  // Frozen `services:` semantics — validated here so a malformed block fails
  // the install instead of launching a partial service set. Absent = the
  // no-op case (the launcher below never fires for an app without services).
  const parsedServices = parseAppServices(refs.services)
  if (parsedServices.errors.length > 0) {
    return { ok: false, error: `invalid services declaration — ${parsedServices.errors.join("; ")}` }
  }
  const unvalidatedAgentTools = [
    ...new Set(handle.agents.flatMap(e => (e.agent.tools ?? []).map(refIdOf))),
  ]

  const ui = refs.ui ? installedUiRecord(refs.ui.path, handle.ui, allowUiBuild) : undefined

  const artifact = refs.artifact
    ? {
        path: refs.artifact.path,
        ...(handle.artifact?.title !== undefined ? { title: handle.artifact.title } : {}),
        ...(handle.artifact?.description !== undefined ? { description: handle.artifact.description } : {}),
      }
    : undefined

  if (refs.skill) {
    const skillMdPath = join(refs.skill.path, "SKILL.md")
    let skillSource: string
    try {
      skillSource = await readFile(skillMdPath, "utf8")
    } catch {
      return { ok: false, error: `app_install: skill directory "${refs.skill.path}" is missing SKILL.md.` }
    }
    const skillFm = readFrontMatter(skillSource).data as { name?: unknown; description?: unknown }
    if (typeof skillFm.name !== "string" || skillFm.name.trim() === "") {
      return { ok: false, error: `app_install: skill SKILL.md frontmatter must have a non-empty 'name' field.` }
    }
    if (typeof skillFm.description !== "string" || skillFm.description.trim() === "") {
      return { ok: false, error: `app_install: skill SKILL.md frontmatter must have a non-empty 'description' field.` }
    }
  }

  const skill = refs.skill
    ? {
        path: refs.skill.path,
        ...(handle.skill?.title !== undefined ? { title: handle.skill.title } : {}),
        ...(handle.skill?.description !== undefined ? { description: handle.skill.description } : {}),
      }
    : undefined

  let externalReadRoots: string[] | undefined
  if (handle.externalReadRoots && handle.externalReadRoots.length > 0) {
    const result = await normalizeExternalReadRoots(handle.externalReadRoots)
    if (!result.ok) return { ok: false, error: `app_install: ${result.error}` }
    externalReadRoots = result.roots
  }

  const dataDirResult = await resolveInstallDataDir({
    appId: handle.id,
    dir,
    ...(opts?.dataDir !== undefined ? { explicit: opts.dataDir } : {}),
    ...(appRegistry.getApp(handle.id)?.dataDir !== undefined
      ? { previous: appRegistry.getApp(handle.id)!.dataDir }
      : {}),
  })
  if (!dataDirResult.ok) return { ok: false, error: `app_install: ${dataDirResult.error}` }

  const bound = await checkInstallBindings(appRegistry.getApp(handle.id), handle.id, dataDirResult.dataDir, handle.data?.binds)
  if ("error" in bound) return { ok: false, error: `app_install: ${bound.error}` }

  const record = appRegistry.upsertApp({
    appId: handle.id,
    dir,
    ...(manifestMtimeMs !== undefined ? { manifestMtimeMs } : {}),
    dataDir: dataDirResult.dataDir,
    ...bound.record,
    ...(dataConfig !== undefined ? { dataConfig } : {}),
    ...(handle.version ? { version: handle.version } : {}),
    ...(handle.name ? { name: handle.name } : {}),
    ...(handle.description ? { description: handle.description } : {}),
    agents: refs.agents,
    workflows: refs.workflows, ...(await declaredWorkflowDigests(refs.workflows)),
    unvalidatedAgentTools,
    ...(handle.requires ? { requires: handle.requires } : {}), ...(handle.requirements.agentproto !== undefined ? { requiresAgentproto: handle.requirements.agentproto } : {}),
    ...(handle.appRequirements.length > 0 ? { requiresApps: handle.appRequirements } : {}),
    ...(handle.exposes.agents.length > 0 ||
    handle.exposes.workflows.length > 0 ||
    (handle.exposes.tools?.length ?? 0) > 0
      ? { exposes: handle.exposes }
      : {}),
    ...(handle.access ? { access: handle.access } : {}),
    ...keptRoutineState(appRegistry.getApp(handle.id)?.routineState, handle.routines),
    ...(handle.routines && handle.routines.length > 0
      ? { routines: handle.routines.map(r => ({ id: r.id, path: resolveRef(dir, r.path) })) }
      : {}),
    ...(handle.events && handle.events.length > 0 ? { events: handle.events } : {}),
    ...(handle.approvals ? { approvals: handle.approvals } : {}),
    ...(handle.moduleSlots ? { moduleSlots: handle.moduleSlots } : {}),
    ...(handle.moduleOf ? { moduleOf: handle.moduleOf } : {}),
    ...(ui ? { ui } : {}),
    ...(artifact ? { artifact } : {}),
    ...(skill ? { skill } : {}),
    ...(handle.artifacts ? { artifacts: handle.artifacts } : {}),
    ...(handle.dev ? { dev: handle.dev } : {}),
    ...(externalReadRoots ? { externalReadRoots } : {}),
    ...(handle.boundaries ? { boundaries: { ...handle.boundaries } } : {}),
    ...(opts?.source !== undefined
      ? {
          source:
            opts.catalogUrl !== undefined && opts.source.kind !== "local"
              ? { ...opts.source, catalogId: { url: opts.catalogUrl, appId: handle.id } }
              : opts.source,
          ...(opts.license !== undefined ? { license: opts.license } : {}),
        }
      : {}),
  })

  // AIP-53 markers: first-initialize the app's data dir at install time,
  // best-effort. The record was never initialized and its root is available:
  // the dir is created and the app marker (`.agentproto-app-data.json`)
  // written now, so installing is the moment the app's data identity is
  // established (the guard's lazy path still covers a root that was
  // unavailable here). A first initialization ADOPTS a non-empty dir with no
  // marker file (the pre-A4 install); a suspect dir (a foreign or unreadable
  // marker) is a CONFLICT and REFUSES the install: nothing is overwritten.
  // An unavailable root is NOT
  // fatal - the install succeeds and the app is reported as
  // data-unavailable (the audit's issue names `agentproto app data
  // init-root`) until the operator initializes the root; the spec's
  // "reports it in its diagnostics naming the init-root command, instead of
  // failing obscurely on the first install". A record already initialized
  // (a reinstall) keeps its `dataRootId` and is not re-initialized here;
  // the per-call guard owns its data from there on.
  let dataRootAvailable = true
  if (record.dataRootId === undefined) {
    let dataReady = false
    try {
      await assertAppDataAvailable(appRegistry, record, { plane: "data", mode: "write" })
      dataReady = true
    } catch (err) {
      if (err instanceof AppDataAvailabilityError) {
        if (err.code === "APP_DATA_CONFLICT") return { ok: false, error: `app_install: ${err.message}` }
        // UNAVAILABLE: non-fatal - the install succeeds, but not silently:
        // the issue lands on the registry NOW (the message names the
        // init-root command) so `app_list` reports the app as
        // data-unavailable right away instead of waiting for the boot/next
        // sweep audit pass. The next audit re-reports it wholesale.
        dataRootAvailable = false
        appRegistry.addDataAvailabilityIssue({
          kind: "data-unavailable",
          appId: record.appId,
          dir: appDataPlaneDir(record, "data"),
          problems: [err.message],
        })
      } else {
        throw err
      }
    }

    // First initialization: seed the REAL config in the data dir from the
    // example in code, never overwriting an existing file. Best-effort: an
    // unavailable root already reported above leaves it missing, and the app
    // shows as "config not filled" in app_list, but never fails to start.
    if (dataReady && dataConfig !== undefined) {
      seedAppConfigExample({
        dir,
        dataDir: appDataPlaneDir(record, "data"),
        config: dataConfig,
      })
    }
  }

  // AIP-53 `data.seed`: at first initialization (the marker was just written,
  // or the app was already initialized) copy the seed folder into the data
  // dir. The copy never overwrites an existing path, so replaying it after a
  // purge or a reinstall tops up only what is missing. An unavailable root
  // skips it; the first guarded write on that root later has no seed copy,
  // but the install stays alert-visible (data-unavailable) until then.
  if (handle.data?.seed !== undefined && dataRootAvailable && dataDirResult.dataDir !== undefined) {
    try {
      await copySeedIntoDataDir(join(dir, handle.data.seed), dataDirResult.dataDir)
    } catch (err) {
      installWarnings.push(
        `seed '${handle.data.seed}' could not be copied into the data dir: ${err instanceof Error ? err.message : String(err)}`,
      )
      console.warn(`app_install: ${handle.id}: seed copy failed: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  await registerAppWorkspace({
    appId: record.appId,
    dir,
    workspace: handle.workspace,
    ...(opts?.workspacesConfigPath !== undefined ? { configPath: opts.workspacesConfigPath } : {}),
  })

  // Service-owner launch (frozen `services:` semantics, Phase 1b item 2).
  // Runs AFTER the record + workspace exist; idempotent and best-effort — a
  // service that fails to spawn is reported, never fails the install. An empty
  // service list still retires owners left by an earlier install.
  let services: AppServiceInstallReport | undefined
  if (opts?.ensureServices) {
    try {
      services = serviceInstallReport(
        await opts.ensureServices({ app: record, dir, services: parsedServices.services }),
      )
    } catch (err) {
      console.warn(
        `[app-services] could not launch service owners for "${record.appId}": ` +
          `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const unmet = unmetRequires(appRegistry, record.requiresApps)
  return {
    ok: true,
    record,
    ...await linkRouteNote(installed?.ui?.linkRoute, record.ui?.linkRoute),
    ...(services !== undefined ? { services } : {}),
    ...(unmet.length > 0 ? { unmetRequires: unmet } : {}),
    ...(installWarnings.length > 0 ? { warnings: installWarnings } : {}),
  }
}

/** Copy a seed folder into the app's data dir, never overwriting an existing
 *  path. A missing seed source is a no-op (an app may declare a seed it
 *  ships later); the copy is replayed on every install without clobbering. */
async function copySeedIntoDataDir(sourceDir: string, dataDir: string): Promise<void> {
  let sourceExists = false
  try {
    sourceExists = (await stat(sourceDir)).isDirectory()
  } catch {
    sourceExists = false
  }
  if (!sourceExists) return
  await mkdir(dataDir, { recursive: true })
  await cp(sourceDir, dataDir, { recursive: true, force: false, errorOnExist: false })
}

/** What an install reports about the app's services: spawn failures,
 *  per exposed service its public URL / auth / stability / tunnel state, and
 *  names of services removed from the manifest (AIP-53 host rule 2 and
 *  Exposure rules 4 and 6). */
export interface AppServiceInstallReport {
  errors?: Array<{ name: string; error: string }>; exposures?: AppServiceExposure[]; removed?: string[]
}

function serviceInstallReport(result: EnsureAppServiceOwnersResult): AppServiceInstallReport | undefined {
  const report: AppServiceInstallReport = {
    ...(result.errors.length > 0 ? { errors: result.errors } : {}),
    ...(result.exposures !== undefined && result.exposures.length > 0 ? { exposures: result.exposures } : {}), ...(result.removed.length > 0 ? { removed: result.removed } : {}),
  }
  return Object.keys(report).length > 0 ? report : undefined
}

export { installPayload }

/**
 * Re-resolve every `incomplete` registry record (a partial record written by
 * an older/foreign writer — see `normalizeInstalledApp`) from its app dir, so
 * it carries the full agents/workflows/ui refs again. The previous `dataDir`
 * is kept (`performInstall` prefers it). A record whose dir is gone, or that
 * no longer installs, stays flagged in `listIssues()` with the reason.
 * Returns the app ids that were repaired.
 */
export const repairIncompleteApps = (
  appRegistry: AppRegistry,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
): Promise<string[]> => repairIncomplete(performInstall, appRegistry, listRegisteredToolIds, resolveAgentAdapter)

/**
 * Self-heal ANY `dir-missing` record (local installs included, not only one
 * a removed linked worktree left) whose app reappears under a known main
 * worktree: re-install it from that copy and record the repair
 * (`AppRegistry.recordRepoint` + a log line). The motivating case is an app
 * installed, or silently re-pointed, from a PR worktree that was then
 * removed; a removed path cannot prove it WAS a linked worktree, so the
 * scope is every `dir-missing` record and the safety comes from the match
 * rule below, not from the record's history.
 *
 * Candidates come only from what the daemon already knows (the removed
 * worktree's `.git` file is gone, so its main worktree cannot be read off
 * the dead path): the main worktree of every user workspace root
 * (`workspaces.json`) and of every other installed app whose dir is live.
 * The relative path is the part of the dead dir below its topmost missing
 * ancestor (the removed worktree's root, when the whole worktree went away).
 * Fail-closed: the record is re-pointed only when exactly one candidate
 * `<mainWorktree>/<relative path>` holds an app manifest declaring the same
 * `appId`, and never into a main worktree that contains the dead dir; a
 * different id, no copy, an unloadable manifest, or more than one match
 * leaves the `dir-missing` issue exactly as it was. Returns the app ids
 * re-pointed.
 *
 * A record's `dataDir` is NEVER rewritten here, even when it pointed at
 * or under the dead dir: the data path is not the code path's to reset, and
 * a fresh dir under the new code dir is not "recovered" data — it is a
 * silent data loss dressed up as a repair. `performInstall` keeps the
 * previously persisted `dataDir` (level 3 of the data plan), and whether
 * that data is gone is a separate concern (the AIP-53 availability guard).
 */
export async function repairWorktreeMissingApps(
  appRegistry: AppRegistry,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
  opts?: { workspacesConfigPath?: string },
): Promise<string[]> {
  const missing = appRegistry.listIssues().filter(i => i.kind === "dir-missing" && i.appId !== null && i.dir !== null)
  if (missing.length === 0) return []

  const knownDirs: string[] = appRegistry
    .listApps()
    .map(a => a.dir)
    .filter(d => existsSync(d))
  try {
    const config = await loadWorkspacesConfig(opts?.workspacesConfigPath)
    for (const ws of config.workspaces) if (ws.ownerApp === undefined) knownDirs.push(ws.path)
  } catch {
    // An unreadable workspaces.json only narrows the candidates.
  }
  const mainRoots = new Set<string>()
  for (const d of knownDirs) {
    const main = resolveMainRepoPath(d)
    if (main !== undefined) mainRoots.add(resolve(main))
  }

  const repaired: string[] = []
  for (const issue of missing) {
    const appId = issue.appId!
    const from = resolve(issue.dir!)
    let top = from
    while (!existsSync(dirname(top)) && dirname(top) !== top) top = dirname(top)
    const rel = relative(top, from)
    const matches: string[] = []
    for (const root of mainRoots) {
      if (from === root || isInside(from, root)) continue
      const candidate = join(root, rel)
      if (!existsSync(join(candidate, ".agentproto", "APP.md"))) continue
      let handle: Awaited<ReturnType<typeof loadAppHandle>>
      try {
        handle = await loadAppHandle(candidate)
      } catch {
        continue
      }
      if (handle.id === appId) matches.push(candidate)
    }
    if (matches.length !== 1) continue
    const to = matches[0]!
    // The record's dataDir is kept exactly as it was, even when it pointed
    // at or under the dead dir — re-installing never rewrites the data path.
    const result = await performInstall(to, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
      skipDaemonChecks: true,
      ...(opts?.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
    }).catch(() => ({ ok: false as const }))
    if (!result.ok || result.record.appId !== appId) continue
    appRegistry.recordRepoint(appId, from, to)
    console.warn(`[app-registry] re-pointed "${appId}" from ${from} (dir missing) to ${to} (main worktree copy)`)
    if (result.linkRouteAdded) console.warn(`[app-registry] "${appId}" now declares ui.linkRoute: telegram-allowed.`)
    repaired.push(appId)
  }
  return repaired
}

const repairStarted = new WeakSet<AppRegistry>()

/** Everything `buildAppServiceEnsurer` needs to spawn/kill service owners —
 *  all of it available where a gateway is built. */
export interface AppServiceEnsurerDeps {
  registry: SessionsRegistry
  serviceStore: AppServiceStore
  /** The installed-app registry: the availability guard's record side
   *  (first-initialization writes `dataRootId`/`stateRootId` on the
   *  record). A service start is a start under the AIP-53 markers scheme:
   *  the app's roots must be the ones the host knows, or no owner is
   *  spawned and the refusal is reported as the service's error. */
  appRegistry: AppRegistry
  /** Unused by the deterministic process spawn (kept for interface
   *  compatibility with other call sites). */
  resolveAgentAdapter?: AgentAdapterResolver
  daemonMcpUrl?: string
  /** Unused by the deterministic process spawn (kept for compatibility). */
  serviceAdapter?: string
  workspacesConfigPath?: string
  spawnServiceOwner?: SpawnServiceOwner
  killServiceOwner?: (owner: AppServiceOwner) => void | Promise<void>
  /** AIP-53 `services[].expose` tunnels. Omitted: nothing is published. */
  exposer?: AppServiceExposer
}

/**
 * Kill seam for one service owner. FIRST disposes the in-daemon supervisor
 * for `<appId>:<name>` (cancels the restart loop, kills the live process
 * group, flips the row) — otherwise the runner would see the child exit and
 * respawn it, re-creating the owner record we are about to drop. A custom
 * `killServiceOwner` (tests/embedders) still runs after the supervisor is
 * stopped. With no live supervisor (an owner recorded by a PREVIOUS daemon),
 * the recorded process group is signalled — IDENTITY-GATED (audit F-4): a
 * recorded pid may name an unrelated process by now (recycling), so it is
 * only signalled when the recorded start ticks still match.
 */
export function createServiceOwnerKiller(
  registry: SessionsRegistry,
  custom?: (owner: AppServiceOwner) => void | Promise<void>,
): (owner: AppServiceOwner) => Promise<void> {
  return async owner => {
    const stopped = await stopAppServiceSupervisor(owner.appId, owner.name)
    if (custom !== undefined) {
      await custom(owner)
      return
    }
    if (!stopped) {
      const verdict = assessRecordedServicePid(owner.pid, owner.startTicks)
      if (owner.pid !== undefined && !verdict.kill) {
        console.warn(
          `[app-services] recorded pid ${owner.pid} for "${owner.appId}:${owner.name}" NOT signalled: ${verdict.reason}`,
        )
      }
      await killServiceProcess(verdict.kill ? owner.pid : undefined)
    }
    try {
      registry.kill(owner.sessionId)
    } catch {
      // Row already gone — same best-effort cleanup contract.
    }
  }
}

/**
 * Build the `ensureServices` callback `app_install` runs (frozen `services:`
 * semantics). Extracted to module scope so the boot re-ensure
 * (`reensureInstalledAppServicesOnBoot`) reuses the exact same spawn/kill
 * wiring — `registerAppTools` runs per `/mcp` request (stateless pattern), so
 * a handle returned from it is not a boot singleton.
 */
export function buildAppServiceEnsurer(
  deps: AppServiceEnsurerDeps,
): NonNullable<PerformInstallOptions["ensureServices"]> {
  if (deps.serviceAdapter !== undefined && !serviceAdapterWarned) {
    serviceAdapterWarned = true
    console.warn(
      `[app-services] "serviceAdapter" (${deps.serviceAdapter}) is deprecated and ignored: ` +
        "app services now run as deterministic managed processes, not LLM-prompted owner sessions.",
    )
  }
  /** The default spawn: a DETERMINISTIC managed process (no PTY, no adapter,
   *  no LLM prompt) — `startAppServiceProcess` spawns the declared command
   *  detached, adopts it in the registry (`origin`/`label` kept identical to
   *  the old owner session's), and supervises restarts with backoff. Each
   *  respawn updates the persisted owner record so uninstall kills the live
   *  process group, not a dead ancestor attempt. */
  const defaultSpawnServiceOwner = async (input: {
    appId: string
    dir: string
    service: AppService
    workspaceSlug?: string
    env?: Record<string, string>
    appDataDir?: string
    stateDir: string
    bindings: AppBindContext
  }): Promise<SpawnServiceOwnerResult> => {
    // Upgrade path: reap a service child orphaned by the previous
    // (owner-session) model before spawning its replacement.
    const legacy = await cleanupLegacyServicePidFile(
      input.stateDir,
      input.service.name,
      serviceDisplayEntry(input.service),
    )
    if (legacy.killed) console.warn(`[app-services] ${input.appId}:${input.service.name}: ${legacy.reason}`)
    /** The persisted owner record, pointing at the live attempt (or, for an
     *  idle on-demand service, at the last one with no pid). */
    const recordOwner = (info: { sessionId: string; pid?: number; startTicks?: number }): void => {
      deps.serviceStore.upsert({
        appId: input.appId,
        name: input.service.name,
        entry: serviceDisplayEntry(input.service),
        sessionId: info.sessionId,
        ...(info.pid !== undefined && info.pid > 0 ? { pid: info.pid } : {}),
        ...(info.startTicks !== undefined ? { startTicks: info.startTicks } : {}),
        ...(input.service.port !== undefined ? { port: input.service.port } : {}),
        ...(serviceActivationMode(input.service) === "on-demand" ? { activation: "on-demand" as const } : {}),
        // A restart keeps the env, so the record keeps the origin with it.
        ...(input.env?.[APP_SERVICE_PUBLIC_URL_ENV] !== undefined
          ? { publicUrl: input.env[APP_SERVICE_PUBLIC_URL_ENV] }
          : {}),
        startedAt: new Date().toISOString(),
      })
    }
    const prepareBindingEnv = () => serviceStartEnvironment(input.bindings, input.appId, input.service.name, input.dir, input.env)
    // `activation: on-demand`: the host takes the declared port and starts
    // the process on the first request (see app-service-on-demand.ts). Nothing
    // is spawned here.
    if (isOnDemandService(input.service)) {
      let lastSessionId = ""
      const hosted = await startOnDemandService({
        registry: deps.registry,
        appId: input.appId,
        dir: input.dir,
        service: input.service,
        ...(input.workspaceSlug !== undefined ? { workspaceSlug: input.workspaceSlug } : {}),
        ...(input.env !== undefined ? { env: input.env } : {}),
        ...(input.appDataDir !== undefined ? { appDataDir: input.appDataDir } : {}),
        prepareBindingEnv,
        logFile: appServiceLogPath(input.stateDir, input.service.name),
        onProcessChange: info => {
          if (info !== undefined) lastSessionId = info.sessionId
          recordOwner(info ?? { sessionId: lastSessionId })
        },
      })
      if (!hosted.ok) return { ok: false, error: hosted.error }
      return { ok: true, sessionId: hosted.handle.sessionId }
    }
    const bindingEnv = await prepareBindingEnv()
    const result = startAppServiceProcess({
      registry: deps.registry,
      appId: input.appId,
      dir: input.dir,
      service: input.service,
      ...(input.workspaceSlug !== undefined ? { workspaceSlug: input.workspaceSlug } : {}),
      ...(input.env !== undefined || Object.keys(bindingEnv.env).length
        ? { env: { ...input.env, ...bindingEnv.env } }
        : {}),
      ...(bindingEnv.containsCredentials ? { suppressOutput: true } : {}),
      ...(input.appDataDir !== undefined ? { appDataDir: input.appDataDir } : {}),
      logFile: appServiceLogPath(input.stateDir, input.service.name),
      onRespawn: (_attempt, info) => recordOwner(info),
    })
    if (!result.ok) return { ok: false, error: result.error }
    const { handle } = result
    if (!handle.sessionId) return { ok: false, error: "spawn produced no registry row" }
    return {
      ok: true,
      sessionId: handle.sessionId,
      ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
      ...(handle.startTicks !== undefined ? { startTicks: handle.startTicks } : {}),
    }
  }

  return async ({ app, dir, services, force }) => {
    const killOwner = createServiceOwnerKiller(deps.registry, deps.killServiceOwner)
    if (services.length === 0) {
      const removed = await removeAppServiceOwners({
        appId: app.appId,
        store: deps.serviceStore,
        killOwner,
        ...(deps.exposer !== undefined ? { exposer: deps.exposer } : {}),
      })
      return { removed, spawned: [], kept: [], errors: [] }
    }

    // AIP-53 availability guard: a service start is a start, so it runs
    // behind the same guard as app_run - the app's data root and state root
    // (the service log lives under the state dir) must be the ones the host
    // knows, or no owner is spawned and nothing is created on the root. The
    // callers report the throw their own way (an install warns, the boot
    // re-ensure collects it per app, the periodic sweep retries when the
    // root comes back).
    assertHostRecentEnough(deps.appRegistry, app)
    await assertAppStartable(deps.appRegistry, app)
    const workspaceSlug = await ensureAppWorkspace({
      appId: app.appId,
      dir,
      ...(deps.workspacesConfigPath !== undefined ? { configPath: deps.workspacesConfigPath } : {}),
    })
    const stateDir = app.stateDir ?? app.dataDir ?? dir
    // The app's RESOLVED data dir (AIP-53 data plan): every service process
    // the ensurer spawns gets it as AGENTPROTO_APP_DATA_DIR - the same path
    // the `app_data_*` plane resolves against, never a hard-coded `<dir>/data`.
    const dataDir = appDataDir(app)
    const bindings = await resolveServiceBindings(app)
    const spawnOwner: SpawnServiceOwner =
      deps.spawnServiceOwner ?? (input => defaultSpawnServiceOwner({ ...input, stateDir, bindings }))
    const spawn = (service: AppService, extra?: { env?: Record<string, string> }): Promise<SpawnServiceOwnerResult> =>
      spawnOwner({
        appId: app.appId,
        dir,
        service,
        appDataDir: dataDir,
        ...(workspaceSlug !== undefined ? { workspaceSlug } : {}),
        ...(extra?.env !== undefined ? { env: extra.env } : {}),
      })
    const result =
      force === true
        ? await reensureAppServiceOwners({
            store: deps.serviceStore,
            appId: app.appId,
            services,
            spawn,
            killOwner,
            ...(deps.exposer !== undefined ? { exposer: deps.exposer } : {}),
          })
        : await ensureAppServiceOwners({
            store: deps.serviceStore,
            appId: app.appId,
            services,
            isOwnerAlive: owner => {
              // An on-demand service has no process to look at while idle:
              // it is alive as long as this daemon holds its host.
              if (owner.activation === "on-demand") return isAppServiceSupervised(owner.appId, owner.name)
              // Dead-but-restarting (backoff timer in flight): still
              // supervised — a concurrent install in the restart gap must
              // KEEP the record instead of double-spawning (F-5).
              if (isAppServicePendingRestart(owner.sessionId)) return true
              const desc = deps.registry.get(owner.sessionId)
              return desc !== undefined && !isSessionTerminal(desc.status)
            },
            spawn,
            killOwner,
            ...(deps.exposer !== undefined ? { exposer: deps.exposer } : {}),
          })
    for (const e of result.errors) {
      console.warn(`[app-services] service "${app.appId}:${e.name}" not started: ${e.error}`)
    }
    for (const x of result.exposures ?? []) {
      if (x.state === "error") {
        console.warn(`[app-services] service "${app.appId}:${x.name}" has no public URL: ${x.error ?? "tunnel failed"}`)
      }
    }
    return result
  }
}

/** Default period of the availability sweep (see
 *  {@link createAppDataAvailabilitySweep}). */
export const APP_DATA_AVAILABILITY_SWEEP_INTERVAL_MS = 30_000

/** The periodic AIP-53 availability sweep: re-run the audit (so
 *  `app_list`/`daemon_health` report a root that walked away, or stopped
 *  reporting one that came back) and, for an app whose root JUST came back,
 *  re-ensure its service owners - the ones the boot re-ensure or the last
 *  install could not spawn because the root was unavailable. Services do
 *  not restart on their own after a `data-unavailable` refusal; this sweep
 *  is what relaunches them when the volume returns. */
export interface AppDataAvailabilitySweep {
  /** One pass: audit every app (both planes), then re-ensure services of
   *  the apps whose availability transitioned back. Returns the app ids
   *  whose services were re-ensured. */
  tick(): Promise<{ reensured: readonly string[] }>
  /** Arm the periodic timer (no-op when already armed). */
  start(): void
  /** Stop the periodic timer (no-op when not armed). `tick` stays callable. */
  stop(): void
}

export function createAppDataAvailabilitySweep(deps: {
  appRegistry: AppRegistry
  ensureServices: NonNullable<PerformInstallOptions["ensureServices"]>
  intervalMs?: number
}): AppDataAvailabilitySweep {
  let timer: ReturnType<typeof setInterval> | null = null
  let unavailable = new Set<string>()
  const tick = async (): Promise<{ reensured: readonly string[] }> => {
    await auditAppDataAvailability(deps.appRegistry)
    const nowUnavailable = new Set(
      deps.appRegistry
        .listIssues()
        .filter(i => i.appId !== null && (i.kind === "data-unavailable" || i.kind === "data-missing"))
        .map(i => i.appId!),
    )
    const reensured: string[] = []
    for (const appId of unavailable) {
      if (nowUnavailable.has(appId)) continue
      const app = deps.appRegistry.getApp(appId)
      if (app === undefined) continue
      let services: readonly AppService[]
      try {
        services = parseAppServices((await readAppRefs(app.dir)).services).services
      } catch {
        continue // dir gone or unreadable - dir-missing already reports it
      }
      if (services.length === 0) continue
      try {
        await deps.ensureServices({ app, dir: app.dir, services })
        reensured.push(appId)
      } catch (err) {
        console.warn(
          `[app-data] re-ensuring the services of "${appId}" after its root came back failed: ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
    unavailable = nowUnavailable
    return { reensured }
  }
  return {
    tick,
    start() {
      if (timer !== null) return
      timer = setInterval(() => {
        void tick().catch(err => {
          console.warn(`[app-data] availability sweep failed: ${err instanceof Error ? err.message : String(err)}`)
        })
      }, deps.intervalMs ?? APP_DATA_AVAILABILITY_SWEEP_INTERVAL_MS)
      // Like every other gateway periodic (idle reap, retention, restart
      // sweeps): the sweep must never hold the event loop open by itself -
      // a short-lived process that builds a gateway without calling stop()
      // would otherwise linger until the first tick.
      timer.unref()
    },
    stop() {
      if (timer !== null) {
        clearInterval(timer)
        timer = null
      }
    },
  }
}

export function registerAppTools(
  server: McpServer,
  opts: RegisterAppToolsOptions,
): void {
  const { registry, resolveAgentAdapter, listRegisteredToolIds, workflowRunner, dispatchTool, callImportedTool, resolveModelRole } =
    opts
  const appRegistry: AppRegistry = opts.appRegistry ?? createAppRegistry({
    ...(opts.persistPath !== undefined ? { persistPath: opts.persistPath } : {}),
    ...(opts.persist !== undefined ? { persist: opts.persist } : {}),
  })

  const appsDir =
    opts.appsDir ?? join(dirname(opts.persistPath ?? join(agentprotoHome(), "apps.json")), "apps")

  const catalogCacheDir =
    opts.catalogCacheDir ??
    join(dirname(opts.persistPath ?? join(agentprotoHome(), "apps.json")), "cache", "catalog")
  const remoteCatalog = opts.remoteCatalog ?? createRemoteCatalogClient({ cacheDir: catalogCacheDir })
  const loadCatalogConfig = opts.loadCatalogConfig ?? (() => loadConfig())
  const fallbackCatalogEntries = opts.fallbackCatalogEntries ?? FIRST_PARTY_CATALOG_ENTRIES

  // ── service owners (Orchestrator phase 1b item 2) ──────────────────────────
  const serviceStore: AppServiceStore =
    opts.serviceStore ??
    createAppServiceStore({
      ...(opts.serviceStorePath !== undefined
        ? { persistPath: opts.serviceStorePath }
        : opts.persistPath !== undefined
          ? { persistPath: join(dirname(opts.persistPath), "app-services.json") }
          : {}),
      ...(opts.persist !== undefined ? { persist: opts.persist } : {}),
    })

  /** Bind the installed app to the imports it names (best effort: a failure is a warning, never a failed install). */
  const bindImportsAfterInstall = async (
    record: InstalledApp,
  ): Promise<{ bound: string[]; warnings: string[] } | undefined> => {
    if (!opts.importStore) return undefined
    try {
      return await applyAppImportBinding(opts.importStore, record)
    } catch (err) {
      return { bound: [], warnings: [`could not bind "${record.appId}" to its imports: ${err instanceof Error ? err.message : String(err)}`] }
    }
  }

  const ensureServices: NonNullable<PerformInstallOptions["ensureServices"]> = buildAppServiceEnsurer({
    registry,
    serviceStore,
    appRegistry,
    ...(resolveAgentAdapter ? { resolveAgentAdapter } : {}),
    ...(opts.daemonMcpUrl !== undefined ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
    ...(opts.serviceAdapter !== undefined ? { serviceAdapter: opts.serviceAdapter } : {}),
    ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
    ...(opts.spawnServiceOwner ? { spawnServiceOwner: opts.spawnServiceOwner } : {}),
    ...(opts.killServiceOwner ? { killServiceOwner: opts.killServiceOwner } : {}),
    ...(opts.serviceExposer ? { exposer: opts.serviceExposer } : {}),
  }); const importedTools = opts.listImportedTools ? importedToolLookup(opts.listImportedTools, opts.importStore) : undefined

  const licensing = createInstallLicensing({ remoteCatalog, hasApp: id => existsSync(appRegistry.getApp(id)?.dir ?? ""), ...(opts.entitlements ?? {}) })
  const loadRemoteCatalogEntries = createRemoteCatalogEntryLoader({ remoteCatalog, loadCatalogConfig, fallbackCatalogEntries, publisherSources: licensing.publisherSources })

  const installLocal: LocalInstaller = (dir, o) => performInstall(dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, o)
  const wsOpts = opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}
  // Once per registry: heal partial records, then re-sync local installs whose APP.md changed (not blocking the first request).
  if (!repairStarted.has(appRegistry)) {
    repairStarted.add(appRegistry)
    const heal = appRegistry.listIssues().some(i => i.kind === "incomplete" || i.kind === "dir-missing")
    void (async () => {
      if (heal) { await repairIncompleteApps(appRegistry, listRegisteredToolIds, resolveAgentAdapter).catch(() => []); await repairWorktreeMissingApps(appRegistry, listRegisteredToolIds, resolveAgentAdapter, wsOpts).catch(() => []) }
      await resyncStaleLocalApps(appRegistry, installLocal, bindImportsAfterInstall, { ...wsOpts, ensureServices, onAppsChanged: opts.onAppsChanged })
    })().catch(() => {})
  }

  const { installStaged, stageFromUrl, installDir } = registerAppInstallTool(server, {
    appRegistry,
    appsDir,
    listRegisteredToolIds,
    resolveAgentAdapter,
    ensureServices,
    importedTools,
    bindImportsAfterInstall,
    workspacesConfigPath: opts.workspacesConfigPath,
    onAppsChanged: opts.onAppsChanged,
    performInstall, installPayload, licensing,
    catalogEntries: async url => (await loadRemoteCatalogEntries(false, (await loadAppCatalogFile(opts.catalogPath)).sources)).remoteEntries.filter(r => r.catalogUrl === url).map(r => r.entry),
  })
  const removeDeps: RemoveAppDeps = {
    appRegistry,
    serviceStore,
    killOwner: createServiceOwnerKiller(registry, opts.killServiceOwner),
    serviceExposer: opts.serviceExposer,
    workspacesConfigPath: opts.workspacesConfigPath,
    importStore: opts.importStore,
    onAppsChanged: opts.onAppsChanged,
  }
  registerInstallPlanTools(server, {
    appRegistry,
    appsDir,
    loadRemoteCatalogEntries,
    loadLocalCatalog: () => loadAppCatalogFile(opts.catalogPath),
    preflightChecks: [licensing.preflight],
    installDir,
    stageFromUrl,
    installStaged,
    bindImportsAfterInstall,
    removeApp: appId => removeInstalledApp(removeDeps, appId),
    resolveDataDir: async (appId, dir) => {
      const r = await resolveInstallDataDir({ appId, dir })
      return r.ok ? r.dataDir : undefined
    },
    onAppsChanged: opts.onAppsChanged,
  })
  registerAppProvisionTool(server, { licensing, check: licensing.provisionCheck, appRegistry, appsDir, listRegisteredToolIds, resolveAgentAdapter, ensureServices, importedTools, bindImportsAfterInstall, workspacesConfigPath: opts.workspacesConfigPath, onAppsChanged: opts.onAppsChanged, performInstall, resolveInstallDataDir, installStaged, catalogEntries: async () => (await loadRemoteCatalogEntries(false, (await loadAppCatalogFile(opts.catalogPath)).sources)).remoteEntries })

  registerAppUpdateTools(server, { appRegistry, appsDir, licensing, loadRemoteCatalogEntries, installStaged, bindImportsAfterInstall, resyncLocal: app => resyncLocalApp(app, installLocal, bindImportsAfterInstall, { ...wsOpts, ensureServices }), catalogPath: opts.catalogPath, onAppsChanged: opts.onAppsChanged })

  const compactAppListItem = (
    app: InstalledApp & {
      dataDir: string
      dirMissing: boolean
      operatorReadGrants?: string[]
      registryProblems?: string[]
      configPending?: boolean; setup?: unknown
      unmetRequires?: UnmetRequirement[]
      runCount: number
      runs: {
        appRunId: string
        status: string
        startedAt: string
        endedAt?: string
        adapter?: string
        harness?: string
        model?: string
        sessions: number
      }[]
    },
  ) => ({
    appId: app.appId,
    name: app.name,
    version: app.version,
    description: app.description,
    dir: app.dir,
    dataDir: app.dataDir,
    ...(app.source !== undefined ? { source: app.source } : {}),
    ...(app.dirMissing ? { dirMissing: true } : {}),
    ...(app.operatorReadGrants ? { operatorReadGrants: app.operatorReadGrants } : {}),
    ...(app.registryProblems ? { registryProblems: app.registryProblems } : {}),
    ...(app.dataConfig !== undefined ? { configFile: app.dataConfig.file } : {}),
    ...(app.configPending ? { configPending: true } : {}), ...(app.setup ? { setup: app.setup } : {}),
    ...(app.unmetRequires ? { unmetRequires: app.unmetRequires } : {}),
    agents: app.agents.map(a => a.id),
    workflows: app.workflows.map(w => w.id),
    requires: app.requires,
    runCount: app.runCount,
    runs: app.runs,
  })

  const appListSchema = z.object({})
  type AppListInput = z.infer<typeof appListSchema>

  registerBuiltinTool<AppListInput, (InstalledApp & { dataDir: string; dirMissing: boolean; operatorReadGrants?: string[]; registryProblems?: string[]; configPending?: boolean; configFile?: string })[]>(server, {
    id: "app_list",
    description: "List installed apps, each with a summary of its app_run history. " +
      "COMPACT BY DEFAULT: each entry keeps appId/name/version/description/" +
      "dir/dataDir plus slim agent/workflow id lists and the per-run " +
      "summary (appRunId/status/timing/adapter/harness/model/session " +
      `count) of its latest ${APP_LIST_RUNS_KEPT} runs, with \`runCount\` for the total; pass ` +
      "`full: true` (or `compact: false`) for the complete " +
      "installed record including ui/artifact/skill/dev details and the " +
      "full agent/workflow refs. `dirMissing: true` flags an install whose " +
      "`dir` no longer exists on disk (moved worktree, deleted checkout) — " +
      "its ui panel (if any) serves an error page until reinstalled. " +
      "`operatorReadGrants` lists the extra READ-ONLY paths the operator granted " +
      "this app in `apps.readGrants` of the daemon config (absent when none). " +
      "`unmetRequires` lists the `requires.apps` entries that do not hold right now " +
      "(absent when every dependency holds). `configPending: true` (with `configFile`) " +
      "flags an app whose declared `data.config` is still missing or untouched from its " +
      "shipped example (config not filled); it never blocks the app.",
    inputSchema: appListSchema,
    handler: async () => {
      const runs = appRegistry.listRuns()
      const issues = appRegistry.listIssues()
      const repairs = new Map(appRegistry.listRepairs().map(r => [r.appId, r]))
      return withAppSetupState(appRegistry.listApps().map(listed => withoutPageTools(listed)).map(app => ({
        ...app,
        dataDir: appDataDir(app),
        dirMissing: !existsSync(app.dir),
        ...(opts.appReadGrants !== undefined && opts.appReadGrants(app.appId).length > 0
          ? { operatorReadGrants: [...opts.appReadGrants(app.appId)] }
          : {}),
        ...(issues.some(i => i.appId === app.appId)
          ? { registryProblems: issues.filter(i => i.appId === app.appId).flatMap(i => [...i.problems]) }
          : {}),
        // "Example followed, real config ignored": the app declares a config
        // and its data-dir copy is still missing or untouched from the
        // shipped example. Never blocks the app; it is a nudge for the
        // operator to fill it in.
        ...(isAppConfigPending(app, appDataDir(app)) ? { configPending: true } : {}),
        // A completed self-heal, not a problem: reported apart.
        ...(repairs.has(app.appId) ? { registryRepair: repairs.get(app.appId) } : {}),
        ...unmetRequiresField(appRegistry, app),
        // The registry keeps every run forever (no pruning), so the history
        // grows each record without bound and pushed app_list past the MCP
        // result cap. Ship the latest APP_LIST_RUNS_KEPT plus the count;
        // app_status reads any one run in full.
        runCount: runs.filter(r => r.appId === app.appId).length,
        runs: runs
          .filter(r => r.appId === app.appId)
          .slice(-APP_LIST_RUNS_KEPT)
          .map(r => ({
            appRunId: r.appRunId,
            status: r.status,
            startedAt: r.startedAt,
            ...(r.endedAt ? { endedAt: r.endedAt } : {}),
            ...(r.adapter !== undefined ? { adapter: r.adapter } : {}),
            ...(r.harness !== undefined ? { harness: r.harness } : {}),
            ...(r.model !== undefined ? { model: r.model } : {}),
            sessions: r.sessions.length,
          })),
      })))
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactAppListItem,
        keyOf: a => a.appId,
        defaultBody: rows => rows,
      }),
    ],
  })

  server.tool(
    "app_run",
    "Run an installed app's agents as live sessions — one `agent_start`-equivalent " +
      "spawn per selected agent, grouped under a fresh appRunId. Poll with " +
      "`app_status`, kill with `app_stop`. " +
      'Details: tool_help {name:"app_run", topic:"orchestration"} (also "adapter support", "runner selection")',
    {
      appId: z.string(),
      agents: z
        .array(z.string())
        .optional()
        .describe("Agent ids to run concurrently. Omit to run every agent the app bundles. Ignored when `sequence` is set."),
      sequence: z
        .array(z.string())
        .optional()
        .describe("Agent ids to run ONE-AT-A-TIME in this order — each waits for the previous to finish before the next spawns."),
      wait: z
        .boolean()
        .optional()
        .describe(
          "Whether a sequential run waits for every agent to finish before returning. " +
            "Defaults to true. With sequence + false, returns after the first spawn and " +
            "continues in the background; poll with app_status.",
        ),
      prompt: z.string().optional().describe("Prompt to send to each spawned agent session."),
      cwd: z
        .string()
        .optional()
        .describe(
          "Working directory for spawned sessions. Defaults to the app's installed `dir`, and the " +
            "sessions then belong to the app's own workspace (`app-<slug>`).",
        ),
      scopeId: z
        .string()
        .optional()
        .describe("When passed, refuse to run if the app is not applied to this scope."),
      harness: z
        .string()
        .optional()
        .describe(
          "Harness slug. Omitted: each agent resolves its own (AGENT.md " +
            "`metadata.harness`, or the deprecated `metadata.adapter`, then the model " +
            "prefix; with `model: auto` and none of these, the first harness installed and " +
            "signed in here, reported per session). Given: used for every agent and recorded on the run + each session.",
        ),
      adapter: z
        .string()
        .optional()
        .describe(
          "Deprecated alias of `harness` (`harness` wins when both are set); removed in " +
            "the next major of @agentproto/runtime. Using it adds a warning.",
        ),
      model: z
        .string()
        .optional()
        .describe(
          "Model id passed through to each spawned session. This wins over the " +
            "AGENT.md frontmatter's own `model`; when both are omitted, the adapter " +
            "keeps its default model.",
        ),
      access: z
        .object({ profileRef: z.string().optional() })
        .optional()
        .describe(
          "Named auth-profile pin threaded to every spawn's `agent_start`-equivalent " +
            "(see `agent_start.access`) — e.g. `{ profileRef: \"claude-team\" }` " +
            "when the adapter's default credential profile is disabled on this host.",
        ),
      bundles: z
        .array(z.string())
        .optional()
        .describe(
          "Capability bundle ids (`bundle_list`) to attach to every spawn, exactly like " +
            "`agent_start.bundles`: each expands to imported MCP servers (mounted as native " +
            "MCP servers) and skills. Use it when an app's agents need an MCP server the app " +
            "does not mount itself, e.g. a mail or browser server.",
        ),
    },
    async input => {
      if (!resolveAgentAdapter) return notEnabled("app_run")
      const installed = appRegistry.getApp(input.appId)
      if (!installed) {
        return errorResult(`app_run: no installed app "${input.appId}" - call app_install first.`)
      }
      // AIP-53 availability guard: a run is a start (sessions spawn, gates
      // append to the state ledger), so the app's data root and state root
      // must be the ones the host knows - nothing is created on an
      // unavailable or unknown root.
      try {
        assertHostRecentEnough(appRegistry, installed); await assertAppStartable(appRegistry, installed)
      } catch (err) {
        return errorResult(`app_run: ${err instanceof Error ? err.message : String(err)}`)
      }

      if (input.scopeId) {
        const applied = appRegistry.listApplied(input.scopeId)
        if (!applied.some(m => m.appId === input.appId)) {
          return errorResult(
            `app_run: app "${input.appId}" is not applied to scope "${input.scopeId}". Call app_apply first.`,
          )
        }
      }

      let refs: { agents: InstalledAppRef[]; workflows: InstalledAppRef[] }
      try {
        refs = await readAppRefs(installed.dir)
      } catch (err) {
        return errorResult(
          `app_run: could not re-read "${installed.dir}": ${err instanceof Error ? err.message : String(err)}`,
        )
      }
      const app = appRegistry.upsertApp({ ...installed, agents: refs.agents, workflows: refs.workflows })

      // The app's own workspace (`app-<slug>`), backfilled here for apps
      // installed before app-owned workspaces existed. An explicit caller
      // `cwd` keeps the spawn path's own cwd → workspace matching instead.
      const appWorkspaceSlug =
        input.cwd === undefined
          ? await ensureAppWorkspace({
              appId: app.appId,
              dir: app.dir,
              ...(opts.workspacesConfigPath !== undefined ? { configPath: opts.workspacesConfigPath } : {}),
            })
          : undefined

      if (app.agents.length === 0) {
        return errorResult(`app_run: app "${app.appId}" declares no agents; open its UI panel instead.`)
      }

      // Resolve the runner (A). `harness` is canonical: it wins the harness
      // slot and (when `adapter` absent) the adapter slot too. A bare `adapter`
      // fills both. NEITHER given → there is no run-wide runner at all: each
      // agent resolves its own inside `spawnOne` (F26, the same order
      // `resolveAgentRefsForWorkflow` applies to workflow agent refs), so the
      // A2A task route — which calls `app_run` with only `{appId, agents,
      // prompt}` — no longer forces every agent onto a blanket default; an
      // agent whose metadata and model route resolve to nothing lands in the
      // run's `errors` instead. A caller-given adapter/harness still wins for
      // EVERY agent.
      // `harness` is canonical, `adapter` its deprecated alias (warns).
      const callerAdapter = input.harness ?? input.adapter
      const callerHarness = callerAdapter
      const appRunWarnings = input.adapter !== undefined ? [`app_run: ${ADAPTER_FIELD_DEPRECATION}`] : []
      const model = input.model

      // Run-level `adapter`/`harness` (recorded on the run, echoed by the
      // result): a caller-given pair keeps today's semantics; resolved per
      // agent, the run reports the FIRST agent's resolved runner — `spawnOne`
      // fills this in before the run record is created, at most once.
      let runAdapter = callerAdapter
      let runHarness = callerHarness
      const reportedRunner = () => ({
        ...(runAdapter !== undefined ? { adapter: runAdapter } : {}),
        ...(runHarness !== undefined ? { harness: runHarness } : {}),
      })

      // B — the AGENT.md reaches EVERY harness (AIP-42 is runner-agnostic):
      // `projectAgentToSpawn` turns it into spawn fields for the RESOLVED
      // adapter (adapters may differ per agent in one run). Only an adapter
      // whose manifest names an AGENT.md-path option (`agentManifestOption`,
      // mastra-agent) is pointed at the path; any other gets the rendered
      // instructions, skills and gateway tool scope, plus a harness warning
      // for whatever it can't honour. The resolver facts are cached by slug:
      // N agents on one adapter resolve its manifest once.
      const capsBySlug = new Map<string, Promise<AgentProjectionCaps>>()
      const capsFor = (slug: string): Promise<AgentProjectionCaps> => {
        let caps = capsBySlug.get(slug)
        if (caps === undefined) {
          caps = projectionCapsFor(resolveAgentAdapter, slug)
          capsBySlug.set(slug, caps)
        }
        return caps
      }

      const ordered = input.sequence ?? input.agents ?? app.agents.map(a => a.id)
      const unknown = ordered.filter(id => !app.agents.some(a => a.id === id))
      if (unknown.length > 0) {
        return errorResult(
          `app_run: unknown agent id(s) for app "${app.appId}": ${unknown.join(", ")}`,
        )
      }

      const sessions: AppRunSession[] = []
      const errors: { agentId: string; error: string }[] = []
      const spawnOne = async (agentId: string): Promise<AppRunSession | null> => {
        const agentPath = app.agents.find(a => a.id === agentId)!.path

        // AGENT.md is read once per agent: adapter selection needs its
        // `metadata`, the spawn its model/body/tools/skills. An unreadable
        // file fails this one agent only.
        let loaded: LoadedAgentManifest
        try {
          loaded = await loadAgentPromptDefaults(agentPath, resolveModelRole)
        } catch (err) {
          errors.push({ agentId, error: agentManifestReadError(app, agentId, agentPath, err) })
          return null
        }

        // Nothing imposed (no harness, model or account, by the call or by the
        // AGENT.md): run on an agent this machine has and is signed in to.
        if (appRunChoosesHarness(input, loaded)) {
          const ran = await runOnPresentAgent(agentId, resolveAgentAdapter, opts.presentAgentDeps, pick =>
            spawnOn(agentId, loaded, pick.harness, pick.harness, pick))
          if (!ran.ok) {
            errors.push({ agentId, error: ran.error })
            return null
          }
          runAdapter ??= ran.harness
          runHarness ??= ran.harness
          return { agentId, sessionId: ran.sessionId, harness: ran.harness, harnessReason: ran.reason }
        }

        const adapterSlug = callerAdapter ?? resolveAgentSpawnAdapter(loaded.model, loaded.metadata, model)
        if (adapterSlug === undefined) {
          // No metadata adapter/harness and no model route — fail THIS
          // agent like any other spawn failure, never a silent
          // mastra-agent fallback the author never asked for.
          errors.push({ agentId, error: noAdapterError(agentId) })
          return null
        }
        const harnessSlug = callerHarness ?? adapterSlug
        if (runAdapter === undefined) {
          runAdapter = adapterSlug
          runHarness = harnessSlug
        }

        const result = await spawnOn(agentId, loaded, adapterSlug, harnessSlug)
        if (result.ok) return { agentId, sessionId: result.sessionId }
        errors.push({ agentId, error: result.message })
        return null
      }

      /** Spawn one agent's session on one harness; `pick` when the runtime chose it. */
      const spawnOn = async (
        agentId: string,
        loaded: LoadedAgentManifest,
        adapterSlug: string,
        harnessSlug: string,
        pick?: PresentAgent,
      ): Promise<PresentAgentStart> => {
        const projected = projectAgentToSpawn(await withToolsDeclared(loaded), await capsFor(adapterSlug), model, { importFiltersApplied: true })
        const optIn = exposedToolOptInFor(loaded.handle.tools ?? [])
        const spawnModel = projected.model ?? pick?.model
        // Only the PREFIX rides the prompt (no-channel adapter); a channel
        // adapter's text goes through `appendSystemPrompt` instead.
        const spawnPrompt = prefixPrompt(projected.instructions, input.prompt)
        const importFilters = Object.fromEntries(
          Object.entries(projected.servers ?? {}).filter(([server]) => server !== "agentproto"),
        )
        const result = await spawnAgentSession(
          {
            registry,
            resolveAgentAdapter,
            ...(opts.daemonMcpUrl !== undefined ? { daemonMcpUrl: opts.daemonMcpUrl } : {}),
          },
          {
            adapter: adapterSlug,
            ...(harnessSlug !== adapterSlug ? { harness: harnessSlug } : {}),
            ...(spawnModel !== undefined ? { model: spawnModel } : {}),
            cwd: input.cwd ?? app.dir,
            ...(appWorkspaceSlug !== undefined ? { workspaceSlug: appWorkspaceSlug } : {}),
            appBoundary: buildAppBoundary({
              app,
              // An operator-chosen cwd outside the app is readable, never writable.
              ...(input.cwd !== undefined ? { extraReadOnly: [input.cwd] } : {}),
              ...(opts.appReadGrants !== undefined ? { readGrants: opts.appReadGrants(app.appId) } : {}),
              ...(opts.daemonWorkspace !== undefined ? { daemonWorkspace: opts.daemonWorkspace } : {}),
            }),
            ...(spawnPrompt ? { prompt: spawnPrompt } : {}),
            ...(projected.tools ? { allowTools: projected.tools } : {}), ...(optIn.length > 0 ? { exposedToolOptIn: optIn } : {}),
            ...(projected.options ? { options: projected.options } : {}),
            ...(projected.skills ? { skills: projected.skills } : {}),
            ...(projected.nativeTools ? { nativeTools: projected.nativeTools } : {}),
            ...(Object.keys(importFilters).length > 0 ? { importToolFilters: importFilters } : {}),
            ...(projected.systemPrompt !== undefined
              ? { appendSystemPrompt: projected.systemPrompt }
              : {}),
            ...(projected.warnings.length > 0 ? { harnessWarnings: projected.warnings } : {}),
            ...(input.access ? { access: input.access } : pick?.access ? { access: pick.access } : {}),
            ...(pick?.auth ? { auth: pick.auth } : {}), ...(pick?.turnRetry !== undefined ? { turnRetry: pick.turnRetry } : {}),
            ...(input.bundles !== undefined ? { bundles: input.bundles } : {}),
            appId: app.appId,
            // The app's RESOLVED data dir (AIP-53 data plan): forwarded to the
            // child as AGENTPROTO_APP_DATA_DIR - the same path the app_data_*
            // plane resolves against, so an agent session never falls back to
            // a hard-coded `<dir>/data`.
            appDataDir: appDataDir(app),
            label: `app:${app.appId}:${agentId}`,
          },
        )
        if (result.ok) {
          const output = result.output ?? []
          const meaningful = output.filter(l => !isBlankText(l))
          // D — a session that ends with nothing but blank/empty text blocks is
          // still a completed session (not an error); surface the fact so a
          // downstream consumer (or a human reading the daemon log) never
          // mistakes a blank block for missing output.
          if (meaningful.length === 0) {
            console.log(
              `app_run: session "${result.descriptor.id}" (agent "${agentId}") completed with empty output`,
            )
          }
          return { ok: true, sessionId: result.descriptor.id }
        }
        return { ok: false, code: result.code, message: result.message }
      }

      const waitForTerminal = (sessionId: string, signal?: AbortSignal): Promise<void> =>
        opts.waitForSessionTerminal ? opts.waitForSessionTerminal(sessionId) : waitForSessionTerminal(registry, sessionId, signal)

      if (input.sequence !== undefined) {
        // Capture BEFORE entering any closure: `input.sequence`'s definedness
        // is narrowed by this check, but a closure referencing it re-widens
        // (TS18048) — a local binding keeps the narrowed `string[]` type.
        const sequence = input.sequence
        if (input.wait === false) {
          // Match agent_start's non-waiting shape: wait for a real first
          // session descriptor, create the durable run, then release the MCP
          // call before waiting for that session to finish. Later sessions
          // are appended (and persisted) as the background sequence advances.
          const firstAgentId = sequence[0]
          const firstSpawned = firstAgentId === undefined ? null : await spawnOne(firstAgentId)
          if (firstSpawned) sessions.push(firstSpawned)

          const run = appRegistry.createRun({
            appId: app.appId,
            sessions,
            sequence,
            ...reportedRunner(),
            ...(model !== undefined ? { model } : {}),
          })

          const continueSequence = async (): Promise<void> => {
            if (firstSpawned) await waitForTerminal(firstSpawned.sessionId)
            for (const agentId of sequence.slice(1)) {
              // app_stop owns a stopped run; it must also prevent the
              // background worker from spawning the next agent.
              if (run.status !== "running") return
              const spawned = await spawnOne(agentId)
              if (!spawned) continue
              appRegistry.addRunSession(run.appRunId, spawned)
              await waitForTerminal(spawned.sessionId)
            }
            if (run.status === "running") {
              appRegistry.endRun(run.appRunId, {
                status: errors.length > 0 ? "failed" : "succeeded",
                ...(errors.length > 0 ? { error: errors.map(e => `${e.agentId}: ${e.error}`).join("; ") } : {}),
              })
            }
          }
          void trackSequence(run.appRunId, continueSequence()).catch(err => {
            console.error(
              `app_run: background sequence "${run.appRunId}" failed: ${err instanceof Error ? err.message : String(err)}`,
            )
            if (run.status === "running") {
              appRegistry.endRun(run.appRunId, { status: "failed", error: err instanceof Error ? err.message : String(err) })
            }
          })

          return textResult({
            appRunId: run.appRunId,
            status: run.status,
            sessions,
            ...(errors.length > 0 ? { errors } : {}),
            ...(appRunWarnings.length > 0 ? { warnings: appRunWarnings } : {}),
          })
        }

        // B — sequential orchestration: one-at-a-time under ONE appRunId. Only a call running in the
        // detach wrapper has a job signal (tool_job_cancel, never a request abort): it spawns no further agent, leaves the
        // running session alone, and records the run as cancelled.
        const { aborted } = await runSequentially({ sequence, spawnOne, waitForTerminal, sessions, signal: currentDetachContext()?.jobSignal })
        const run = appRegistry.createRun({
          appId: app.appId,
          sessions,
          ...reportedRunner(),
          ...(model !== undefined ? { model } : {}),
        })
        appRegistry.endRun(run.appRunId, sequenceEnd(errors, aborted, sessions.length, sequence.length))
        return textResult({
          appRunId: run.appRunId,
          status: run.status,
          ...(run.endedAt ? { endedAt: run.endedAt } : {}),
          sessions,
          ...(errors.length > 0 ? { errors } : {}),
          ...(appRunWarnings.length > 0 ? { warnings: appRunWarnings } : {}),
        })
      }

      for (const agentId of ordered) {
        const spawned = await spawnOne(agentId)
        if (spawned) sessions.push(spawned)
      }

      const run = appRegistry.createRun({
        appId: app.appId,
        sessions,
        ...reportedRunner(),
        ...(model !== undefined ? { model } : {}),
      })
      if (sessions.length === 0 && errors.length > 0) {
        appRegistry.endRun(run.appRunId, {
          status: "failed",
          error: errors.map(e => `${e.agentId}: ${e.error}`).join("; "),
        })
      }
      return textResult({
        appRunId: run.appRunId,
        status: run.status,
        ...(run.endedAt ? { endedAt: run.endedAt } : {}),
        ...reportedRunner(),
        ...(model !== undefined ? { model } : {}),
        sessions,
        ...(errors.length > 0 ? { errors } : {}),
        ...(appRunWarnings.length > 0 ? { warnings: appRunWarnings } : {}),
      })
    },
  )

  server.tool(
    "app_status",
    "Status of an app_run: its sessions' live descriptors, plus any workflow runs " +
      "belonging to the app (any run of one of its bundled WORKFLOW.md files, " +
      "however it was started). COMPACT BY DEFAULT (AIP-58 §9): sessions carry a " +
      "slim {agentId, sessionId, status, activity} (plus harness, harnessReason when the runtime chose it) instead of the full session descriptor, " +
      "and each workflowRuns entry omits step outputs / gate-report bodies — pass " +
      "`full: true` for everything. To know whether the work is over read `activity.state` " +
      "(busy | waiting | succeeded | error), not `status`: a session stays open after its turn, so `status` " +
      "can stay `running`. `dirMissing: true` is present when the app's " +
      "installed `dir` no longer exists on disk.",
    { appRunId: z.string(), full: z.boolean().optional().describe("Include full session descriptors and workflow-run step outputs. Defaults to false (compact).") },
    async input => {
      const run = appRegistry.getRun(input.appRunId)
      if (!run) return errorResult(`app_status: no app run "${input.appRunId}".`)
      const app = appRegistry.getApp(run.appId)
      const descriptors = run.sessions.map(s => ({ ...s, descriptor: registry.get(s.sessionId) }))
      const allWorkflowRuns =
        workflowRunner && app
          ? workflowRunner.list().filter(r => app.workflows.some(w => w.id === r.workflowId))
          : []
      // AIP-58 §2 (F8/F14): the stored status is only flipped by `app_stop` or the
      // sweep (`sweepAppRuns`). Reconcile here too, never persisted, so a poll
      // between two sweep ticks still reads truthfully.
      const ownWorkflowRuns = allWorkflowRuns.filter(r => r.appRunId === run.appRunId)
      const activity = readRunActivity(run, registry, ownWorkflowRuns)
      const sessions = descriptors.map(({ descriptor, ...s }, i) =>
        ({ ...s, ...(input.full === true ? { descriptor } : { status: descriptor?.status }), activity: activity.sessions[i] }),
      )
      const reconciled =
        run.status !== "running"
          ? { status: run.status }
          : reconcileAppRunStatus({
              sessions: descriptors.map(s => ({ status: s.descriptor?.status })),
              workflowRunStatuses: ownWorkflowRuns.map(r => r.status),
            })
      const reconciledStatus = reconciled.status
      const workflowRuns =
        input.full === true && workflowRunner
          ? allWorkflowRuns.map(r => workflowRunner.status(r.runId) ?? r)
          : allWorkflowRuns.map(compactWorkflowRunStatus)
      // WP-S: parked human approvals across the app's workflow runs — what a
      // UI renders as the permissions inbox for this app.
      const awaitingApprovals = allWorkflowRuns
        .filter(r => r.awaitingApproval !== undefined)
        .map(r => {
          const aa = r.awaitingApproval!
          return {
            runId: r.runId,
            approvalId: aa.approvalId,
            stepId: aa.stepId,
            prompt: aa.prompt,
            since: aa.since,
            ...(r.appRunId !== undefined ? { appRunId: r.appRunId } : {}),
          }
        })
      // Read-only state-ledger projection (app-state.ts): when the app has
      // a ledger on disk, `app_status` carries the folded stage snapshot so
      // a UI can render the stage board without a separate app_state_get.
      let state: { snapshot: Awaited<ReturnType<typeof appStateSnapshot>> } | undefined
      if (app && (await appStateLedgerExists(app))) {
        state = { snapshot: await appStateSnapshot(app) }
      }
      // AIP-53 Exposure rule 6: per exposed service, its public origin, auth,
      // stability and tunnel state.
      const exposures: AppServiceExposure[] = []
      // AIP-53 Activation: where each on-demand service stands (`absent` =
      // this daemon holds no host for it, e.g. it could not bind its port).
      const activations: Array<{ name: string; mode: "on-demand"; state: string }> = []
      let declared: readonly AppService[] = []
      if (app) {
        try {
          declared = parseAppServices((await readAppRefs(app.dir)).services).services
        } catch {
          declared = []
        }
        for (const service of declared) {
          if (!isOnDemandService(service)) continue
          activations.push({
            name: service.name,
            mode: "on-demand",
            state: onDemandServiceState(app.appId, service.name) ?? "absent",
          })
        }
      }
      if (app && opts.serviceExposer) {
        for (const service of declared) {
          if (!isExposedService(service)) continue
          exposures.push(
            opts.serviceExposer.status(app.appId, service) ?? {
              name: service.name,
              auth: service.expose.auth ?? "guard",
              stable: false,
              state: "stopped",
            },
          )
        }
      }
      let exposedTools: { tools: string[]; skipped: Array<{ name: string; reason: string }> } | undefined
      if (app && (app.exposes?.tools?.length ?? 0) > 0) {
        const plan = await planExposedTools(appRegistry)
        exposedTools = {
          tools: plan.tools.filter(t => t.appId === app.appId).map(t => t.name),
          skipped: plan.skipped.filter(x => x.appId === app.appId).map(({ name, reason }) => ({ name, reason })),
        }
      }
      return textResult({
        appRunId: run.appRunId,
        appId: run.appId,
        ...(app?.source !== undefined ? { source: app.source } : {}),
        status: reconciledStatus,
        activity: activity.run,
        startedAt: run.startedAt,
        ...(reconciledStatus !== "running" && run.endedAt
          ? { endedAt: run.endedAt }
          : reconciledStatus !== "running"
            ? { endedAt: new Date().toISOString() }
            : {}),
        ...("errorCode" in reconciled && reconciled.errorCode !== undefined ? { errorCode: reconciled.errorCode } : run.errorCode !== undefined ? { errorCode: run.errorCode } : {}),
        ...(run.error !== undefined ? { error: run.error } : {}),
        ...(run.adapter !== undefined ? { adapter: run.adapter } : {}),
        ...(run.harness !== undefined ? { harness: run.harness } : {}),
        ...(run.model !== undefined ? { model: run.model } : {}),
        sessions,
        workflowRuns,
        ...(awaitingApprovals.length > 0 ? { awaitingApprovals } : {}),
        ...(state !== undefined ? { state } : {}),
        ...(exposedTools !== undefined ? { exposedTools } : {}),
        ...(exposures.length > 0 || activations.length > 0
          ? {
              services: {
                ...(exposures.length > 0 ? { exposures } : {}),
                ...(activations.length > 0 ? { activations } : {}),
              },
            }
          : {}),
        ...(app && !existsSync(app.dir) ? { dirMissing: true } : {}),
      })
    },
  )

  server.tool(
    "app_stop",
    "Kill every session in an app_run (existing kill path) and mark the run cancelled.",
    { appRunId: z.string() },
    async input => {
      const run = appRegistry.getRun(input.appRunId)
      if (!run) return errorResult(`app_stop: no app run "${input.appRunId}".`)
      const killed: string[] = []
      const notFound: string[] = []
      for (const s of run.sessions) {
        if (registry.kill(s.sessionId)) killed.push(s.sessionId)
        else notFound.push(s.sessionId)
      }
      const ended = appRegistry.endRun(input.appRunId, { status: "cancelled" })
      return textResult({
        appRunId: input.appRunId,
        killed,
        ...(notFound.length > 0 ? { notFound } : {}),
        status: ended?.status ?? run.status,
      })
    },
  )

  server.tool(
    "app_apply",
    "Apply an app to a scope, making its capabilities available in that scope. " +
      "If the app is not installed and `dir` is provided, installs it first. " +
      "Validates that all required `requires` dependencies (not `optional: true` ones) are already applied to the same scope. " +
      "Idempotent — re-applying the same app to the same scope updates the timestamp.",
    {
      appId: z.string(),
      scopeId: z.string().optional().describe("Scope to apply to. Defaults to 'root'."),
      dir: z.string().optional().describe("Absolute path to install from if not already installed."),
      dataDir: z.string().optional().describe("Data root to install with (see app_install). Only used when installing."),
    },
    async input => {
      const scopeId = input.scopeId ?? "root"
      let installed = appRegistry.getApp(input.appId)
      let linkRouteAdded: LinkRouteNote["linkRouteAdded"]

      if (!installed && input.dir) {
        const installResult = await performInstall(input.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
          ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
          ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
          ensureServices, ...(importedTools ? { importedTools } : {}),
        })
        if (!installResult.ok) return errorResult(`app_apply: ${installResult.error}`)
        installed = installResult.record
        linkRouteAdded = installResult.linkRouteAdded
        await bindImportsAfterInstall(installed)
        opts.onAppsChanged?.()
      } else if (!installed) {
        return errorResult(
          `app_apply: app "${input.appId}" is not installed. Either call app_install first or provide a 'dir' parameter.`,
        )
      }

      if (installed.requires && installed.requires.length > 0) {
        const applied = appRegistry.listApplied(scopeId)
        const appliedIds = new Set(applied.map(m => m.appId))
        const missing = installed.requires.filter(reqId => !appliedIds.has(reqId))
        if (missing.length > 0) {
          return errorResult(
            `app_apply: app "${input.appId}" requires the following apps to be applied to scope "${scopeId}" first: ${missing.join(", ")}`,
          )
        }
      }

      for (const dep of installed.requiresApps ?? []) {
        if (dep.version === undefined || dep.optional === true) continue
        const provider = appRegistry.getApp(dep.id)
        if (!provider) continue
        const problem = appVersionProblem(provider.version, dep.version)
        if (problem !== undefined) {
          return errorResult(
            `app_apply: app "${input.appId}" requires "${dep.id}" ${dep.version}, but "${dep.id}" ${problem}.`,
          )
        }
      }

      const mount = appRegistry.applyApp({ scopeId, appId: input.appId })
      return textResult({
        scopeId: mount.scopeId,
        appId: mount.appId,
        appliedAt: mount.appliedAt,
        ...(linkRouteAdded !== undefined ? { linkRouteAdded } : {}),
        agents: installed.agents,
        workflows: installed.workflows,
        unvalidatedAgentTools: installed.unvalidatedAgentTools,
        ...(installed.agents.length === 0
          ? { note: "app declares no agents — nothing to activate in this scope; open its UI panel directly." }
          : {}),
      })
    },
  )

  server.tool(
    "app_unapply",
    "Remove an app from a scope. Refuses if another applied app in the same scope requires this one (an `optional: true` dependency does not count).",
    {
      appId: z.string(),
      scopeId: z.string().optional().describe("Scope to unapply from. Defaults to 'root'."),
    },
    async input => {
      const scopeId = input.scopeId ?? "root"
      const applied = appRegistry.listApplied(scopeId)
      const dependents: string[] = []

      for (const mount of applied) {
        if (mount.appId === input.appId) continue
        const app = appRegistry.getApp(mount.appId)
        if (app?.requires?.includes(input.appId)) {
          dependents.push(mount.appId)
        }
      }

      if (dependents.length > 0) {
        return errorResult(
          `app_unapply: cannot unapply app "${input.appId}" from scope "${scopeId}" — ` +
            `the following apps in this scope require it: ${dependents.join(", ")}`,
        )
      }

      const removed = appRegistry.unapplyApp({ scopeId, appId: input.appId })
      if (!removed) {
        return errorResult(`app_unapply: app "${input.appId}" is not applied to scope "${scopeId}".`)
      }

      return textResult({ scopeId: removed.scopeId, appId: removed.appId, appliedAt: removed.appliedAt })
    },
  )

  const compactAppliedMount = (
    m: {
      scopeId: string
      appId: string
      appliedAt: string
      agents?: readonly InstalledAppRef[]
      workflows?: readonly InstalledAppRef[]
    },
  ) => ({
    scopeId: m.scopeId,
    appId: m.appId,
    appliedAt: m.appliedAt,
    ...(m.agents ? { agents: m.agents.map(a => a.id) } : {}),
    ...(m.workflows ? { workflows: m.workflows.map(w => w.id) } : {}),
  })

  const appListAppliedSchema = z.object({
    scopeId: z.string().optional().describe("Filter by scope. Omit to list all scopes."),
  })
  type AppListAppliedInput = z.infer<typeof appListAppliedSchema>

  type AppliedMountItem = {
    scopeId: string
    appId: string
    appliedAt: string
    agents?: readonly InstalledAppRef[]
    workflows?: readonly InstalledAppRef[]
    unvalidatedAgentTools?: readonly string[]
  }

  registerBuiltinTool<AppListAppliedInput, AppliedMountItem[]>(server, {
    id: "app_list_applied",
    description: "List applied mounts, optionally filtered by scope. Each mount is " +
      "joined with its installed app summary. COMPACT BY DEFAULT: each " +
      "entry keeps scopeId/appId/appliedAt plus slim agent/workflow id " +
      "lists; pass `full: true` (or `compact: false`) for the complete " +
      "join including `unvalidatedAgentTools` as full refs.",
    inputSchema: appListAppliedSchema,
    handler: async (input) => {
      const mounts = appRegistry.listApplied(input.scopeId)
      return mounts.map(mount => {
        const app = appRegistry.getApp(mount.appId)
        return {
          scopeId: mount.scopeId,
          appId: mount.appId,
          appliedAt: mount.appliedAt,
          ...(app
            ? {
                agents: app.agents,
                workflows: app.workflows,
                unvalidatedAgentTools: app.unvalidatedAgentTools,
              }
            : {}),
        }
      })
    },
    transformers: [
      catchErrors(),
      paginated({
        project: compactAppliedMount,
        keyOf: m => `${m.scopeId}/${m.appId}`,
        defaultBody: rows => rows,
      }),
    ],
  })

  registerAppLinkMintTool(server, {
    appRegistry, ...(opts.callerSessionId !== undefined ? { callerSessionId: opts.callerSessionId } : {}),
    ...(opts.share ? { share: opts.share } : {}),
  })

  server.tool(
    "app_tool_call",
    "Call one of an installed app's UI-exposed tools — the allowlist set at " +
      "`defineApp({ ui: { tools: [...] } })` time (`app_install`'s `record.ui.tools`). " +
      "A tool id prefixed `imported:<alias>/<toolName>` dispatches through an imported " +
      "MCP server (same proxy `mcp_imported_call` uses); every other id dispatches " +
      "through the daemon's own registered tools (same reach-in routine/cron `target.tool` " +
      "dispatch uses).",
    {
      appId: z.string(),
      tool: z.string().describe("A tool id from the app's `ui.tools` allowlist."),
      args: z.record(z.string(), z.unknown()).optional().describe("Tool arguments. Default: empty object."),
    },
    async (input, extra) =>
      (opts.callerDenyGrantsNow ? opts.callerDenyGrantsNow() : Promise.resolve<CallerRefusals>({ denyGrants: opts.callerDenyGrants })).then(refusals => performAppToolCall(appRegistry, input, { // the refusals as they are at this call, not when the server was built
        signal: extra.signal,
        approvalTimeoutMs: opts.approvalTimeoutMs,
        ...(dispatchTool ? { dispatchTool, ...(opts.dispatchToolHint ? { dispatchToolHint: opts.dispatchToolHint } : {}) } : {}),
        ...(callImportedTool ? { callImportedTool } : {}),
        ...(opts.callerSessionId ? { caller: { sessionId: opts.callerSessionId, ...(refusals?.denyGrants ? { denyGrants: refusals.denyGrants } : {}), ...(refusals?.inherited ? { inherited: refusals.inherited } : {}) } } : {}), ...(opts.denyTools ? { toolLists: { denyTools: opts.denyTools } } : {}),
        ...(opts.approvals ? { approvals: opts.approvals } : {}),
        ...(opts.toolApprovalPolicy ? { toolApprovalPolicy: opts.toolApprovalPolicy } : {}),
      })),
  )

  server.tool(
    "app_call",
    "Call a workflow an installed provider app exposes, on behalf of an installed consumer app (app→app). The caller must declare the " +
      "provider in `requires.apps`, the dependency entry's `workflows` allowlist must name the workflow, the provider must list it in " +
      "`exposes.workflows`, and its installed version must satisfy the dependency's `version` range when both are set. The workflow runs " +
      "through the same runner path as `workflow_run_file`; by default the call awaits its result under a bounded timeout, and with `wait: false`, or when the bound is reached first, it returns `{ runId, status: \"running\" }` (the run id `workflow_status` and `workflow_cancel` carry). The calling app is " +
      "PROVED by the call token the daemon gave the app's tool (header `x-agentproto-app-call`, valid for that call only) or by the " +
      "workflow the call comes from; a `callerAppId` that names another app, or a token that is not valid, is refused. Without either, " +
      "`callerAppId` is only a declaration: counted, and refused when the operator sets `tools.appCallDeclared` to `on`. The session " +
      "behind a token stays behind the run (its refusals and rules judge the provider's tools). The AIP-53 availability guard applies to " +
      "the provider (`data-unavailable`). Errors carry an errorCode (caller-not-installed / not-declared / workflow-not-allowed / " +
      "provider-not-installed / host-too-old / data-unavailable / workflow-not-exposed / version-mismatch / workflow-failed / token-invalid / " +
      "caller-mismatch / caller-missing / declaration-refused / session-refused). The response carries `errorCode` beside `error`.",
    {
      callerAppId: z.string().optional().describe("The installed consumer app making the call. Optional with a valid call token (header x-agentproto-app-call), which names the app itself; a different value is refused."),
      appId: z.string().describe("The provider app id — must be in the caller's requires.apps."),
      workflow: z
        .string()
        .describe("Workflow id — must be in the provider's exposes.workflows AND the caller's dependency allowlist."),
      input: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Workflow input, bound to `$input` in the compiled workflow."),
      timeoutMs: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Bounded wait for the workflow to finish, in milliseconds. Default 60000, capped at 300000. A bound reached first returns the run reference, not an error.",
        ),
      wait: z.boolean().optional().describe("Default true: hold the call until the run ends (or the bound). false: return `{ runId, status: \"running\" }` as soon as the run has started."),
    },
    async input => {
      const via = await appCallVia({ token: opts.appCallToken, declaredApp: input.callerAppId, targetApp: input.appId, sessions: opts.registry, args: input })
      if (!via.ok) return errorResult(via.error, via.errorCode)
      const result = await via.within(() => performAppCall(appRegistry, input, { ...(workflowRunner ? { workflowRunner } : {}), caller: via.caller }))
      if (!result.ok) return errorResult(result.error, result.errorCode)
      return textResult({ ok: true, ...("status" in result ? { status: result.status } : { output: result.output }), runId: result.runId, durationMs: result.durationMs })
    },
  )

  registerModuleTools({
    server, appRegistry, sessions: opts.registry, workflowRunner,
    ...(opts.appCallToken ? { appCallToken: opts.appCallToken } : {}), ...(opts.callerSessionId ? { callerSessionId: opts.callerSessionId } : {}),
    callerRefusals: () => (opts.callerDenyGrantsNow ? opts.callerDenyGrantsNow() : Promise.resolve<CallerRefusals>({ denyGrants: opts.callerDenyGrants })),
    ...(opts.denyTools ? { denyTools: opts.denyTools } : {}),
    guard: async module => appRunProblem(appRegistry, module),
    runExposed: (module, entry, args, signal) => performExposedToolCall(appRegistry, { appId: module.appId, id: entry.id, args }, {
      signal, approvalTimeoutMs: opts.approvalTimeoutMs, ...(callImportedTool ? { callImportedTool } : {}), ...(opts.approvals ? { approvals: opts.approvals } : {}),
      ...(opts.toolApprovalPolicy ? { toolApprovalPolicy: opts.toolApprovalPolicy } : {}),
      ...(opts.callerSessionId ? { caller: { sessionId: opts.callerSessionId } } : {}),
    }),
  })

  server.tool(
    "app_uninstall",
    "Remove an installed app's record. Refuses if the app is applied to any scope " +
      "(unapply first via app_unapply) or has a running app_run (stop it first via app_stop).",
    { appId: z.string() },
    async input => {
      const removed = await removeInstalledApp(removeDeps, input.appId)
      if (!removed.ok) return errorResult(removed.error)
      return textResult({ appId: removed.appId, ...(removed.services.length > 0 ? { services: removed.services } : {}) })
    },
  )

  server.tool(
    "app_catalog",
    "List browsable apps from the catalog file (default `~/.agentproto/app-catalog.json`, " +
      "tolerates a missing file), merged with installed-app status — every entry reports " +
      "`installed`, `hasUi`, `hasArtifact`, and `hasSkill`; installed catalog entries with a known version also carry `installedVersion` (and `updateAvailable` when a newer catalog version exists). Remote catalogs (`app-catalog/v1`) " +
      "are appended after local entries, deduped by `appId` (first wins): the default public " +
      "catalog first (config `catalog.defaultSource`, `false` turns it off), then config " +
      "`catalog.sources` (else `sources` in the catalog file) — extra sources ADD to the default " +
      "one. Remote entries carry `source` (for `app_install`), `origin` (default|config|file|publisher|" +
      "embedded), `catalogUrl`, the optional v1 fields (version, tier, icon, publisher, publisherUrl, license, " +
      "requires, dependencies, minAgentprotoVersion, featured, replaces), and `stale: true` when served from the disk " +
      "cache (or, for the default catalog when it was never reachable, from the embedded " +
      "first-party list). Experimental paid catalogs: a paid entry also carries `entitlement` and `releasedAt`; a row with `installable: false` and no `source` is a showcase (a listing with no package; `publisherCatalogUrl` says where the installable entry is), listed after every installable row and never to be installed; a `{ sources: [...] }` block, when a source announces public `keys` or a `latestCoveredUrl`, gives them next to that source's `catalogUrl`. A failing source is reported in a trailing `{ warnings: [...] }` content block (always the last), never as an error. Installed apps absent from the catalog are included " +
      "too, as are the always-on builtin panels (category `builtin`, `builtin: true`; " +
      "fallbacks `@agentproto/store` / `@agentproto/session-chat-widget` are hidden once " +
      "`@agentproto/app-store` / `@agentproto/session-chat` is installed).",
    {
      scopeId: z
        .string()
        .optional()
        .describe("Reserved for future scope-aware filtering. Currently unused."),
      refresh: z
        .boolean()
        .optional()
        .describe("Bypass the 5-minute remote-source cache and refetch every source."),
    },
    async input => {
      const catalog = await loadAppCatalogFile(opts.catalogPath)
      const installedApps = appRegistry.listApps()
      const installedById = new Map(installedApps.map(a => [a.appId, a]))
      const seen = new Set<string>()

      const entries: Array<Record<string, unknown>> = catalog.apps.map(entry => {
        const installed = installedById.get(entry.appId)
        seen.add(entry.appId)
        const name = entry.name ?? installed?.name
        const description = entry.description ?? installed?.description
        return {
          appId: entry.appId,
          ...(name ? { name } : {}),
          ...(description ? { description } : {}),
          dir: entry.dir,
          ...(entry.category ? { category: entry.category } : {}),
          installed: installed !== undefined,
          hasUi: installed?.ui !== undefined,
          hasArtifact: installed?.artifact !== undefined,
          hasSkill: installed?.skill !== undefined,
        }
      })

      const { remoteEntries, warnings: remoteWarnings, listing } = await loadRemoteCatalogEntries(
        input.refresh === true,
        catalog.sources,
      )

      const replacedIds = appendRemoteRows(remoteEntries, seen, installedById, entries)

      for (const app of installedApps) {
        if (seen.has(app.appId)) continue
        entries.push({
          appId: app.appId,
          ...(app.name ? { name: app.name } : {}),
          ...(app.description ? { description: app.description } : {}),
          dir: app.dir,
          installed: true,
          hasUi: app.ui !== undefined,
          hasArtifact: app.artifact !== undefined,
          hasSkill: app.skill !== undefined,
        })
      }

      // Builtin panels + their real fallback state (see builtin-apps.ts).
      entries.push(...builtinPanelCatalogEntries({ appRegistry }).filter(e => !e.fallback).map(e => ({ ...e })))

      // Showcases last: after every installable entry, never hiding one.
      entries.push(
        ...showcaseListing(
          listing,
          new Set(entries.map(e => String(e.appId))),
          replacedIds,
        ),
      )

      // Entries stay the first content block (a bare JSON array) so existing
      // clients keep parsing. Then, only when present and in this order, `{ sources }`
      // and, last, `{ warnings }`.
      const result = textResult(entries) as { content: { type: "text"; text: string }[] }
      const announcements = sourceAnnouncements(listing)
      if (announcements.length > 0) {
        result.content.push({ type: "text", text: JSON.stringify({ sources: announcements }) })
      }
      if (remoteWarnings.length > 0) {
        result.content.push({ type: "text", text: JSON.stringify({ warnings: remoteWarnings }) })
      }
      return result
    },
  )

  server.tool(
    "app_artifact_get",
    "Return the artifact HTML content for an installed app. The host agent " +
      "(Cowork) calls `create_artifact` with this content — the daemon exposes " +
      "the content; it never writes the host manifest directly. Errors if the " +
      "app has no artifact.",
    { appId: z.string() },
    async input => {
      const installed = appRegistry.getApp(input.appId)
      if (!installed) {
        return errorResult(`app_artifact_get: no installed app "${input.appId}".`)
      }
      if (!installed.artifact) {
        return errorResult(`app_artifact_get: app "${input.appId}" has no artifact.`)
      }
      let html: string
      try {
        html = await readFile(installed.artifact.path, "utf8")
      } catch (err) {
        return errorResult(
          `app_artifact_get: could not read artifact "${installed.artifact.path}": ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }
      return textResult({
        appId: installed.appId,
        ...(installed.artifact.title ? { title: installed.artifact.title } : {}),
        ...(installed.artifact.description ? { description: installed.artifact.description } : {}),
        html,
      })
    },
  )

  server.tool(
    "app_skill_get",
    "Return the skill files for an installed app. Reads the skill directory " +
      "from disk at call time and returns every file's content (utf-8 text " +
      "only — binary files are skipped with a warning in the response). " +
      "The host agent (Cowork) calls `save_skill` with this content — the " +
      "daemon exposes the content; it never writes the host manifest directly. " +
      "Errors if the app has no skill.",
    { appId: z.string() },
    async input => {
      const installed = appRegistry.getApp(input.appId)
      if (!installed) {
        return errorResult(`app_skill_get: no installed app "${input.appId}".`)
      }
      if (!installed.skill) {
        return errorResult(`app_skill_get: app "${input.appId}" has no skill.`)
      }
      const skillDir = installed.skill.path
      let skillSource: string
      try {
        skillSource = await readFile(join(skillDir, "SKILL.md"), "utf8")
      } catch (err) {
        return errorResult(
          `app_skill_get: could not read SKILL.md in "${skillDir}": ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }
      const skillFm = readFrontMatter(skillSource).data as { name?: unknown; description?: unknown }
      const name = typeof skillFm.name === "string" ? skillFm.name : installed.skill.title ?? "untitled"
      const description = typeof skillFm.description === "string" ? skillFm.description : installed.skill.description

      const files: { path: string; content: string }[] = []
      const skipped: string[] = []
      const binaryExts = new Set([".png", ".jpg", ".jpeg", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".eot", ".zip", ".tar", ".gz"])

      try {
        const entries = await readdir(skillDir, { withFileTypes: true })
        for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          const fullPath = join(skillDir, entry.name)
          if (entry.isDirectory()) continue
          const ext = entry.name.slice(entry.name.lastIndexOf(".")).toLowerCase()
          if (binaryExts.has(ext)) {
            skipped.push(entry.name)
            continue
          }
          try {
            const content = await readFile(fullPath, "utf8")
            files.push({ path: entry.name, content })
          } catch {
            skipped.push(entry.name)
          }
        }
      } catch (err) {
        return errorResult(
          `app_skill_get: could not read skill directory "${skillDir}": ` +
            `${err instanceof Error ? err.message : String(err)}`,
        )
      }

      const result: Record<string, unknown> = {
        appId: installed.appId,
        name,
        ...(description ? { description } : {}),
        files,
      }
      if (skipped.length > 0) result.skipped = skipped
      return textResult(result)
    },
  )
}
