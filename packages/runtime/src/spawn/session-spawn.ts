/**
 * Shared `agent_start` spawn logic — orchestrator scoped sub-gateway
 * minting, `mcpServers` merge, hermes default-mcpServers safety net,
 * depth/quota checks. Extracted from `agent-tools.ts` (the MCP tool)
 * so the HTTP route can reuse it without re-implementing (and
 * re-drifting from) the same behaviour.
 */

import { AutomaticAccessPending } from "../lifecycle/automatic-access.js"
import { costCapFields, type CostCapFields } from "../sessions/cost-cap.js"
import { resolveSpawnIntake, resolveSpawnCloudAndPresets, resolveSpawnCwd, resolveSpawnWorktreeAndAgent } from "./session-spawn/spawn-steps-intake.js"
import { resolveSpawnRoleAndGates, resolveSpawnMcpMounts } from "./session-spawn/spawn-steps-gates.js"
import { resolveSpawnBrowserSkillsAndMemory, resolveSpawnBillingAuth, composeSpawnPrompt, claimSpawnIdempotency } from "./session-spawn/spawn-steps-launch.js"
import { deviceTargetFromSpec, worktreeSetupLogPath, provisionBoundsOf, findWorktreeLabelCwdCollision, cleanAgentLines, accessSlotOf, composedPreamble, workflowOwnerMeta, spawnAdmissionOutcome } from "./session-spawn/spawn-helpers.js"
export { type SpawnClaim, gcSpawnClaims, cleanAgentLines, deviceContractLine, type SandboxOrchestratorForward, narrowSandboxOrchestratorForward } from "./session-spawn/spawn-helpers.js"
import type { SpawnContext } from "./session-spawn/spawn-context.js"
import { AccessProfileAuthResult, adapterNotResolvedRefusal, spawnFailureMessage, resolveAccessProfileAuth, BuildOrchestratorMcp } from "./session-spawn/profile-auth.js"
import { delegationReachFor, shouldInjectDaemonSelfMount, buildDaemonSelfMountEntry, stampDaemonCallerSessionId, stripSessionTokenHeaders, withSessionToken, mountImports, importFiltersSkipReason, importMountsForToolFilters, resolveMcpCredentialHeaders } from "./session-spawn/mcp-mounts.js"
import { bootSandboxAgentSession, type SandboxBootResult } from "./session-spawn/sandbox-boot.js"
import { rungRowCleanup } from "./session-spawn/rung-rows.js"
import { sandboxAuthFromResolved, resolveEffectiveCommandSandbox } from "./session-spawn/sandbox.js"
import { recordSpawnRequest } from "../handoff/spawn-request.js"
import type { AcpMcpServer } from "@agentproto/acp"; import { waitPromptSendOpts } from "../messaging/turn-origin.js"
import { type SandboxMode } from "@agentproto/command-sandbox"
import { adapterProviderField } from "../model-wire.js"
import { trackWorktreeProvision } from "../host/process-stats.js"
import { adapterConfigDirFor, SESSION_ID_ENV, WORKSPACE_SLUG_ENV, PARENT_SESSION_ID_ENV, APP_ID_ENV, APP_AGENT_META_KEY, APP_DATA_DIR_ENV, APP_DATA_DIR_META_KEY, sandboxEcho, type AgentSessionLike, type CommandSandboxEcho, type SessionsRegistry, type SessionDescriptor, type RestartPolicy } from "../sessions/contract.js"
import { isNativeToolsRefusal, nativeToolsStart } from "../tools/native-tools/enforce.js"
import { CLOUD_SESSION_META_FILE_ENV, cloudMetaOf, cloudSessionMetaFilePath, encodeCloudSessionMeta, watchCloudSessionMeta, type CloudSessionMeta } from "@agentproto/cloud-agent"
import { RESUME_CONNECTION_LOST_RE, RESUME_ID_REJECTED_RE } from "../lifecycle/resume-strategies.js"
import { resolveTurnRetryPolicy, type TurnRetryInput } from "../lifecycle/turn-retry-policy.js"
import { type ModelPolicy } from "../model-policy.js"
import type { AgentAdapterLister, AgentAdapterResolver, CatalogModelsLister } from "../http/http-adapter-types.js"
import { recordSandboxSpawnAuth } from "../sandbox/spawn-auth.js"
import type { OrchestratorScope } from "../orchestration/orchestrator-gateway.js"
import type { WebhookNotifier } from "../webhook-notifier.js"
import { boxLoginDeclFor, type SpawnDefaultsConfig, type DefaultsAdapterAuthConfig } from "../config/spawn-defaults.js"
import { type BundleValidationMode, type BundlesFile } from "../bundles.js"
import { type ImportedMcpsConfig } from "../mcp/imports.js"
import { type ImportedSkillsConfig } from "../skill-imports.js"
import { correctStartedModel, startedModelFields } from "./session-spawn/model-fallback.js"
import { emitLaunchWarnings } from "./session-spawn/spawn-helpers.js"
import { SANDBOX_BRANCH_PREFIX, type CheckpointRestoreSnapshot } from "../sandbox/workspace-remote.js"
import { formatDeliveryNotice, resolveSandboxCheckpointConfig, type SandboxDeliveryRecord, type SandboxDeliveryTarget, type SandboxCheckpointConfig } from "../sandbox/delivery.js"
import { type CostBudget } from "@agentproto/auth"
import type { Posture, RouteSpec, ContextProfile, EffortLevel } from "../config/session-config.js"
import { type ContextContinuityPolicy, type ContextSettings } from "../lifecycle/context-continuity.js"
import { resolvePosture } from "../canonical-posture.js"
import { type UserPreset } from "../user-presets.js"
import type { AccountHealthStore } from "../accounts/health.js"
import { type AccountSlots } from "../accounts/slots.js"
import { type ResolveHeadlessBrowser, type SpawnBrowserMode } from "../browser/mount.js"
import type { RoleProfile } from "../orchestration/role.js"
import type { AllowlistEntry } from "../command-allowlist.js"
import { type AgentsMdResolution } from "../agents-md.js"
import { type WorkspaceRulesResolution } from "../workspace-rules.js"
import { join } from "node:path"
import { boundaryMeta, type AppBoundary } from "../apps/boundary.js"
import { type DeviceProbeResult, type InferenceBindingRequest } from "../inference-binding.js"
// Extracted modules, re-exported so existing importers keep working.
export { validateAccessProfileEligibility, adapterNotResolvedRefusal, removedHarnessRefusal, resolveAccessProfileAuth } from "./session-spawn/profile-auth.js"
export type { AccessProfileAuthResult, AccessProfileAuthError, AccessProfileEligibilityInput, AccessProfileEligibilityOk, BuildOrchestratorMcp } from "./session-spawn/profile-auth.js"
export { delegationReachFor, shouldInjectDaemonSelfMount, buildDaemonSelfMountEntry, targetsDaemonGateway, targetsDaemonImportedPassthrough, stampDaemonCallerSessionId, stripSessionTokenHeaders, withSessionToken, slugifyMcpImportName, mountImports, importFiltersSkipReason, narrowImportMountRef, importMountsForToolFilters } from "./session-spawn/mcp-mounts.js"
export type { MountImportsContext } from "./session-spawn/mcp-mounts.js"
export type { SandboxBootResult } from "./session-spawn/sandbox-boot.js"
export { withSandboxAuthAutoPassthrough, isDeviceTransportError, DeviceSpawnUnreachableError, uploadBoxLoginCopy, resolveEffectiveCommandSandbox } from "./session-spawn/sandbox.js"
export { bootSandboxAgentSession } from "./session-spawn/sandbox-boot.js"
import { type SandboxLifecyclePolicy, type SandboxProviderChoice, type SandboxSpec } from "@agentproto/sandbox"
import { buildPreflightRegistry } from "../sandbox/preflight.js"
import { MAX_AGENT_START_TIMEOUT_MS, formatPlacementAttempts, placementInputSchema, placementRungProblem, resolveLadder, rungOverrides, rungProviderLabel, walkPlacementLadder, type PlacementInput, type SessionPlacement } from "../placement-ladder.js"
import { isDeviceSandboxTarget } from "../sandbox/providers/device.js"
import { recordSandboxOrigin } from "../sandbox/ledger.js"
import { type SandboxAppServeSpec, type SessionAppServeInfo } from "../sandbox/app-serve.js"
import { type SandboxProviderResolver } from "../sandbox/adapters.js"
import { normalizeWorktreeField, type SharedCheckoutPolicy, type WorktreeField, type WorktreeIsolationMode, type WorktreeProvisioner } from "../git/isolation.js"
import { type AttachField, type SpawnAttachMode } from "./attach.js"
import { type SpawnDedupeMode } from "./dedupe.js"
import { evaluateSpawnAdmission, type SpawnAdmissionCheck, type SpawnDedupeSource } from "../action-hooks/spawn-admission.js"
import type { AdmissionDecision } from "../action-hooks/types.js"
import { loadProvenanceWrapGh, ensureGhShimDir, buildGhShimEnv, resolveGhCount, defaultGhCountLogPath } from "../git/provenance-shim.js"
import { commandGuardHookEnv, withSessionCommandGuardEnv } from "../command-guard-shim.js"
import { loadFooterOwnerOrgs, loadFooterSkipRepos } from "../git/provenance-skip.js"; import { loadWorktreeSessionEnv } from "../git/session-env-file.js"
import { type ClerkHookConfig } from "@agentproto/clerk"
import { revokeSessionTokens } from "../sessions/credentials.js"
import { deliverSessionToken } from "../sessions/token-file/deliver.js"; import { SESSION_TOKEN_FILE_ENV } from "../sessions/token-file/shape.js"
import type { NotifyParentEvent } from "../sessions/notify-parent.js"
import { boxBlindEnv, openBlindBoxSecrets, type BlindBoxSecrets } from "../secrets/sandbox-relay/session.js"
import { delegatedProfileRefsFor } from "./session-spawn/delegated-profiles.js"
import { holdSecretSession, releaseSecretSession, secretRequestExtras, SecretSessionOpenError, type SecretSessionProvider } from "../secret-session.js"
import { sessionTokenModeOf } from "../config/identity-defaults.js"
import { preCompactCommandFor } from "../config/native-hooks-defaults.js"
import { permissionAllowFor } from "../permissions/permission-grants.js"
import type { MemoryStore } from "@agentproto/memory"
import type { Grant } from "@agentproto/policy"
import { shouldDisableNativeMemory } from "../memory/stores.js"
import { stageSpawningCaller } from "./caller-context.js"

/** `agent_start.sandbox`'s inline-spec form, plus the PR3 reuse field. See
 *  `SpawnAgentSessionInput.sandbox`. */
export type SandboxSpecInput = SandboxSpec & {
  reuse?: string
}

export interface SpawnAgentSessionDeps {
  recheckAccess?: import("../lifecycle/turn-retry.js").RecheckAutomaticAccess
  registry: SessionsRegistry
  /** Blind-secrets provider for `agent_start.secrets`. Defaults to the one the
   *  daemon installed at boot (`installSecretSessionProvider`); tests inject a stub. */
  openSecretSession?: SecretSessionProvider
  /** Account slot map source for `slot:<name>` access refs. Defaults to
   *  config.json's `accountSlots`; tests inject a stub so they never read the
   *  real file. */
  loadAccountSlots?: () => Promise<AccountSlots>
  /** Account health source for slot resolution (an `exhausted` account is
   *  skipped). Defaults to `~/.agentproto/account-health.json`; tests inject a
   *  temp-dir store. */
  accountHealth?: AccountHealthStore
  /** Required — callers must check for its absence themselves (the MCP
   *  tool and HTTP route each have their own "not enabled" response
   *  shape for the missing-resolver case). */
  resolveAgentAdapter: AgentAdapterResolver
  /** Installed-adapter lister — ONLY used to enumerate the valid slugs in
   *  the generic `adapter_not_found` error, so a genuinely unknown adapter
   *  name names what IS installed instead of just saying "install it".
   *  Omitted ⇒ the error keeps its previous wording. Mirrors
   *  `CronAdapterCheckDeps.listAgentAdapters` (cron's create-time check). */
  listAgentAdapters?: AgentAdapterLister
  /** Optional orchestrator-injection builder (WP3). See
   *  `RegisterAgentToolsOptions.buildOrchestratorMcp` for the full
   *  contract. Omitted → `orchestrator` is rejected with
   *  `orchestrator_not_enabled`. */
  buildOrchestratorMcp?: BuildOrchestratorMcp
  /** The daemon's own plain `/mcp` gateway URL. See
   *  `RegisterAgentToolsOptions.daemonMcpUrl`. */
  daemonMcpUrl?: string
  /** Calling orchestrator's scope (orchestrator WP4). See
   *  `RegisterAgentToolsOptions.callerScope`. */
  callerScope?: OrchestratorScope
  /** The session a valid session token on this request was minted for
   *  (AIP-46 §Session principals). Trusted transport data, never a caller
   *  body: the MCP path forwards the verified token's session, the HTTP
   *  spawn routes resolve it from the request header. A `callerScope` is
   *  already proof, so this is only read on the unscoped path. */
  callerCredentialSessionId?: string
  /** Optional webhook notifier — see `RegisterAgentToolsOptions.webhookNotifier`. */
  webhookNotifier?: WebhookNotifier
  /** Loads config.json's `defaults` block (global + per-adapter skills/
   *  options auto-applied at every spawn — see `resolveSpawnDefaults`).
   *  Defaults to reading the real `~/.agentproto/config.json` via
   *  `loadConfig` when omitted; tests inject a stub to avoid touching
   *  the real file. */
  loadDefaultsConfig?: () => Promise<SpawnDefaultsConfig | undefined>
  /** Loads the workspace command allowlist (`.agentproto/allowed-commands.json`)
   *  for the stdio mount gate; the SAME workspace `command_execute` gates
   *  against. Omitted ⇒ an EMPTY list, so every session stdio mount reads
   *  `would_deny` (conservative). Read per spawn, only when the gate is not
   *  `off` and the request carries at least one stdio mount. */
  loadCommandAllowlist?: () => Promise<readonly AllowlistEntry[]>
  /** Loads `~/.agentproto/bundles.json` for capability-bundle expansion
   *  (`agent_start.bundles` / config `defaults.bundles`, PLAN D phase 1).
   *  Defaults to the real loader when omitted; tests inject a stub to avoid
   *  touching the real file. */
  loadBundlesConfig?: () => Promise<BundlesFile>
  /** Loads `~/.agentproto/imported-mcps.json` — resolves a bundle's
   *  `mcpImports` ids to their alias/snapshot and detects dangling ones.
   *  Defaults to the real loader when omitted; tests inject a stub. */
  loadImportedMcpsConfig?: () => Promise<ImportedMcpsConfig>
  /** Loads `~/.agentproto/imported-skills.json` — resolves a spawn's resolved
   *  skill ids to the imported copies delivered to the child's session config
   *  dir. Defaults to the real loader when omitted; tests inject a stub. */
  loadImportedSkillsConfig?: () => Promise<ImportedSkillsConfig>
  /** Builds the per-session headless-browser mount for `browser:
   *  "headless"` (see `browser-mount.ts`). Defaults to the real resolver
   *  (installs chrome-devtools-mcp on first use); tests inject a stub. */
  resolveHeadlessBrowser?: ResolveHeadlessBrowser
  /** Loads the custom (pack-carried) role registry, merged with the
   *  two built-ins by `resolveRole`/`canSpawn` — see `role.ts`'s
   *  `mergeRoleRegistry`. Defaults to `loadDefaultRoleRegistry()`
   *  (`~/.agentproto/roles/` + adapter-carried packs) when omitted;
   *  tests inject a stub registry to avoid touching the real
   *  filesystem. */
  loadRoleRegistry?: () => Promise<Record<string, RoleProfile>>
  /** The AIP-72 store at a resolved root, read by the spawn digest.
   *  Defaults to the daemon's shared per-root stores (`memory-stores.ts`);
   *  tests inject a temp-dir store. */
  memoryStoreAt?: (root: string) => MemoryStore
  /** Resolves an `agent_start.sandbox` slug (or an inline spec's own
   *  `.provider`) to a concrete sandbox provider handle. Required for
   *  `input.sandbox` — omitted ⇒ `sandbox_provider_not_found`. */
  resolveSandboxProvider?: SandboxProviderResolver
  /** Provision a git worktree and return the cwd the spawn should land in —
   *  the injected port behind `agent_start.worktree` (see
   *  `worktree-isolation.ts`). Wired at the composition root by a host that
   *  depends on `@agentproto/worktree` (the CLI). Omitted ⇒ a spawn the
   *  policy says to isolate fails with `worktree_provisioner_not_enabled`
   *  rather than silently spawning unisolated. */
  provisionWorktree?: WorktreeProvisioner
  /** Resolves the effective `worktrees.isolation` policy (env > config >
   *  `on-request`). Defaults to reading the real `~/.agentproto/config.json`
   *  via `loadWorktreeIsolation` when omitted; tests inject a stub to pin the
   *  mode without touching the real file or env. */
  resolveWorktreeIsolation?: () => Promise<WorktreeIsolationMode>
  /** Resolves the effective `worktrees.sharedCheckout` policy (env > config >
   *  `warn`). Defaults to `loadSharedCheckoutPolicy`; tests inject a stub. */
  resolveSharedCheckoutPolicy?: () => Promise<SharedCheckoutPolicy>
  /** Resolves the effective `spawn.attach` policy (env > config > `always`).
   *  Defaults to `loadSpawnAttach` (reads the real config) when omitted;
   *  tests inject a stub to pin the mode without touching env or the file. */
  resolveSpawnAttach?: () => Promise<SpawnAttachMode>
  /** Resolves the effective `spawn.dedupe` policy (env > config > `always`).
   *  Defaults to `loadSpawnDedupe` (reads the real config) when omitted;
   *  tests inject a stub to pin the mode without touching env or the file.
   *  See `spawn-dedupe.ts`. */
  resolveSpawnDedupe?: () => Promise<SpawnDedupeMode>
  /** Parity telemetry hook for the `builtin:spawn-admission` policy. Called
   *  once per evaluated admission stage, including `allow`. A throwing
   *  observer is swallowed and can never change a spawn. */
  onSpawnAdmission?: (event: {
    stage: SpawnAdmissionCheck["stage"]
    decision: AdmissionDecision
    dedupeSource?: SpawnDedupeSource
    label?: string
  }) => void
  /** Resolves the effective `provenance.wrapGh` opt-in (env > config >
   *  `false`). When it resolves true, a `gh` PATH shim is prepended to the
   *  spawned session's env so any `gh pr create` it (or an adapter
   *  subprocess) runs gets the daemon's provenance footer appended to the
   *  created PR's body — see `gh-provenance-shim.ts`. Defaults to
   *  `loadProvenanceWrapGh` (reads the real config) when omitted; tests
   *  inject a stub to pin it without touching env or the file. */
  resolveProvenanceWrapGh?: () => Promise<boolean>
  /** Resolves `defaults.prProvenance.footer.skipRepos` when the `gh` shim is
   *  installed, so a listed repo gets no footer from the shim either.
   *  Defaults to `loadFooterSkipRepos` (reads the real config); tests inject
   *  a stub. */
  resolveFooterSkipRepos?: () => Promise<readonly string[]>
  /** Resolves `defaults.prProvenance.footer.ownerOrgs`: the `gh` shim stamps
   *  only repos under these owners. Defaults to `loadFooterOwnerOrgs`. */
  resolveFooterOwnerOrgs?: () => Promise<readonly string[]>
  /** Resolves + shapes the AGENTS.md for a spawn's `cwd` (see
   *  `agents-md.ts`): inline / pointer / absent, plus the standing cd-contract
   *  line. Defaults to the real resolver over `loadAgentsMdInlineMaxKb`'s
   *  config-derived threshold when omitted; tests inject a stub to avoid
   *  touching the filesystem, git, and the real config on every spawn. */
  resolveAgentsMd?: (
    cwd: string,
    inlineMaxKb?: number,
    opts?: { stopAt?: string },
  ) => Promise<AgentsMdResolution>
  /** Resolves + shapes the per-workspace RULES.md for a spawn (see
   *  `workspace-rules.ts`): the path of the workspace's `RULES.md`, inlined
   *  in full when present, absent otherwise. Injected into EVERY spawn in
   *  the workspace (root and nested — no depth gate). Defaults to the real
   *  resolver over the workspace state bucket when omitted; tests inject a
   *  stub to avoid touching the real `~/.agentproto` directory. */
  resolveWorkspaceRules?: (slug: string | undefined) => Promise<WorkspaceRulesResolution>
  /** Feeds the adapter-capability spawn guard (`checkModelAdapterEligibility`)
   *  — the SAME `listCatalogModels` the `catalog_models` MCP tool /
   *  `GET /catalog/models` route already use (`RegisterAgentToolsOptions.
   *  listCatalogModels`), reused here rather than re-derived. Omitted ⇒ the
   *  guard is skipped — a spawn that would 404 upstream on an adapter's
   *  manifest not covering the requested model still reaches the driver,
   *  same as before this guard existed. */
  listCatalogModels?: CatalogModelsLister
  /** Ensure the local `llm-endpoint` proxy sidecar (`LlmEndpointRegistry`)
   *  is up before a spawn that bills through it. Without this hook, a spawn
   *  whose resolved gateway is `"llm-endpoint"` assumed the sidecar was
   *  already running (started externally, or via the `llm_endpoint_start`
   *  MCP tool) — a fresh install with `features.llmEndpoint` on but nothing
   *  having called that tool yet would spawn fine and only fail once the
   *  adapter made its first request. Wired to the registry's own
   *  (idempotent) `start()` at the composition root; omitted ⇒ unchanged
   *  pre-existing behavior. Best-effort: a rejection here is swallowed by
   *  the caller, not surfaced as a spawn failure — the adapter's own first
   *  request is left to report the real connection error. */
  ensureLlmEndpointRunning?: () => Promise<void>
  /** Probe a paired device's own shared inference endpoint for a model —
   *  the device-qualified leg of `agent_start.inference` (DEVICES-PLAN item
   *  2). Wired at the composition root to `HostRegistry.forwardHttp` against
   *  `/devices/:id/exec-stream/device-inference/v1/models`. Omitted ⇒ a
   *  device-qualified `inference` reference fails fast with a clear
   *  "no device probe wired" error instead of hanging. */
  probeDeviceInference?: (device: string, modelId: string) => Promise<DeviceProbeResult>
}

export interface SpawnAgentSessionInput extends CommandSandboxEcho, CostCapFields {
  /** Blind-secrets session for a LOCAL spawn: the agent gets fake tokens and a
   *  proxy, never the real values. See `secret-session.ts`. */
  secrets?: { mode: "blind"; allow?: string[]; spaces?: string[] | "default"; allowHosts?: string[]; envTemplate?: string }
  /** Host-reserved session id (MCP task projection): the spawn uses it instead of minting one, so the id can be
   *  recorded durably before the session exists. Internal: not part of the `agent_start` tool schema. */
  reservedSessionId?: string
  /** The session this spawn replaces (a continue-fresh). Internal: not in the `agent_start` schema. */
  replaces?: string
  /** The account slot this spawn's `access` was picked from: recorded as the descriptor's `accessSlot` even when `access` names the real profile. Internal. */
  accessSlot?: string
  adapter: string
  /** Canonical harness slug — recorded on the descriptor; defaults to `adapter`. */
  harness?: string
  /** Managed cloud vendor slug (AIP-66). Set ⇒ this spawn resolves to the
   *  vendor's cloud adapter (`cloud:"anthropic"` ⇒ adapter
   *  `claude-code-cloud`, harness `claude-code`) BEFORE inference/preset/
   *  worktree/sandbox/auth/profile resolution, and the vendor's session
   *  identity is persisted as `meta.cloud = { vendor, sessionId, url }`.
   *  Mutually exclusive with `sandbox`; the §4 fields it can never apply
   *  (worktree, commandSandbox, mcpServers, daemonMount, bundles, browser,
   *  appServe, inference) are refused by name — see cloud-vendors.ts. */
  cloud?: string
  cwd?: string
  workspaceSlug?: string
  /** CONTROLLER-side marker (issue #1647): set ONLY by the device-sandbox
   *  proxy path when the controller dials the TARGET daemon's own
   *  `agent_start` through the `/device-spawn` bridge (the bridge carries
   *  no ambient marker paths — the controller-side spawn already knows
   *  which spawns cross a device). On the TARGET daemon this marks the
   *  spawn as arriving "through the bridge", so an unresolvable
   *  `workspaceSlug` there fails loudly with the slug + the target's known
   *  slugs instead of silently falling through to the active workspace.
   *  NEVER set (never expose) on a local spawn — local fallback semantics
   *  are deliberately unchanged. Stripped by the controller before the
   *  inner `agent_start` call (the target's own schema has no such field;
   *  an unknown extra key there would 400 an otherwise-fine spawn). Controller
   *  input arriving with this field is consumed immediately (read + delete,
   *  never an error) so it can't leak into spawn defaults or the registry. */
  deviceBridge?: boolean
  /** Trusted-loopback parent-lineage hint (WP-R1). Attributes this spawn to a
   *  logical parent session so it nests under that node in the sessions tree,
   *  filling the gap that otherwise leaves an anonymous `agent_start` (an
   *  agent-to-agent spawn on the root `/mcp`, or a caller that IS a session but
   *  didn't come through the scoped orchestrator gateway) a depth-0 orphan.
   *
   *  Trust boundary: the scoped `/mcp/orchestrator` gateway derives parent from
   *  its unspoofable scope token, so a hint arriving WITH a `callerScope` is
   *  IGNORED — the scope always wins. The hint is honoured ONLY on the
   *  anonymous root path (no `callerScope`), where there is no scope to
   *  attribute from. `depth` is derived from the resolved parent descriptor
   *  (parent's `depth + 1`, defaulting to 1 when the parent isn't registered)
   *  rather than trusted from the caller. Descriptor-only: a hint never relaxes
   *  the depth-gated worktree/role guards — declaring a logical parent is not
   *  the same as being a nested (scoped) spawn. */
  parentSessionId?: string
  /** Daemon-internal: force the new descriptor to record
   *  {@link SessionDescriptor.detached} without deriving it from the attach
   *  policy. Used by continue-fresh to carry a detached predecessor's status
   *  forward while STILL passing its `parentSessionId` (lineage must survive;
   *  `attach: false` would drop the parent). OR-ed with
   *  `attachDecision.detached` at the two descriptor literals below — internal,
   *  not part of the `agent_start` tool schema. */
  detached?: boolean
  /** Daemon-internal: the call carried no caller identity and
   *  `mcp.noCallerIdentity` let it through. Stamped as `meta.anonymous`; it
   *  grants nothing (no ACL elevation). Set by `agent_start`, never by input. */
  anonymousCaller?: boolean
  /** Attach policy override for THIS spawn (`agent_start.attach`). `false`
   *  forces an independent root even when a parent is derivable; `true` opts
   *  in to attaching under the derived parent even under an `on-request`
   *  policy; `{ parent }` pins an explicit parent. Omitted ⇒ the daemon's
   *  `spawn.attach` policy decides. Resolved together with `parentSessionId`
   *  and `autoParentSessionId` in `decideSpawnAttach` — see `spawn-attach.ts`.
   *  Ignored WITH a `callerScope` (the scoped orchestrator token always wins). */
  attach?: AttachField
  /** Daemon-DERIVED caller session id — the spawning session's own id, read
   *  from the trusted `?callerSessionId=` query the self-ref `mcpServers` URL
   *  carries (PR 7 / Gap 7), NOT from the caller's arguments. This is the
   *  implicit auto-parent that makes attach-by-default work without the caller
   *  passing its own id. Threaded from `registerAgentTools`' `callerSessionId`
   *  option; lower precedence than an explicit `parentSessionId` hint. */
  autoParentSessionId?: string
  /** Task-board pin, stamped as `meta.boardId`: the Task ledger's board
   *  resolution prefers it over the `parentSessionId` lineage walk, so
   *  several depth-0 roots with no shared lineage can join ONE board.
   *  Descriptor-only; an explicit `boardId` on a task verb still wins. */
  boardId?: string
  /** Task this session was spawned for, stamped as `meta.taskId` (descriptor-only). */
  taskId?: string
  /** Workflow ownership of this spawn, stamped onto the descriptor as
   *  `meta.workflowRunId` / `workflowId` / `workflowStepId` — the same keys a
   *  `wf:*` agent-step session carries, so reports and session outcomes link
   *  the session to its run and step. Descriptor-only: no gate reads it. */
  workflowOwner?: { runId: string; workflowId: string; stepId: string }
  /** Source label for this spawn (channel/harness). Descriptor-only. */
  origin?: string
  /** Installed app id this spawn runs on behalf of (`app_run` sets this to
   *  the app's own id). Forwarded to the child process as `APP_ID_ENV` — a
   *  daemon-tool proxy the child builds (mastra-agent's `daemon-mcp-tools.ts`,
   *  P7) auto-injects it into an `app_*` tool call that omits `appId`, since
   *  the model driving the session has no way to know its own appId unless
   *  told. Absent on a spawn made outside `app_run`. */
  appId?: string
  /** The installed app's RESOLVED data dir (`appDataDir(app)`, app-data.ts),
   *  forwarded to the child process as `APP_DATA_DIR_ENV` - the same
   *  absolute path the `app_data_*` plane resolves against, so a session of
   *  the app never falls back to a hard-coded `<appDir>/data` (AIP-53 data
   *  plan; `app_run` sets it, the availability guard has already run).
   *  Recorded on the descriptor as `APP_DATA_DIR_META_KEY` so a restart or a
   *  continue-fresh re-asserts it on the respawned child. Absent on a spawn
   *  made outside `app_run`. */
  appDataDir?: string
  /** AIP-42 manifest by logical id: resolve `<cwd>/.agents/<agentId>/AGENT.md`
   *  and apply its prompt/persona/model/skills/tools as spawn DEFAULTS (a
   *  caller-supplied field always wins). The by-id twin of `agentPath`; when
   *  both are set, `agentPath` wins. See `spawn-agent-manifest.ts`. */
  agentId?: string
  /** AIP-42 manifest by explicit AGENT.md path (absolute, or relative to the
   *  resolved cwd). Same default-filling semantics as `agentId`. */
  agentPath?: string
  /** ONE agent reference: an AGENT.md path, an agent id, or a role name.
   *  Resolved by `resolveAgentRef` (agent-ref.ts) into `agentId`/`agentPath`/
   *  `role`, which keep working as aliases. */
  agent?: string
  /** A manifest identity already frozen on a prior session (continue-fresh): its `meta` identity
   *  keys, AGENT.md opt-in and deny grants, recorded and staged as-is instead of re-reading the
   *  manifest. Ignored when `agentId`/`agentPath` resolves a manifest. Daemon-internal. */
  carriedAgentIdentity?: {
    meta: Readonly<Record<string, string>>
    exposedToolOptIn?: readonly string[]
    toolDenyGrants?: readonly Grant[]
  }
  /** The declared tool allowlist a prior session recorded, kept on this one's record. Daemon-internal. */
  carriedAllowTools?: readonly string[]
  /** The AGENT.md opt-in names the caller derived itself, when it projected the manifest rather than naming `agentPath`. */
  exposedToolOptIn?: readonly string[]
  /** `none`: without the harness's built-in tools; `web-search`: only web search; `harness`: with them, whatever the launching session has. Unset: as the launching session. Daemon-internal, never a caller's field. */
  nativeTools?: "none" | "web-search" | "harness"
  /** AIP-46 operator binding: `operator:<slug>[@<owner>/<workspace>]` or
   *  `ws://operators/<slug>`. Validated for form here (the daemon has no
   *  operator resolver) and recorded on the descriptor in its compact form.
   *  Never inherited from a calling session. */
  operator?: string
  /** The composing host's digest of the operator body it resolved; recorded
   *  beside `operator` so a later read can flag a drifted operator. */
  operatorDigest?: string
  /** The session making this call, derived by the daemon from the transport
   *  (MCP caller scope, HTTP caller header), NEVER from a request body. Absent
   *  means the host. Gates who may name an operator (AIP-46 rule 4). */
  callerSessionId?: string
  /**
   * Filesystem boundary for this spawn (see `app-boundary.ts`): app source
   * read-only, run workspace + data dir writable, the rest denied. Set by
   * `app_run` and by app-workflow agent steps; a child spawned by an
   * already-boundaried session inherits its parent's boundary instead (this
   * field cannot widen it). Makes the spawn: refuse `worktree`, resolve
   * AGENTS.md no higher than the boundary root, isolate host CLAUDE.md, and
   * either confine the harness's native tools through the OS sandbox or
   * warn / refuse (`boundaries.enforce: "required"`) — never silently
   * downgrade.
   */
  appBoundary?: AppBoundary
  /** Reattach to a pre-existing adapter-native session (claude-code's
   *  conversation id, hermes' chat handle, …) instead of starting
   *  blank. Accepts a raw adapter conversation id (the HTTP
   *  `sessions restart` / `POST /sessions` route) OR a session id on
   *  THIS daemon (the box re-attach path passes the prior in-box
   *  session id — resolved to that row's conversation + isolated
   *  config dir; see `agent-start-schema.ts` `resumeSessionId`). */
  resumeSessionId?: string
  /** The caller's initial ask — a plain string (the common case, composed
   *  with the role/AGENTS.md/RULES.md preamble below into one string turn),
   *  or a content block / block array (an attachment-bearing first message,
   *  same loose shape `POST /sessions/:id/prompt` accepts). The block form
   *  is a narrow path: composing daemon-synthesized preamble TEXT onto a
   *  turn that opens with an image isn't meaningful string concatenation,
   *  so it SKIPS the whole preamble composition below (role disposition,
   *  AGENTS.md, RULES.md, parent-lineage line, posture-as-prompt fallback)
   *  and is sent to the adapter verbatim — see `effectivePrompt`'s doc.
   *  Acceptable because this path is human/UI-initiated (an attachment
   *  typed into a chat composer), not the orchestrator-driven role spawns
   *  that actually depend on the composed disposition text. */
  prompt?: string | Record<string, unknown> | unknown[]
  label?: string
  /** The addressable slug asked for (`sessions start --slug`); see `SpawnAgentInput.slug`. */
  slug?: string
  /** Explicit session title (SPEC-3 FIX C, `agentproto sessions start
   *  --title`). When set, it wins over the first-sentence derivation from
   *  `prompt` — so a CLI-named session isn't limited to whatever its opening
   *  prompt happened to say. Unlike `label`, it fills the `title` slot, so a
   *  spawner `label` still out-ranks it in the display chain. */
  title?: string
  mode?: string
  /** Manifest-declared option id → value map (AIP-45 `options`), applied
   *  at spawn time alongside `mode`. Forwarded verbatim to the driver's
   *  `startSession({ options })` → `composeSpawn`'s option patches. */
  options?: Record<string, boolean | number | string>
  /** Normalized, adapter-agnostic skill ids for this session. Merged with
   *  config.json's `defaults.skills` / `defaults.adapters.<slug>.skills`
   *  (global < per-adapter < this field, which REPLACES the union rather
   *  than merging into it when provided — a deliberate exact set). Folded
   *  into `options.skills` per the resolved adapter's declared `skills`
   *  option shape (e.g. hermes' comma-joined string); adapters with no
   *  such option (e.g. claude-code, which auto-discovers skills) ignore
   *  it. See `resolveSpawnDefaults` / `normalizeSkillsOption`. */
  skills?: string[]
  /** Capability bundle ids (`bundle_list`) to attach (PLAN D phase 1). Merged
   *  with config.json's `defaults.bundles` / `defaults.adapters.<slug>.bundles`
   *  with the same precedence/replace semantics as `skills` — see
   *  `resolveBundleDefaults`. Each bundle expands to its `mcpImports` (mounted
   *  as native MCP servers via the daemon's `/mcp/imported/<id>` passthrough,
   *  never the two-step `mcp_imported_*` indirection), optionally the
   *  daemon's own `/mcp` (`includeDaemon`), and its `skills` (unioned into the resolved skill list).
   *  Ignored (with a warning) for a sandbox spawn — the box cannot reach this daemon's loopback `/mcp`. */
  bundles?: string[]
  /** `warn` (default) skips unknown ids with close-name suggestions; `strict` refuses with `unknown_bundle`. */ bundleValidation?: BundleValidationMode
  /** Explicitly mount the daemon's own scoped `/mcp` for this spawn --
   *  mainly useful for sandbox spawns or after an `mcpServers: []` opt-out,
   *  since the universal on-host default now covers all adapters. Merged
   *  with config's `defaults.adapters.<slug>.daemonMount` (per-spawn wins).
   *  Ignored (with a warning) for a sandbox spawn. */
  daemonMount?: boolean
  model?: string
  effort?: string
  /** Decomposed route identity.  This is canonical transport; `mode` remains
   * a legacy adapter projection only. */
  route?: RouteSpec
  /** Named billing credential. `profileRefs` (ordered) supersedes `profileRef`;
   *  the runtime bills the FIRST profile eligible for the model's route.
   *  Resolved from auth-profiles + keychain at the final spawn boundary; the
   *  secret never crosses HTTP/MCP. */
  access?: { profileRef?: string; profileRefs?: string[]; delegateProfileRefs?: string[] }
  /** Bind this spawn to a local/LAN inference endpoint — resolved (and fit-
   *  checked) at the very top of `spawnAgentSession`, BEFORE preset
   *  expansion, into ordinary `model`/`route`/`access`/`auth`/`deferredTools`
   *  values the rest of this function already understands. Mutually
   *  exclusive with those fields — see `resolveInferenceBindingInput`. */
  inference?: InferenceBindingRequest
  posture?: Posture
  contextProfile?: ContextProfile
  /** A preloaded user preset. Callers resolve its id at their boundary so a
   *  preset can also provide the adapter before this core is invoked. */
  preset?: UserPreset
  /** The full user preset store, so this core can also apply the harness's
   *  `defaultFor` preset and a named preset's `extends` chain. Callers that
   *  only pass `preset` keep working (the chain is then just that preset). */
  sessionPresets?: readonly UserPreset[]
  /**
   * Deterministic billing-auth mode + EXPLICIT credential for adapters that
   * declare it (an `authSubscription` login and/or an API-key `provider`
   * in their manifest — see `AdapterAuthDescriptor`). `mode` wins over
   * `~/.agentproto/config.json`'s `defaults.adapters.<slug>.auth.mode`
   * (default `"subscription"`); the credential (`token` for `"subscription"`,
   * `apiKey` for `"api-key"`) wins over the config field matching the
   * RESOLVED mode — see `resolveSpawnDefaults`. Never read from the ambient
   * shell env; never logged (only a fingerprint is recorded on the session
   * descriptor — see `credentialFingerprint`). Adapters that don't declare
   * the vocabulary ignore this field entirely.
   */
  auth?: DefaultsAdapterAuthConfig
  mcpServers?: AcpMcpServer[]
  /** Scope the daemon self-mount to exactly these tool names
   *  (`?allowTools=`, deferred loading off so nothing hides behind
   *  `tool_search`) and mount it for ANY adapter — an AIP-42 agent's
   *  declared `tools` (`app_run`, see `agent-projection.ts`), the same
   *  scoping a workflow agent step gets (`agentStepMcpServers`). Ignored
   *  (with a warning) when the caller supplied its own `mcpServers` or for
   *  a sandbox spawn. Not on the `agent_start` MCP schema. */
  allowTools?: string[]
  /** Per-server tool filters of an agent manifest for its non-daemon MCP
   *  servers (`ProjectedTools.servers`), keyed by import alias or id. Each named
   *  import is mounted with the filter baked in (`importMountsForToolFilters`),
   *  after the daemon self-mount is decided. Ignored (with a warning) for a
   *  sandbox spawn or a daemon with no `/mcp` URL. Not on the `agent_start`
   *  MCP schema. */
  importToolFilters?: Record<string, { allowTools?: string[]; denyTools?: string[] }>
  /** Caller-computed warnings about what this harness cannot honour (an
   *  AIP-42 manifest projected onto it — `agent-projection.ts`). Emitted as
   *  a `session:harness-warning` with the spawn's own boundary warnings and
   *  returned in the result's `warnings`. */
  harnessWarnings?: string[]
  /** Extra system-prompt text for this session (the AIP-42 AGENT.md body,
   *  when the resolved adapter declares a real system-prompt channel —
   *  `ResolvedAgentAdapter.supportsSystemPrompt`). Delivered through
   *  `startSession({ appendSystemPrompt })` → the driver's declared channel;
   *  a sandbox spawn or an adapter with no channel falls back to a
   *  first-prompt prefix + harness warning right here (never-silent, same
   *  rule as `allowTools`). Persisted on the descriptor so restart /
   *  fresh-continuation can re-apply it. */
  appendSystemPrompt?: string
  orchestrator?: boolean | { tools?: string[]; maxDepth?: number; maxChildren?: number }
  notifyUrl?: string
  notifySecret?: string
  wait?: boolean
  /** Windowed cost-budget cap (phase 4). DISTINCT from the scalar `maxCostUsd`
   *  session-kill: this is recorded on the descriptor/runtime and drives an
   *  auto-attached governance policy (`policy:failed` on windowed overage) — it
   *  never kills the session. Omit ⇒ no windowed budget. */
  costBudget?: CostBudget
  /** Opt-in auto-restart policy (restart-scheduler, PR-2). When set, an
   *  unexpected death (`crashed` and/or `error`, per `restartPolicy.on`) is
   *  proactively revived in place — EXCEPT a box session whose box is gone
   *  (`"sandbox-gone"` in `on`), which moves to a fresh box instead; see
   *  `RestartPolicy`'s doc in `sessions.ts`. Omitted ⇒ today's
   *  lazy-resume-only behaviour (or the `daemon.sandboxGoneRestartDefault`
   *  box-session default, when that's on). */
  restartPolicy?: RestartPolicy
  /** Opt-in turn-retry policy (`turn-retry.ts`): re-prompt the live session
   *  when a turn fails on a transient provider error. Defaults are filled
   *  here (`resolveTurnRetryPolicy`) before it lands on the descriptor.
   *  Omitted ⇒ no automatic retry. */
  turnRetry?: TurnRetryInput
  /** User-set model policy: model-list ids this session may (`allow`) or may
   *  not (`block`) use. Absent ⇒ any model the account allows. Enforced at
   *  spawn (effective model, adapter default included), `setModel`, restart
   *  and every `turnRetry.rotate` target; persisted on the descriptor. */
  modelPolicy?: ModelPolicy
  /** AIP-68 clerk hook configuration - the AGENT level of the three-level
   *  resolution (agent > workspace > daemon default). Either the
   *  `agent_start.hooks.clerk` option or the agent manifest's
   *  `metadata.hooks.clerk`; the explicit option wins over the manifest.
   *  Resolved here and recorded on the descriptor (`clerkHook`). */
  hooks?: { clerk?: Partial<ClerkHookConfig> }
  /** Context-continuity policy for this session — controls warning,
   *  opportunistic compaction, fresh-continuation, and hard-stop thresholds.
   *  Resolved from global → per-adapter → per-model → explicit override,
   *  key by key. */
  contextContinuity?: ContextContinuityPolicy
  /** The AIP-46 name of the same block; layered per setting over the adapter
   *  and daemon blocks and wins over `contextContinuity` key by key. */
  contextSettings?: ContextSettings
  /** Spawn-time role — `"executor"` | `"supervisor"` | omitted. See
   *  `resolveRole` in `role.ts`. Omitted ⇒ derived from spawn depth
   *  against `defaults.defaultRoleDepthCutoff` (default 1). A resolved
   *  role with `toolPolicy.delegation === "deny"` is a HARD gate:
   *  `orchestrator` is ignored outright and the hermes/default
   *  full-gateway injection excludes `DELEGATION_TOOL_NAMES` — neither
   *  this field's own request nor `promptAppend` can re-open it. */
  role?: string
  /** One-off runtime text layered ON TOP of the resolved role's
   *  disposition (never replacing it) and prepended to `prompt`. See
   *  `composeRoleContext`. Cannot widen `toolPolicy` — see `role` above. */
  promptAppend?: string
  /** Per-spawn override for the daemon self-mount's deferred/lazy
   *  `tools/list` loading (harness-parity item 3 — see `deferred-tools.ts`).
   *  Wins over a harness with native tool search (manifest
   *  `capabilities.nativeToolSearch` ⇒ eager), a harness that cannot call a
   *  tool omitted from its last `tools/list` (manifest
   *  `capabilities.deferredToolDiscovery` absent/false ⇒ eager), and the
   *  resolved role's own default (`RoleProfile.deferredTools` — on for
   *  `executor`), which only apply when this is omitted
   *  (`resolveSpawnDeferredTools`). Threaded onto the injected `mcpServers`
   *  self-mount ref as `?deferred=1|0` (`shouldInjectDaemonSelfMount` path
   *  below); has no effect on a caller-supplied `mcpServers` (that URL is
   *  the caller's to compose). Omitted entirely ⇒ no override at all — the
   *  gateway's own boot-time `defaults.mcp.deferredTools` default applies
   *  unchanged, unless the harness lacks `deferredToolDiscovery`. */
  deferredTools?: boolean
  /** Give the agent its own isolated headless Chrome: a per-session
   *  chrome-devtools-mcp stdio server appended to `mcpServers` (named
   *  `browser`), plus a short prompt hint naming its tools. Wins over the
   *  resolved role's `browser`, then the user preset's, then config
   *  `defaults.spawn.browser`; all unset ⇒ off. Explicit `true` with a
   *  `sandbox` spawn is rejected (no Chrome in the box image yet). */
  browser?: SpawnBrowserMode
  /** Opt this session into Langfuse tracing (prompt/completion + tool spans +
   *  tokens/cost). Effective opt-in is `trace ?? langfuseTracingDefault ?? false`
   *  — see `SpawnAgentInput.trace` in sessions.ts. */
  trace?: boolean
  /** Run this session inside a sandbox instead of on the host — a provider
   *  slug from `list_sandbox_providers` (e.g. `"local"`, `"e2b"`), or an
   *  inline AIP-36 `SandboxSpec`, optionally carrying `reuse: "<sandboxId>"`
   *  to reconnect to an existing box instead of booting fresh. When set,
   *  this branch resolves the provider, boots (or reconnects) the box,
   *  spawns `adapter` on the BOX's own `agent_start`, and wires a
   *  `SandboxAgentSessionProxy` in place of the local `resolveAgentAdapter`
   *  path — see `sandbox-agent-session-proxy.ts`. */
  sandbox?: string | SandboxSpecInput
  /** Per-spawn override of the sandbox checkpoint safety net (`sandbox-
   *  delivery.ts`'s `resolveSandboxCheckpointConfig`) — `false` disables it
   *  entirely for THIS spawn; an object overrides individual knobs
   *  (`enabled`/`on`/`refPrefix`/`minIntervalMs`/`timeoutMs`) over the global
   *  `defaults.sandbox.checkpoint`. Meaningful only for a `sandbox` spawn
   *  with a workspace-remote delivery target; ignored otherwise. */
  sandboxCheckpoint?: SandboxCheckpointConfig | false
  /** Preflight probe ids (`sandbox-preflight.ts`) run against the booted box
   *  BEFORE the agent starts, in order. A `ko` destroys the box and fails the
   *  spawn with `sandbox_preflight_failed`; `unknown` never blocks. Only
   *  meaningful with `sandbox`; an id with no registered probe is refused
   *  (`sandbox_preflight_invalid`) before any box boots. */
  preflight?: string[]
  /** Budget, ms, for the box's own `agent_start` (the adapter spawn on the
   *  booted box). Unset keeps the harness client's 5 minute request timeout.
   *  Set per placement rung (`placement.ladder[].agentStartTimeoutMs`) so a
   *  box that accepted the workspace but never starts the adapter costs the
   *  ladder that budget instead of 5 minutes; an expiry fails the rung with
   *  `sandbox_proxy_failed` (`details.errorClass: "sandbox_agent_start_timeout"`)
   *  and tears the box down. Only meaningful with `sandbox`. */
  agentStartTimeoutMs?: number
  /** INTERNAL (the placement ladder sets it, never an `agent_start` argument):
   *  this spawn is a non-final ladder rung, so a provider that would wait out a
   *  capacity refusal gives up at once (no retry hint) or waits once, at most
   *  this many ms, and lets the ladder move on. Unset keeps the provider's own
   *  wait: a plain `sandbox` spawn and the last rung. */
  ladderCapacityWaitBudgetMs?: number
  /** Ordered placement ladder: rung 1 is tried first and the spawn moves down
   *  the list when a rung cannot place the box (failed preflight, capacity or
   *  overflow refusal, egress pool exhausted, any boot failure before the
   *  agent started). Each rung is a `sandbox` plus optional `model` / `access`
   *  / `preflight` / `turnRetry` overrides; omitted axes inherit this input's
   *  own. Mutually exclusive with a top-level `sandbox` (`placement_invalid`).
   *  Once the agent started the ladder never moves the session: that is
   *  `turnRetry`'s job. The attempts land on the descriptor's `placement`. */
  placement?: PlacementInput
  /** INTERNAL (`session_migrate`, never an `agent_start` argument): which
   *  checkpoint snapshot the new box restores onto the work branch's
   *  checkout. Default `"any"` — see `CheckpointRestoreSnapshot`. */
  sandboxCheckpointRestore?: CheckpointRestoreSnapshot
  /** CRASH RESUME - link this spawn to the DEAD session whose work it
   *  continues: `{ sessionId }` names the session explicitly, `{ label }`
   *  (or `{ taskId }`) correlates with the dead sessions carrying that
   *  label. The dead session's last checkpoint (the ref its snapshot was
   *  pushed to) is restored onto this spawn's checkout with
   *  `git restore --source=<ref>`, and the dead session's work branch is
   *  reused so its pushed commits come back as commits. A live session is
   *  never resumed. Absent ⇒ no resume, the spawn starts from its base
   *  branch. */
  resumeFrom?: { sessionId?: string; label?: string; taskId?: string }
  /** WP3 — serve an agentproto app's UI from INSIDE the sandbox box and
   *  return its public URL on the descriptor + result. Requires `sandbox`
   *  (a non-sandbox spawn carrying `appServe` is rejected): the app dir is
   *  resolved INSIDE the box (e.g. `/home/user/apps/<slug>` on the
   *  workstation image), installed via the box daemon's `app_install`, and
   *  `agentproto app serve --host 0.0.0.0 --port <port>` is launched
   *  detached through the box's `command_execute`. The port is appended to
   *  the spec's `extraPorts` so the provider resolves its public URL (also
   *  stamped into `sandboxPorts`), and the serve result lands on the
   *  descriptor's `appServe` field. See `sandbox-app-serve.ts`. */
  appServe?: SandboxAppServeSpec
  /** Isolate this session into its own git worktree instead of spawning in
   *  `cwd` directly. `true` provisions a worktree with an auto-minted branch/
   *  slug; `{ slug?, base? }` pins the slug and/or the base ref it's cut from.
   *  Honoured only at spawn depth 0 (a nested spawn inherits the parent's
   *  ground) and only for a `cwd` inside a git repo (nothing to isolate
   *  otherwise ⇒ spawns plain). The daemon's `worktrees.isolation` policy can
   *  force this on (`always`) or off (`never`) regardless — see
   *  `worktree-isolation.ts`. Ignored entirely for a `sandbox` spawn (the box
   *  already isolates). Cleanup is the human's job (`agentproto worktree
   *  rm|archive|gc`); the tree is never auto-removed on session exit. */
  worktree?: WorktreeField
  /** Acknowledge that spawning IN PLACE into a shared, dirty working tree is
   *  intended, silencing the `sharedDirtyCwd` warning a nested implicit spawn
   *  would otherwise emit (see `decideWorktreeIsolation`). Only meaningful for
   *  a nested (depth > 0) spawn with no `worktree` request and no `sandbox`;
   *  ignored everywhere else. Default false — the warning fires. */
  allowSharedCwd?: boolean
  /** Start this session in permission-hold mode: every ACP permission request
   *  is surfaced + parked in the cross-session inbox (`permissions_list` /
   *  `permissions_respond`) instead of auto-answered. Threaded to the driver's
   *  `startSession({ permissionHold })` and recorded on the descriptor. Ignored
   *  for sandbox spawns (the box's own daemon owns permission handling).
   *  Default false — unchanged auto-answer behaviour. */
  permissionHold?: boolean
  /** Opt this child into the direct in-band crash notification: when it
   *  crashes (`markCrashed`), the supervisor-notify subscriber
   *  (`supervisor-notify.ts`) delivers a `[child-crashed] …` notice into its
   *  `parentSessionId`, if any — enqueued immediately when the parent is
   *  alive and idle, queued for its next turn when busy (never interrupted). Recorded verbatim onto {@link SessionDescriptor.notifyParentOnCrash};
   *  see that field's doc. Default true for an `executor` that has a declared or attached parent, false otherwise;
   *  an explicit `false` always opts out. The free external webhook path (`notifyUrl`) fires regardless of this flag. */
  notifyParentOnCrash?: boolean
  /** Which child events notify the parent (generalizes `notifyParentOnCrash`). */
  notifyParent?: NotifyParentEvent[]
  /** A REMOTE parent (host relay) forwarded by the host into a BOX daemon's
   *  `agent_start`: the parent session lives in the HOST daemon's registry,
   *  so the box row records it as `remoteParent` instead of
   *  `parentSessionId` and `message_parent` relays the report to the host
   *  (see `parent-relay.ts` and `docs/lineage-handover.md`). Recorded
   *  verbatim onto {@link SessionDescriptor.remoteParent}. */
  remoteParent?: { sessionId: string; url: string; token: string }
  /** A CREDENTIAL relay forwarded by the host into a BOX daemon's
   *  `agent_start` (see `credential-relay.ts`): where this session's nested
   *  spawns ask the HOST to resolve a profile the box does not hold. The
   *  token is kept in memory only, never on a descriptor. */
  credentialRelay?: { url: string; token: string }
  /** Daemon-internal (host → box): fake tokens, relay `HTTPS_PROXY`, public CA PEM. Never on a descriptor. */
  blindSecrets?: { env: Record<string, string>; caPem: string }
  /** Per-spawn opt-out of sentinel auto-link (AIP-60 §6/step 4): `false`
   *  means a PR this session opens is never auto-watched, regardless of
   *  `config.sentinel.autoWatchPrs`. Recorded verbatim onto
   *  {@link SessionDescriptor.sentinelAutoWatch}; `undefined`/`true` = allowed
   *  (still gated by the config default). */
  sentinel?: boolean
  /** Exempt this session from the idle-reaper (`isReapable` in
   *  idle-reaper.ts) regardless of how long it sits idle. Stamped straight
   *  onto the descriptor — see `SessionDescriptor.keepAlive`. Default false
   *  — unchanged reap-eligible behaviour. Toggleable later via the
   *  `session_set_keepalive` MCP verb. */
  keepAlive?: boolean
  /** The caller OWNS `label` exclusively for this spawn (`exclusiveLabel:`
   *  `true` on an operator root, or the implicit-permanent-predecessor
   *  path). Read by the spawn core's label-supersession check (#3648): a
   *  same-label holder that is still `starting` hands the label over, while
   *  one `running` mid-turn is never stopped — only reported. Never stops a
   *  session by itself. */
  exclusiveLabelOwner?: boolean
  /** Caller-declared "this is the same logical spawn" token — a PROMISE, not
   *  a guess. A second `agent_start` with the same `(adapter, cwd,
   *  idempotencyKey)` within `SPAWN_CLAIM_WINDOW_MS` of a SUCCESSFUL spawn
   *  returns that spawn's descriptor instead of forking a second process —
   *  the fix for a retried call otherwise silently duplicating a live
   *  agent. Always wins over the daemon's own derived (implicit) key when
   *  both would apply — see `dedupe` and `spawn-dedupe.ts`. Omitting this
   *  does NOT mean "spawn unconditionally" anymore: when the daemon's
   *  `spawn.dedupe` policy is `"always"` (the default) and this spawn
   *  carries a `label`, the daemon derives an implicit key in its place —
   *  see `dedupe` below to opt out per-call. */
  idempotencyKey?: string
  /** Per-call override for the daemon's `spawn.dedupe` policy (implicit
   *  dedupe when no `idempotencyKey` was supplied — see `spawn-dedupe.ts`).
   *  `false` is the escape hatch: never derive an implicit key for THIS
   *  spawn, regardless of policy — mirrors `attach: false` / `worktree:
   *  false`. `true` forces derivation even under an `"on-request"` policy,
   *  mirroring `attach: true`. Omitted ⇒ the policy mode decides. Has no
   *  effect when an explicit `idempotencyKey` is supplied (it already wins
   *  outright) or when this spawn carries no `label` (nothing to derive
   *  from either way). */
  dedupe?: boolean
  /**
   * OS-level confinement for the adapter's OWN spawned process
   * (`@agentproto/command-sandbox` — macOS Seatbelt / Linux bubblewrap),
   * threaded verbatim to `resolved.startSession({ commandSandbox })` →
   * `AgentCliRuntime.start`. NOT the AIP-36 `sandbox` field above — that
   * boots a whole nested daemon on a different machine/box (remote-box
   * session provider); this wraps THIS host's spawn argv so the adapter's
   * own process tree can't read/write outside `cwd` (and, `"strict"`,
   * reach the network), confinement an ACP permission seam can never see
   * since it only covers tool calls the adapter chooses to report. Exposed
   * on the `agent_start` MCP tool schema (`agent-tools.ts`) as of PR 6b —
   * when omitted here, the driver falls back to the workspace's
   * `.agentproto/command-sandbox.json` `adapterSpawn` key (a key distinct
   * from the top-level `mode` that same file also carries for
   * `command_execute` — see `@agentproto/command-sandbox`'s module doc for
   * why the two axes are never shared), or stays unconfined if that's unset
   * too. Ignored for a `sandbox` spawn (the box's own daemon would need to
   * apply this itself).
   */
  commandSandbox?: SandboxMode
}

export type SpawnAgentSessionResult =
  | {
      ok: true
      descriptor: SessionDescriptor
      output?: string[]
      /** Non-fatal spawn-time notices surfaced to the caller — currently the
       *  shared-dirty-cwd warning for a nested in-place spawn (see
       *  `decideWorktreeIsolation`'s `warn`). Absent when there's nothing to
       *  warn about. The spawn still succeeded; these are advisory. */
      warnings?: string[]
      /** Set when this result was returned to a duplicate call recognized
       *  via `idempotencyKey`, a derived implicit key, or the worktree
       *  label+cwd collision guard — no new process was spawned; `descriptor`
       *  is the ORIGINAL spawn's. Absent on the original (non-duplicate)
       *  call. */
      deduped?: boolean
      /** Set alongside `deduped` to say WHICH kind of dedup matched:
       *  `"explicit"` for a caller-supplied `idempotencyKey`, `"implicit"`
       *  for a daemon-derived key (see `spawn-dedupe.ts`), `"worktree-cwd"`
       *  for the WP-H label+cwd collision refusal (`findWorktreeLabelCwdCollision`
       *  above) — a spawn that landed in an already-live worktree under the
       *  same label. Both `"implicit"` and `"worktree-cwd"` are GUESSES, not
       *  a promise the caller made — surfacing which one fired lets a caller
       *  tell "you got back the session you thought you started" from "the
       *  daemon merged this into an unrelated-looking earlier spawn because
       *  it looked similar", instead of silently returning a different
       *  session than the one someone thought they started. Absent when
       *  `deduped` is absent. */
      dedupeSource?: "explicit" | "implicit" | "worktree-cwd"
    }
  | {
      ok: false
      code:
        | "adapter_not_found"
        | "no_cwd"
        | "app_boundary_cwd_outside"
        | "app_boundary_worktree"
        | "app_boundary_sandbox" | "app_session_posture"
        | "app_boundary_unenforceable" | "app_harness_unsupported" | "app_host_too_old"
        | "secrets_not_enabled"
        | "secrets_unsupported_target"
        | "secrets_open_failed" | "secrets_spaces_unsupported" | "secrets_spaces_unresolved" | "secrets_env_template_unsupported" | "secrets_env_template_invalid" | "unknown_bundle"
        | "orchestrator_not_enabled"
        | "orchestrator_max_depth_exceeded"
        | "orchestrator_child_quota_exceeded"
        | "invalid_role"
        | "invalid_agent"
        | "invalid_context_settings" | "invalid_command_sandbox"
        | "role_spawn_denied"
        | "unsupported_auth_mode"
        | "unsupported_auth_source"
        | "auth_source_unresolved"
        | "access_profile_not_found"
        | "access_profile_ineligible"
        | "access_profile_conflict"
        | "account_slot_unresolved"
        | "account_slot_exhausted"
        | "harness_preset_profile_unavailable"
        | "inference_endpoint_unresolved"
        | "inference_fit_check_failed"
        | "browser_unsupported"
        | "browser_unavailable"
        | "model_wallet_ineligible"
        | "model_adapter_incompatible"
        | "gateway_base_url_unsupported"
        | "agent_spawn_failed" | "capacity_deferred"
        | "sandbox_provider_not_found"
        | Extract<SandboxBootResult, { ok: false }>["code"]
        | "sandbox_boot_cancelled"
        | "sandbox_reconnect_failed"
        | "sandbox_proxy_failed"
        | "device_spawn_unreachable"
        | "device_offline"
        | "sandbox_reuse_ambiguous"
        | "sandbox_reuse_workspace_mismatch"
        | "sandbox_app_serve_failed"
        | "sandbox_cwd_invalid"
        | "sandbox_workspace_setup_failed"
        | "sandbox_preflight_failed"
        | "sandbox_preflight_invalid"
        | "sandbox_spec_invalid"
        | "sandbox_egress_all_cooling"
        | "placement_invalid"
        | "sandbox_placement_exhausted"
        | "worktree_disabled"
        | "worktree_provisioner_not_enabled"
        | "worktree_provision_failed"
        | "worktree_requires_explicit_repo"
        | "device_spawn_requires_repo_identity"
        | "device_bridge_workspace_unknown"
        | "worktree_async_wait_conflict"
        | "turn_retry_rotate_invalid"
        | "cloud_spawn_refused" | "resume_conversation_unavailable" | "resume_cwd_missing"
        | "no_agent_ref"
        | "agent_manifest_unresolved"
        | "agent_manifest_unreadable"
        | "model_policy_refused"
        | "session_preset_invalid"
        | "operator_unresolvable"
        | "delegation_denied"
        | "auth_profile_denied"
        | "stdio_mount_denied"
        | "identity_unverified"
        | "identity_mismatch" | "native_tools_unenforceable" | "agent_native_tools_invalid"
      message: string
      details?: Record<string, unknown>
    }

export async function spawnAgentSession(deps: SpawnAgentSessionDeps, input: SpawnAgentSessionInput): Promise<SpawnAgentSessionResult> {
  const spawned = input.placement === undefined ? await spawnAgentSessionOnce(deps, input) : await spawnWithPlacementLadder(deps, input, input.placement)
  return recordSpawnRequest(deps.registry, input, spawned)
}

/** Try each rung of `placement.ladder` as an ordinary single-box spawn. The
 *  walk stops at the first rung that returns a session, so it can never move a
 *  session whose agent already started; see `placement-ladder.ts` for what
 *  counts as "this rung cannot place the box". */
async function spawnWithPlacementLadder(
  deps: SpawnAgentSessionDeps,
  input: SpawnAgentSessionInput,
  placement: PlacementInput,
): Promise<SpawnAgentSessionResult> {
  const invalid = (message: string): SpawnAgentSessionResult => ({ ok: false, code: "placement_invalid", message })
  if (input.sandbox !== undefined) {
    return invalid(
      "agent_start: `placement` and `sandbox` are mutually exclusive; put the sandbox on a ladder rung " +
        "(placement.ladder[].sandbox) or drop `placement`.",
    )
  }
  const parsed = placementInputSchema.safeParse(placement)
  if (!parsed.success) {
    return invalid(`agent_start: invalid placement: ${parsed.error.issues.map(i => `${i.path.join(".")}: ${i.message}`).join("; ")}`)
  }
  const { placement: _stripped, ladderCapacityWaitBudgetMs: _ignored, ...inherited } = input
  const ladder = resolveLadder(parsed.data.ladder, {
    ...(inherited.model !== undefined ? { model: inherited.model } : {}),
    ...(inherited.access !== undefined ? { access: inherited.access } : {}),
    ...(inherited.preflight !== undefined ? { preflight: inherited.preflight } : {}),
    ...(inherited.turnRetry !== undefined ? { turnRetry: inherited.turnRetry } : {}),
  })
  for (const [index, rung] of ladder.entries()) {
    const problem = placementRungProblem(rung, index)
    if (problem) return invalid(`agent_start: ${problem}`)
  }
  const spentRungRows = rungRowCleanup(deps.registry)
  const walk = await walkPlacementLadder(
    ladder,
    async (rung, index) => {
      // Only a rung the walk actually REACHED drops the previous rung's row.
      spentRungRows.dropSpent()
      const hasNextRung = index < ladder.length - 1
      const result = await spawnAgentSessionOnce(deps, {
        ...inherited,
        ...rungOverrides(rung),
        ...(hasNextRung ? { ladderCapacityWaitBudgetMs: rung.agentStartTimeoutMs ?? MAX_AGENT_START_TIMEOUT_MS } : {}),
      })
      if (result.ok) return { ok: true, value: result }
      spentRungRows.track(result)
      if (ladder.length > 1) {
        console.warn(
          `[placement] rung ${index + 1}/${ladder.length} (${rungProviderLabel(rung)}) cannot place the box: ` +
            `${result.code}${typeof result.details?.errorClass === "string" ? ` [${result.details.errorClass}]` : ""}: ` +
            result.message,
        )
      }
      return { ok: false, code: result.code, message: result.message, ...(result.details ? { details: result.details } : {}) }
    },
  )
  if (!walk.ok) {
    if (walk.exhausted) {
      return {
        ok: false,
        code: "sandbox_placement_exhausted",
        message:
          `agent_start: no placement rung could start the session (${formatPlacementAttempts(walk.attempts)}). ` +
          `Last failure: ${walk.failure.message}`,
        details: { attempts: walk.attempts },
      }
    }
    return {
      ok: false,
      code: walk.failure.code as Extract<SpawnAgentSessionResult, { ok: false }>["code"],
      message: walk.failure.message,
      details: { ...walk.failure.details, attempts: walk.attempts },
    }
  }
  const result = walk.value
  if (result.ok && result.deduped) return result
  const record: SessionPlacement = { rung: walk.rung, ladder, attempts: walk.attempts }
  const descriptor = deps.registry.recordPlacement(result.descriptor.id, record) ?? result.descriptor
  const skipped = walk.attempts.filter(a => a.outcome === "failed")
  return {
    ...result,
    descriptor,
    ...(skipped.length > 0
      ? {
          warnings: [
            ...(result.warnings ?? []),
            `agent_start: placement rung ${walk.rung + 1}/${ladder.length} (${rungProviderLabel(ladder[walk.rung]!)}) ` +
              `after ${skipped.length} skipped (${formatPlacementAttempts(skipped)})`,
          ],
        }
      : {}),
  }
}

async function spawnAgentSessionOnce(
  deps: SpawnAgentSessionDeps,
  input: SpawnAgentSessionInput,
): Promise<SpawnAgentSessionResult> {
  const ctx = { deps, input } as SpawnContext
  const resolveSpawnIntakeEarly = resolveSpawnIntake(ctx)
  if (resolveSpawnIntakeEarly !== undefined) return resolveSpawnIntakeEarly
  const resolveSpawnCloudAndPresetsEarly = await resolveSpawnCloudAndPresets(ctx)
  if (resolveSpawnCloudAndPresetsEarly !== undefined) return resolveSpawnCloudAndPresetsEarly
  const resolveSpawnCwdEarly = await resolveSpawnCwd(ctx)
  if (resolveSpawnCwdEarly !== undefined) return resolveSpawnCwdEarly
  const resolveSpawnWorktreeAndAgentEarly = await resolveSpawnWorktreeAndAgent(ctx)
  if (resolveSpawnWorktreeAndAgentEarly !== undefined) return resolveSpawnWorktreeAndAgentEarly
  const resolveSpawnRoleAndGatesEarly = await resolveSpawnRoleAndGates(ctx)
  if (resolveSpawnRoleAndGatesEarly !== undefined) return resolveSpawnRoleAndGatesEarly
  const resolveSpawnMcpMountsEarly = await resolveSpawnMcpMounts(ctx)
  if (resolveSpawnMcpMountsEarly !== undefined) return resolveSpawnMcpMountsEarly
  const resolveSpawnBrowserSkillsAndMemoryEarly = await resolveSpawnBrowserSkillsAndMemory(ctx)
  if (resolveSpawnBrowserSkillsAndMemoryEarly !== undefined) return resolveSpawnBrowserSkillsAndMemoryEarly
  const resolveSpawnBillingAuthEarly = await resolveSpawnBillingAuth(ctx)
  if (resolveSpawnBillingAuthEarly !== undefined) return resolveSpawnBillingAuthEarly
  const composeSpawnPromptEarly = await composeSpawnPrompt(ctx)
  if (composeSpawnPromptEarly !== undefined) return composeSpawnPromptEarly
  const claimSpawnIdempotencyEarly = await claimSpawnIdempotency(ctx)
  if (claimSpawnIdempotencyEarly !== undefined) return claimSpawnIdempotencyEarly
  const { accessProfileEcho, accessSlotByProfile, additionalReadPaths, agentsMdResolution, appBoundary, appendSystemPromptChannel, attachDecision, authEcho, bindOrchestratorLifecycle, boundaryFsZones, boundaryIsolateContext, boundaryWarnings, boxCwdRequest, bundleIds, callerAgentId, callerAgentManifestPath, callerAgentRoleHash, callerAgentToolsHash, callerExposedToolOptIn, callerToolDenyGrants, clerkHook, cloudRepoEnv, cloudResolved, configDefaults, daemonMcpUrl, descriptorRoute, exclusiveLabelOwner, explicitCwd, explicitWorkspaceSlug, finish, initialTitle, launchConfig, memoryMeta, memoryProjection, mintedSessionId, notifyParent, notifyParentOnCrash, notifySpawnAdmission, parentSessionId, preparationLink, provisionWorktree, reactionStamp, recordedDepth, recordedOperator, recordedOperatorDigest, registry, resolveFooterOwnerOrgs, resolveFooterSkipRepos, resolveProvenanceWrapGh, resolveSandboxProvider, resolved, resolvedContextContinuity, resolvedSlug, resumeBranch, resumeCheckpoint, resumeLabel, resumeSource, resumeTarget, resumeTaskId, sandboxOrchestratorForward, sandboxTarWorkspace, sandboxWorkspace, secretSessionProvider, sessionSkills, spawnDefaults, spawnWarnings, turnRetryInput, webhookNotifier, workspaceRulesResolution, worktreeAutoProvisioned, worktreeRequest } = ctx

  try {
    // Independent of cwd/the worktree — safe to resolve before either the
    // async or the synchronous provisioning branch below needs it.
    const resolvedMcpServers = await resolveMcpCredentialHeaders(ctx.mcpServers)
    // SESSION IDENTITY TOKEN (ts#2165 step 5, shadow): two copies of the mounts from here on. The DESCRIPTOR
    // copy is persisted and served by read surfaces, so it never carries a token, not even one a caller
    // supplied. The ADAPTER copy gets a freshly minted token on the daemon self-mount, and the same token goes
    // in an owner-only file whose path is in the child env (`deliverSessionToken`). The mint is lazy, right
    // before `startSession`: a spawn refused earlier leaves no credential (a failure AT it is revoked by the catches).
    const descriptorMcpServers = stripSessionTokenHeaders(resolvedMcpServers)
    const adapterMcpServersForStart = (configDir: string, cwd: string) =>
      deliverSessionToken(resolvedMcpServers, {
        mode: sessionTokenModeOf(configDefaults),
        adapter: ctx.input.adapter,
        sandbox: ctx.input.sandbox,
        daemonMcpUrl,
        sessionId: mintedSessionId,
        configDir, cwd,
      })
    // The driver env for a LOCAL spawn, shared by the async-worktree branch
    // below and the synchronous one. Both must hand the child the same
    // vars: the async branch used to start the driver with no `env` at all,
    // so a default worktree spawn's child had no identity vars and no `gh`
    // provenance shim, and the PRs it opened carried no footer (E75).
    // `configDir` is the isolated config dir that branch hands the driver.
    // Opened once per spawn (memoized: a resume retry must not open a second broker session).
    let secretEnvOpening: Promise<Record<string, string>> | undefined
    const openSecretEnv = (): Promise<Record<string, string>> => {
      if (!ctx.input.secrets || !secretSessionProvider) return Promise.resolve({})
      const secrets = ctx.input.secrets
      secretEnvOpening ??= secretSessionProvider({
        sessionId: mintedSessionId,
        allow: secrets.allow ?? [],
        ...secretRequestExtras(secrets, ctx.secretSpaces, ctx.secretEnvTemplate),
      }).then(
        grant => {
          holdSecretSession(mintedSessionId, grant)
          return grant.env
        },
        err => {
          throw new SecretSessionOpenError(err)
        },
      )
      return secretEnvOpening
    }
    // `spawnCwd` is where the driver child runs (the async branch's provisioned worktree): the env file is looked up there.
    const localSpawnEnv = async (configDir: string, spawnCwd: string | undefined): Promise<Record<string, string>> => {
      const secretEnv = { ...(await openSecretEnv()), ...(await boxBlindEnv(ctx.input.blindSecrets, mintedSessionId)) }
      // Opt-in `gh` provenance shim (provenance.wrapGh): when enabled, prepend
      // a shim dir to this session's PATH so any `gh pr create` it — or an
      // adapter subprocess shelling out — runs gets the daemon's provenance
      // footer stamped onto the created PR's body (see `gh-provenance-shim.ts`).
      // Off by default; only local spawns — a sandbox spawn runs on the box's
      // own daemon, which owns its own provenance.
      let ghProvenanceEnv: Record<string, string> = {}
      try {
        const wrapGh = await (resolveProvenanceWrapGh ?? loadProvenanceWrapGh)()
        // Opt-in `gh` call counting (AGENTPROTO_GH_COUNT), independent of
        // provenance: the shim journals one line per call and changes nothing.
        const countGh = resolveGhCount()
        if (wrapGh || countGh) {
          const shimDir = await ensureGhShimDir()
          const skipRepos = wrapGh ? await (resolveFooterSkipRepos ?? loadFooterSkipRepos)() : []
          const ownerOrgs = wrapGh ? await (resolveFooterOwnerOrgs ?? loadFooterOwnerOrgs)() : []
          ghProvenanceEnv = buildGhShimEnv({
            shimDir,
            basePath: process.env.PATH ?? "",
            adapter: ctx.input.harness ?? ctx.input.adapter,
            ...(ctx.input.model ?? resolved?.defaultModel
              ? { model: ctx.input.model ?? resolved?.defaultModel }
              : {}),
            ...(skipRepos.length > 0 ? { skipRepos } : {}),
            ...(ownerOrgs.length > 0 ? { ownerOrgs } : {}),
            ...(countGh ? { countLog: defaultGhCountLogPath() } : {}),
            ...(wrapGh ? {} : { provenance: false }),
          })
        }
      } catch {
        // Stamping is cosmetic — a shim-preparation failure must never block a
        // spawn. Fall through with no PATH shim (unchanged behaviour).
        ghProvenanceEnv = {}
      }
      // Session identity (SESSION_ID_ENV's doc, sessions.ts) — minted above as `mintedSessionId`, before the child
      // ever exec's. `agent_start` has no caller-facing `env` passthrough, so this is the entire env for this spawn.
      return withSessionCommandGuardEnv({
        ...loadWorktreeSessionEnv(spawnCwd), // the worktree's session env file first, below everything explicit here
        // Blind-secrets env (fakes, proxy, CA) before everything else so no broker-supplied name can shadow an
        // identity var below.
        ...secretEnv,
        // Provenance shim env FIRST (PATH + adapter/model) so the identity vars below always win — they must never be
        // forgeable or shadowed, and `ghProvenanceEnv` never carries an identity var anyway.
        ...ghProvenanceEnv,
        [SESSION_ID_ENV]: mintedSessionId,
        [WORKSPACE_SLUG_ENV]: resolvedSlug,
        // Lineage (PARENT_SESSION_ID_ENV's doc, sessions.ts) — mirrors
        // the descriptor's `parentSessionId` so the child can discover
        // who spawned it without a registry round-trip. Absent on a
        // parentless root spawn.
        ...(parentSessionId ? { [PARENT_SESSION_ID_ENV]: parentSessionId } : {}),
        // App identity (APP_ID_ENV's doc, sessions.ts) — set only for an
        // `app_run` spawn, so a daemon-tool proxy the child builds can
        // auto-fill `appId` into an `app_*` call that omits one.
        ...(ctx.input.appId ? { [APP_ID_ENV]: ctx.input.appId } : {}),
        // The app's resolved data dir (APP_DATA_DIR_ENV's doc, sessions.ts) -
        // set only for an `app_run` spawn, beside the identity vars so it can
        // never be shadowed by the ambient environment.
        ...(ctx.input.appDataDir ? { [APP_DATA_DIR_ENV]: ctx.input.appDataDir } : {}),
        // AIP-66 cloud (cloud-vendors.ts): tell the cloud relay where to
        // write the learned vendor session id — a path inside the SAME
        // isolated config dir the adapter was handed, never a credential.
        ...(cloudResolved
          ? {
              [CLOUD_SESSION_META_FILE_ENV]: cloudSessionMetaFilePath(configDir),
              ...cloudRepoEnv,
            }
          : {}),
      })
    }
    // The driver start options for a LOCAL spawn, built here ONCE for both
    // the async-worktree branch below and the synchronous one (E77). The two
    // branches used to build their own literal, and the async one drifted:
    // no `env` (E75), no resume-target resolution (it handed the adapter the
    // raw `resumeSessionId` and a fresh config dir), and no app-boundary
    // `fsZones`/`isolateHostContext`. Only what legitimately differs per
    // branch is a parameter: the cwd (the provisioned worktree on the async
    // path, known only after provisioning) and the activity pulse.
    const preCompactCommand = preCompactCommandFor(configDefaults, { adapter: ctx.input.adapter, sandbox: ctx.input.sandbox })
    const permissionAllow = permissionAllowFor(configDefaults, {
      adapter: ctx.input.adapter,
      label: ctx.input.label,
      sandbox: ctx.input.sandbox,
    })
    // Where the driver really starts (a resume keeps its target's dir): what the row and usage reads name.
    let sessionConfigDir = adapterConfigDirFor(mintedSessionId)
    const localStartOptions = async (startCwd: string, onActivity: () => void) => {
      const startConfigDir = (sessionConfigDir = resumeTarget?.configDir ?? sessionConfigDir)
      const { mcpServers: adapterMcpServers, env: tokenEnv } = adapterMcpServersForStart(startConfigDir, startCwd)
      return {
        cwd: startCwd,
        launchIdentity: ctx.launchIdentity, ...nativeToolsStart(ctx.input.adapter, resolved!, ctx.toolRestrictions),
        ...(resumeTarget ? { resumeSessionId: resumeTarget.adapterSessionId } : {}),
        // Persistent isolated-config dir, keyed by this session's id —
        // recorded on the descriptor so restart/lazy-resume can hand the
        // respawned adapter the same dir (native-resume store). Adapters
        // that don't isolate a config dir ignore it. A RESUME reuses the
        // target's dir instead (see `resolveResumeTarget`) — the provider's
        // conversation store lives inside it, so a fresh dir is exactly what
        // turns a resume into a blank spawn.
        configDir: startConfigDir,
        ...(sessionSkills.length > 0 ? { sessionSkills } : {}),
        ...(ctx.input.mode ? { mode: ctx.input.mode } : {}),
        ...(launchConfig.options ? { options: launchConfig.options } : {}),
        ...(launchConfig.wireModel ? { model: launchConfig.wireModel, ...(launchConfig.modelIsDefault ? { modelIsDefault: true } : {}) } : {}),
        ...(ctx.input.effort ? { effort: ctx.input.effort } : {}),
        ...(ctx.input.posture !== undefined ? { posture: ctx.input.posture } : {}),
        ...(ctx.input.contextProfile ? { contextProfile: ctx.input.contextProfile } : {}),
        ...(ctx.authSpec ? { auth: ctx.authSpec } : {}),
        ...(adapterMcpServers ? { mcpServers: adapterMcpServers } : {}),
        ...(ctx.input.permissionHold ? { permissionHold: true } : {}),
        ...sandboxEcho(ctx.input),
        // App boundary (computed above from `appBoundary`). An app-boundaried
        // spawn is refused any worktree today (`app_boundary_worktree`), so
        // the async branch never carries one, but the zones still ride
        // through here so the two branches cannot diverge if that changes.
        ...(boundaryFsZones ? { fsZones: boundaryFsZones } : {}),
        ...(appBoundary ? { appSession: true } : {}), ...(boundaryIsolateContext ? { isolateHostContext: true } : {}),
        // Projected PreCompact hook (`defaults.nativeHooks`), local
        // claude-code only: this helper never serves a sandbox spawn, the
        // resolver still checks so the rule lives in one place.
        ...(preCompactCommand ? { preCompactCommand } : {}),
        // Per-label permission grants (`defaults.permissionGrants`).
        ...(permissionAllow ? { permissionAllow } : {}),
        env: { ...(await localSpawnEnv(startConfigDir, startCwd)), ...tokenEnv }, // the token file path last, like the identity vars
        // Exact-file AGENTS.md read grant — the driver derives the
        // AGENTPROTO_ADDITIONAL_READ_PATHS env var (and the confinement
        // extra read paths) from this option itself, so the option is the
        // single authority. See additionalReadPathsForAgentsMd above.
        ...(additionalReadPaths.length > 0 ? { additionalReadPaths } : {}),
        // AGENT.md text on the adapter's declared system-prompt channel
        // (channel decision computed above — never set for a sandbox or
        // a no-channel adapter, which fell back to the prefix instead).
        ...(appendSystemPromptChannel !== undefined
          ? { appendSystemPrompt: appendSystemPromptChannel }
          : {}),
        // AIP-72 native-dir inject (decision above), the driver's channel.
        ...(memoryProjection ? { memoryProjection } : {}),
        ...((await shouldDisableNativeMemory(memoryProjection !== undefined))
          ? { disableNativeMemory: true }
          : {}),
        onActivity,
      }
    }
    // Try a fresh session if the adapter cannot load the prior conversation.
    const startLocalAgentSession = async (
      startArgs: Awaited<ReturnType<typeof localStartOptions>>,
    ): Promise<{ agentSession: AgentSessionLike; resumed: boolean }> => {
      try {
        await deps.recheckAccess?.(accessProfileEcho?.profileRef, true, authEcho?.authMode, ctx.accessIdentity)
        return { agentSession: await resolved!.startSession(startArgs), resumed: !!resumeTarget }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (
          !resumeTarget ||
          !(RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
        ) {
          throw err
        }
        spawnWarnings.push(`agent_start: conversation "${startArgs.resumeSessionId}" could not be loaded (${msg.split("\n")[0]}): started blank, without its context`)
        const { resumeSessionId: _dropped, env: { [SESSION_TOKEN_FILE_ENV]: _oldFile, ...envNoFile }, ...freshStartArgs } = startArgs
        const resumeDir = sessionConfigDir
        sessionConfigDir = adapterConfigDirFor(mintedSessionId)
        const again = sessionConfigDir === resumeDir ? undefined : adapterMcpServersForStart(sessionConfigDir, startArgs.cwd)
        await deps.recheckAccess?.(accessProfileEcho?.profileRef, true, authEcho?.authMode, ctx.accessIdentity)
        const agentSession = await resolved!.startSession({ ...freshStartArgs, env: again ? { ...envNoFile, ...again.env } : startArgs.env, ...(again?.mcpServers ? { mcpServers: again.mcpServers } : {}), configDir: sessionConfigDir })
        return { agentSession, resumed: false }
      }
    }
    // Claimed only once a resume actually succeeded, so a fallback fresh
    // spawn never wears a phantom `resumeVia` (resume-honesty).
    const resumedLineageFields = (): { resumedFrom?: string; resumeVia?: string } => ({
      ...(resumeSource ? { resumedFrom: resumeSource.id } : {}),
      resumeVia: "resumed via ACP",
    })
    // The native-tool sandbox for a LOCAL spawn, also shared: an app boundary
    // with enforced zones defaults it to "workspace".
    const localCommandSandbox = (startCwd: string) =>
      resolveEffectiveCommandSandbox(
        ctx.input.commandSandbox ?? (boundaryFsZones ? "workspace" : undefined),
        startCwd,
      )
    // AIP-66 cloud session identity (cloud-vendors.ts): persist the vendor
    // binding as `meta.cloud` (JSON-encoded — descriptor meta values are
    // strings). A fresh cloud spawn starts with just the vendor; a RE-ATTACH
    // carries the full learned mapping (vendor + sessionId + url) forward
    // from the source row so the revived descriptor keeps the vendor id.
    const carriedCloudMeta = resumeSource ? cloudMetaOf(resumeSource) : undefined
    const cloudMeta: CloudSessionMeta | undefined = cloudResolved
      ? {
          vendor: cloudResolved.vendor.slug,
          ...(carriedCloudMeta?.sessionId !== undefined
            ? { sessionId: carriedCloudMeta.sessionId }
            : {}),
          ...(carriedCloudMeta?.url !== undefined ? { url: carriedCloudMeta.url } : {}),
        }
      : undefined
    // The descriptor `meta` every spawn records, shared by the async
    // placeholder and the synchronous `spawnAgent` (E77): restart reads the
    // app boundary and `meta.cloud` back from here, and the gateway and
    // `session_role_refresh` read the agent identity, so a branch that
    // dropped them silently lost those on every async worktree session.
    // Spawn-time hints (`boardId`, `taskId`) ride the generic `meta` map; the
    // task ledger reads `meta.boardId` BEFORE the lineage walk.
    // Always present: every spawn records at least its resolved `role`.
    const spawnDescriptorMeta = (): Record<string, string> => ({
      ...(ctx.input.boardId ? { boardId: ctx.input.boardId } : {}),
      ...(ctx.input.taskId ? { taskId: ctx.input.taskId } : {}),
      ...(ctx.input.anonymousCaller ? { anonymous: "claude-code" } : {}),
      ...workflowOwnerMeta(ctx.input.workflowOwner),
      ...(appBoundary ? boundaryMeta(appBoundary) : {}),
      // The app whose own agent this is (`app_run`): its requires.apps tool grants apply.
      ...(ctx.input.appId ? { [APP_AGENT_META_KEY]: ctx.input.appId } : {}),
      // The app data dir this spawn was handed (`app_run`): a restart or a
      // continue-fresh re-asserts APP_DATA_DIR_ENV from it (the meta twin of
      // the env var, never caller-supplied).
      ...(ctx.input.appDataDir ? { [APP_DATA_DIR_META_KEY]: ctx.input.appDataDir } : {}),
      ...(cloudMeta ? { cloud: encodeCloudSessionMeta(cloudMeta) } : {}),
      // The caller's OWN AIP-42 manifest identity (see the capture
      // above). Trusted because the daemon resolved it at spawn; the
      // gateway reads it to bind the `create_tool`/`delete_tool` grant
      // to the caller session, never a caller-supplied payload field.
      ...(callerAgentId ? { agentId: callerAgentId } : {}),
      ...(callerAgentManifestPath ? { agentManifestPath: callerAgentManifestPath } : {}),
      // The fingerprint THIS spawn rendered: `session_role_refresh`'s
      // baseline (agent-role-refresh.ts). Only present alongside
      // `agentManifestPath`, which is what makes a session eligible
      // for a hot role refresh at all.
      ...(callerAgentRoleHash ? { agentRoleHash: callerAgentRoleHash } : {}),
      ...(callerAgentToolsHash ? { agentToolsHash: callerAgentToolsHash } : {}),
      // Role, store root, memory disabled (see `memoryMeta` above).
      ...memoryMeta,
      ...(reactionStamp ? reactionStamp.meta : {}),
    })
    // ── Async worktree provisioning ──────────────────────────────────
    // WP-F: `git worktree add` + the repo's `agentproto.json` setup hooks
    // can run minutes, and every prior guard (PR #803's claim window, #805's
    // implicit dedup) only treats the RETRY that provokes — this treats the
    // wait. WP-H made this the DEFAULT (see `WorktreeRequest.async`'s doc and
    // the defaulting above, right after `worktreeRequest = decision.request`)
    // — reached whenever `worktreeRequest.async` resolved truthy, whether the
    // caller asked for it explicitly or the default supplied it:
    // register a real, stable session NOW (status "starting"), settle the
    // retry-safety claim with THIS early result so a caller retry arriving
    // mid-provision dedupes against this row instead of forking a second
    // `git worktree add`, then finish provisioning + the driver spawn in the
    // background. `registry.settlePendingAgent` is the only thing allowed to
    // move status off "starting" — on success it flips to "running" and
    // fires the deferred initial prompt (never dispatched into a tree that
    // isn't built yet); on failure it flips to "error" with a readable
    // `lastError` so a spawn that can never run ends VISIBLY instead of
    // sitting in "starting" forever.
    if (worktreeRequest?.async && provisionWorktree) {
      const defaultModel = resolved?.defaultModel
      // Killing the placeholder aborts this controller (via the registry's
      // exit funnel): a queued provisioning drops out of the daemon-wide
      // queue, a running one has its install's process tree killed.
      const provisionAbort = new AbortController()
      const pendingDesc = registry.spawnAgentPending({
        id: mintedSessionId,
        ...(recordedOperator ? { operator: recordedOperator } : {}),
        ...(recordedOperator ? { ...(recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}), operatorProved: ctx.recordedOperatorProved === true } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}), ...(ctx.inheritedToolDenyGrants ? { inheritedToolDenyGrants: ctx.inheritedToolDenyGrants } : {}),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}), ...(ctx.toolRestrictions ? { toolRestrictions: ctx.toolRestrictions } : {}),
        ...ctx.resumeLineageFields,
        onCancel: () => provisionAbort.abort(),
        workspaceSlug: resolvedSlug,
        cwd: ctx.cwd,
        adapterSlug: ctx.input.adapter,
        adapterConfigDir: resumeTarget?.configDir ?? sessionConfigDir,
        harness: ctx.input.harness ?? ctx.input.adapter,
        ...(worktreeAutoProvisioned ? { worktreeAutoProvisioned: true } : {}),
        ...(resolved?.routeSelection !== undefined
          ? { routeSelection: resolved.routeSelection }
          : {}),
        ...adapterProviderField(ctx.input.adapter, resolved?.authDescriptor?.provider, descriptorRoute?.gateway),
        ...(resolved?.authDescriptor?.modelDerivedApiKey !== undefined
          ? { modelDerivedApiKey: resolved.authDescriptor.modelDerivedApiKey }
          : {}),
        ...(ctx.input.model ? { model: ctx.input.model } : defaultModel ? { model: defaultModel } : {}),
        ...(ctx.input.mode ? { mode: ctx.input.mode } : {}),
        ...(ctx.input.effort ? { effort: ctx.input.effort as EffortLevel } : {}),
        ...(ctx.input.posture !== undefined ? { posture: ctx.input.posture } : {}),
        ...(descriptorRoute ? { route: descriptorRoute } : {}),
        ...(ctx.input.contextProfile ? { contextProfile: ctx.input.contextProfile } : {}),
        ...(accessProfileEcho ? { accessProfile: accessProfileEcho } : {}),
        ...(accessSlotOf(accessProfileEcho, accessSlotByProfile, ctx.input.accessSlot)),
        ...(resumeLabel ? { label: resumeLabel } : {}),
        // CRASH RESUME - the task this session works on: the correlation key
        // a later relaunch names to resume THIS session's checkpoint.
        ...(resumeTaskId ? { taskId: resumeTaskId } : {}),
        ...(initialTitle ? { title: initialTitle } : {}),
        ...(descriptorMcpServers ? { mcpServers: descriptorMcpServers } : {}),
        ...(spawnDefaults.skills.length > 0 ? { skills: spawnDefaults.skills } : {}),
        ...(sessionSkills.length > 0 ? { sessionSkills } : {}),
        ...(parentSessionId ? { parentSessionId } : {}), ...(ctx.launchedBySessionId ? { launchedBySessionId: ctx.launchedBySessionId } : {}),
        ...(attachDecision.detached || ctx.input.detached ? { detached: true } : {}),
        ...(ctx.input.remoteParent ? { remoteParent: ctx.input.remoteParent } : {}),
        ...(ctx.input.credentialRelay ? { credentialRelay: ctx.input.credentialRelay } : {}),
        ...(notifyParentOnCrash ? { notifyParentOnCrash: true } : {}), ...(notifyParent && notifyParent.length > 0 ? { notifyParent } : {}),
        ...(ctx.input.sentinel === false ? { sentinelAutoWatch: false } : {}),
        meta: spawnDescriptorMeta(),
        ...(reactionStamp ? { origin: reactionStamp.origin } : ctx.input.origin ? { origin: ctx.input.origin } : {}),
        depth: recordedDepth,
        ...costCapFields(ctx.input),
        ...(ctx.input.costBudget !== undefined ? { costBudget: ctx.input.costBudget } : {}),
        contextContinuity: resolvedContextContinuity,
        ...(ctx.input.restartPolicy ? { restartPolicy: ctx.input.restartPolicy } : {}),
        ...(turnRetryInput ? { turnRetry: resolveTurnRetryPolicy(turnRetryInput) } : {}),
        ...(ctx.input.modelPolicy ? { modelPolicy: ctx.input.modelPolicy } : {}),
        ...(Object.keys(clerkHook).length > 0 ? { clerkHook } : {}),
        ...(ctx.input.trace !== undefined ? { trace: ctx.input.trace } : {}),
        ...(authEcho?.fingerprint
          ? {
              auth: {
                mode: authEcho.authMode,
                fingerprint: authEcho.fingerprint,
                provider: authEcho.provider,
                credentialSource: authEcho.credentialSource,
                setEnv: authEcho.setEnv,
              },
            }
          : {}),
        ...(ctx.input.permissionHold ? { permissionHold: true } : {}),
        // System-prompt text, carried on the row so restart/lazy-resume can
        // re-apply it on the same channel decision (channel or prefix).
        ...(ctx.input.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: ctx.input.appendSystemPrompt }
          : {}),
        ...(ctx.input.keepAlive ? { keepAlive: true } : {}),
      })
      // Stamp the AGENTS.md resolution (WP-R2) on the pending descriptor so
      // the deferred prompt pickup + the settled row both reflect it — same
      // fields as the sync path's `spawnAgent` stamp below. Device spawn
      // (#1637): the controller resolution is suppressed — "absent"/no path,
      // same meaning the sync-path comment above documents.
      pendingDesc.agentsMd = agentsMdResolution.path
      pendingDesc.agentsMdMode = agentsMdResolution.mode
      // Stamp the resolved per-workspace RULES.md path (WP-R4), when one was
      // found — present-or-absent, so an undefined field already means absent.
      if (workspaceRulesResolution.path) pendingDesc.rulesMd = workspaceRulesResolution.path
      if (bundleIds.length > 0) pendingDesc.bundles = bundleIds
      // Same harness warnings the sync path emits once its row exists.
      if (boundaryWarnings.length > 0) registry.emitHarnessWarning(pendingDesc.id, boundaryWarnings, ctx.input.label)
      if (ctx.input.harnessWarnings?.length) registry.emitHarnessWarning(pendingDesc.id, ctx.input.harnessWarnings, ctx.input.label)
      // Anything from here to the early return must never throw past this
      // point without settling the row it just registered — otherwise the
      // outer catch below would report `agent_spawn_failed` to the ORIGINAL
      // caller while leaving an orphaned "starting" placeholder no one will
      // ever resolve.
      try {
        bindOrchestratorLifecycle?.(pendingDesc.id)
        if (ctx.input.notifyUrl && webhookNotifier) {
          webhookNotifier.register(pendingDesc.id, ctx.input.notifyUrl, ctx.input.notifySecret)
        }
      } catch (err) {
        registry.settlePendingAgent(pendingDesc.id, {
          ok: false,
          message: `agent_start: spawn failed — ${
            err instanceof Error ? err.message : String(err)
          }`,
        })
        throw err
      }
      const earlyResult = finish({
        ok: true,
        descriptor: pendingDesc,
        ...(spawnWarnings.length ? { warnings: spawnWarnings } : {}),
      })
      const baseCwd = ctx.cwd, hookEnv = await commandGuardHookEnv(mintedSessionId) // setup hooks get the guard PATH
      void (async () => {
        let outcome: Awaited<ReturnType<WorktreeProvisioner>>
        try {
          outcome = await trackWorktreeProvision(
            { sessionId: mintedSessionId, cwd: baseCwd, ...(ctx.input.label ? { label: ctx.input.label } : {}) },
            () =>
              provisionWorktree({
                cwd: baseCwd,
                adapter: ctx.input.adapter,
                ...(worktreeRequest.slug ? { slug: worktreeRequest.slug } : {}),
                ...(worktreeRequest.base ? { base: worktreeRequest.base } : {}),
                ...(ctx.input.label ? { labelHint: ctx.input.label } : {}),
                setupLogPath: worktreeSetupLogPath(mintedSessionId),
                // Unattended path — no human present to retry a transient
                // failure, so bound it here rather than have the caller pay
                // for an entirely fresh worktree. See `runSetup`'s doc.
                retrySetupOnFailure: true,
                signal: provisionAbort.signal,
                ...(parentSessionId ? { callerId: parentSessionId } : {}),
                onProgress: progress => registry.reportProvisioning(pendingDesc.id, progress),
                onOutput: (text, stream) => registry.appendProvisioningOutput(pendingDesc.id, text, stream),
                ...provisionBoundsOf(worktreeRequest), env: hookEnv,
              }),
          )
        } catch (err) {
          console.warn(
            `[worktree] ${pendingDesc.id} provisioning failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
          registry.settlePendingAgent(pendingDesc.id, {
            ok: false,
            message: `agent_start: worktree provisioning failed — ${
              err instanceof Error ? err.message : String(err)
            }`,
          })
          return
        }
        const finalCwd = outcome.isolated ? outcome.cwd : baseCwd
        const preparation = outcome.isolated ? outcome.preparation : undefined
        if (outcome.isolated) {
          // WP-H: same refusal as the synchronous branch, timed to run
          // BEFORE the driver process is forked — the caller already holds
          // its own (early) descriptor for THIS session, so unlike the sync
          // path we can't hand back the other one instead; refusing here
          // means never starting a second live agent in the worktree, and
          // settling this pending session as a readable error pointing at
          // the one that's already live, rather than promoting it to a
          // real duplicate. See `findWorktreeLabelCwdCollision`'s doc.
          const dupe = findWorktreeLabelCwdCollision(registry, pendingDesc.id, ctx.input.label, finalCwd)
          const asyncCollisionCheck: SpawnAdmissionCheck = {
            stage: "worktree-collision-async",
            ...(dupe ? { collisionSessionId: dupe.id } : {}),
            label: ctx.input.label ?? "",
            cwd: finalCwd,
          }
          const asyncCollisionAdmission = evaluateSpawnAdmission(asyncCollisionCheck)
          notifySpawnAdmission(asyncCollisionCheck, asyncCollisionAdmission)
          if (asyncCollisionAdmission.decision.outcome === "deny") {
            registry.settlePendingAgent(pendingDesc.id, {
              ok: false,
              message: asyncCollisionAdmission.decision.message,
            })
            return
          }
          if (spawnAdmissionOutcome(asyncCollisionAdmission) !== "allow") {
            throw new Error("unreachable spawn admission outcome")
          }
        }
        try {
          // Started before the abort check so an aborted spawn still settles it.
          if (preparation) preparationLink.start(preparation, { id: pendingDesc.id, controller: provisionAbort })
          provisionAbort.signal.throwIfAborted()
          const effectiveCommandSandbox = await localCommandSandbox(finalCwd)
          Object.assign(pendingDesc, sandboxEcho({ ...ctx.input, commandSandbox: effectiveCommandSandbox }))
          const { agentSession, resumed } = await startLocalAgentSession(
            await localStartOptions(finalCwd, () => registry.pulseActivity(pendingDesc.id)),
          )
          if (resumed) Object.assign(pendingDesc, resumedLineageFields())
          // The record was made before the harness answered: correct the model it names.
          const modelWarnings = await correctStartedModel(pendingDesc, {
            session: agentSession,
            modelIsDefault: launchConfig.modelIsDefault === true,
            route: descriptorRoute,
            accessProfileRef: accessProfileEcho?.profileRef,
          })
          if (modelWarnings.length > 0) registry.emitHarnessWarning(pendingDesc.id, modelWarnings, ctx.input.label)
          let asyncPrompt = ctx.effectivePrompt
          if (ctx.input.posture !== undefined) {
            const resolution = resolvePosture(ctx.input.posture, agentSession.availableModes ?? [])
            if (resolution.kind === "native" && agentSession.setSessionMode) {
              await agentSession.setSessionMode(resolution.mode.id)
            } else if (
              resolution.kind === "prompt" &&
              asyncPrompt &&
              typeof asyncPrompt === "string"
            ) {
              // Block-shaped prompt (attachment-bearing) skips the advisory
              // posture preamble too — same reasoning as the composition
              // skip above.
              asyncPrompt = `${resolution.preamble}\n\n${asyncPrompt}`
            }
          }
          const commandPreview = resolved!.commandPreview
          const readUsage = resolved!.readUsage
            ? () =>
                resolved!.readUsage!(agentSession.sessionId, {
                  cwd: finalCwd,
                  configDir: sessionConfigDir,
                })
            : undefined
          registry.settlePendingAgent(pendingDesc.id, {
            ok: true,
            agentSession,
            cwd: finalCwd,
            adapterConfigDir: sessionConfigDir,
            ...(commandPreview ? { commandPreview } : {}),
            ...(resolved?.resumable !== undefined ? { resumable: resolved.resumable } : {}),
            ...(resolved?.nativeTerminalResume !== undefined
              ? { nativeTerminalResume: resolved.nativeTerminalResume }
              : {}),
            ...(resolved?.nativeHooks !== undefined && resolved.nativeHooks.length > 0
              ? { nativeHooks: resolved.nativeHooks }
              : {}),
            ...(readUsage ? { readUsage } : {}),
            ...(asyncPrompt ? { initialPrompt: asyncPrompt } : {}),
            ...(asyncPrompt ? { initialPromptSystem: composedPreamble(asyncPrompt, ctx.input.prompt) } : {}),
          })
        } catch (err) {
          preparationLink.abort()
          // The row never went live: drop the credential minted for it.
          revokeSessionTokens(mintedSessionId)
          void releaseSecretSession(mintedSessionId)
          registry.settlePendingAgent(pendingDesc.id, {
            ok: false,
            message: `agent_start: spawn failed — ${
              err instanceof Error ? err.message : String(err)
            }`,
          })
        }
      })()
      return earlyResult
    }
    // ── Worktree provisioning (side-effecting half) ─────────────────
    // Runs AFTER the idempotency dedup above (a deduped retry returned
    // early, so it never reaches here — one logical spawn ⇒ at most one
    // worktree). Reassigns `cwd` to the freshly-created worktree so every
    // downstream step — `startSession`, `registry.spawnAgent`, and the
    // descriptor's own `worktreeFields(cwd)` edge — sees the worktree as the
    // session's ground with no extra bookkeeping. `isolated: false` means
    // `cwd` sits in no git repo (nothing to isolate) ⇒ spawn plain, unchanged.
    if (worktreeRequest && provisionWorktree) {
      let outcome: Awaited<ReturnType<WorktreeProvisioner>>
      const provisionCwd = ctx.cwd, hookEnv = await commandGuardHookEnv(mintedSessionId) // setup hooks get the guard PATH
      try {
        outcome = await trackWorktreeProvision(
          { sessionId: mintedSessionId, cwd: provisionCwd, ...(ctx.input.label ? { label: ctx.input.label } : {}) },
          () =>
            provisionWorktree({
              cwd: provisionCwd,
              adapter: ctx.input.adapter,
              ...(worktreeRequest.slug ? { slug: worktreeRequest.slug } : {}),
              ...(worktreeRequest.base ? { base: worktreeRequest.base } : {}),
              ...(ctx.input.label ? { labelHint: ctx.input.label } : {}),
              setupLogPath: worktreeSetupLogPath(mintedSessionId),
              // Same reasoning as the async branch above — see `runSetup`'s doc.
              retrySetupOnFailure: true,
              // No registry row exists yet (and no abort handle: the caller holds
              // the RPC open), so this branch gets the throttling and the
              // `session:provisioning` events keyed by the id the session will
              // have, but no descriptor field and no mid-provision cancellation.
              ...(parentSessionId ? { callerId: parentSessionId } : {}),
              onProgress: progress => registry.reportProvisioning(mintedSessionId, progress),
              ...provisionBoundsOf(worktreeRequest), env: hookEnv,
            }),
        )
      } catch (err) {
        return finish({
          ok: false,
          code: "worktree_provision_failed",
          message: `agent_start: worktree provisioning failed — ${
            err instanceof Error ? err.message : String(err)
          }`,
        })
      }
      if (outcome.isolated) {
        ctx.cwd = outcome.cwd
        // WP-H: refuse rather than fork a second driver process into a
        // worktree another LIVE session already occupies under the same
        // label — see `findWorktreeLabelCwdCollision`'s doc. Runs BEFORE
        // `startSession` below, so the duplicate is never actually started;
        // the caller gets the existing session's descriptor back instead,
        // exactly like an idempotency-key dedupe.
        const dupe = findWorktreeLabelCwdCollision(registry, mintedSessionId, ctx.input.label, ctx.cwd)
        const syncCollisionCheck: SpawnAdmissionCheck = {
          stage: "worktree-collision-sync",
          ...(dupe ? { collisionSessionId: dupe.id } : {}),
        }
        const syncCollisionAdmission = evaluateSpawnAdmission(syncCollisionCheck)
        notifySpawnAdmission(syncCollisionCheck, syncCollisionAdmission)
        if (spawnAdmissionOutcome(syncCollisionAdmission) === "reuse" && dupe) {
          return finish({
            ok: true,
            descriptor: dupe,
            deduped: true,
            dedupeSource: "worktree-cwd",
            ...(spawnWarnings.length ? { warnings: spawnWarnings } : {}),
          })
        }
        if (spawnAdmissionOutcome(syncCollisionAdmission) !== "allow") {
          throw new Error("unreachable spawn admission outcome")
        }
        if (outcome.preparation) preparationLink.start(outcome.preparation)
      }
    }
    // The registry doesn't assign a session id until `spawnAgent`
    // returns below, but `onActivity` can start firing as soon as
    // `startSession` connects — this box lets the closure defer
    // pulsing until the id is known, dropping any pre-spawn activity.
    let liveSessionId: string | undefined

    let agentSession: AgentSessionLike
    let commandPreview: string | undefined
    let readUsage: (() => Promise<import("../accounts/usage.js").UsageReadResult | null>) | undefined
    let sandboxModel: string | undefined
    let sandboxId: string | undefined
    let sandboxProvider: string | undefined
    let sandboxEgressIp: { slot: string; publicIp: string } | undefined
    let sandboxProviderChoice: SandboxProviderChoice | undefined
    let sandboxConfig: Record<string, unknown> | undefined
    let sandboxTeardown: SandboxLifecyclePolicy["teardown"] | undefined
    let sandboxPauseAfterIdleMs: number | undefined
    let sandboxDeliveryTarget: SandboxDeliveryTarget | undefined
    // HOST repo root behind the in-box checkout. `cwd` is replaced by the
    // box's own path after boot, so capture it now for the exit-time
    // checkpoint gc (`SessionDescriptor.sandboxRepoRoot`).
    let sandboxRepoRoot: string | undefined
    let sandboxPorts: Record<number, string> | undefined
    let appServe: SessionAppServeInfo | undefined
    let commandSandbox: SandboxMode | undefined
    // BOOTSTRAP P7a — device-sandbox identity mapping. For a
    // `device:<fp|name>` spawn, the HOST's inner `agent_start` creates the
    // real conversation on the host's own daemon (a different session id —
    // issue #1637's `sess_305be17c` vs `sess_cf318f00`), and the proxy's
    // `sessionId` IS that host session id. Stamp the pairing onto the
    // controller descriptor so `device_prompt` can resolve a controller id
    // to the host id and the read paths can mirror host turns.
    let hostSessionId: string | undefined
    let hostFingerprint: string | undefined

    const checkpointConfig = resolveSandboxCheckpointConfig(configDefaults?.sandbox?.checkpoint, ctx.input.sandboxCheckpoint)

    if (ctx.input.sandbox !== undefined) {
      // BOX-LOGIN BRIDGE declaration for this spawn — the matching external
      // surface's `boxLogin`, or undefined for any bearer/api-key spawn (see
      // `boxLoginDeclFor`). Resolved ONCE here so the boot below and the auth
      // block it stamps agree on the same declaration.
      const boxLogin = boxLoginDeclFor(resolved?.authDescriptor, ctx.authSpec, authEcho?.provider)
      // Register the row NOW: `bootSandboxAgentSession` can spend minutes in
      // box create / workspace clone / inner `agent_start`, and a caller
      // polling `session_list` must see the spawn as `starting` during that
      // whole window instead of nothing at all. `registry.spawnAgent` below
      // adopts this same row once the driver session exists.
      // Killing the placeholder mid-boot aborts the boot: the phases below
      // check this signal and a cancelled boot tears its box down instead of
      // registering a session.
      sandboxRepoRoot = ctx.cwd
      const bootAbort = new AbortController()
      const pendingSandbox = registry.spawnAgentPending({
        id: mintedSessionId,
        ...(recordedOperator ? { operator: recordedOperator } : {}),
        ...(recordedOperator ? { ...(recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}), operatorProved: ctx.recordedOperatorProved === true } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}), ...(ctx.inheritedToolDenyGrants ? { inheritedToolDenyGrants: ctx.inheritedToolDenyGrants } : {}),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}), ...(ctx.toolRestrictions ? { toolRestrictions: ctx.toolRestrictions } : {}),
        workspaceSlug: resolvedSlug,
        cwd: ctx.cwd,
        adapterSlug: ctx.input.adapter,
        harness: ctx.input.harness ?? ctx.input.adapter,
        depth: recordedDepth,
        provisioningPhase: "sandbox",
        onCancel: () => bootAbort.abort(),
        ...(ctx.input.label ? { label: ctx.input.label } : {}),
        ...(ctx.input.title ? { title: ctx.input.title } : {}),
        ...(ctx.input.model ? { model: ctx.input.model } : {}),
        ...(parentSessionId ? { parentSessionId } : {}), ...(ctx.launchedBySessionId ? { launchedBySessionId: ctx.launchedBySessionId } : {}),
        ...costCapFields(ctx.input),
        ...(ctx.input.costBudget !== undefined ? { costBudget: ctx.input.costBudget } : {}),
      })
      ctx.sandboxPendingId = pendingSandbox.id
      const delegatedProfileRefs = delegatedProfileRefsFor({
        orchestrator: sandboxOrchestratorForward as boolean | { tools?: readonly string[] } | undefined,
        ownProfileRef: accessProfileEcho?.profileRef,
        sharedProfiles: configDefaults?.spawn?.sharedProfiles,
        delegateProfileRefs: ctx.input.access?.delegateProfileRefs,
      })
      const blind = await openBlindBoxSecrets(secretSessionProvider, ctx.input.secrets, ctx.secretSpaces, mintedSessionId)
      if (!blind.ok) {
        registry.settlePendingAgent(pendingSandbox.id, { ok: false, message: blind.message })
        ctx.sandboxPendingId = undefined
        return finish({ ok: false, code: "secrets_open_failed", message: blind.message, details: { errorRowId: pendingSandbox.id } })
      }
      const booted = await bootSandboxAgentSession({
        ...(deps.recheckAccess ? { beforeAgentStart: () => deps.recheckAccess!(accessProfileEcho?.profileRef, true, authEcho?.authMode, ctx.accessIdentity) } : {}),
        ...(blind.box ? { blindSecrets: blind.box } : {}),
        sandbox: ctx.input.sandbox,
        resolveSandboxProvider,
        adapter: ctx.input.adapter,
        sessionHolder: mintedSessionId,
        // AIP-36 shared-box refcount: the box ledger and the session proxy
        // count THIS session as attached by its id. Without it (a spawn with
        // no git workspace and no tar workspace, e.g. a plain cwd) every
        // close was a solo teardown and killed a box other sessions still
        // used. Delivery stays gated on a workspace plan, as before.
        sessionId: mintedSessionId,
        spawnWorkspaceSlug: resolvedSlug,
        signal: bootAbort.signal,
        checkpointConfig,
        // CRASH RESUME - the checkpoint of the DEAD session this spawn
        // continues, restored onto the new checkout (`git restore
        // --source=<ref>`). Absent for a plain spawn.
        ...(resumeCheckpoint
          ? { checkpointResume: { ref: resumeCheckpoint.ref, ...(resumeCheckpoint.sha ? { sha: resumeCheckpoint.sha } : {}) } }
          : {}),
        ...(ctx.input.sandboxCheckpointRestore !== undefined ? { checkpointSnapshot: ctx.input.sandboxCheckpointRestore } : {}),
        // controllers half of the #1647 pairing: the caller's EXPLICIT slug
        // rides the bridge so the TARGET daemon resolves it against ITS
        // registry (and fails loudly there when it can't). Undefined for
        // an implicit slug — the target then deals in `cwd`/active default
        // exactly as before (and the top-level no-identity guard already
        // refused the whole spawn before this point).
        ...(explicitWorkspaceSlug ? { workspaceSlug: ctx.input.workspaceSlug } : {}),
        // The host's own resolved `cwd` — valid as-is for a same-machine
        // provider (`local`); a genuinely remote box (e2b/Box) has its own,
        // disjoint filesystem (AIP-36 `mounts`, out of scope here — see the
        // plan's "local MCP servers unreachable from sandbox" risk, which
        // applies equally to bare filesystem paths). `bootSandboxAgentSession`
        // uses `explicitCwd` below to tell "the caller asked for THIS path"
        // apart from "cwd resolution defaulted to the host's active
        // workspace" — only the latter gets silently replaced by the
        // provider's own `defaultCwd` (e.g. e2b/Box's `/home/user`).
        cwd: ctx.cwd,
        explicitCwd: explicitCwd && boxCwdRequest === undefined,
        ...(boxCwdRequest !== undefined ? { boxCwdRequest } : {}),
        ...(descriptorMcpServers ? { mcpServers: descriptorMcpServers } : {}),
        ...(ctx.input.model ? { model: ctx.input.model } : {}),
        ...(ctx.input.effort ? { effort: ctx.input.effort } : {}),
        ...(ctx.input.posture !== undefined ? { posture: ctx.input.posture } : {}),
        ...(ctx.input.label ? { label: ctx.input.label } : {}),
        // A fresh box has neither the host's named profiles nor its keychain.
        // Forward the already-resolved credential when the caller selected a
        // profile; raw explicit auth remains supported for existing callers.
        ...(ctx.authSpec ? { auth: sandboxAuthFromResolved(ctx.authSpec, authEcho) } : ctx.input.auth ? { auth: ctx.input.auth } : {}),
        // BOX-LOGIN BRIDGE: the file-based login this spawn bills through
        // must exist INSIDE the box before its own fail-loud verify runs —
        // see `box-login-bridge.ts`. Absent for every bearer/api-key spawn.
        ...(boxLogin ? { boxLogin } : {}),
        ...(boxLogin && ctx.authSpec?.loginHome !== undefined ? { hostLoginHome: ctx.authSpec.loginHome } : {}),
        // PLAN-C — the resolved spec rides along so `env.autoPassthrough`
        // can inject the credential's env-var NAME into `env.passthrough`
        // (never the value) before the box boots.
        ...(ctx.authSpec ? { authSpec: ctx.authSpec } : {}),
        ...(accessProfileEcho ? { authProfileRef: accessProfileEcho.profileRef } : {}),
        ...(descriptorRoute ? { route: descriptorRoute } : {}),
        ...(ctx.input.appServe ? { appServe: ctx.input.appServe } : {}),
        ...(ctx.input.preflight && ctx.input.preflight.length > 0 ? { preflight: ctx.input.preflight } : {}),
        ...(configDefaults?.sandbox?.preflight?.probes?.length
          ? { preflightRegistry: buildPreflightRegistry(configDefaults.sandbox.preflight.probes) }
          : {}),
        ...(ctx.input.agentStartTimeoutMs !== undefined ? { agentStartTimeoutMs: ctx.input.agentStartTimeoutMs } : {}),
        ...(ctx.input.ladderCapacityWaitBudgetMs !== undefined
          ? { capacityWaitBudgetMs: ctx.input.ladderCapacityWaitBudgetMs }
          : {}),
        ...(sandboxTarWorkspace
          ? {
              tarWorkspace: sandboxTarWorkspace,
              onNotice: (text: string) => registry.recordNotice(mintedSessionId, text),
            }
          : {}),
        ...(sandboxWorkspace
          ? {
              workspace: sandboxWorkspace,
              // `worktree: false` is the only opt-out of the default `wt/`
              // work branch; absent mints one inside the workspace plan.
              ...(ctx.input.worktree === false
                ? { worktree: false as const }
                : normalizeWorktreeField(ctx.input.worktree) !== undefined
                  ? { worktree: normalizeWorktreeField(ctx.input.worktree) }
                  : // CRASH RESUME - reuse the dead session's work branch so
                    // its pushed commits come back as commits (the checkout
                    // step tracks `origin/<branch>` when it exists).
                    resumeBranch
                      ? { worktree: { slug: resumeBranch.slice(SANDBOX_BRANCH_PREFIX.length) } }
                      : {}),
              onDelivery: (record: SandboxDeliveryRecord) => {
                registry.recordSandboxDelivery(mintedSessionId, record, formatDeliveryNotice(record))
              },
              onCheckpoint: (record: SandboxDeliveryRecord) => {
                registry.recordSandboxCheckpoint(mintedSessionId, record, formatDeliveryNotice(record))
              },
              onDeliveryTargetChanged: (target: SandboxDeliveryTarget) => {
                registry.setSandboxDeliveryTarget(mintedSessionId, target)
              },
            }
          : {}),
        // NESTED ORCHESTRATION — the caller's `orchestrator` request,
        // forwarded onto the BOX's own `agent_start` (see the
        // `sandboxOrchestratorForward` comment above): the box daemon mints
        // the scope and mounts /mcp/orchestrator on its own loopback.
        ...(sandboxOrchestratorForward !== undefined
          ? { orchestrator: sandboxOrchestratorForward }
          : {}),
        // ROLE FORWARD — the host-resolved spawn-time role rides to the box
        // so the box daemon enforces the executor/supervisor delegation rule
        // consistently (see `bootSandboxAgentSession`'s `role` opt).
        ...(ctx.input.sandbox !== undefined ? { role: ctx.role.name } : {}),
        // PARENT RELAY: when this box session has a host-side parent, the
        // boot mints a relay token and forwards a REMOTE parent into the
        // box's own `agent_start` (the parent lives in the HOST registry).
        // No relay URL configured ⇒ nothing forwarded (the box keeps today's
        // clear "no recorded parent" error).
        ...(parentSessionId || delegatedProfileRefs.length > 0
          ? {
              parentRelay: {
                ...(parentSessionId ? { parentSessionId } : {}),
                boxSessionId: mintedSessionId,
                ...(delegatedProfileRefs.length > 0 ? { profileRefs: delegatedProfileRefs } : {}),
              },
            }
          : {}),
      })
      if (!booted.ok) {
        // The boot never produced a session: settle it as a VISIBLE error instead of
        // forgetting it (`.forgotten` hides it from every listing). Never live, so no credential kept.
        registry.settlePendingAgent(pendingSandbox.id, { ok: false, message: booted.message })
        ctx.sandboxPendingId = undefined
        revokeSessionTokens(mintedSessionId)
        void releaseSecretSession(mintedSessionId)
        return finish({ ...booted, details: { ...booted.details, errorRowId: pendingSandbox.id } })
      }
      // A kill landing right after the boot's own cancellation check: never adopt it.
      const liveRow = registry.get(mintedSessionId)
      if (bootAbort.signal.aborted || liveRow === undefined || liveRow.status !== "starting") {
        await booted.agentSession.close().catch(() => undefined)
        // An operator kill already stamped `killed`; a still-`starting` row settles.
        const message = `agent_start: sandbox boot cancelled because session "${mintedSessionId}" was ended while it was still starting`
        if (liveRow?.status === "starting") registry.settlePendingAgent(liveRow.id, { ok: false, message })
        ctx.sandboxPendingId = undefined
        return finish({ ok: false, code: "sandbox_boot_cancelled", message })
      }
      agentSession = booted.agentSession
      // Remember (in memory only) what auth the box was handed, so a restart
      // re-sends exactly that, or nothing (#3071). A host-resolved spec is
      // re-resolved by the restart itself, so only the raw/none case is kept.
      if (!ctx.authSpec) recordSandboxSpawnAuth(mintedSessionId, ctx.input.auth)
      commandPreview = booted.commandPreview
      sandboxId = booted.sandboxId
      sandboxModel = booted.model
      sandboxProvider = booted.provider
      sandboxEgressIp = booted.egressIp
      sandboxProviderChoice = booted.choice
      sandboxConfig = booted.sandboxConfig
      sandboxTeardown = booted.sandboxTeardown
      sandboxPauseAfterIdleMs = booted.pauseAfterIdleMs
      sandboxDeliveryTarget = booted.deliveryTarget
      sandboxPorts = booted.sandboxPorts
      appServe = booted.appServe
      ctx.sandboxSourceNotices = [...ctx.sandboxSourceNotices, ...(booted.notices ?? [])]
      if (booted.warnings?.length) {
        spawnWarnings.push(...booted.warnings)
        ctx.sandboxSourceNotices.push(...booted.warnings)
      }
      if (isDeviceSandboxTarget(ctx.input.sandbox)) {
        // BOOTSTRAP P7a — persist the controller→host id mapping. The proxy's
        // `sessionId` is the HOST's own session id (the inner `agent_start`'s
        // descriptor); an older host that returns no usable id leaves the
        // fields unset — everything downstream tolerates absence.
        hostSessionId = booted.agentSession.sessionId
        if (typeof hostSessionId === "string" && hostSessionId.length === 0) {
          hostSessionId = undefined
        }
        hostFingerprint =
          booted.deviceFingerprint ?? deviceTargetFromSpec(ctx.input.sandbox) ?? undefined
      }
      // The box may have gotten a DIFFERENT cwd than the host resolved
      // above (the provider's own `defaultCwd`, when the caller passed no
      // explicit `cwd` — see `bootSandboxAgentSession`) — reflect that on
      // the descriptor below, not the host path nothing actually used.
      ctx.cwd = booted.cwd
    } else {
      // `resolved` is guaranteed non-null here — the `input.sandbox ===
      // undefined` branch above already returned `adapter_not_found`
      // otherwise.
      //
      commandSandbox = await localCommandSandbox(ctx.cwd)
      // The adapter lists the gateway's tools while it starts, before the
      // descriptor below exists: stage what the gateway reads for this
      // caller until it is registered (spawning-caller-context.ts).
      ctx.unstageSpawningCaller = stageSpawningCaller(mintedSessionId, {
        meta: spawnDescriptorMeta(),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}), ...(ctx.toolRestrictions ? { toolRestrictions: ctx.toolRestrictions } : {}), ...(ctx.inheritedToolDenyGrants ? { inheritedToolDenyGrants: ctx.inheritedToolDenyGrants } : {}), ...(parentSessionId ? { parentSessionId } : {}), ...(ctx.launchedBySessionId ? { launchedBySessionId: ctx.launchedBySessionId } : {}),
      })
      const localStart = await startLocalAgentSession(
        await localStartOptions(ctx.cwd, () => {
          if (liveSessionId) registry.pulseActivity(liveSessionId)
        }),
      )
      agentSession = localStart.agentSession
      // The adapter accepted the resume id — the conversation continues.
      // Claimed only here (not up front) so a fallback fresh spawn never
      // wears a phantom `resumeVia` (resume-honesty).
      if (localStart.resumed) ctx.resumeLineageFields = resumedLineageFields()
      // A harness that advertises a matching ACP mode gets the canonical
      // posture as a real boundary before the initial prompt is sent. When no
      // native mode exists, the initial prompt carries the advisory preamble;
      // with no initial prompt there is no system-prompt channel to inject.
      if (ctx.input.posture !== undefined) {
        const resolution = resolvePosture(
          ctx.input.posture,
          agentSession.availableModes ?? [],
        )
        if (resolution.kind === "native" && agentSession.setSessionMode) {
          await agentSession.setSessionMode(resolution.mode.id)
        } else if (
          resolution.kind === "prompt" &&
          ctx.effectivePrompt &&
          typeof ctx.effectivePrompt === "string"
        ) {
          ctx.effectivePrompt = `${resolution.preamble}\n\n${ctx.effectivePrompt}`
        }
      }
      commandPreview = resolved!.commandPreview
      if (resolved!.readUsage) {
        const startedSession = agentSession
        readUsage = () =>
          resolved!.readUsage!(startedSession.sessionId, {
            cwd: ctx.cwd,
            configDir: sessionConfigDir,
          })
      }
    }

    const defaultModel = resolved?.defaultModel
    const { fields: modelFields, warnings: mismatchWarnings } = await startedModelFields({
      session: agentSession,
      sentModel: ctx.input.model || sandboxModel || defaultModel,
      modelIsDefault: launchConfig.modelIsDefault === true,
      route: descriptorRoute,
      accessProfileRef: accessProfileEcho?.profileRef,
    })
    spawnWarnings.push(...mismatchWarnings)
    // The daemon-composed part of the initial prompt (role disposition +
    // lineage line + AGENTS.md + posture) sits AHEAD of the caller's own
    // `prompt`. Recover it now that `effectivePrompt` is final so it can be
    // recorded as a SYSTEM turn on the daemon's event stream (see
    // `composedPreamble`) — the adapter still receives the single
    // concatenated `effectivePrompt`, unchanged.
    const initialSystemPrompt = composedPreamble(ctx.effectivePrompt, ctx.input.prompt)
    const desc = registry.spawnAgent({
      id: mintedSessionId,
      ...ctx.launchIdentity,
      ...(recordedOperator && recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}),
      ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}), ...(ctx.inheritedToolDenyGrants ? { inheritedToolDenyGrants: ctx.inheritedToolDenyGrants } : {}),
      ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}), ...(ctx.toolRestrictions ? { toolRestrictions: ctx.toolRestrictions } : {}),
      ...ctx.resumeLineageFields,
      ...(ctx.input.replaces ? { replaces: ctx.input.replaces } : {}),
      workspaceSlug: resolvedSlug,
      cwd: ctx.cwd,
      agentSession,
      adapterSlug: ctx.input.adapter,
      adapterConfigDir: sessionConfigDir,
      ...(worktreeAutoProvisioned ? { worktreeAutoProvisioned: true } : {}),
      ...(resolved?.resumable !== undefined ? { resumable: resolved.resumable } : {}),
      ...(resolved?.nativeTerminalResume !== undefined ? { nativeTerminalResume: resolved.nativeTerminalResume } : {}),
      ...(resolved?.nativeHooks !== undefined && resolved.nativeHooks.length > 0 ? { nativeHooks: resolved.nativeHooks } : {}),
      harness: ctx.input.harness ?? ctx.input.adapter,
      ...(resolved?.routeSelection !== undefined ? { routeSelection: resolved.routeSelection } : {}),
      ...(ctx.input.slug ? { slug: ctx.input.slug } : {}),
      ...adapterProviderField(ctx.input.adapter, resolved?.authDescriptor?.provider, descriptorRoute?.gateway),
      ...(resolved?.authDescriptor?.modelDerivedApiKey !== undefined
        ? { modelDerivedApiKey: resolved.authDescriptor.modelDerivedApiKey }
        : {}),
      ...modelFields,
      ...(ctx.input.mode ? { mode: ctx.input.mode } : {}),
      ...(ctx.input.effort ? { effort: ctx.input.effort as EffortLevel } : {}),
      ...(ctx.input.posture !== undefined ? { posture: ctx.input.posture } : {}),
      ...(ctx.input.contextProfile ? { contextProfile: ctx.input.contextProfile } : {}),
      ...(accessProfileEcho ? { accessProfile: accessProfileEcho } : {}),
      ...(accessSlotOf(accessProfileEcho, accessSlotByProfile, ctx.input.accessSlot)),
      ...(ctx.input.wait && ctx.effectivePrompt ? {} : ctx.effectivePrompt ? { initialPrompt: ctx.effectivePrompt } : {}),
      ...(initialSystemPrompt ? { initialPromptSystem: initialSystemPrompt } : {}),
      ...(resumeLabel ? { label: resumeLabel } : {}),
      // CRASH RESUME - the task this session works on: the correlation key a
      // later relaunch names to resume THIS session's checkpoint.
      ...(resumeTaskId ? { taskId: resumeTaskId } : {}),
      // Hand the caller-derived title to `spawnAgent` so it lands on the
      // descriptor BEFORE the `initialPrompt` (the ROLE-PREFIXED composed
      // prompt) is dispatched — otherwise `runAgentTurn`'s self-heal derives
      // the title from that composition's first sentence (the role
      // disposition) instead of the caller's ask. The overwrite below stays
      // as a belt-and-braces for the `wait` path (which sends the prompt
      // itself, not via `initialPrompt`).
      ...(initialTitle ? { title: initialTitle } : {}),
      ...(descriptorMcpServers ? { mcpServers: descriptorMcpServers } : {}),
      ...(spawnDefaults.skills.length > 0 ? { skills: spawnDefaults.skills } : {}),
      ...(sessionSkills.length > 0 ? { sessionSkills } : {}),
      ...(ctx.input.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: ctx.input.appendSystemPrompt }
        : {}),
      ...(bundleIds.length > 0 ? { bundles: bundleIds } : {}),
      // Parent attribution + depth. Set for spawns that arrived via the
      // scoped sub-gateway (WP4, parent from token) OR carry a trusted-loopback
      // `parentSessionId` lineage hint on the anonymous root path (WP-R1). A
      // plain root spawn with no hint stays parentless at depth 0. `depth` is
      // the scope-derived depth for a scoped spawn, else the hint parent's
      // `depth + 1` — see `recordedDepth`. (`parentSessionId` comes with `ctx.launchIdentity` above.)
      ...(attachDecision.detached || ctx.input.detached ? { detached: true } : {}),
      ...(ctx.input.remoteParent ? { remoteParent: ctx.input.remoteParent } : {}),
      ...(ctx.input.credentialRelay ? { credentialRelay: ctx.input.credentialRelay } : {}),
      ...(notifyParentOnCrash ? { notifyParentOnCrash: true } : {}), ...(notifyParent && notifyParent.length > 0 ? { notifyParent } : {}),
      meta: spawnDescriptorMeta(),
      ...(reactionStamp ? { origin: reactionStamp.origin } : ctx.input.origin ? { origin: ctx.input.origin } : {}),
      depth: recordedDepth,
      ...(commandPreview ? { commandPreview } : {}),
      ...costCapFields(ctx.input),
      ...(ctx.input.costBudget !== undefined ? { costBudget: ctx.input.costBudget } : {}),
      contextContinuity: resolvedContextContinuity,
      ...(ctx.input.restartPolicy ? { restartPolicy: ctx.input.restartPolicy } : {}),
      ...(turnRetryInput ? { turnRetry: resolveTurnRetryPolicy(turnRetryInput) } : {}),
      ...(ctx.input.modelPolicy ? { modelPolicy: ctx.input.modelPolicy } : {}),
      ...(Object.keys(clerkHook).length > 0 ? { clerkHook } : {}),
      ...(readUsage ? { readUsage } : {}),
      ...(ctx.input.trace !== undefined ? { trace: ctx.input.trace } : {}),
      // Verifiability: record the OBSERVABLE echo — resolved provider, mode,
      // credential source, the env var actually set, and a non-secret
      // fingerprint (never the credential). DECISION 9③/10②. Recorded only
      // when a credential actually resolved (fingerprint present); a
      // configured-but-missing-credential spawn fails fast in the driver
      // before a descriptor exists. For a sandbox spawn the echo is present
      // only when the HOST resolved the wallet (profileRef or config-default
      // auth) and forwarded it — which is exactly what the box then bills;
      // a credential-free box spawn (the box resolves its own or nothing)
      // echoes nothing rather than misrepresenting it.
      ...(authEcho?.fingerprint
        ? {
            auth: {
              mode: authEcho.authMode,
              fingerprint: authEcho.fingerprint,
              provider: authEcho.provider,
              credentialSource: authEcho.credentialSource,
              setEnv: authEcho.setEnv,
            },
          }
        : {}),
      ...(sandboxId ? { remote: true, sandboxId } : {}),
      // BOOTSTRAP P7a — device-sandbox identity mapping (see above). Only
      // meaningful for a device sandbox; absent for every local/cloud spawn.
      ...(hostSessionId ? { hostSessionId } : {}),
      ...(hostFingerprint ? { hostFingerprint } : {}),
      ...(sandboxProvider ? { sandboxProvider } : {}),
      ...(sandboxEgressIp ? { sandboxEgressIp: sandboxEgressIp.publicIp, sandboxEgressSlot: sandboxEgressIp.slot } : {}),
      ...(sandboxProviderChoice ? { sandboxProviderChoice } : {}),
      ...(sandboxConfig ? { sandboxConfig } : {}),
      ...(sandboxTeardown ? { sandboxTeardown } : {}),
      ...(sandboxPauseAfterIdleMs !== undefined ? { sandboxPauseAfterIdleMs } : {}),
      ...(sandboxDeliveryTarget ? { sandboxDeliveryTarget } : {}),
      ...(sandboxRepoRoot ? { sandboxRepoRoot } : {}),
      ...(sandboxDeliveryTarget && ctx.input.sandboxCheckpoint !== undefined
        ? { sandboxCheckpointOverride: ctx.input.sandboxCheckpoint }
        : {}),
      ...(sandboxId && ctx.input.preflight && ctx.input.preflight.length > 0 ? { preflight: ctx.input.preflight } : {}),
      ...(sandboxPorts ? { sandboxPorts } : {}),
      ...(appServe ? { appServe } : {}),
      ...sandboxEcho({ ...ctx.input, commandSandbox }),
      // Hold mode is a local-driver capability; a sandbox spawn proxies to the
      // box's own daemon, which handles permissions there.
      ...(ctx.input.permissionHold && ctx.input.sandbox === undefined ? { permissionHold: true } : {}),
      ...(ctx.input.keepAlive ? { keepAlive: true } : {}),
    })
    // The placeholder (if any) is now the live row: `spawnAgent` adopted it in
    // place, so the error path must not try to remove it as an orphan.
    preparationLink.bind(desc.id)
    ctx.sandboxPendingId = undefined
    // The registry now serves this caller's context itself.
    ctx.unstageSpawningCaller()
    // Stamp the title from the caller's ask BEFORE anything else can name
    // this session from the composed prompt instead: `spawnAgent` above,
    // when `initialPrompt` was passed, already ran the first turn's
    // synchronous prelude (including `sessions.ts`'s own `if (!title)`
    // derivation) before returning — so without this, the composed
    // prompt's disposition text would already have claimed the title by
    // the time control gets here. Assigning unconditionally overwrites
    // that; assigning here (rather than relying on the `wait`-mode
    // `sendPrompt` below) also covers the non-`wait` path, which never
    // calls `sendPrompt` at all.
    if (initialTitle) desc.title = initialTitle
    emitLaunchWarnings(registry, desc.id, ctx.input.label, [boundaryWarnings, ctx.input.harnessWarnings, mismatchWarnings], spawnWarnings)
    for (const notice of ctx.sandboxSourceNotices) registry.recordNotice(desc.id, notice)
    // Stamp the AGENTS.md resolution onto the descriptor (WP-R2) so
    // `sessions --json` / the summaries view can report the resolved path +
    // mode. `agentsMdMode` is non-optional once resolution ran — always set
    // here, even for "absent" (a real, reported state, not a missing field).
    // For a device spawn (#1637) the controller resolution was suppressed:
    // "absent" here means "NOT RESOLVED on this daemon", and `agentsMd`
    // stays undefined — no controller-side path is recorded that the
    // device's agent (or an operator reading either side's descriptor)
    // could mistake for a locally-readable file. The device's own daemon
    // stamps its own descriptor with ITS resolution.
    desc.agentsMd = agentsMdResolution.path
    desc.agentsMdMode = agentsMdResolution.mode
    // Stamp the resolved per-workspace RULES.md path (WP-R4), when one was
    // found — present-or-absent, so an undefined field already means absent.
    if (workspaceRulesResolution.path) desc.rulesMd = workspaceRulesResolution.path
    liveSessionId = desc.id
    // AIP-66 cloud learning (cloud-vendors.ts): the vendor session id only
    // exists after the relay's first prompt reaches the vendor — poll the
    // meta file the relay writes (path handed via
    // CLOUD_SESSION_META_FILE_ENV above) and stamp the learned mapping onto
    // `meta.cloud` the moment it appears, so a later restart/re-attach can
    // resume the VENDOR id. The watch has NO fixed timeout: it self-stops
    // on learn or when the session ends (status leaves starting/running);
    // timers are unref'd so they never hold the process open. A daemon
    // restart that kills the watch is covered by resolveCloudResumeId's
    // meta-file fallback at every resume point.
    if (cloudResolved) {
      watchCloudSessionMeta({
        metaFilePath: cloudSessionMetaFilePath(
          resumeTarget?.configDir ?? adapterConfigDirFor(mintedSessionId),
        ),
        vendor: cloudResolved.vendor.slug,
        shouldContinue: () => {
          const s = registry.get(desc.id)?.status
          return s === "starting" || s === "running"
        },
        onLearned: learned => {
          registry.mergeMeta(desc.id, { cloud: encodeCloudSessionMeta(learned) })
        },
      })
    }
    // PLAN-D1 §1 — the boot-time ledger stamp ran before this id existed;
    // backfill it now so `sandbox list` can point at the spawning session.
    // Best-effort.
    if (sandboxId) recordSandboxOrigin(sandboxId, desc.id)
    // No-key backstop for the same incident `idempotencyKey` guards: every
    // duplicate pair observed in production shared BOTH `label` AND `cwd`,
    // and both members were still alive when found. This needs no caller
    // opt-in (unlike the claim above) because it isn't trying to PREVENT the
    // second spawn — deliberate parallel spawns into one cwd are a real,
    // exercised pattern (see the `idempotencyKey` docblock) and refusing
    // them would break that. It just tells the operator, at spawn time
    // instead of twenty minutes later, that they now have two live sessions
    // that look like the same intent in the same place.
    //
    // Requires a shared `label`, not `cwd` alone: an unlabelled fan-out
    // (parallel workflow agents sharing one worktree, no label set) is
    // routine here and would make a cwd-only warning fire on essentially
    // every multi-agent worktree run, training operators to ignore it. A
    // shared label is the actual signal — it means the SAME declared intent
    // landed twice in the SAME place, which is what happened in the
    // incident and what deliberate fan-out (distinct labels, or no label at
    // all) doesn't look like.
    //
    // WP-E note: under the default `spawn.dedupe: "always"` policy this
    // branch mostly goes quiet for its own original incident shape — a
    // same-label/cwd/prompt repeat with no explicit `idempotencyKey` is now
    // usually caught (and DEDUPED, not merely warned about) by the implicit-
    // key claim above, which returns before a second `registry.spawnAgent`
    // is ever reached. This check still fires for the cases dedup doesn't
    // cover: a different `prompt` under the same label (implicit key
    // legitimately differs, so both spawn — and a human may still want to
    // know), `spawn.dedupe: "on-request"` with no per-call opt-in, or a
    // caller that set `dedupe: false`.
    if (desc.label && desc.cwd) {
      const dupe = registry
        .list()
        .find(
          s =>
            s.id !== desc.id &&
            s.label === desc.label &&
            s.cwd === desc.cwd &&
            (s.status === "running" || s.status === "starting"),
        )
      if (dupe) {
        const warn =
          `agent_start: another LIVE session ("${dupe.id}") already has the same ` +
          `label ("${desc.label}") and cwd ("${desc.cwd}") as this one. If this is a ` +
          `retried spawn rather than a deliberate parallel run, both are now editing ` +
          `the same working directory concurrently — check before proceeding.`
        spawnWarnings.push(warn)
        console.warn(`[agent_start] ${warn}`)
      }
    }
    // Supersession is never silent (#3648). A label is the operator's "this
    // is the one session for this intent"; when a spawn lands while a LIVE
    // session already carries it, the call has effectively replaced that
    // session's identity — in the reported case the caller even believed it
    // was restarting it. The spawn is still allowed (a legitimate parallel
    // run, `dedupe: false`, a differently-resolved adapter/cwd key), but the
    // response now says what it did. The smallest rule that fits
    // `exclusiveLabel`: a holder that is merely `running` keeps its label and
    // its turn — nothing here stops it — while a holder still `starting` has
    // not taken a turn yet, so an operator root spawn that OWNS the label
    // (`exclusiveLabel: true`, forwarded as `exclusiveLabelOwner`) takes it
    // over and the successor goes on carrying it. Same shape as the
    // declared-succession release in agent-tools.ts: the label moves with
    // the row that is actually the intent's session.
    //
    // Matched on the descriptor's `label`, NOT `operatorLabel` (what
    // `findLiveLabelHolder` reads): the implicit-dedupe caller — exactly the
    // shape in the report — passes a `label` and no `exclusiveLabel`, so its
    // rows never get an `operatorLabel`, and the exclusive check is blind to
    // them. This one sees the label hint every spawn carries.
    if (desc.label) {
      const holder = registry
        .list()
        .find(s => s.id !== desc.id && s.label === desc.label && (s.status === "running" || s.status === "starting"))
      if (holder) {
        const labelOwnerHandsOver = holder.status === "starting" && exclusiveLabelOwner === true
        const supersededWarn =
          `agent_start: superseded the live session "${holder.id}", which already carried the ` +
          `label "${desc.label}"${holder.cwd === desc.cwd ? ` and cwd ("${desc.cwd}")` : ""}. ` +
          (labelOwnerHandsOver
            ? "It had not taken a turn yet, so it hands the label over"
            : holder.status === "starting"
              ? "It had not taken a turn yet but is NOT stopped (this spawn does not own the label exclusively)"
              : "It is mid-run and was NOT stopped") +
          `; this call returned the new session "${desc.id}" instead.`
        spawnWarnings.push(supersededWarn)
        console.warn(`[agent_start] ${supersededWarn}`)
        if (labelOwnerHandsOver) {
          try {
            registry.setOperatorLabel(holder.id, undefined)
          } catch {
            // best-effort: the warning above already told the caller
          }
        }
      }
    }
    // Bind the scope-token's lifetime to the child session — once
    // it exits, the token is revoked so it can't outlive its child.
    bindOrchestratorLifecycle?.(desc.id)
    // Per-session webhook: register if notifyUrl was supplied and
    // the notifier is wired. Unregistered on session:exited by the
    // gateway's session-event bus handler.
    if (ctx.input.notifyUrl && webhookNotifier) {
      webhookNotifier.register(desc.id, ctx.input.notifyUrl, ctx.input.notifySecret)
    }
    // wait mode: block until the first turn completes, then return
    // the descriptor with cleaned output appended.
    if (ctx.input.wait && ctx.effectivePrompt) {
      try {
        await registry.sendPrompt(desc.id, ctx.effectivePrompt, {
          ...waitPromptSendOpts(registry, desc.parentSessionId, desc, ctx.effectivePrompt), ...(initialSystemPrompt ? { system: initialSystemPrompt } : {}),
        })
      } catch (err) {
        // The row was adopted by `registry.spawnAgent` above. A failed first
        // prompt dial (the box's `agent_prompt`) must not leave a live-looking
        // session whose turn never arrived; kill it so the box is released
        // and the caller gets the failure, not a stranded row.
        registry.kill(desc.id); revokeSessionTokens(mintedSessionId); void releaseSecretSession(mintedSessionId)
        throw err
      }
      const waitLines: string[] = []
      const waitUnsub = registry.attach(desc.id, (line: string) => {
        waitLines.push(line)
      })
      if (waitUnsub) waitUnsub()
      const waitTail = waitLines.slice(-80)
      const output = cleanAgentLines(waitTail)
      return finish({
        ok: true,
        descriptor: desc,
        output,
        ...(spawnWarnings.length ? { warnings: spawnWarnings } : {}),
      })
    }
    return finish({
      ok: true,
      descriptor: desc,
      ...(spawnWarnings.length ? { warnings: spawnWarnings } : {}),
    })
  } catch (err) {
    ctx.unstageSpawningCaller()
    // A boot that threw before `spawnAgent` adopted the placeholder settles it too.
    const failureMessage = await spawnFailureMessage(err, { adapter: ctx.input.adapter, model: ctx.input.model ?? resolved?.defaultModel, ...(ctx.listCatalogModels ? { listCatalogModels: ctx.listCatalogModels } : {}), ...(ctx.listAgentAdapters ? { listAgentAdapters: ctx.listAgentAdapters } : {}) })
    let neverWentLive = registry.get(mintedSessionId) === undefined
    if (ctx.sandboxPendingId !== undefined) {
      registry.settlePendingAgent(ctx.sandboxPendingId, { ok: false, message: failureMessage })
      ctx.sandboxPendingId = undefined
      neverWentLive = true
    }
    // A spawn that never went live keeps no credential: a settled error row is
    // not a live session, so its mere presence must not skip the revocation.
    if (neverWentLive) {
      revokeSessionTokens(mintedSessionId)
      void releaseSecretSession(mintedSessionId)
    }
    if (err instanceof AutomaticAccessPending) throw err
    return finish({
      ok: false,
      code: err instanceof SecretSessionOpenError ? "secrets_open_failed" : isNativeToolsRefusal(err) ? err.code : "agent_spawn_failed",
      message: failureMessage,
    })
  } finally {
    preparationLink.discardUnbound()
  }
}

