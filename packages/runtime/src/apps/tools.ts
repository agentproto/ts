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
import { agentprotoHome, expandHomePath } from "../agentproto-home.js"
import { defaultAppSecretSource, driverRequestedSecrets, executeWithSecrets, mergeDeclaredSecrets, type AppSecretSource } from "./secret-resolution.js"
import { getDeviceAccessStore } from "../devices/access.js"
import { registerAppLinkMintTool } from "../tunnels/app-link-mint-tool.js"
import type { AppShareDefaults } from "../tunnels/app-links.js"
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, readdir, stat } from "node:fs/promises"

import { dirname, isAbsolute, join, relative, resolve } from "node:path"
import matter from "gray-matter"
import { z } from "zod"
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js"
import { dataDictionaryPath, dataDirEnvWarning, exposedToolName, loadAppHandle, loadAppBundledTools, parseDataDictionary, parseExposedTools, peekAppUi, scanDataDirEnvUsage, type AppExposedTool, type AppUiBuildConfig, type OpenAIAppUiExtension } from "@agentproto/app"
import { isAppConfigPending, seedAppConfigExample } from "../config/app-config.js"
import { ensureAppUiBuilt } from "./ui-build.js"
import { gatewayToolRefusal } from "../tools/tool-deny-gate.js"
import type { ToolLists } from "../tools/tool-subset.js"
import { parseModelRoleRef } from "../model-roles.js"
import { loadAgent } from "@agentproto/agent"
import type { AgentHandle, ToolRef } from "@agentproto/agent"
import type { WorkflowHandle } from "@agentproto/workflow"
import type { AgentRefResolution } from "@agentproto/workflow-runtime"
import { APP_UI_DISCOVERY_TOOLS } from "@agentproto/app-client/runner-select"
import type { ToolHandle } from "@agentproto/tool"
import { normalizeToolId, runTool } from "@agentproto/driver"
import { authorizeAppTool, type AppToolApprovals, type ToolApprovalPolicy } from "./tool-approval.js"
import { createDaemonToolRegistry, type AppToolRegistry } from "../tools/workflow-tool-registry.js"
import { spawnAgentSession } from "../spawn/session-spawn.js"
import {
  killServiceProcess,
  startAppServiceProcess,
  stopAppServiceSupervisor,
  cleanupLegacyServicePidFile,
  appServiceLogPath,
  assessRecordedServicePid,
  isAppServicePendingRestart,
  isAppServiceSupervised,
} from "./service-process.js"
import { isOnDemandService, onDemandServiceState, startOnDemandService } from "./service-on-demand.js"
import { applyAppImportBinding, releaseAppImportBinding, type ImportStore } from "./import-binding.js"
import { prefixPrompt, projectAgentToSpawn, type AgentProjectionCaps } from "../agent-projection.js"
import { buildAppBoundary } from "./boundary.js"
import type { AppReadGrantResolver } from "./read-grants.js"
import { ensureAppWorkspace, registerAppWorkspace, unregisterAppWorkspace } from "./workspace.js"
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
import { APP_CALLER_SESSION_ENV, APP_DATA_DIR_ENV } from "../sessions/contract.js"
import type { AgentAdapterResolver } from "../http/http-adapter-types.js"
import type { WorkflowRunner } from "../orchestration/workflow-runner.js"
import { createAppRegistry, type AppRegistry, type AppSource, type InstalledApp, type InstalledAppRef } from "./registry.js"
import { appDataPlanDir, configuredAppDataDir } from "./data-plan.js"
import { checkDataLocation } from "./data-location.js"
import { DAEMON_TOOL_NAMES } from "../tools/daemon-tool-names.generated.js"
import {
  appVersionProblem,
  exposedToolVisible,
  planExposedTools,
  unexposedRequiredTools,
  unmetRequires,
  type ExposedToolCaller,
  type ExposedToolsMode,
  type UnmetRequirement,
} from "../tools/exposed-tools-policy.js"
import {
  APP_INSTALL_EXCLUSIVE_ERROR,
  pickAppInstallSourceFields,
  appInstallInputSchema,
  isAgentappUrl,
  remoteGitSha,
  stageAgentApp,
  stageGitApp,
  swapInStaged,
  type StagedApp,
} from "./remote-install.js"
import { configuredAppBinds } from "./data-plan.js"
import { APP_DATA_BINDINGS_ENV, resolveAppBindings, serviceBindingEnvironment, type AppBindContext } from "./data-bindings.js"
import { appDataDir } from "./data.js"
import { appDataPlaneDir, assertAppDataAvailable, auditAppDataAvailability } from "./data.js"
import { AppDataAvailabilityError } from "./data-markers.js"
import { reconcileAppRunStatus } from "./run-liveness.js"
import { compactWorkflowRunStatus } from "../orchestration/orchestration-tools.js"
import { appStateLedgerExists, appStateSnapshot } from "./state.js"
import {
  loadAppCatalogFile,
  createRemoteCatalogClient,
  isCatalogUpdate,
  catalogEntryReplaces,
  resolveCatalogSources,
  type AppCatalogEntry,
  type RemoteCatalogClient,
} from "./catalog.js"
import { FIRST_PARTY_CATALOG_ENTRIES } from "../first-party-catalog.js"
import { loadConfig, type CatalogConfig } from "../config/config.js"
import { builtinPanelCatalogEntries } from "./builtin-apps.js"
import { catchErrors, paginated } from "@agentproto/tool"
import { registerBuiltinTool } from "@agentproto/mcp-server"
import { createHash, randomBytes } from "node:crypto"
import { ADAPTER_FIELD_DEPRECATION } from "../harness-alias.js"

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

/** A spawned session descriptor's terminal statuses (see `SessionStatus` in
 *  sessions.ts): clean exit, operator kill, or a crash/error. Any of these
 *  means the session is no longer running and a sequential run can advance. */
const TERMINAL_SESSION_STATUSES = new Set(["exited", "killed", "error"])

/** The `serviceAdapter` deprecation warning fires once per process, not on
 *  every `registerAppTools` call. */
let serviceAdapterWarned = false

function isSessionTerminal(status: string | undefined): boolean {
  return status === undefined || TERMINAL_SESSION_STATUSES.has(status)
}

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

/** Bounded poll for a single spawned session to reach a terminal descriptor
 *  status (or disappear from the registry) — the sequential-orchestration
 *  primitive. Sleeps between polls so it never blocks the daemon event loop,
 *  and caps at `MAX_SEQUENTIAL_POLLS` so a hung session can't stall a run
 *  forever (the run then falls back to app_status's lazy reconciliation). */
const SEQUENTIAL_POLL_INTERVAL_MS = 2_000
const MAX_SEQUENTIAL_POLLS = 60

async function waitForSessionTerminal(
  registry: SessionsRegistry,
  sessionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_SEQUENTIAL_POLLS; attempt++) {
    const status = registry.get(sessionId)?.status
    if (isSessionTerminal(status)) return
    await new Promise(resolve => setTimeout(resolve, SEQUENTIAL_POLL_INTERVAL_MS))
  }
}

/** F26 model-based adapter route: a `claude-*` model id (bare, or after a
 *  `provider/` prefix — AIP-42's `modelRef` allows either shorthand) runs on
 *  `claude-code`, matching the daemon's own routing rule that Claude models
 *  run on claude-code. */
export const MODEL_ROUTED_ADAPTER = "claude-code"

/** Resolves a model ROLE (`review.large`) to a model id — see `model-roles.ts`. */
export type ModelRoleResolver = (role: string) => Promise<string | undefined>

/**
 * An AGENT.md `model:` may be `role:<name>` (see `model-roles.ts`) instead of
 * a model id: resolve it now, before adapter selection or spawn. A role that
 * cannot be resolved yields `undefined` (no model route — the agent then
 * needs `metadata.adapter` or a caller-passed `adapter`) rather than leaking
 * the raw `role:` string to a model API.
 */
export async function resolveAgentModelRef(
  model: string | undefined,
  resolveRole?: ModelRoleResolver,
): Promise<string | undefined> {
  if (model === undefined) return undefined
  const role = parseModelRoleRef(model)
  if (role === undefined) return model
  return resolveRole ? resolveRole(role) : undefined
}

/** Model-route adapter mapping (see {@link MODEL_ROUTED_ADAPTER}): a
 *  `claude-*` bare id routes to claude-code; `opencode/`/`opencode-go/`
 *  models route to opencode. Anything else — including no model at all —
 *  has NO model-based route: the agent must declare
 *  `metadata.adapter`/`metadata.harness`, or the caller must pass `adapter`
 *  to `app_run`, rather than silently falling back to mastra-agent. */
function defaultAdapterForModel(model: string | undefined): string | undefined {
  if (model === undefined) return undefined
  if (model.startsWith("opencode/") || model.startsWith("opencode-go/")) return "opencode"
  const bare = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model
  return bare.startsWith("claude-") ? MODEL_ROUTED_ADAPTER : undefined
}

/**
 * F26 spec gap: AIP-42's AGENT.schema.json (`specs/resources/aip-42/draft/
 * AGENT.schema.json`) has no `adapter`/`harness` field — its frontmatter is
 * `.strict()` (`packages/agent/src/schema.ts`), so a bare top-level
 * `adapter:`/`harness:` key fails `app_install`'s manifest validation before
 * this ever runs. `metadata` is the only `additionalProperties: true` escape
 * hatch AIP-42 offers today, so that's where an app author's adapter/harness
 * override has to live (`metadata.adapter` or `metadata.harness`, either
 * name). This should probably become a first-class AIP-42 field; flagged
 * here rather than fixed, since editing the spec is a bigger, separate
 * change than this bug fix.
 */
function agentMetadataAdapter(metadata: { [k: string]: unknown } | undefined): string | undefined {
  const value = metadata?.harness ?? metadata?.adapter
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

/**
 * The F26 per-agent adapter order, in one place, shared by
 * {@link resolveAgentRefsForWorkflow} (workflow agent refs) and `app_run`
 * (one spawn per agent): the agent's OWN AGENT.md `metadata.adapter`/
 * `metadata.harness` override > a model-based route (see
 * {@link defaultAdapterForModel}). There is NO blanket fallback: an agent
 * that resolves to nothing here fails with {@link noAdapterError} instead
 * of silently running on mastra-agent.
 *
 * Takes the already-loaded AGENT.md facts instead of a path so neither caller
 * reads the file twice: `model` is the agent's declared model AFTER
 * {@link resolveAgentModelRef} role resolution, `metadata` its raw
 * frontmatter `metadata`, and `modelOverride` a caller-pinned model (app_run's
 * `input.model`) which — when set — decides the model-based route INSTEAD of
 * the agent's own.
 */
function resolveAgentSpawnAdapter(
  model: string | undefined,
  metadata: { [k: string]: unknown } | undefined,
  modelOverride?: string,
): string | undefined {
  return agentMetadataAdapter(metadata) ?? defaultAdapterForModel(modelOverride ?? model)
}

/** The shared failure for an agent whose adapter cannot be resolved: no
 *  `metadata.adapter`/`metadata.harness` and no model route. Callers either
 *  put this in an `app_run` run's `errors` list (per-agent) or throw it
 *  (workflow agent-ref resolution). */
function noAdapterError(agentId: string): string {
  return `agent "${agentId}" has no harness: set metadata.harness in its AGENT.md, use a claude-*, opencode/* or opencode-go/* model, or pass harness to app_run`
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

type WorkflowStep = WorkflowHandle["steps"][number]

/**
 * Recursively collect every `agent.ref` in the step graph. Returns `false`
 * when a `subworkflow` step is present: its own WORKFLOW.md is not loaded
 * here, so the caller must keep resolving every agent of the app (the
 * pre-filter behaviour).
 */
function collectAgentRefs(steps: readonly WorkflowStep[], out: Set<string>): boolean {
  for (const step of steps) {
    switch (step.kind) {
      case "agent":
        if (step.agent !== undefined) out.add(step.agent.ref)
        break
      case "map":
      case "loop":
        if (!collectAgentRefs(step.steps, out)) return false
        break
      case "parallel":
        for (const branch of step.branches) {
          if (!collectAgentRefs(branch.steps, out)) return false
        }
        break
      case "subworkflow":
        return false
      default:
        break
    }
  }
  return true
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
  opts?: { workflowPath?: string; steps?: WorkflowHandle["steps"] },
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
    const adapter = resolveAgentSpawnAdapter(loaded.model, loaded.metadata)
    if (adapter === undefined) throw new Error(noAdapterError(agent.id))
    let adapterCaps = caps.get(adapter)
    if (adapterCaps === undefined) {
      adapterCaps = projectionCapsFor(resolveAgentAdapter, adapter)
      caps.set(adapter, adapterCaps)
    }
    const projected = projectAgentToSpawn(loaded, await adapterCaps)
    refs[agent.id] = {
      adapter,
      ...(projected.options !== undefined ? { options: projected.options } : {}),
      ...(projected.model !== undefined ? { model: projected.model } : {}),
      ...(projected.tools !== undefined ? { tools: projected.tools } : {}),
      ...(projected.skills !== undefined ? { skills: projected.skills } : {}),
      ...(projected.instructions !== undefined ? { instructions: projected.instructions } : {}),
      ...(projected.systemPrompt !== undefined ? { systemPrompt: projected.systemPrompt } : {}),
      ...(projected.warnings.length > 0 ? { warnings: projected.warnings } : {}),
    }
  }
  return refs
}

/**
 * Walk up from `startDir` looking for an app root — a directory whose own
 * `.agentproto/APP.md` exists — stopping at the filesystem root. Mirrors how
 * `git`/`tsconfig` resolve upward from a file to its owning project: an
 * AIP-53 app's `workflows[].path` (APP.md frontmatter) is an arbitrary
 * relative path under the app dir, so there's no fixed depth to strip off a
 * WORKFLOW.md's own path — the marker file is the only reliable anchor.
 * Returns undefined when no ancestor carries one (a bare WORKFLOW.md with no
 * owning app bundle at all).
 */
function findAppRootFromFile(startDir: string): string | undefined {
  let dir = startDir
  for (;;) {
    if (existsSync(join(dir, ".agentproto", "APP.md"))) return dir
    const parent = dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

/**
 * Load the AIP-14/AIP-30 tool/driver bundles (BRIEF-D) that a `kind:"tool"`
 * step's driver scripts resolve against.
 *
 * F40 (AIP-58 dogfood): `workflowMdPath`, when given (a `workflow_run_file`
 * run), takes priority — the app root is resolved by walking UP from the
 * WORKFLOW.md's own directory ({@link findAppRootFromFile}), never from the
 * `app_install` registry. Without this, a WORKFLOW.md loaded from a git
 * worktree copy of an app still ran the INSTALLED copy's tool/driver
 * scripts (looked up by workflow id, which both copies declare identically)
 * — editing the worktree's DRIVER.md had no effect on the run it was
 * supposedly testing. No ancestor `.agentproto/APP.md` found ⇒ undefined
 * (a plain WORKFLOW.md with no owning app bundle), deliberately NOT falling
 * back to an id-based registry lookup — that fallback is exactly the bug.
 *
 * `workflowMdPath` omitted (a `workflow_start` run, addressed by workflow
 * id/app id, no file of its own) ⇒ the pre-F40 behaviour: the owning
 * installed app, found by `workflowId` in the registry.
 *
 * Either way this re-reads `<dir>/.agentproto/tools|drivers/*` off disk on
 * every call — the compiled `ToolHandle`/`DriverHandle` objects (with live
 * `execute` closures) aren't persisted on the `InstalledApp` record. Returns
 * undefined when the resolved dir bundles no tools/drivers either, so
 * `mergeAppAndDaemonToolRegistry` (workflow-tool-registry.ts) can treat
 * "nothing to merge" uniformly.
 */
export async function resolveAppToolsForWorkflow(
  appRegistry: AppRegistry,
  workflowId: string,
  workflowMdPath?: string,
  approvalDeps: Pick<AppToolCallDeps, "approvals" | "toolApprovalPolicy" | "caller" | "approvalTimeoutMs" | "appSecrets"> = {},
): Promise<AppToolRegistry | undefined> {
  const dir =
    workflowMdPath !== undefined
      ? findAppRootFromFile(dirname(resolve(workflowMdPath)))
      : appRegistry.listApps().find(a => a.workflows.some(w => w.id === workflowId))?.dir
  if (dir === undefined) return undefined
  const { tools, drivers } = await loadAppBundledTools(dir)
  if (tools.length === 0 && drivers.length === 0) return undefined
  const toolsById: Record<string, ToolHandle> = {}
  for (const tool of tools) toolsById[tool.id] = tool
  const installed = appRegistry.listApps().find(a => resolve(a.dir) === resolve(dir))
  const appId = installed?.appId ?? `workflow:${workflowId}`
  const gatedDrivers = drivers.map(driver => ({
    ...driver,
    execute: Object.fromEntries(Object.entries(driver.execute).map(([id, execute]) => {
      const tool = toolsById[normalizeToolId(id)]
      if (!tool) return [id, execute]
      return [id, async (args: Parameters<typeof execute>[0]) => {
        await authorizeAppTool(tool, appId, (args.input ?? {}) as Record<string, unknown>, {
          approvals: approvalDeps.approvals,
          policy: approvalDeps.toolApprovalPolicy,
          callerSessionId: approvalDeps.caller?.sessionId,
          signal: args.signal,
          timeoutMs: approvalDeps.approvalTimeoutMs,
        })
        if (args.signal.aborted) throw new Error("workflow cancelled; tool was not executed")
        const bindings = installed && await resolveToolBindings(installed, tool.id)
        const driverCtx = bindings === undefined ? args.driverCtx : {
          ...args.driverCtx,
          appDataBindings: bindings,
          hostEnv: { ...args.driverCtx.hostEnv, [APP_DATA_BINDINGS_ENV]: JSON.stringify(bindings) },
        }
        return executeWithSecrets(execute, { ...args, driverCtx }, { source: approvalDeps.appSecrets, appId, appDir: dir, toolId: tool.id, requested: driver.auth?.state?.env ?? [] })
      }]
    })),
  }))
  return { tools: toolsById, candidates: gatedDrivers }
}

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

function textResult(body: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(body) }] }
}

function errorResult(text: string): {
  content: { type: "text"; text: string }[]
  isError: true
} {
  return { content: [{ type: "text", text: JSON.stringify({ error: text }) }], isError: true }
}

function notEnabled(tool: string): ReturnType<typeof errorResult> {
  return errorResult(
    `${tool} is not enabled — the daemon was started without an adapter resolver. ` +
      "Re-run the daemon with the `@agentproto/cli` shim wired (see playground/scripts/gateway.ts).",
  )
}

export interface AppToolCallDeps {
  signal?: AbortSignal
  approvalTimeoutMs?: number
  approvals?: AppToolApprovals
  toolApprovalPolicy?: ToolApprovalPolicy
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
  /** `callerSessionId` is the calling session, forwarded to the imported MCP
   *  server (Bureau binds tab ownership to it). */
  callImportedTool?: (
    alias: string,
    tool: string,
    args: Record<string, unknown>,
    callerSessionId?: string,
  ) => Promise<unknown>
  /** Who is calling: the session (forwarded to an imported tool), its AGENT.md
   *  opt-in and its app's `requires.apps` grants. A `write`/`approve` exposed
   *  tool on the HTTP twin needs a caller session plus an opt-in or a grant
   *  (or mode `all`), like on the gateway. */
  caller?: ExposedToolCaller
  /** `defaults.apps.exposedTools`, resolved by the caller. Set only by the HTTP
   *  twin of `app_tool_call`: it then also accepts an installed app's
   *  `exposes.tools` ids that are not in `ui.tools` (what `agentproto mcp-app`
   *  forwards), under the kill-switch's access limit. Absent = `ui.tools` only. */
  exposedToolsMode?: ExposedToolsMode
  /** The request's `?denyTools=` / `?allowTools=`, same wire contract as
   *  `/mcp`: an exposed tool they filter out is refused, like the gateway's
   *  wrapped server never registers it. */
  toolLists?: ToolLists
  /** The daemon's pending-permission inbox lookup (the same source
   *  `permissions_list` reads, `SessionsRegistry.listPendingPermissions`),
   *  used by `LINK_OWNERSHIP_CHECKS` to check a `permissions_respond` under a
   *  link token. Absent = that check fails closed. */
  findPendingPermission?: (id: string) => { sessionId: string } | undefined
  /** Scoped secrets to forward to bundled app tools (`runTool({ secrets })`)
   *  without exposing them in the daemon's global `process.env`. */
  secrets?: Record<string, string>
  /** Optional lazy secret resolver invoked per bundled tool dispatch. Takes
   *  precedence over static `secrets` when provided. */
  resolveSecrets?: (
    toolId: string,
    appId: string,
  ) => Promise<Record<string, string> | undefined> | Record<string, string> | undefined
  appSecrets?: AppSecretSource // declared-secret source + audit sink; absent = keychain + JSONL audit
}

/**
 * The `app_tool_call` gateway's whole behaviour minus allowlist resolution
 * — allowlist enforcement against the caller-supplied `declaredAllowlist`
 * UNION the read-only, non-secret `APP_UI_DISCOVERY_TOOLS` (`adapter_list`,
 * `harness_list`, `harness_preset_list` — every app UI gets these for free, regardless of
 * what it declared, so `@agentproto/app-client/runner-select`'s
 * `mountRunnerSelect` works out of the box) — then dispatch through the
 * daemon's own tools or an imported MCP server. Factored out of
 * `performAppToolCall` so `performBuiltinPanelToolCall` can share the exact
 * same enforcement + dispatch against a builtin panel's `ui.tools` instead
 * of an `AppRegistry` record's — the allowlist source differs, the
 * enforcement and dispatch must not.
 */
/**
 * App-UI install confirmation (S6): `app_install` called from a panel's
 * `window.McpApp` bridge (the `tool-call` path — `dispatchAllowlistedAppTool`
 * above, shared by the `POST /apps/:appId/tool-call` REST twin and the
 * builtin panels' bridge, NOT the MCP verb itself) requires an explicit
 * two-step confirmation:
 *
 *   1st call (no `confirm`) → `{ needsConfirmation: true, confirm: <token>,
 *   kind, url, sha256|sha, ref?, subdir?, runsBuildCommand }` — an
 *   actionable install preview; NOTHING is installed, nothing is staged.
 *   2nd call with the SAME payload PLUS `confirm: <that token>` → the
 *   normal install path (nonce key stripped first — the tool's
 *   `appInstallInputSchema` is strict and doesn't declare it).
 *
 * The guard classifies by URL suffix ONLY (`isAgentappUrl`): a `.agentapp`
 * bundle never runs the app's ui.build (app-tools's `allowUiBuild`
 * contract), a git URL would only with `allowBuild: true` — which a
 * first-class reinstall stays free to pass, so the preview's
 * `runsBuildCommand = kind === "git" && allowBuild === true`.
 *
 * The token binds the caller to THE EXACT payload it previewed and to a
 * SERVER-ISSUED nonce, not a hash the caller could compute. Why a nonce
 * and not the sha256 of the payload: the payload is fully predictable
 * (it's the catalog entry's url/sha fields, or whatever a CSRF-forged POST
 * picks), so a deterministic token is computable by ANY caller — a blind
 * cross-site POST that never reads the preview could forge
 * `confirm: sha256(payload)` and the guard would pass, protecting
 * nothing. The confirm value is therefore `randomBytes(16)` hex, issued
 * ONLY by the preview call and stored server-side (nonce ->
 * { fingerprint of the payload, 5-minute expiry }), single-use: it is
 * deleted the moment a call carries it, successful or not, and a second
 * call with a different payload (or a stale/expired/unknown token) shows
 * a preview again — never proceeds. Issuance also purges expired entries
 * and caps the store (oldest evicted past 256 outstanding confirmations).
 *
 * Direct MCP/CLI callers enter through the registered `server.tool
 * ("app_install")` handler (below — the parsed `appInstallInputSchema`
 * code path), which this guard never touches; their behaviour is
 * byte-identical to before this change. Only the panel bridge's
 * `allowlist + dispatch` route (an app's OWN ui html, the most exposed
 * tool surface) pays the extra round trip.
 */
export interface AppInstallPreview {
  needsConfirmation: true
  /** The token the SECOND call must echo back (`confirm: <token>`). */
  confirm: string
  kind: "agentapp" | "git"
  url: string
  sha256?: string
  sha?: string
  ref?: string
  subdir?: string
  runsBuildCommand?: boolean
}

/** Canonical-JSON sha256 of the previewed fields — the payload's
 *  fingerprint, stored server-side against the nonce issued for it.
 *  `kind` is derived here (`isAgentappUrl`), taken from the URL; the
 *  fingerprint must be recomputed with the SAME derivation on the
 *  confirming call, so both call sites pass the SAME args surface. */
function confirmTokenOf(args: {
  url: string
  sha256?: string
  sha?: string
  ref?: string
  subdir?: string
  [k: string]: unknown
}): string {
  const digest = createHash("sha256")
  digest.update(
    JSON.stringify([
      "agentproto-app-install-confirm-v1",
      args.url,
      isAgentappUrl(args.url) ? "agentapp" : "git",
      args.sha256 ?? null,
      args.sha ?? null,
      args.ref ?? null,
      args.subdir ?? null,
      args.allowBuild === true,
    ]),
  )
  return digest.digest("hex").slice(0, 32)
}

/** Server-side nonce store for the app-UI install confirmation — module
 *  level because the guard must be shared by EVERY panel-facing
 *  dispatcher in the process (`dispatchAllowlistedAppTool` runs under
 *  both the builtin-panels route and the installed-apps route). Not a
 *  deterministic hash of the payload (a blind CSRF POST could compute
 *  that without ever seeing the preview — see the docblock above): the
 *  nonce exists only after a preview, in THIS process's memory. */
const appInstallNonces = new Map<string, { fingerprint: string; expiresAt: number }>()

/** Cap on outstanding (issued-but-unconfirmed) confirmations. Issuance
 *  purges expired entries first; past this cap the OLDEST entry is
 *  evicted (Map iteration order = insertion order), so the store can't
 *  grow without bound under preview spam. */
const APP_INSTALL_NONCE_MAX = 256

const APP_INSTALL_NONCE_TTL_MS = 5 * 60 * 1000

/** Issue a fresh single-use nonce for THIS payload: `randomBytes` hex,
 *  bound server-side to the payload's fingerprint + a 5-minute expiry.
 *  Purges expired entries and enforces the cap on every issuance. */
function issueInstallNonce(args: Record<string, unknown>): string {
  const now = Date.now()
  for (const [nonce, entry] of appInstallNonces) {
    if (entry.expiresAt <= now) appInstallNonces.delete(nonce)
  }
  if (appInstallNonces.size >= APP_INSTALL_NONCE_MAX) {
    const oldest = appInstallNonces.keys().next().value
    if (oldest !== undefined) appInstallNonces.delete(oldest)
  }
  const nonce = randomBytes(16).toString("hex")
  appInstallNonces.set(nonce, {
    fingerprint: confirmTokenOf({
      url: typeof args.url === "string" ? args.url : "",
      sha256: typeof args.sha256 === "string" ? args.sha256 : undefined,
      sha: typeof args.sha === "string" ? args.sha : undefined,
      ref: typeof args.ref === "string" ? args.ref : undefined,
      subdir: typeof args.subdir === "string" ? args.subdir : undefined,
      allowBuild: args.allowBuild === true,
    }),
    expiresAt: now + APP_INSTALL_NONCE_TTL_MS,
  })
  return nonce
}

/**
 * Whether an app-UI-path `app_install` call carries the confirmation it
 * needs: `undefined` when the payload isn't a recognisable remote install
 * (the guard lets it through to the tool's own validation error), `false`
 * when it's a fresh remote install with no (valid) confirm, `true` only
 * when the echoed token is a live server-issued nonce whose fingerprint
 * matches THIS payload. Consumptive: ANY call carrying a string `confirm`
 * deletes that nonce (single use, success or not); a caller presenting a
 * non-nonce string (a self-computed hash, a replay, an expired nonce) or
 * a modified payload gets `{confirmed: false}` and, with it, a fresh
 * preview from the dispatcher.
 */
export function appInstallConfirmationClass(args: Record<string, unknown>):
  | { confirmed: true }
  | { confirmed: false }
  | undefined {
  const url = args.url
  if (typeof url !== "string" || url.trim() === "" || args.dir !== undefined || args.file !== undefined) {
    return undefined
  }
  if (typeof args.confirm !== "string") return { confirmed: false }
  const nonce = appInstallNonces.get(args.confirm)
  appInstallNonces.delete(args.confirm)
  const fingerprint = confirmTokenOf({
    url,
    sha256: typeof args.sha256 === "string" ? args.sha256 : undefined,
    sha: typeof args.sha === "string" ? args.sha : undefined,
    ref: typeof args.ref === "string" ? args.ref : undefined,
    subdir: typeof args.subdir === "string" ? args.subdir : undefined,
    allowBuild: args.allowBuild === true,
  })
  const valid = nonce !== undefined && nonce.fingerprint === fingerprint && Date.now() < nonce.expiresAt
  return valid ? { confirmed: true } : { confirmed: false }
}

/** The preview the FIRST call sees. Never stages or installs — it ISSUES
 *  the single-use nonce the second call must echo back. */
export function buildAppInstallPreview(args: Record<string, unknown>): AppInstallPreview {
  const url = typeof args.url === "string" ? args.url : ""
  const isAgentapp = isAgentappUrl(url)
  return {
    needsConfirmation: true,
    confirm: issueInstallNonce(args),
    kind: isAgentapp ? "agentapp" : "git",
    url,
    ...(typeof args.sha256 === "string" ? { sha256: args.sha256 } : {}),
    ...(typeof args.sha === "string" ? { sha: args.sha } : {}),
    ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
    ...(typeof args.subdir === "string" ? { subdir: args.subdir } : {}),
    runsBuildCommand: !isAgentapp && args.allowBuild === true,
  }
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

async function resolveToolBindings(installed: InstalledApp, toolId: string): Promise<AppBindContext | undefined> {
  const policy = configuredAppBinds(installed.appId)
  const grants = policy?.tools && Object.hasOwn(policy.tools, toolId) ? policy.tools[toolId] : undefined
  const declarations = installed.dataBinds?.filter(bind => grants?.includes(bind.name))
  if (!declarations?.length) return undefined
  const { bindings } = await resolveAppBindings({
    appId: installed.appId,
    dataDir: appDataDir(installed),
    declarations,
    policy,
    previous: installed.dataBindFingerprints,
  })
  return bindings
}

/**
 * Run one of the app's OWN bundled TOOL.md contracts through its DRIVER.md
 * implementations (AIP-30 `runTool`). `found: false` when the app bundles no
 * such tool. Re-read from disk per call: the compiled handles are not
 * persisted on the InstalledApp record. The registered data dir and the
 * calling session reach the driver (only if it declares the name in
 * sandbox.env.pass): docs/design/app-bundled-tool-data-dir.md.
 */
async function runBundledAppTool(
  appDir: string,
  toolId: string,
  args: Record<string, unknown>,
  appDataDir?: string,
  secrets?: Record<string, string>,
  callerSessionId?: string,
  approvalContext?: { appId: string; approvals?: AppToolApprovals; policy?: ToolApprovalPolicy; signal?: AbortSignal; timeoutMs?: number; appSecrets?: AppSecretSource; installed?: InstalledApp },
): Promise<{ found: false } | { found: true; output: unknown }> {
  const bundled = await loadAppBundledTools(appDir)
  const bundledTool = bundled.tools.find(t => t.id === toolId)
  if (!bundledTool) return { found: false }
  await authorizeAppTool(bundledTool, approvalContext?.appId ?? "", args, { approvals: approvalContext?.approvals, policy: approvalContext?.policy, callerSessionId, signal: approvalContext?.signal, timeoutMs: approvalContext?.timeoutMs })
  const mergedSecrets = await mergeDeclaredSecrets({ source: approvalContext?.appSecrets, appId: approvalContext?.appId, appDir, toolId, requested: driverRequestedSecrets(bundled.drivers, toolId), supplied: secrets })
  const bindings = approvalContext?.installed && await resolveToolBindings(approvalContext.installed, toolId)
  const hostEnv: Record<string, string> = {
    ...(bindings ? { [APP_DATA_BINDINGS_ENV]: JSON.stringify(bindings) } : {}),
    ...(appDataDir !== undefined ? { [APP_DATA_DIR_ENV]: appDataDir } : {}),
    ...(callerSessionId !== undefined ? { [APP_CALLER_SESSION_ENV]: callerSessionId } : {}),
  }
  const output = await runTool({
    tool: bundledTool,
    candidates: bundled.drivers,
    input: args,
    ...(approvalContext?.signal ? { signal: approvalContext.signal } : {}),
    ...(mergedSecrets !== undefined ? { secrets: mergedSecrets } : {}),
    ...(bindings ? { appDataBindings: bindings } : {}),
    ...(Object.keys(hostEnv).length > 0 ? { hostEnv } : {}),
  })
  return { found: true, output }
}

async function dispatchAllowlistedAppTool(
  declaredAllowlist: readonly string[],
  input: { appId: string; tool: string; args?: Record<string, unknown> },
  deps: AppToolCallDeps,
  appDir?: string,
  linkScope?: AppLinkScope,
  appDataDir?: string,
  installed?: InstalledApp,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  // `app_link_mint` is privileged (mints a scoped token — app-link-token.ts)
  // and must NEVER be reachable through this gateway at all, scoped or not:
  // `defineApp` already refuses to let an app put it in `ui.tools`, but a
  // builtin panel's allowlist isn't app-validated, so this is the
  // actual fail-closed enforcement.
  if (input.tool === "app_link_mint") {
    return errorResult(`app_tool_call: "app_link_mint" is a privileged daemon action, never reachable via app_tool_call.`)
  }

  let args: Record<string, unknown>
  if (linkScope) {
    // Scoped mode (a Telegram-authorized link-session token): the token's
    // own `ui.toolScope` entries are the WHOLE allowlist — no
    // `APP_UI_DISCOVERY_TOOLS` union, no bundled/imported-tool exemption
    // beyond what's declared. A link proves identity for one session; it
    // must not become a parallel allowlist shaped differently from the
    // UI's own.
    const argMap = linkScope.toolScope[input.tool]
    if (!argMap) {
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
    const effectiveAllowlist: readonly string[] = [...declaredAllowlist, ...APP_UI_DISCOVERY_TOOLS]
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
  if (input.tool === "app_install") {
    args = pickAppInstallSourceFields(args)
    dispatchArgs = args
    const cls = appInstallConfirmationClass(args)
    if (cls?.confirmed === false) return textResult(buildAppInstallPreview(args))
    if (cls?.confirmed === true) {
      const { confirm: _confirmNonce, ...rest } = args
      dispatchArgs = rest
    }
  }
  try {
    if (input.tool.startsWith("imported:")) {
      if (!deps.callImportedTool) return notEnabled("app_tool_call")
      const rest = input.tool.slice("imported:".length)
      const slash = rest.indexOf("/")
      if (slash === -1) {
        return errorResult(
          `app_tool_call: malformed imported tool id "${input.tool}" — expected "imported:<alias>/<toolName>".`,
        )
      }
      const result = await deps.callImportedTool(
        rest.slice(0, slash),
        rest.slice(slash + 1),
        dispatchArgs,
        deps.caller?.sessionId,
      )
      return textResult(result)
    }
    // G1: an allowlisted id that names one of the app's OWN bundled TOOL.md
    // contracts runs through the app's DRIVER.md implementations (AIP-30
    // runTool), the same pair `resolveAppToolsForWorkflow` hands workflows.
    // Re-read from disk per call, like the workflow path: the compiled
    // handles are not persisted on the InstalledApp record.
    if (appDir !== undefined) {
      const resolvedSecrets = deps.resolveSecrets ? await deps.resolveSecrets(input.tool, input.appId) : deps.secrets
      const bundled = await runBundledAppTool(
        appDir,
        input.tool,
        args,
        appDataDir,
        resolvedSecrets,
        deps.caller?.sessionId,
        { appId: input.appId, approvals: deps.approvals, policy: deps.toolApprovalPolicy, signal: deps.signal, timeoutMs: deps.approvalTimeoutMs, installed, ...(deps.appSecrets ? { appSecrets: deps.appSecrets } : {}) },
      )
      if (bundled.found) return textResult(bundled.output)
    }
    if (!deps.dispatchTool) return notEnabled("app_tool_call")
    const result = await deps.dispatchTool(input.tool, dispatchArgs)
    // `result` is usually already an MCP envelope, so this wraps it a second
    // time. Installed apps and the builtin panel bridge
    // (packages/apps/src/panel-bridge.ts `_unwrapToolResult`) unwrap
    // recursively and depend on this shape — don't flatten it here.
    return textResult(result)
  } catch (err) {
    return errorResult(`app_tool_call: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/**
 * The `app_tool_call` gateway's whole behaviour — allowlist enforcement
 * against the installed app's `ui.tools` UNION `APP_UI_DISCOVERY_TOOLS` (see
 * `dispatchAllowlistedAppTool`), then dispatch. Shared verbatim between the
 * MCP verb below and the HTTP twin (`POST /apps/:appId/tool-call`,
 * http-server.ts) so the two surfaces can never drift. Returns the MCP
 * result envelope both callers hand back untouched.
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
  const installed = appRegistry.getApp(input.appId)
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
    const out = await dispatchExposedEntry(appRegistry, { appId: input.appId, id: input.tool, args: input.args ?? {} }, deps)
    return "imported" in out ? textResult(out.imported) : out.result
  }
  if (!installed || !installed.ui) {
    return errorResult(`app_tool_call: app "${input.appId}" is not installed or has no UI.`)
  }
  const linkScope: AppLinkScope | undefined = linkClaims
    ? { toolScope: installed.ui.toolScope ?? {}, claims: linkClaims }
    : undefined
  return dispatchAllowlistedAppTool(installed.ui.tools ?? [], input, deps, installed.dir, linkScope, installed.dataDir, installed)
}

/**
 * Why the HTTP twin refuses this `exposes.tools` call, or undefined when it may
 * run. Same rules as the gateway: its deny grants and deny/allow lists
 * (`gatewayToolRefusal`, any access class), then its visibility rule
 * (`exposedToolVisible`); a `write` or `approve` tool also needs a caller
 * session, so an anonymous request only ever reaches `read` tools.
 */
function exposedCallRefusal(
  installed: InstalledApp,
  entry: AppExposedTool,
  mode: ExposedToolsMode,
  caller: ExposedToolCaller | undefined,
  toolLists: ToolLists | undefined,
): string | undefined {
  if (entry.access !== "read" && caller?.sessionId === undefined) {
    return `is exposed as access: ${entry.access}, which needs a caller session; none was given.`
  }
  let name: string
  try {
    name = exposedToolName(installed.exposes?.prefix ?? "", entry)
  } catch (err) {
    return `has no MCP name: ${err instanceof Error ? err.message : String(err)}`
  }
  const gateRefusal = gatewayToolRefusal(name, {
    ...toolLists,
    denyGrants: caller?.denyGrants,
    callerSessionId: caller?.sessionId,
  })
  if (gateRefusal !== undefined) return `("${name}") ${gateRefusal}`
  if (exposedToolVisible(mode, { appId: installed.appId, entry, name }, caller)) return undefined
  return entry.access === "read"
    ? `is exposed as access: read, which defaults.apps.exposedTools "${mode}" does not allow.`
    : `is exposed as access: ${entry.access}; the caller's AGENT.md does not opt in to "${name}" and its app's requires.apps does not grant it.`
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
  deps: Pick<AppToolCallDeps, "callImportedTool" | "caller" | "secrets" | "resolveSecrets" | "approvals" | "toolApprovalPolicy" | "signal" | "approvalTimeoutMs" | "appSecrets">,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult> | CallToolResult> {
  const out = await dispatchExposedEntry(appRegistry, input, deps)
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
  deps: Pick<AppToolCallDeps, "callImportedTool" | "caller" | "secrets" | "resolveSecrets" | "approvals" | "toolApprovalPolicy" | "signal" | "approvalTimeoutMs" | "appSecrets">,
): Promise<{ result: ReturnType<typeof textResult> | ReturnType<typeof errorResult> } | { imported: unknown }> {
  const installed = appRegistry.getApp(input.appId)
  const entry = installed?.exposes?.tools?.find(t => t.id === input.id)
  if (!installed || !entry) {
    return { result: errorResult(`exposed tool "${input.id}" is not declared in app "${input.appId}"'s exposes.tools.`) }
  }
  const args = input.args ?? {}
  try {
    if (entry.id.startsWith("imported:")) {
      if (!deps.callImportedTool) return { result: notEnabled("exposed tool") }
      const rest = entry.id.slice("imported:".length)
      const slash = rest.indexOf("/")
      if (slash === -1) return { result: errorResult(`malformed imported tool id "${entry.id}".`) }
      const imported = await deps.callImportedTool(
        rest.slice(0, slash),
        rest.slice(slash + 1),
        argsDeclaredBy(entry.inputSchema, args),
        deps.caller?.sessionId,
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
      { appId: input.appId, approvals: deps.approvals, policy: deps.toolApprovalPolicy, signal: deps.signal, timeoutMs: deps.approvalTimeoutMs, installed, ...(deps.appSecrets ? { appSecrets: deps.appSecrets } : {}) },
    )
    if (!bundled.found) return { result: errorResult(`app "${input.appId}" bundles no TOOL.md "${entry.id}" any more.`) }
    return { result: textResult(bundled.output) }
  } catch (err) {
    return { result: errorResult(err instanceof Error ? err.message : String(err)) }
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
  linkClaims?: Readonly<Record<string, string>>,
): Promise<ReturnType<typeof textResult> | ReturnType<typeof errorResult>> {
  if (tools === undefined) {
    return errorResult(`app_tool_call: app "${input.appId}" is not installed or has no UI.`)
  }
  const linkScope: AppLinkScope | undefined = linkClaims ? { toolScope: {}, claims: linkClaims } : undefined
  return dispatchAllowlistedAppTool(tools, input, deps, undefined, linkScope)
}

/**
 * App→app calls (`app_call`) — a consumer app invokes a workflow that one of
 * its `requires.apps` entries both declares AND allowlists, on a provider
 * app that exposes that workflow.
 *
 * TRUST MODEL: the daemon is local-trust. `callerAppId` is a DECLARATION
 * check — it answers "may this consumer call that provider's workflow", not
 * "is this caller really who it says it is". Any local process that can
 * reach the daemon can name any installed callerAppId; there is no
 * isolation between apps and no authentication of the caller. The check
 * exists to enforce declared dependencies (an app can't call providers it
 * never declared, or workflows its dependency didn't allowlist), not to
 * sandbox untrusted code.
 *
 * Check order (each failure gets a distinct `errorCode`):
 *   1. caller app installed            → `caller-not-installed`
 *   2. caller declares a dependency on `appId` (requires.apps) → `not-declared`
 *   3. workflow ∈ the caller's declared `workflows` for that dependency
 *                                      → `workflow-not-allowed`
 *   4. provider app installed           → `provider-not-installed`
 *   4b. provider's data/state roots are the ones the host knows
 *                                      → `data-unavailable` (AIP-53 markers)
 *   5. workflow ∈ provider `exposes.workflows` → `workflow-not-exposed`
 *   6. provider's installed version satisfies the declared `version` range,
 *      when both are present         → `version-mismatch`
 *   7. dispatch through the SAME `workflowRunner` path `workflow_run_file`
 *      uses for a bundled WORKFLOW.md (`startFromFile` + bounded status
 *      poll) and await the result:
 *      run ended failed/cancelled      → `workflow-failed`
 *      bounded wait elapsed            → `timeout`
 */
export type AppCallErrorCode =
  | "caller-not-installed"
  | "not-declared"
  | "workflow-not-allowed"
  | "provider-not-installed"
  | "data-unavailable"
  | "workflow-not-exposed"
  | "version-mismatch"
  | "workflow-failed"
  | "timeout"
  | "not-enabled"

export type AppCallResult =
  | { readonly ok: true; readonly output: unknown; readonly runId: string; readonly durationMs: number }
  | { readonly ok: false; readonly error: string; readonly errorCode: AppCallErrorCode }

export interface PerformAppCallDeps {
  /** The daemon's workflow runner — the same dispatch `workflow_run_file`
   *  uses for a bundled WORKFLOW.md. Omitted → `app_call` reports
   *  `not-enabled` (mirrors `app_run`'s adapter-resolver posture). */
  workflowRunner?: WorkflowRunner
}

/** Default bounded wait for a dispatched workflow run to reach a terminal
 *  status. */
export const DEFAULT_APP_CALL_TIMEOUT_MS = 60_000
/** Hard cap on `timeoutMs` — a caller cannot wait forever. */
export const MAX_APP_CALL_TIMEOUT_MS = 300_000
/** Poll interval while awaiting a run's terminal status. */
const APP_CALL_POLL_INTERVAL_MS = 500

function appCallLog(input: { callerAppId: string; appId: string; workflow: string }, durationMs: number, ok: boolean): void {
  console.error(
    `app_call: caller=${input.callerAppId} provider=${input.appId} workflow=${input.workflow} durationMs=${durationMs} ok=${ok}`,
  )
}

export async function performAppCall(
  appRegistry: AppRegistry,
  input: { callerAppId: string; appId: string; workflow: string; input?: unknown; timeoutMs?: number },
  deps: PerformAppCallDeps,
): Promise<AppCallResult> {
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

  // 7. Dispatch through the same runner path `workflow_run_file` uses for a
  //    bundled WORKFLOW.md, then await the run's terminal status under a
  //    bounded timeout.
  const startedAt = Date.now()
  const ref = provider.workflows.find(w => w.id === input.workflow)
  if (!ref) {
    return {
      ok: false,
      errorCode: "workflow-not-exposed",
      error: `app_call: app "${input.appId}" exposes workflow "${input.workflow}" but does not bundle it.`,
    }
  }
  let run: Awaited<ReturnType<typeof runner.startFromFile>>
  try {
    run = await runner.startFromFile({ path: ref.path, input: input.input, appId: provider.appId })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    appCallLog(input, Date.now() - startedAt, false)
    return {
      ok: false,
      errorCode: "workflow-failed",
      error: `app_call: could not start workflow "${input.workflow}" on "${input.appId}": ${message}`,
    }
  }
  const timeoutMs = Math.min(Math.max(1, input.timeoutMs ?? DEFAULT_APP_CALL_TIMEOUT_MS), MAX_APP_CALL_TIMEOUT_MS)
  for (;;) {
    const status = runner.status(run.runId)
    if (status !== undefined && (status.status === "done" || status.status === "failed" || status.status === "cancelled")) {
      const durationMs = Date.now() - startedAt
      if (status.status !== "done") {
        appCallLog(input, durationMs, false)
        return {
          ok: false,
          errorCode: "workflow-failed",
          error:
            `app_call: workflow "${input.workflow}" on "${input.appId}" ended ${status.status}` +
            `${status.error !== undefined ? `: ${status.error}` : ""}.`,
        }
      }
      appCallLog(input, durationMs, true)
      const output = runner.status(run.runId, { resolveOutputs: true })?.output ?? status.output
      return { ok: true, output, runId: run.runId, durationMs }
    }
    if (Date.now() - startedAt >= timeoutMs) {
      const durationMs = Date.now() - startedAt
      appCallLog(input, durationMs, false)
      return {
        ok: false,
        errorCode: "timeout",
        error: `app_call: workflow "${input.workflow}" on "${input.appId}" did not finish within ${timeoutMs}ms (run ${run.runId} still ${status?.status ?? "unknown"}).`,
      }
    }
    await new Promise(resolve => setTimeout(resolve, APP_CALL_POLL_INTERVAL_MS))
  }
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

async function readAppRefs(
  dir: string,
): Promise<{ agents: InstalledAppRef[]; workflows: InstalledAppRef[]; ui?: AppRefsUi; artifact?: AppRefsArtifact; skill?: AppRefsSkill; services?: unknown }> {
  const appPath = join(dir, ".agentproto", "APP.md")
  const source = await readFile(appPath, "utf8")
  const { data } = matter(source) as { data: { agents?: unknown; workflows?: unknown; ui?: unknown; artifact?: unknown; skill?: unknown; services?: unknown } }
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
  return { agents: toRefs(data.agents), workflows: toRefs(data.workflows), ...(ui ? { ui } : {}), ...(artifact ? { artifact } : {}), ...(skill ? { skill } : {}), ...(data.services !== undefined ? { services: data.services } : {}) }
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
   * McpServer's `_registeredTools` keys — same reach-in `dispatchTool`
   * uses). `app_install` cross-checks every WORKFLOW.md `tool` step's id
   * against this set, listing every unknown one at once instead of
   * failing one step at a time deep into a run.
   */
  listRegisteredToolIds: () => Promise<string[]>
  /** Resolves an AGENT.md `model: role:<name>` at `app_run` time. */
  resolveModelRole?: ModelRoleResolver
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
  dispatchTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>
  /** Call a tool on an imported MCP server — backs `app_tool_call` for
   *  `imported:<alias>/<toolName>` ids (see `mcp_imported_call` in
   *  session-tools.ts, same `mcpProxy.callTool` underneath). Omitted →
   *  `app_tool_call` errors "not enabled" for those ids. */
  callImportedTool?: (alias: string, tool: string, args: Record<string, unknown>) => Promise<unknown>
  /** The session calling over this `/mcp` connection (`?callerSessionId=`,
   *  same trust rules as the other tools). `app_tool_call` hands it to a
   *  bundled TOOL.md driver as `AGENTPROTO_CALLER_SESSION_ID`. Absent ⇒ the
   *  operator, and no such variable. */
  callerSessionId?: string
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
  /** Skip the two checks that need a running daemon — every `tool` step id is
   *  a registered daemon tool, and the default agent adapter resolves. For
   *  `agentproto app install <dir>` with no daemon up: the record written is
   *  otherwise identical to the one `app_install {dir}` writes, and those two
   *  checks are redone by whoever runs the app. */
  readonly skipDaemonChecks?: boolean
  /** `workspaces.json` the app-owned workspace is registered in. Default `~/.agentproto/workspaces.json`. */
  readonly workspacesConfigPath?: string
  /** Allow re-pointing an already-installed app, whose current `dir` still
   *  exists, at a `dir` inside a linked git worktree. Default false: that
   *  install is refused ({@link APP_INSTALL_WORKTREE_REPOINT_REFUSED}),
   *  because the worktree is removed with its branch and the global record
   *  would then break the app for every caller. A first install, a re-install
   *  from the same dir, or one replacing a dir that is already gone is never
   *  refused. */
  readonly allowWorktreeRepoint?: boolean
  /**
   * Service-owner launcher (frozen `services:` semantics). Called after the
   * record is upserted and the app workspace registered, once per install,
   * for an app whose manifest declares `services`. Omitted ⇒ a `services:`
   * block is validated but no owners are spawned (e.g. the offline CLI
   * install, which has no daemon to spawn sessions on). The callback is
   * itself idempotent (`ensureAppServiceOwners`) so a reinstall does not
   * spawn a duplicate owner for a service already alive.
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
  | {
      ok: true
      record: Awaited<ReturnType<typeof appRegistry.upsertApp>>
      services?: AppServiceInstallReport
      /** `requires.apps` entries that do not hold yet; each grants nothing until it does. */
      unmetRequires?: UnmetRequirement[]
      /** Non-fatal install alerts (e.g. an existing app whose DATA.md is not readable yet). */
      warnings?: string[]
    }
  | { ok: false; error: string }
> {
  // `loadAppHandle` reads `ui.path` eagerly and throws when it's missing —
  // exactly the case a declared `ui.build` exists to recover from. Peek the
  // frontmatter first (no html read) and build BEFORE the real load, so a
  // missing-but-buildable bundle installs instead of failing.
  let uiPeek: Awaited<ReturnType<typeof peekAppUi>>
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

  if (!handle.id) {
    return { ok: false, error: "the app has no `id` — set one in defineApp()/APP.md frontmatter to install it." }
  }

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
    const missing = Object.keys(tools).filter(id => !registeredIds.has(id) && !appToolIds.has(id))
    if (missing.length > 0) missingByWorkflow[workflow.id] = missing
  }
  if (Object.keys(missingByWorkflow).length > 0) {
    return {
      ok: false,
      error: `unknown daemon tool id(s) referenced by workflow step(s) — would otherwise fail at STEP-DISPATCH time: ${JSON.stringify(missingByWorkflow)}`,
    }
  }

  const refs = await readAppRefs(dir)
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

  const ui = refs.ui
    ? {
        path: refs.ui.path,
        ...(handle.ui?.title !== undefined ? { title: handle.ui.title } : {}),
        ...(handle.ui?.description !== undefined ? { description: handle.ui.description } : {}),
        ...(handle.ui?.tools !== undefined ? { tools: handle.ui.tools } : {}),
        ...(handle.ui?.toolScope !== undefined ? { toolScope: handle.ui.toolScope } : {}),
        ...(handle.ui?.csp !== undefined ? { csp: handle.ui.csp } : {}),
        ...(handle.ui?.install !== undefined ? { install: handle.ui.install } : {}),
        ...(handle.ui?.build !== undefined && allowUiBuild ? { build: handle.ui.build } : {}),
        // OpenAI MCP-extensions carrier (plan W-B): the normalized,
        // app-validated `ui.extensions` block persists verbatim on the
        // installed record — `makeInstalledAppUiApps` (W-C) is the only
        // consumer. Frozen already by app; spread-cloned here so the
        // persisted shape stays a plain JSON-safe object (apps.json is
        // what actually freezes it). Apps without the block install
        // identically to before (plan I1).
        ...(handle.ui?.extensions !== undefined ? { extensions: handle.ui.extensions } : {}),
      }
    : undefined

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
    const skillFm = matter(skillSource).data as { name?: unknown; description?: unknown }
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

  const previous = appRegistry.getApp(handle.id)
  if (Object.keys(previous?.dataBindFingerprints ?? {}).length > 0 && previous?.dataDir !== dataDirResult.dataDir) {
    return { ok: false, error: "app_install: BIND_INCOMPATIBLE: move the existing data directory explicitly." }
  }
  let fingerprints: Record<string, string>
  try {
    fingerprints = (await resolveAppBindings({
      appId: handle.id,
      dataDir: dataDirResult.dataDir,
      declarations: handle.data?.binds,
      policy: configuredAppBinds(handle.id),
      previous: previous?.dataBindFingerprints,
    })).fingerprints
  } catch (error) {
    return { ok: false, error: `app_install: ${error instanceof Error ? error.message : String(error)}` }
  }

  const record = appRegistry.upsertApp({
    appId: handle.id,
    dir,
    dataDir: dataDirResult.dataDir,
    ...(handle.data?.binds?.length ? { dataBinds: handle.data.binds } : {}),
    ...(Object.keys(fingerprints).length ? { dataBindFingerprints: fingerprints } : {}),
    ...(dataConfig !== undefined ? { dataConfig } : {}),
    ...(handle.version ? { version: handle.version } : {}),
    ...(handle.name ? { name: handle.name } : {}),
    ...(handle.description ? { description: handle.description } : {}),
    agents: refs.agents,
    workflows: refs.workflows,
    unvalidatedAgentTools,
    ...(handle.requires ? { requires: handle.requires } : {}),
    ...(handle.appRequirements.length > 0 ? { requiresApps: handle.appRequirements } : {}),
    ...(handle.exposes.agents.length > 0 ||
    handle.exposes.workflows.length > 0 ||
    (handle.exposes.tools?.length ?? 0) > 0
      ? { exposes: handle.exposes }
      : {}),
    ...(handle.access ? { access: handle.access } : {}),
    ...(() => {
      const prev = appRegistry.getApp(handle.id)?.routineState
      const keep = Object.fromEntries(
        Object.entries(prev ?? {}).filter(([id]) => handle.routines?.some(r => r.id === id)),
      )
      return Object.keys(keep).length > 0 ? { routineState: keep } : {}
    })(),
    ...(handle.routines && handle.routines.length > 0
      ? { routines: handle.routines.map(r => ({ id: r.id, path: resolveRef(dir, r.path) })) }
      : {}),
    ...(handle.events && handle.events.length > 0 ? { events: handle.events } : {}),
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
    // example in code, without overwriting an existing file. Best-effort;
    // an unavailable root already reported above leaves the file missing
    // and the app shows up as "config not filled" in app_list, but never
    // fails to start.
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
  // service that fails to spawn is reported, never fails the install. An app
  // without `services` skips this entirely (byte-for-byte unchanged).
  let services: AppServiceInstallReport | undefined
  if (parsedServices.services.length > 0 && opts?.ensureServices) {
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

/** What an install reports about the app's services: spawn failures and,
 *  per exposed service, its public URL / auth / stability / tunnel state
 *  (AIP-53 host rule 2 and Exposure rules 4 and 6). */
export interface AppServiceInstallReport {
  errors?: Array<{ name: string; error: string }>
  exposures?: AppServiceExposure[]
}

function serviceInstallReport(result: EnsureAppServiceOwnersResult): AppServiceInstallReport | undefined {
  const report: AppServiceInstallReport = {
    ...(result.errors.length > 0 ? { errors: result.errors } : {}),
    ...(result.exposures !== undefined && result.exposures.length > 0 ? { exposures: result.exposures } : {}),
  }
  return Object.keys(report).length > 0 ? report : undefined
}

/** `{ unmetRequires }` for an app listing, recomputed from the registry; empty when every dependency holds. */
function unmetRequiresField(appRegistry: AppRegistry, app: InstalledApp): { unmetRequires?: UnmetRequirement[] } {
  const unmet = unmetRequires(appRegistry, app.requiresApps)
  return unmet.length > 0 ? { unmetRequires: unmet } : {}
}

/** `app_install`'s payload: the record, plus the service report and the unmet `requires.apps` when any. */
function installPayload(result: {
  record: object
  services?: AppServiceInstallReport
  unmetRequires?: UnmetRequirement[]
  warnings?: string[]
  importBinding?: { bound: string[]; warnings: string[] }
}): object {
  return {
    ...result.record,
    ...(result.importBinding && (result.importBinding.bound.length > 0 || result.importBinding.warnings.length > 0)
      ? { importBinding: result.importBinding }
      : {}),
    ...(result.services !== undefined ? { services: result.services } : {}),
    ...(result.unmetRequires !== undefined ? { unmetRequires: result.unmetRequires } : {}),
    ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
  }
}

/**
 * Re-resolve every `incomplete` registry record (a partial record written by
 * an older/foreign writer — see `normalizeInstalledApp`) from its app dir, so
 * it carries the full agents/workflows/ui refs again. The previous `dataDir`
 * is kept (`performInstall` prefers it). A record whose dir is gone, or that
 * no longer installs, stays flagged in `listIssues()` with the reason.
 * Returns the app ids that were repaired.
 */
export async function repairIncompleteApps(
  appRegistry: AppRegistry,
  listRegisteredToolIds: () => Promise<string[]>,
  resolveAgentAdapter?: AgentAdapterResolver,
): Promise<string[]> {
  const repaired: string[] = []
  for (const issue of appRegistry.listIssues()) {
    if (issue.kind !== "incomplete" || issue.appId === null || issue.dir === null) continue
    if (!existsSync(issue.dir)) continue
    const result = await performInstall(issue.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
      skipDaemonChecks: true,
    }).catch(() => ({ ok: false as const }))
    if (result.ok && result.record.appId === issue.appId) repaired.push(issue.appId)
  }
  return repaired
}

/** `path` is strictly below `root`. */
function isInside(path: string, root: string): boolean {
  const rel = relative(root, path)
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
}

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
    repaired.push(appId)
  }
  return repaired
}

const repairStarted = new WeakSet<AppRegistry>()

/** Result of the boot-time app-service re-ensure (`reensureInstalledAppServicesOnBoot`). */
export interface AppServiceBootReensureResult {
  /** Installed apps that declared a non-empty `services:` block. */
  apps: number
  /** Owners freshly spawned across those apps. */
  spawned: number
  /** Per-service failures, `"<appId>:<name>: <error>"` — surfaced, never thrown. */
  errors: string[]
}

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
function createServiceOwnerKiller(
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
    const prepareBindingEnv = () => serviceBindingEnvironment(
      input.bindings,
      name => defaultAppSecretSource().read(input.appId, name),
    )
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
        ...(Object.keys(input.bindings).length ? { prepareBindingEnv } : {}),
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
    // AIP-53 availability guard: a service start is a start, so it runs
    // behind the same guard as app_run - the app's data root and state root
    // (the service log lives under the state dir) must be the ones the host
    // knows, or no owner is spawned and nothing is created on the root. The
    // callers report the throw their own way (an install warns, the boot
    // re-ensure collects it per app, the periodic sweep retries when the
    // root comes back).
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
    const { bindings } = await resolveAppBindings({
      appId: app.appId,
      dataDir,
      declarations: app.dataBinds,
      policy: configuredAppBinds(app.appId),
      previous: app.dataBindFingerprints,
    })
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
    const killOwner = createServiceOwnerKiller(deps.registry, deps.killServiceOwner)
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

/**
 * Boot re-ensure of app-service owners (Orchestrator phase 1b item 2).
 * `app_install`'s `ensureServices` runs only on the install path, so a service
 * whose owner died with the previous daemon stays down until the next
 * reinstall. This force-replaces every recorded owner for every installed app
 * that declares `services:` (see `reensureAppServiceOwners` for why force, not
 * an `isOwnerAlive` check). Best-effort: a per-app failure is collected, never
 * thrown. The daemon boot path (serve.ts) calls this AFTER the session resume
 * passes, so it never races them for an owner session id.
 *
 * Deliberately NOT bucket-scoped, unlike the three sibling boot passes it
 * runs after (`reattachSandboxSessionsOnBoot` / `resumeSessionsOnBoot` /
 * `continueInterruptedOnBoot`, each threading an `isServed` predicate so a
 * daemon never touches another bucket's sessions): `deps.appRegistry` (the
 * installed-app registry, `~/.agentproto/apps.json`) and the app-service
 * store (`~/.agentproto/app-services.json`) carry no workspace/bucket field
 * to filter on — `InstalledApp` never has, and `ensureServices` already
 * iterates every installed app unfiltered on the pre-existing `app_install`
 * path this re-ensure mirrors. Apps and their declared services are
 * machine-global, single-daemon-owned state; running two daemons for
 * different buckets of the SAME machine against the same shared apps.json
 * would double-own a service's owner regardless of this pass.
 */
export async function reensureInstalledAppServicesOnBoot(
  deps: AppServiceEnsurerDeps & { appRegistry: AppRegistry },
): Promise<AppServiceBootReensureResult> {
  const ensureServices = buildAppServiceEnsurer(deps)
  let apps = 0
  let spawned = 0
  const errors: string[] = []
  for (const app of deps.appRegistry.listApps()) {
    let services: readonly AppService[]
    try {
      services = parseAppServices((await readAppRefs(app.dir)).services).services
    } catch {
      // Unreadable APP.md (dir moved/removed) — not this pass's job to repair.
      continue
    }
    if (services.length === 0) continue
    apps += 1
    try {
      const result = await ensureServices({ app, dir: app.dir, services, force: true })
      spawned += result.spawned.length
      for (const e of result.errors) errors.push(`${app.appId}:${e.name}: ${e.error}`)
      for (const x of result.exposures ?? []) {
        if (x.state === "error") errors.push(`${app.appId}:${x.name}: tunnel: ${x.error ?? "failed"}`)
      }
    } catch (err) {
      errors.push(`${app.appId}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { apps, spawned, errors }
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

  // Once per registry (this runs per MCP server instance): heal partial
  // records from disk without blocking the first request.
  if (
    !repairStarted.has(appRegistry) &&
    appRegistry.listIssues().some(i => i.kind === "incomplete" || i.kind === "dir-missing")
  ) {
    repairStarted.add(appRegistry)
    void repairIncompleteApps(appRegistry, listRegisteredToolIds, resolveAgentAdapter)
      .then(() =>
        repairWorktreeMissingApps(appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
          ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
        }),
      )
      .catch(() => {})
  }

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
  })

  interface RemoteCatalogEntryRef {
    entry: AppCatalogEntry
    origin: string
    catalogUrl: string
    stale: boolean
  }

  /** Every remote catalog entry (default source, then config/file sources),
   *  in precedence order, tagged with where it came from. Never throws: a
   *  failing source becomes a warning (and its disk-cached copy, or for the
   *  default source the embedded first-party list). */
  const loadRemoteCatalogEntries = async (
    refresh: boolean,
    fileSources: readonly { url: string }[] | undefined,
  ): Promise<{ remoteEntries: RemoteCatalogEntryRef[]; warnings: string[] }> => {
    let catalogConfig: { sources?: unknown; defaultSource?: unknown } | undefined
    try {
      catalogConfig = (await loadCatalogConfig()).catalog
    } catch {
      // unreadable config → default source + the catalog file's sources
    }
    const sources = resolveCatalogSources(fileSources, catalogConfig)
    const remote =
      sources.length > 0
        ? await remoteCatalog.fetchSources(sources, { refresh })
        : { entries: [], warnings: [], bySource: [] }
    const remoteEntries: RemoteCatalogEntryRef[] = []
    ;(remote.bySource ?? []).forEach((result, i) => {
      const src = sources[i]
      if (src === undefined) return
      if (src.origin === "default" && !result.ok) {
        // Default catalog unreachable and never cached: fall back to the
        // embedded first-party list so the listing is never empty of them.
        for (const entry of fallbackCatalogEntries) {
          remoteEntries.push({ entry, origin: "embedded", catalogUrl: src.url, stale: true })
        }
        return
      }
      for (const entry of result.entries) {
        remoteEntries.push({ entry, origin: src.origin, catalogUrl: src.url, stale: result.stale })
      }
    })
    return { remoteEntries, warnings: remote.warnings }
  }

  /** Swap a staged remote tree in at `<appsDir>/<slug>` and run the normal
   *  `performInstall` on it; a failed install puts the previous tree back. */
  const installStaged = async (
    staged: StagedApp,
    dataDir?: string,
    allowBuild?: boolean,
    catalogUrl?: string,
  ): Promise<Awaited<ReturnType<typeof performInstall>>> => {
    const target = join(appsDir, staged.slug)
    const appDir = staged.subdir === "" ? target : join(target, staged.subdir)
    const previousDataDir = appRegistry.listApps().find(a => a.dir === appDir)?.dataDir
    let swap: Awaited<ReturnType<typeof swapInStaged>>
    try {
      swap = await swapInStaged({
        tmpDir: staged.tmpDir,
        target,
        ...(previousDataDir !== undefined ? { previousDataDir } : {}),
      })
    } catch (err) {
      await staged.discard()
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    let result: Awaited<ReturnType<typeof performInstall>>
    try {
      result = await performInstall(appDir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
        ...(dataDir !== undefined ? { dataDir } : {}),
        ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
        source: staged.source,
        // Only a git source may build, and only with explicit consent.
        allowUiBuild: staged.source.kind === "git" && allowBuild === true,
        ...(catalogUrl !== undefined ? { catalogUrl } : {}),
        ensureServices,
      })
    } catch (err) {
      await swap.rollback()
      throw err
    }
    if (!result.ok) {
      await swap.rollback()
      return result
    }
    await swap.commit()
    return result
  }

  const stageFromUrl = (input: { url: string; ref?: string; subdir?: string; sha?: string; sha256?: string }): Promise<StagedApp> =>
    isAgentappUrl(input.url)
      ? stageAgentApp({ appsDir, url: input.url, ...(input.sha256 !== undefined ? { expectedSha256: input.sha256 } : {}) })
      : stageGitApp({
          appsDir,
          url: input.url,
          ...(input.ref !== undefined ? { ref: input.ref } : {}),
          ...(input.subdir !== undefined ? { subdir: input.subdir } : {}),
          ...(input.sha !== undefined ? { expectedSha: input.sha } : {}),
        })

  server.tool(
    "app_install",
    "Install an @agentproto/app app. Exactly one source: `{dir}` — an emitted app " +
      "directory on disk (`<dir>/.agentproto/APP.md`, see `defineApp().emit(dir)`); " +
      "`{url, ref?, subdir?}` — a git repo (shallow-cloned into `<daemon state dir>/apps/<slug>`, " +
      "the installed commit pinned in `source.sha`); `{url}` ending in `.agentapp` — a packed " +
      "bundle fetched over https/file (digest-verified, pinned in `source.sha256`); `{file}` — a " +
      "local `.agentapp` path. " +
      "Integrity: pass the expected `sha` (git commit) or `sha256` (bundle digest, as in a catalog entry) " +
      "and any mismatch is refused before anything is installed. A remote app's `ui.build` command is NOT " +
      "run unless `allowBuild: true` (git only; a `.agentapp` never builds) — without it the UI bundle must " +
      "already be in the source. " +
      "Remote installs are kept current with `app_resync`. A `requires.apps[].tools` name the installed " +
      "provider does not expose refuses the install; a provider that is missing or unmet does not, and is " +
      "reported in `unmetRequires` (reason not-installed, version-mismatch or tool-not-exposed). Validates every " +
      "WORKFLOW.md `tool` step's id against the daemon's dispatchable tools (missing " +
      "ids are reported ALL at once, instead of failing one at a time at " +
      "STEP-DISPATCH time). Agent-" +
      "declared tool refs (workspace tools like `read_file`) are the adapter's own " +
      "business and are never validated here — see `unvalidatedAgentTools` on the " +
      "result. Re-installing the same appId upserts (and keeps its existing " +
      "`dataDir` unless a new one is passed); a failed remote re-install leaves the " +
      "previous install untouched.",
    {
      dir: z.string().optional().describe("Absolute path to the app's directory (local install)."),
      url: z
        .string()
        .optional()
        .describe("Git URL (https://…, git@…, file://…) or a .agentapp URL (https://…/x.agentapp, file:///…/x.agentapp)."),
      ref: z.string().optional().describe("Git branch or tag to install (with a git `url`). Default: the remote HEAD."),
      subdir: z.string().optional().describe("Path of the app inside the git repo (with a git `url`). Default: the repo root."),
      file: z.string().optional().describe("Absolute path to a local .agentapp bundle."),
      sha: z.string().optional().describe("Expected git commit (full sha) for a git `url`. Install is refused on mismatch."),
      sha256: z
        .string()
        .optional()
        .describe("Expected `.agentapp` digest (manifest sha256, as in a catalog entry) for a bundle `url`/`file`. Refused on mismatch."),
      allowBuild: z
        .boolean()
        .optional()
        .describe("Git `url` only: allow running the app's APP.md `ui.build` shell command from the cloned repo. Default false."),
      catalogUrl: z
        .string()
        .optional()
        .describe(
          "Remote installs only: URL of the catalog this install comes from (the entry's `catalogUrl` in " +
            "`app_catalog`). Recorded as `source.catalogId` so `app_updates` / `app_resync` follow that catalog's entry.",
        ),
      repoint: z
        .boolean()
        .optional()
        .describe(
          "`dir` installs only: allow re-pointing an app that is already installed from a live dir at a `dir` " +
            "inside a linked git worktree. Default false (refused: the worktree is removed with its branch).",
        ),
      dataDir: z
        .string()
        .optional()
        .describe(
          "Where the app's durable data (`app_data_*`) lives. Absolute or `~`-relative; a " +
            "relative path is taken relative to `dir`. Wins over every other source. The default " +
            "chain: the operator's `apps.dataDirs.<appId>` config key, else the previously " +
            "installed dataDir, else `<data root>/<encoded appId>` — the data root being " +
            "`apps.dataRoot`, else $AGENTPROTO_APP_DATA_ROOT, else `<daemon state dir>/app-data`.",
        ),
    },
    async rawInput => {
      const present = Object.fromEntries(Object.entries(rawInput).filter(([, v]) => v !== undefined))
      const parsed = appInstallInputSchema.safeParse(present)
      if (!parsed.success) return errorResult(`app_install: ${APP_INSTALL_EXCLUSIVE_ERROR}`)
      const input = parsed.data
      if ("dir" in input) {
        const result = await performInstall(input.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
          ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
          ...(input.repoint === true ? { allowWorktreeRepoint: true } : {}),
          ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
          ensureServices,
        })
        if (!result.ok) return errorResult(`app_install: ${result.error}`)
        const importBinding = await bindImportsAfterInstall(result.record)
        opts.onAppsChanged?.()
        return textResult(installPayload({ ...result, ...(importBinding ? { importBinding } : {}) }))
      }
      if ("url" in input && isAgentappUrl(input.url)) {
        if (input.ref !== undefined || input.subdir !== undefined || input.sha !== undefined) {
          return errorResult("app_install: `ref`/`subdir`/`sha` only apply to git URLs, not a .agentapp (use `sha256`).")
        }
        if (input.allowBuild !== undefined) {
          return errorResult("app_install: `allowBuild` only applies to git URLs — a .agentapp never runs ui.build.")
        }
      }
      if ("url" in input && !isAgentappUrl(input.url) && input.sha256 !== undefined) {
        return errorResult("app_install: `sha256` only applies to a .agentapp; pin a git URL with `sha`.")
      }
      let staged: StagedApp
      try {
        staged =
          "file" in input
            ? await stageAgentApp({
                appsDir,
                file: input.file,
                ...(input.sha256 !== undefined ? { expectedSha256: input.sha256 } : {}),
              })
            : await stageFromUrl(input)
      } catch (err) {
        return errorResult(`app_install: ${err instanceof Error ? err.message : String(err)}`)
      }
      const result = await installStaged(
        staged,
        input.dataDir,
        "url" in input ? input.allowBuild : undefined,
        input.catalogUrl,
      )
      if (!result.ok) return errorResult(`app_install: ${result.error}`)
      const importBinding = await bindImportsAfterInstall(result.record)
      opts.onAppsChanged?.()
      return textResult(installPayload({ ...result, ...(importBinding ? { importBinding } : {}) }))
    },
  )

  server.tool(
    "app_resync",
    "An app installed from a catalog (`source.catalogId`) follows that catalog's current entry: a newer release (different digest/commit, version not lower) is staged from the entry's own URL and verified against its digest. " +
      "Re-check an app installed from git or a `.agentapp` against its source and reinstall it if " +
      "the source moved. Git: `git ls-remote` for the installed `ref` vs the pinned `source.sha`. " +
      "`.agentapp`: re-download and compare the bundle's verified `sha256` with the pinned one. " +
      "Returns `{changed:false}` when current, `{changed:true, from, to}` after a reinstall " +
      "(data dir kept). Apps installed from a local `dir` have no source to resync.",
    { appId: z.string() },
    async input => {
      const app = appRegistry.getApp(input.appId)
      if (!app) return errorResult(`app_resync: no installed app "${input.appId}".`)
      const source = app.source
      if (source === undefined || source.kind === "local") {
        return errorResult(
          `app_resync: app "${input.appId}" was installed from a local dir — nothing to resync (re-run app_install).`,
        )
      }
      try {
        // Catalog-tracked apps follow their catalog's entry: a versioned bundle
        // URL never changes content, so re-downloading the pinned URL alone
        // would never see a new release.
        const catalogRef = source.catalogId
        if (catalogRef !== undefined) {
          const { remoteEntries } = await loadRemoteCatalogEntries(true, (await loadAppCatalogFile(opts.catalogPath)).sources)
          const tracked = remoteEntries.find(r => r.catalogUrl === catalogRef.url && r.entry.appId === catalogRef.appId)
          if (tracked !== undefined && !tracked.stale) {
            if (!isCatalogUpdate(app, tracked.entry)) {
              return textResult({ appId: input.appId, changed: false, catalogUrl: tracked.catalogUrl })
            }
            const fromPin = source.kind === "git" ? source.sha : source.sha256
            const es = tracked.entry.source
            let catalogStaged: StagedApp
            if (es.kind === "agentapp") {
              catalogStaged = await stageAgentApp({ appsDir, url: es.url, expectedSha256: es.sha256 })
            } else if (es.kind === "git") {
              catalogStaged = await stageGitApp({
                appsDir,
                url: es.url,
                ...(es.ref !== undefined ? { ref: es.ref } : {}),
                ...(es.subdir !== undefined ? { subdir: es.subdir } : {}),
                expectedSha: es.sha,
              })
            } else {
              return errorResult(`app_resync: catalog entry for "${input.appId}" has no remote source.`)
            }
            const updated = await installStaged(
              catalogStaged,
              undefined,
              source.kind === "git" && app.ui?.build !== undefined,
              catalogRef.url,
            )
            if (!updated.ok) return errorResult(`app_resync: ${updated.error}`)
            const importBinding = await bindImportsAfterInstall(updated.record)
            opts.onAppsChanged?.()
            const nextPin = updated.record.source
            return textResult({
              appId: updated.record.appId,
              changed: true,
              from: fromPin,
              to: nextPin?.kind === "git" ? nextPin.sha : nextPin?.kind === "agentapp" ? nextPin.sha256 : fromPin,
              catalogUrl: tracked.catalogUrl,
              ...(updated.record.version !== undefined ? { version: updated.record.version } : {}),
              ...(importBinding && importBinding.warnings.length > 0 ? { importBinding } : {}),
            })
          }
          // Catalog unreachable/stale or entry gone: fall back to the pinned source below.
        }
        let staged: StagedApp
        let from: string
        if (source.kind === "git") {
          from = source.sha
          const remote = await remoteGitSha(source.url, source.ref)
          if (remote === source.sha) return textResult({ appId: input.appId, changed: false })
          staged = await stageGitApp({
            appsDir,
            url: source.url,
            ...(source.ref !== undefined ? { ref: source.ref } : {}),
            ...(source.subdir !== undefined ? { subdir: source.subdir } : {}),
          })
        } else {
          from = source.sha256
          staged = await stageAgentApp({ appsDir, url: source.url })
          if (staged.source.kind === "agentapp" && staged.source.sha256 === source.sha256) {
            await staged.discard()
            return textResult({ appId: input.appId, changed: false })
          }
        }
        // A git app keeps building only if it was installed with consent —
        // recorded as `ui.build` surviving on the record (performInstall drops
        // it otherwise). A bundle never builds.
        const result = await installStaged(
          staged,
          undefined,
          source.kind === "git" && app.ui?.build !== undefined,
          source.catalogId?.url,
        )
        if (!result.ok) return errorResult(`app_resync: ${result.error}`)
        const importBinding = await bindImportsAfterInstall(result.record)
        opts.onAppsChanged?.()
        const next = result.record.source
        const to = next?.kind === "git" ? next.sha : next?.kind === "agentapp" ? next.sha256 : from
        return textResult({
          appId: result.record.appId,
          changed: true,
          from,
          to,
          ...(importBinding && importBinding.warnings.length > 0 ? { importBinding } : {}),
        })
      } catch (err) {
        return errorResult(`app_resync: ${err instanceof Error ? err.message : String(err)}`)
      }
    },
  )

  server.tool(
    "app_updates",
    "Check installed apps that came from a catalog (`app_install {catalogUrl}`, recorded as " +
      "`source.catalogId`) against that catalog's current entry, without installing anything. " +
      "Returns `{ updates: [{appId, from, to, catalogUrl, stale?}], upToDate, notListed, untracked }`: " +
      "an entry is an update when its pin (bundle sha256 / git commit) differs and its version is " +
      "not lower than the installed one; `notListed` = the catalog no longer lists the app (or is " +
      "unreachable); `untracked` = remote installs not tied to a catalog (check those with " +
      "`app_resync`). Apply an update with `app_resync {appId}`. An app installed under an id " +
      "that a catalog entry `replaces` (a renamed app) is offered that entry as an update, " +
      "tracked or not: the update then carries `replacedBy` (the new appId, not installed yet). " +
      "Install it with `app_install` (`catalogUrl` + `appId: replacedBy`); `app_resync` cannot " +
      "move an app to a new id, and the old install's data folder is not carried over.",
    {
      appId: z.string().optional().describe("Only check this app."),
      refresh: z.boolean().optional().describe("Bypass the 5-minute in-memory catalog cache."),
    },
    async input => {
      const apps = appRegistry
        .listApps()
        .filter(a => a.source !== undefined && a.source.kind !== "local")
        .filter(a => input.appId === undefined || a.appId === input.appId)
      if (input.appId !== undefined && apps.length === 0) {
        return errorResult(`app_updates: no app "${input.appId}" installed from git or a .agentapp.`)
      }
      const tracked = apps.filter(a => a.source !== undefined && a.source.kind !== "local" && a.source.catalogId !== undefined)
      const { remoteEntries, warnings } =
        apps.length > 0
          ? await loadRemoteCatalogEntries(input.refresh === true, (await loadAppCatalogFile(opts.catalogPath)).sources)
          : { remoteEntries: [], warnings: [] as string[] }
      const updates: Array<Record<string, unknown>> = []
      const upToDate: string[] = []
      const notListed: string[] = []
      // A catalog entry that `replaces` this installed id (renamed app) and is
      // not installed itself: offered as the update. Same catalog first.
      const replacementFor = (appId: string, catalogUrl?: string) => {
        const candidates = remoteEntries.filter(
          r => catalogEntryReplaces(r.entry).includes(appId) && appRegistry.getApp(r.entry.appId) === undefined,
        )
        return candidates.find(r => r.catalogUrl === catalogUrl) ?? candidates[0]
      }
      const replacementUpdate = (app: InstalledApp, rep: NonNullable<ReturnType<typeof replacementFor>>) => {
        const src = app.source
        const es = rep.entry.source
        updates.push({
          appId: app.appId,
          replacedBy: rep.entry.appId,
          from:
            src?.kind === "agentapp"
              ? { version: src.version, sha256: src.sha256 }
              : { ...(app.version !== undefined ? { version: app.version } : {}), ...(src?.kind === "git" ? { sha: src.sha } : {}) },
          to:
            es.kind === "agentapp"
              ? { version: es.version, sha256: es.sha256, url: es.url }
              : es.kind === "git"
                ? { ...(rep.entry.version !== undefined ? { version: rep.entry.version } : {}), sha: es.sha, url: es.url }
                : {},
          catalogUrl: rep.catalogUrl,
          ...(rep.stale ? { stale: true } : {}),
        })
      }
      for (const app of tracked) {
        const src = app.source
        if (src === undefined || src.kind === "local" || src.catalogId === undefined) continue
        const ref = src.catalogId
        const hit = remoteEntries.find(r => r.catalogUrl === ref.url && r.entry.appId === ref.appId)
        const rep = replacementFor(app.appId, ref.url)
        // The old id still listed: the usual pin comparison. Gone from the
        // catalog but replaced: offer the replacement.
        if (hit === undefined && rep !== undefined) {
          replacementUpdate(app, rep)
          continue
        }
        if (hit === undefined) {
          notListed.push(app.appId)
          continue
        }
        if (!isCatalogUpdate(app, hit.entry)) {
          upToDate.push(app.appId)
          continue
        }
        const es = hit.entry.source
        updates.push({
          appId: app.appId,
          from:
            src.kind === "agentapp"
              ? { version: src.version, sha256: src.sha256 }
              : { ...(app.version !== undefined ? { version: app.version } : {}), sha: src.sha },
          to:
            es.kind === "agentapp"
              ? { version: es.version, sha256: es.sha256, url: es.url }
              : es.kind === "git"
                ? { ...(hit.entry.version !== undefined ? { version: hit.entry.version } : {}), sha: es.sha, url: es.url }
                : {},
          catalogUrl: hit.catalogUrl,
          ...(hit.stale ? { stale: true } : {}),
        })
      }
      const untracked: string[] = []
      for (const a of apps) {
        if (tracked.includes(a)) continue
        const rep = replacementFor(a.appId)
        if (rep !== undefined) {
          replacementUpdate(a, rep)
        } else untracked.push(a.appId)
      }
      const result = textResult({ updates, upToDate, notListed, untracked }) as {
        content: { type: "text"; text: string }[]
      }
      if (warnings.length > 0) result.content.push({ type: "text", text: JSON.stringify({ warnings }) })
      return result
    },
  )

  const compactAppListItem = (
    app: InstalledApp & {
      dataDir: string
      dirMissing: boolean
      operatorReadGrants?: string[]
      registryProblems?: string[]
      configPending?: boolean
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
    ...(app.configPending ? { configPending: true } : {}),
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
      return appRegistry.listApps().map(app => ({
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
      }))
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
            "prefix). Given: used for every agent and recorded on the run + each session.",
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
        await assertAppStartable(appRegistry, installed)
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

      const sessions: { agentId: string; sessionId: string }[] = []
      const errors: { agentId: string; error: string }[] = []
      const spawnOne = async (
        agentId: string,
      ): Promise<{ agentId: string; sessionId: string } | null> => {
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

        let adapterSlug: string
        let harnessSlug: string
        if (callerAdapter === undefined) {
          const resolved = resolveAgentSpawnAdapter(loaded.model, loaded.metadata, model)
          if (resolved === undefined) {
            // No metadata adapter/harness and no model route — fail THIS
            // agent like any other spawn failure, never a silent
            // mastra-agent fallback the author never asked for.
            errors.push({ agentId, error: noAdapterError(agentId) })
            return null
          }
          adapterSlug = resolved
          harnessSlug = resolved
        } else {
          adapterSlug = callerAdapter
          harnessSlug = callerHarness ?? callerAdapter
        }
        if (runAdapter === undefined) {
          runAdapter = adapterSlug
          runHarness = harnessSlug
        }

        const projected = projectAgentToSpawn(loaded, await capsFor(adapterSlug), model, { importFiltersApplied: true })
        const spawnModel = projected.model
        // Only the PREFIX rides the prompt (no-channel adapter); a channel
        // adapter's text goes through `appendSystemPrompt` instead, so it
        // never duplicates here.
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
            ...(projected.options ? { options: projected.options } : {}),
            ...(projected.skills ? { skills: projected.skills } : {}),
            ...(projected.tools ? { allowTools: projected.tools } : {}),
            ...(Object.keys(importFilters).length > 0 ? { importToolFilters: importFilters } : {}),
            ...(projected.systemPrompt !== undefined
              ? { appendSystemPrompt: projected.systemPrompt }
              : {}),
            ...(projected.warnings.length > 0 ? { harnessWarnings: projected.warnings } : {}),
            ...(input.access ? { access: input.access } : {}),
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
          return { agentId, sessionId: result.descriptor.id }
        }
        errors.push({ agentId, error: result.message })
        return null
      }

      const waitForTerminal = opts.waitForSessionTerminal ?? ((sessionId: string) =>
        waitForSessionTerminal(registry, sessionId))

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
          void continueSequence().catch(err => {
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

        // B — sequential orchestration: spawn one-at-a-time, each awaited to a
        // terminal state before the next spawns, all under ONE appRunId.
        for (const agentId of sequence) {
          const spawned = await spawnOne(agentId)
          if (!spawned) continue
          sessions.push(spawned)
          await waitForTerminal(spawned.sessionId)
        }
        const run = appRegistry.createRun({
          appId: app.appId,
          sessions,
          ...reportedRunner(),
          ...(model !== undefined ? { model } : {}),
        })
        appRegistry.endRun(run.appRunId, {
          status: errors.length > 0 ? "failed" : "succeeded",
          ...(errors.length > 0 ? { error: errors.map(e => `${e.agentId}: ${e.error}`).join("; ") } : {}),
        })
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
      "slim {agentId, sessionId, status} instead of the full session descriptor, " +
      "and each workflowRuns entry omits step outputs / gate-report bodies — pass " +
      "`full: true` for everything. `dirMissing: true` is present when the app's " +
      "installed `dir` no longer exists on disk.",
    { appRunId: z.string(), full: z.boolean().optional().describe("Include full session descriptors and workflow-run step outputs. Defaults to false (compact).") },
    async input => {
      const run = appRegistry.getRun(input.appRunId)
      if (!run) return errorResult(`app_status: no app run "${input.appRunId}".`)
      const app = appRegistry.getApp(run.appId)
      const descriptors = run.sessions.map(s => ({ ...s, descriptor: registry.get(s.sessionId) }))
      const sessions = input.full === true
        ? descriptors
        : descriptors.map(s => ({ agentId: s.agentId, sessionId: s.sessionId, status: s.descriptor?.status }))
      const allWorkflowRuns =
        workflowRunner && app
          ? workflowRunner.list().filter(r => app.workflows.some(w => w.id === r.workflowId))
          : []
      // AIP-58 §2 terminal-state reconciliation (F8/F14): a concurrent run's
      // STORED status is only ever flipped by `app_stop` or the liveness
      // sweep (see `sweepAppRuns`), so a run whose sessions (and any
      // workflow runs it owns) have all reached a terminal fate would
      // otherwise report "running" forever. Reconcile lazily here (never
      // persisted — the sweep is the sole writer) so a poll between sweep
      // ticks still reads truthfully.
      const ownWorkflowRunStatuses = allWorkflowRuns
        .filter(r => r.appRunId === run.appRunId)
        .map(r => r.status)
      const reconciled =
        run.status !== "running"
          ? { status: run.status }
          : reconcileAppRunStatus({
              sessions: descriptors.map(s => ({ status: s.descriptor?.status })),
              workflowRunStatuses: ownWorkflowRunStatuses,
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
      "Validates that all `requires` dependencies are already applied to the same scope. " +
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

      if (!installed && input.dir) {
        const installResult = await performInstall(input.dir, appRegistry, listRegisteredToolIds, resolveAgentAdapter, {
          ...(input.dataDir !== undefined ? { dataDir: input.dataDir } : {}),
          ...(opts.workspacesConfigPath !== undefined ? { workspacesConfigPath: opts.workspacesConfigPath } : {}),
          ensureServices,
        })
        if (!installResult.ok) return errorResult(`app_apply: ${installResult.error}`)
        installed = installResult.record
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
        if (dep.version === undefined) continue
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
    "Remove an app from a scope. Refuses if another applied app in the same scope requires this one.",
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
    appRegistry,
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
      performAppToolCall(appRegistry, input, {
        signal: extra.signal,
        approvalTimeoutMs: opts.approvalTimeoutMs,
        ...(dispatchTool ? { dispatchTool } : {}),
        ...(callImportedTool ? { callImportedTool } : {}),
        ...(opts.callerSessionId ? { caller: { sessionId: opts.callerSessionId } } : {}),
        ...(opts.approvals ? { approvals: opts.approvals } : {}),
        ...(opts.toolApprovalPolicy ? { toolApprovalPolicy: opts.toolApprovalPolicy } : {}),
      }),
  )

  server.tool(
    "app_call",
    "Call a workflow an installed provider app exposes, on behalf of an installed consumer app — " +
      "the app→app call mechanism. The caller must declare the provider in `requires.apps`, and the " +
      "dependency entry's `workflows` allowlist must name the workflow; the provider must list it in " +
      "`exposes.workflows`, and its installed version must satisfy the dependency's `version` range " +
      "when both are set. The workflow then runs through the same runner path as `workflow_run_file` " +
      "and the call awaits its result under a bounded timeout. " +
      "TRUST MODEL: the daemon is local-trust — `callerAppId` is a declaration check, NOT a security " +
      "boundary; any local process can name any installed caller, and apps are not isolated from " +
      "each other. The AIP-53 availability guard applies to the provider: its data and state roots " +
      "must carry the markers the host knows, or the call is refused (`data-unavailable`) and " +
      "nothing is created. Errors carry a distinct errorCode (caller-not-installed / not-declared / " +
      "workflow-not-allowed / provider-not-installed / data-unavailable / workflow-not-exposed / " +
      "version-mismatch / workflow-failed / timeout).",
    {
      callerAppId: z.string().describe("The installed consumer app making the call."),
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
          "Bounded wait for the workflow to finish, in milliseconds. Default 60000, capped at 300000.",
        ),
    },
    async input => {
      const result = await performAppCall(appRegistry, input, {
        ...(workflowRunner ? { workflowRunner } : {}),
      })
      if (!result.ok) return errorResult(result.error)
      return textResult({ ok: true, output: result.output, runId: result.runId, durationMs: result.durationMs })
    },
  )

  server.tool(
    "app_uninstall",
    "Remove an installed app's record. Refuses if the app is applied to any scope " +
      "(unapply first via app_unapply) or has a running app_run (stop it first via app_stop).",
    { appId: z.string() },
    async input => {
      const applied = appRegistry.listApplied().filter(m => m.appId === input.appId)
      if (applied.length > 0) {
        return errorResult(
          `app_uninstall: app "${input.appId}" is applied to scope(s) ` +
            `${applied.map(m => m.scopeId).join(", ")} — unapply from scopes first.`,
        )
      }

      const runningRuns = appRegistry
        .listRuns()
        .filter(r => r.appId === input.appId && r.status === "running")
      if (runningRuns.length > 0) {
        return errorResult(
          `app_uninstall: app "${input.appId}" has running app_run(s) ` +
            `${runningRuns.map(r => r.appRunId).join(", ")} — stop app runs first.`,
        )
      }

      const removed = appRegistry.removeApp(input.appId)
      if (!removed) {
        return errorResult(`app_uninstall: no installed app "${input.appId}".`)
      }
      // Devices keep no access to a removed app (one left with nothing is revoked).
      getDeviceAccessStore().dropApp(input.appId)
      // Kill every service owner (session + recorded pid) and drop its
      // ownership record — otherwise a reinstall spawns a second owner for a
      // service still running from the old install.
      const killedServices = await removeAppServiceOwners({
        store: serviceStore,
        appId: removed.appId,
        killOwner: createServiceOwnerKiller(registry, opts.killServiceOwner),
        ...(opts.serviceExposer ? { exposer: opts.serviceExposer } : {}),
      })
      await unregisterAppWorkspace(removed.appId, opts.workspacesConfigPath)
      if (opts.importStore) {
        await releaseAppImportBinding(opts.importStore, removed.appId).catch(err =>
          console.warn(`[app-imports] could not release imports of "${removed.appId}": ${err instanceof Error ? err.message : String(err)}`),
        )
      }
      opts.onAppsChanged?.()
      return textResult({ appId: removed.appId, ...(killedServices.length > 0 ? { services: killedServices } : {}) })
    },
  )

  server.tool(
    "app_catalog",
    "List browsable apps from the catalog file (default `~/.agentproto/app-catalog.json`, " +
      "tolerates a missing file), merged with installed-app status — every entry reports " +
      "`installed`, `hasUi`, `hasArtifact`, and `hasSkill`. Remote catalogs (`app-catalog/v1`) " +
      "are appended after local entries, deduped by `appId` (first wins): the default public " +
      "catalog first (config `catalog.defaultSource`, `false` turns it off), then config " +
      "`catalog.sources` (else `sources` in the catalog file) — extra sources ADD to the default " +
      "one. Remote entries carry `source` (for `app_install`), `origin` (default|config|file|" +
      "embedded), `catalogUrl`, the optional v1 fields (version, tier, icon, publisher, publisherUrl, license, " +
      "requires, minAgentprotoVersion, featured, replaces), and `stale: true` when served from the disk " +
      "cache (or, for the default catalog when it was never reachable, from the embedded " +
      "first-party list). A failing source is reported in a trailing `{ warnings: [...] }` " +
      "content block, never as an error. Installed apps absent from the catalog are included " +
      "too, as are the always-on builtin panels (category `builtin`).",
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

      const { remoteEntries, warnings: remoteWarnings } = await loadRemoteCatalogEntries(
        input.refresh === true,
        catalog.sources,
      )

      for (const { entry, origin, catalogUrl, stale } of remoteEntries) {
        if (seen.has(entry.appId)) continue
        seen.add(entry.appId)
        const installed = installedById.get(entry.appId)
        const name = entry.name ?? installed?.name
        const description = entry.description ?? installed?.description
        const installedCatalog =
          installed?.source !== undefined && installed.source.kind !== "local" ? installed.source.catalogId : undefined
        const updateAvailable =
          installed !== undefined &&
          installedCatalog !== undefined &&
          installedCatalog.url === catalogUrl &&
          isCatalogUpdate(installed, entry)
        entries.push({
          appId: entry.appId,
          ...(name ? { name } : {}),
          ...(description ? { description } : {}),
          ...(entry.category ? { category: entry.category } : {}),
          source: entry.source,
          ...(entry.placement ? { placement: entry.placement } : {}),
          ...(entry.version ? { version: entry.version } : {}),
          ...(entry.tier ? { tier: entry.tier } : {}),
          ...(entry.icon ? { icon: entry.icon } : {}),
          ...(entry.publisher ? { publisher: entry.publisher } : {}),
          ...(entry.publisherUrl ? { publisherUrl: entry.publisherUrl } : {}),
          ...(entry.license ? { license: entry.license } : {}),
          ...(entry.requires ? { requires: entry.requires } : {}),
          ...(entry.minAgentprotoVersion ? { minAgentprotoVersion: entry.minAgentprotoVersion } : {}),
          ...(entry.featured ? { featured: true } : {}),
          ...(entry.replaces !== undefined ? { replaces: entry.replaces } : {}),
          origin,
          catalogUrl,
          ...(stale ? { stale: true } : {}),
          installed: installed !== undefined,
          ...(updateAvailable ? { updateAvailable: true, installedVersion: installed?.version } : {}),
          hasUi: installed?.ui !== undefined,
          hasArtifact: installed?.artifact !== undefined,
          hasSkill: installed?.skill !== undefined,
        })
      }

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

      // Builtin panels (sessions-panel, agents-overview, bureau-sessions,
      // session-story, live-session) — always present, no app_install
      // step, never persisted to ~/.agentproto/apps.json.
      entries.push(...builtinPanelCatalogEntries().map(e => ({ ...e })))

      // Entries stay the first content block (a bare JSON array) so existing
      // clients keep parsing; warnings ride in a second block only when present.
      const result = textResult(entries) as { content: { type: "text"; text: string }[] }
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
      const skillFm = matter(skillSource).data as { name?: unknown; description?: unknown }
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
