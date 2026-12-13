/**
 * Shared `agent_start` spawn logic — orchestrator scoped sub-gateway
 * minting, `mcpServers` merge, hermes default-mcpServers safety net,
 * depth/quota checks. Extracted from `agent-tools.ts` (the MCP tool)
 * so the HTTP route can reuse it without re-implementing (and
 * re-drifting from) the same behaviour.
 */

import { recordSpawnRequest } from "./handoff/spawn-request.js"
import type { AcpMcpServer } from "@agentproto/acp"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { loadAdapterSpawnSandboxConfig, type SandboxMode } from "@agentproto/command-sandbox"
import { adapterProviderField, effectiveAdapterProvider } from "./model-wire.js"
import { trackWorktreeProvision } from "./host/process-stats.js"
import { adapterConfigDirFor, mintSessionId, SESSION_ID_ENV, WORKSPACE_SLUG_ENV, PARENT_SESSION_ID_ENV, APP_ID_ENV, APP_AGENT_META_KEY, APP_DATA_DIR_ENV, APP_DATA_DIR_META_KEY, CALLER_SESSION_ID_HEADER, type AgentSessionLike, type SessionsRegistry, type SessionDescriptor, type RestartPolicy } from "./sessions/contract.js"
import {
  CLOUD_SESSION_META_FILE_ENV,
  CloudSpawnError,
  cloudMetaOf,
  cloudRepoSpawnEnv,
  cloudSessionMetaFilePath,
  encodeCloudSessionMeta,
  GIT_TOKEN_ENV,
  resolveCloudResumeId,
  resolveCloudSpawn,
  watchCloudSessionMeta,
  type CloudSessionMeta,
  type ResolvedCloudSpawn,
} from "@agentproto/cloud-agent"
import { RESUME_CONNECTION_LOST_RE, RESUME_ID_REJECTED_RE } from "./resume-strategies.js"
import {
  credentialRelayForSession,
  mintRelayForBox,
  revokeParentRelayGrant,
  type CredentialRelay,
} from "./parent-relay.js"
import { requestRelayedCredential, withBoxProfileHint } from "./accounts/credential-relay.js"
import {
  discoverRestoredAdapterConversation,
  restoreAdapterStore,
} from "./sandbox/adapter-store.js"
import {
  resolveTurnRetryPolicy,
  validateTurnRetryRotate,
  defaultTurnRetryForSpawn,
  type TurnRetryPolicyInput,
  type TurnRetryInput,
} from "./turn-retry-policy.js"
import { checkModelPolicy, type ModelPolicy } from "./model-policy.js"
import { getModelListSource } from "./model-list-store.js"
import { sessionTranscriptDir } from "./transcripts/transcript-writer.js"
import type { AgentAdapterLister, AgentAdapterResolver, CatalogModelsLister } from "./http-adapter-types.js"
import {
  loadWorkspacesConfig,
  findWorkspace,
  findWorkspaceByPath,
  getActiveWorkspace,
  type WorkspaceRemote,
  workspaceRemotePort,
} from "./config/workspaces-config.js"
import { loadConfig } from "./config/config.js"
import { recordSandboxSpawnAuth } from "./sandbox/spawn-auth.js"
import { resolveSpawnAuthIntent } from "./accounts/spawn-auth-intent.js"
import { resolveWorktreeIdentity } from "./git/identity.js"
import type { OrchestratorScope } from "./orchestrator-gateway.js"
import type { WebhookNotifier } from "./webhook-notifier.js"
import {
  resolveSpawnDefaults,
  resolveAuthSpec,
  AuthResolutionError,
  resolveSubscriptionCredential,
  SubscriptionSourceError,
  modelIdPrefixProvider,
  subscriptionSurfaceFor,
  boxLoginDeclFor,
  resolveBundleDefaults,
  resolveDefaultContextProfile,
  type SpawnDefaultsConfig,
  harnessDefaultsFor,
  type DefaultsAdapterAuthConfig,
  type ResolvedAuthSpec,
  type AuthEcho,
  type AdapterAuthDescriptor,
  type CredentialSource,
  forwardedSubaccountAuthInputs,
} from "./config/spawn-defaults.js"
import { effectiveBundles, loadBundles, type BundlesFile } from "./bundles.js"
import { loadImportedMcps, type ImportedMcpsConfig } from "./mcp/imports.js"
import {
  loadImportedSkills,
  resolveSessionSkills,
  type ImportedSkillsConfig,
  type ResolvedSessionSkill,
} from "./skill-imports.js"
import {
  buildRouteAwareLaunchConfig,
  type RouteAwareLaunchConfig,
} from "./config/launch-config.js"
import { eligibleProfilesForRoute, spawnEligibilityManifest } from "./eligibility-manifest.js"
import { profileAllowsModelId, profileModelAllowlistMessage } from "./accounts/profile-model-allowlist.js"
import { modelApplyMismatch, modelApplyWarning } from "./model-apply-mismatch.js"
import {
  resolveClaudeCodeOauthToken,
  verifyLocalLoginPresent,
} from "./accounts/claude-code-oauth-source.js"
import { readHostLoginJson, resolveCodexProfileLogin } from "./accounts/codex-profile-login.js"
import { resolveProfileSubaccount, type ResolvedProfileSubaccount } from "./accounts/subaccount-resolution.js"
import { getProviderKey } from "./accounts/providers-store.js"
import {
  buildLoginCopy,
  createBoxLoginRefresher,
  type BoxLoginDecl,
  type BoxLoginRefreshOutcome,
} from "./accounts/box-login-bridge.js"
import { getModelProvider } from "@agentproto/model-catalog/llm"
import {
  checkModelAdapterEligibility,
  checkModelWalletEligibility,
  modelAdapterIncompatibleMessage,
  modelWalletIneligibleMessage,
  reconcileModelRoute,
  serviceableModelRoutes,
  suggestModelSlugs,
} from "./catalog-models.js"
import { authProfileAsAdapterHint, gatewayAsAdapterHint } from "./adapter-slug-hint.js"
import {
  sandboxConfigForDescriptor,
  withSandboxSessionHolder,
  withSandboxSpawnContext,
} from "./sandbox/session-holder.js"
import {
  autoCredentialRefOf,
  buildSandboxSecretResolver,
  type SandboxSecretResolver,
} from "./sandbox/secret-resolver.js"
import {
  GH_TOKEN_ENV,
  SANDBOX_BRANCH_PREFIX,
  withGhTokenAlias,
  withoutReservedSandboxEnv,
  planSandboxWorkspace,
  looksLikeHostOnlyPath,
  resolveBoxCwdRequest,
  type CheckpointRestoreSnapshot,
  runSandboxWorkspaceSetup,
  type SandboxWorkspacePlan,
} from "./sandbox/workspace-remote.js"
import { resolveResumeSource } from "./checkpoint-resume.js"
import {
  formatDeliveryNotice,
  trackedSandboxDeliveryOpts,
  resolveSandboxCheckpointConfig,
  type SandboxDeliveryRecord,
  type SandboxDeliveryTarget,
  type SandboxCheckpointConfig,
  type ResolvedSandboxCheckpointConfig,
} from "./sandbox/delivery.js"
import { resolveSandboxWorkspaceSource } from "./sandbox/workspace-derive-remote.js"
import {
  setupTarWorkspace,
  tarCheckpointProxyOpts,
  type TarCheckpointTarget,
} from "./sandbox/tar-checkpoint.js"
import type { CatalogProvider } from "@agentproto/model-catalog"
import {
  getAuthProfile,
  listAuthProfiles,
  KeychainStore,
  type AuthMethod,
  type AdapterAuthManifest,
  type AuthProfile,
  type CostBudget,
  type SubaccountPin,
} from "@agentproto/auth"
import type { Posture, RouteSpec, ContextProfile, EffortLevel } from "./config/session-config.js"
import { legacyModePosture } from "./config/session-config.js"
import {
  describeBandLayers,
  layerContextSettings,
  resolveContextContinuityPolicy,
  type ContextContinuityPolicy,
  type ContextSettings,
  type ResolvedContextContinuityPolicy,
} from "./context-continuity.js"
import { resolvePosture } from "./canonical-posture.js"
import { touchUserPreset, type UserPreset } from "./user-presets.js"
import {
  defaultPresetFor,
  resolveSessionConfig,
  SessionPresetResolutionError,
  type HarnessPresetOverlay,
  type SessionConfigAxes,
} from "./session-preset-resolver.js"
import { getDefaultHarnessPreset } from "./harness-preset-store.js"
import type { AccountHealthStore } from "./accounts/health.js"
import {
  AccountSlotError,
  accessNamesSlot,
  isSlotRef,
  AccountSlotExhaustedError,
  resolveAccessSlots,
  resolveProfileRef,
  type AccountSlots,
} from "./accounts/slots.js"
import {
  HEADLESS_BROWSER_PROMPT_HINT,
  resolveBrowserMode,
  resolveHeadlessBrowser as realResolveHeadlessBrowser,
  trackBrowserSession,
  type ResolveHeadlessBrowser,
  type SpawnBrowserMode,
} from "./browser/mount.js"
import {
  DEFAULT_ROLE_DEPTH_CUTOFF,
  resolveRole,
  composeRoleContext,
  isExecutorFallback,
  canSpawn,
  mergeRoleRegistry,
  unknownDefaultAgents,
  DELEGATION_TOOL_NAMES,
} from "./role.js"
import type { DelegationReach, RoleProfile } from "./role.js"
import {
  DEFAULT_DELEGATION_GATE_MODE,
  decideDelegation,
  recordDelegation,
  type DelegationVerdict,
  type ManifestDelegates,
} from "./delegation-gate.js"
import {
  DEFAULT_PROFILE_GATE_MODE,
  callerProfileSet,
  decideProfileUse,
  recordProfileUse,
  type ProfileVerdict,
} from "./accounts/profile-gate.js"
import {
  DEFAULT_STDIO_MOUNT_GATE_MODE,
  decideStdioMount,
  recordStdioMount,
  stdioMountRequests,
  type StdioMountVerdict,
} from "./stdio-mount-gate.js"
import type { AllowlistEntry } from "./command-allowlist.js"
import {
  claimClassOf,
  decideSpawnProof,
  recordSpawnProof,
  spawnGateCallerId,
} from "./proof-gate.js"
import { decide as decidePermission } from "./permissions.js"
import { resolveDeferredToolsGatewayOption, resolveSpawnDeferredTools } from "./deferred-tools.js"
import { loadDefaultRoleRegistry } from "./role-registry.js"
import {
  resolveAgentsMd as realResolveAgentsMd,
  loadAgentsMdInlineMaxKb,
  cdContractLine,
  agentsMdForSandbox,
  type AgentsMdResolution,
} from "./agents-md.js"
import {
  resolveWorkspaceRules as realResolveWorkspaceRules,
  type WorkspaceRulesResolution,
} from "./workspace-rules.js"
import { composeContextFiles } from "./role-context-files.js"
import { deriveSessionTitle } from "./session-title.js"
import { resolveOperatorBinding } from "./session-operator.js"
import { isAbsolute, join } from "node:path"
import {
  APP_BOUNDARY_UNENFORCEABLE,
  FsZoneError,
  assessBoundaryEnforcement,
  boundaryFromMeta,
  boundaryMeta,
  boundaryToSandboxZones,
  resolveBoundaryPath,
  unenforceableMessage,
  unenforceableWarning,
  type AppBoundary,
} from "./apps/boundary.js"
import { syncPiModels } from "@agentproto/inference-endpoint"
import {
  fitCheckForTarget,
  projectInferenceBinding,
  resolveInferenceTarget,
  type DeviceProbeResult,
  type InferenceBindingRequest,
} from "./inference-binding.js"

/**
 * True when `p` (already absolute) sits inside `cwd` (or IS cwd). The
 * AGENTS.md read grant only ever covers paths OUTSIDE the session cwd —
 * inside-cwd files are already readable through the normal workspace
 * confinement, so granting them would be a no-op at best.
 */
function isPathInsideCwd(p: string, cwd: string): boolean {
  return p === cwd || p.startsWith(cwd.endsWith("/") ? cwd : cwd + "/")
}

/**
 * The exact-file read grant backing an inherited AGENTS.md pointer
 * (session-spawn WP-R2): when the daemon's prompt tells the agent to read an
 * AGENTS.md that lives OUTSIDE its session cwd (pointer mode, cwd below the
 * git toplevel), the session's own workspace tools are confined to that cwd
 * and the read fails with `path … escapes the workspace` — an agent can
 * then never act on the very contract it was told to load first. The fix is
 * the narrowest grant that closes the gap: READ access to that one exact
 * file, threaded to the adapter through
 * `startSession({ additionalReadPaths })` (env + commandSandbox + the
 * mastra-agent toolset). No parent-dir exposure, no write access, no extra
 * sibling — inline mode needs nothing (content already in the prompt) and
 * absent mode has no file to grant.
 */
function additionalReadPathsForAgentsMd(
  resolution: AgentsMdResolution,
  cwd: string,
): string[] | undefined {
  if (resolution.mode !== "pointer" || !resolution.path) return undefined
  const resolvedPath = resolution.path
  if (!isAbsolute(resolvedPath)) return undefined
  if (isPathInsideCwd(resolvedPath, cwd)) return undefined
  return [resolvedPath]
}

import { getMcpCredentialDeps } from "./mcp/credential-deps.js"
import {
  createSandboxAgentSessionHost,
  isSandboxBootCancelledError,
  isSandboxEgressAllCoolingError,
  isSandboxBoxGoneError,
  renamedSandboxKeyError,
  resolveLifecyclePolicy,
  SandboxHostBootFailedError,
  type SandboxAgentSessionHost,
  type SandboxLifecyclePolicy,
  type SandboxProviderChoice,
  type SandboxSpec,
} from "@agentproto/sandbox"
import { boxSpawnEnforcedPosturesOf, createSandboxAgentSessionProxy } from "./sandbox/agent-session-proxy.js"
import { projectRemoteUsage, type RemoteUsageSnapshot } from "./sandbox/usage.js"
import {
  defaultPreflightRegistry,
  buildPreflightRegistry,
  preflightFailedResult,
  runSandboxPreflight,
  unknownPreflightProbes,
  type PreflightRegistry,
} from "./sandbox/preflight.js"
import { egressHealthLedger, isEgressHealthErrorClass } from "./egress-health.js"
import {
  MAX_AGENT_START_TIMEOUT_MS,
  bootErrorClass,
  formatPlacementAttempts,
  placementInputSchema,
  placementRungProblem,
  resolveLadder,
  rungOverrides,
  rungProviderLabel,
  walkPlacementLadder,
  type PlacementInput,
  type SessionPlacement,
} from "./placement-ladder.js"
import { isDeviceOfflineError, isDeviceSandboxTarget } from "./sandbox/providers/device.js"

/** BOOTSTRAP P7a — the raw `device:<fp|name>` target a spawn pinned, when
 *  its sandbox is a paired device (bare-string or inline-spec form). The
 *  fallback `hostFingerprint` when the provider didn't resolve a real
 *  fingerprint (older runtime pieces): it stores the same idOrName string
 *  `HostRegistry.forwardHttp` accepts, so device_prompt/list reads that
 *  match on `fingerprint OR name` still resolve. */
function deviceTargetFromSpec(
  sandbox: string | unknown,
): string | undefined {
  const slug = typeof sandbox === "string" ? sandbox : (sandbox as { provider?: string } | undefined)?.provider ?? ""
  if (!slug.startsWith("device:")) return undefined
  const target = slug.slice("device:".length).trim()
  return target.length > 0 ? target : undefined
}

import {
  readSandboxLedger,
  recordSandboxBoot,
  recordSandboxLiveness,
  recordSandboxOrigin,
  recordSandboxState,
  recordSessionDetach,
  upsertSandboxLedger,
  resolveReuseFromLedger,
  type SandboxLedgerEntry,
} from "./sandbox/ledger.js"
import {
  DEFAULT_APP_SERVE_PORT,
  composeTeardownHooks,
  createGithubWorkspacePushAtClose,
  resolveGithubWorkspaceTokenFromBroker,
  startSandboxAppServe,
  type AppGithubWorkspaceAtServe,
  type SandboxAppServeSpec,
  type SessionAppServeInfo,
} from "./sandbox/app-serve.js"
import {
  sandboxAdapterBootPackages,
  sandboxInstallAdapterPackages,
  type SandboxProviderResolver,
} from "./sandbox/adapters.js"
import {
  decideWorktreeIsolation,
  loadSharedCheckoutPolicy,
  loadWorktreeIsolation,
  normalizeWorktreeField,
  type SharedCheckoutPolicy,
  type WorktreeField,
  type WorktreeIsolationMode,
  type WorktreeProvisioner,
  type WorktreeRequest,
} from "./git/isolation.js"
import {
  decideSpawnAttach,
  loadSpawnAttach,
  type AttachField,
  type SpawnAttachMode,
} from "./spawn-attach.js"
import {
  deriveImplicitIdempotencyKey,
  loadSpawnDedupe,
  type SpawnDedupeMode,
} from "./spawn-dedupe.js"
import {
  evaluateSpawnAdmission,
  type SpawnAdmission,
  type SpawnAdmissionCheck,
  type SpawnDedupeSource,
} from "./action-hooks/spawn-admission.js"
import { recordSpawnAdmission } from "./action-hooks/spawn-admission-counters.js"
import { reactionSpawnStamp } from "./action-hooks/reaction-context.js"
import type { AdmissionDecision } from "./action-hooks/types.js"
import {
  loadProvenanceWrapGh,
  ensureGhShimDir,
  buildGhShimEnv,
  resolveGhCount,
  defaultGhCountLogPath,
} from "./git/provenance-shim.js"
import { commandGuardHookEnv, withCommandGuardEnv } from "./command-guard-shim.js"
import { loadFooterOwnerOrgs, loadFooterSkipRepos } from "./git/provenance-skip.js"
import { prefixPrompt } from "./agent-projection.js"
import { stripOwner } from "@agentproto/app"
import { matchesAnyToolPattern } from "./tool-name-pattern.js"
import { antigravitySurfaceProfile } from "./antigravity-surface.js"
import { loadAgentManifestDefaults, resolveAgentManifestPath } from "./spawn-agent-manifest.js"
import { resolveAgentRef } from "./agent-ref.js"
import { parseAgentClerkHook, type ClerkHookConfig } from "@agentproto/clerk"
import { fingerprintAgentRole } from "./agent-role-refresh.js"
import { mintSessionToken, revokeSessionTokens, SESSION_TOKEN_HEADER } from "./session-credentials.js"
import {
  currentSecretSessionProvider,
  holdSecretSession,
  releaseSecretSession,
  SecretSessionOpenError,
  type SecretSessionProvider,
} from "./secret-session.js"
import {
  sessionTokenDeliverySafe,
  sessionTokenModeOf,
  sessionTokensMinted,
  type SessionTokenMode,
} from "./config/identity-defaults.js"
import { preCompactCommandFor } from "./config/native-hooks-defaults.js"
import { permissionAllowFor } from "./permission-grants.js"
import type { MemoryScope, MemoryStore } from "@agentproto/memory"
import type { Grant } from "@agentproto/policy"
import {
  memoryProjectionEnabled,
  shouldDisableNativeMemory,
  memoryStoreAt as defaultMemoryStoreAt,
  resolveMemoryStoreRoot,
  type AgentMemoryBinding,
} from "./memory/stores.js"
import {
  DEFAULT_MEMORY_DIGEST_MAX_CHARS,
  buildMemoryDigest,
  buildNativeMemoryProjection,
  decideMemoryInject,
  sessionAnchorTags,
  type NativeMemoryProjection,
} from "./memory/digest.js"
import { sessionMemoryScope } from "./caller-scope.js"
import { stageSpawningCaller } from "./spawning-caller-context.js"

/** `agent_start.sandbox`'s inline-spec form, plus the PR3 reuse field. See
 *  `SpawnAgentSessionInput.sandbox`. */
export type SandboxSpecInput = SandboxSpec & {
  reuse?: string
}

/**
 * Retry-safety for the process-forking half of `agent_start`.
 *
 * Why: `agent_start` is a non-idempotent, side-effecting call (it forks a
 * real adapter process) exposed over MCP's at-least-once transport. A slow
 * or dropped response followed by a caller retry — measured in production as
 * two live agents, same label/cwd, 7.7s apart, sharing one working directory
 * for ~5 minutes before a human noticed — currently spawns TWO processes
 * with no way for the caller to detect it (the tool result only ever carries
 * the LAST spawn's id).
 *
 * The primary mechanism is deliberately CALLER-SUPPLIED (`idempotencyKey`),
 * not derived from request content (adapter+cwd+prompt+label hash). An
 * unconditional content hash was tried and rejected: this file's own test
 * suite exercises a legitimate orchestrator fan-out where two structurally-
 * identical `agent_start` calls (same adapter, cwd, no label/prompt) under
 * one caller scope are expected to spawn as TWO distinct sessions — the
 * second is meant to be rejected by the maxChildren quota check, not
 * silently answered with the first session's descriptor. Intentional
 * identical-looking concurrent spawns are a real, exercised pattern here
 * (see also `Workflow`'s `isolation: "worktree"`, which exists precisely
 * because same-cwd concurrent agents are sometimes wanted and sometimes
 * dangerous) — content alone, unconditionally, can't tell the two apart.
 *
 * WP-E (spawn-dedupe-default): omitting `idempotencyKey` is no longer a
 * byte-for-byte no-op. A guard that only works when a caller remembers to
 * ask for it is not a guard — the same argument `spawn.attach` already
 * settled for parent lineage (`config.ts`'s `SpawnConfig.attach` docblock)
 * — so by default (`spawn.dedupe: "always"`) the daemon now DERIVES an
 * implicit key from `label` + a hash of `prompt` when the caller supplies
 * none (`deriveImplicitIdempotencyKey`, `spawn-dedupe.ts`). This doesn't
 * reopen the fan-out rejection above: derivation requires a `label` to
 * produce anything at all, and the fan-out pattern this docblock protects
 * is unlabelled by construction (same adapter/cwd, no label/prompt) — so it
 * stays outside implicit dedup exactly as before. A `label`-bearing repeat
 * is the incident's actual shape (PR #803's independently-derived label+cwd
 * warning backstop below found the same boundary), not the fan-out pattern.
 * The caller's own declared intent (an explicit key) still always wins over
 * a derived guess, and a per-call `dedupe: false` opts back out entirely.
 *
 * Scope: guards only the actual fork + registry registration (the `try`
 * block below) — the one irreversible side effect. Pre-flight validation
 * (depth/quota/role checks) still re-runs for a deduped retry; those are
 * pure functions of current state, not side effects, so re-running them is
 * harmless. The one known gap: a retry that resolves `orchestrator: true`
 * still mints a fresh scope token via `buildOrchestratorMcp` before the
 * dedup check is reached, and that token is never bound (leaked) since the
 * retry returns the ORIGINAL session's descriptor — accepted as a narrower,
 * pre-existing-shape problem than the double-process bug this fixes.
 *
 * Window: a resolved (successful) claim is remembered for
 * `SPAWN_CLAIM_WINDOW_MS` so a same-key retry seconds later still hits it;
 * a FAILED claim is dropped immediately so a genuine post-error retry tries
 * fresh instead of replaying the same failure forever. Scoped per registry
 * instance (WeakMap) so independent daemons/tests never share a cache.
 *
 * Sizing `SPAWN_CLAIM_WINDOW_MS`: it must outlive the retry it exists to
 * absorb, not just "feel generous". The retry is provoked by the CALLER's
 * own idle/request timeout giving up on a slow-but-succeeding spawn and
 * trying again — measured in the incident this guards against at 300s (the
 * `agent-cli` driver's own default per-completion timeout,
 * `packages/driver/agent-cli/src/model.ts`'s `timeoutMs ?? 5 * 60 * 1000`,
 * is the same order of magnitude and the best first-party corroboration of
 * that figure). A resolved claim that's GC'd before that timeout even
 * fires is a guard that's already gone by the time the retry it was built
 * for shows up — exactly the gap the incident exposed at the old 30s
 * value. 10 minutes (2x the 300s timeout) covers the retry arriving the
 * instant the client's timer fires, plus slack for the retry's own network
 * transit and clock skew between caller and daemon, without being so long
 * that a stale claim starts looking like a memory leak.
 *
 * That alone would make the map's worst case "unboundedly many resolved
 * claims sitting for up to 10 minutes" under high spawn-rate idempotent
 * traffic — the same class of problem the original 30s GC existed to cap,
 * just with a longer fuse. `MAX_RESOLVED_CLAIMS` bounds it independently of
 * time: once resolved entries exceed the cap, the OLDEST-resolved are
 * evicted first (a size/LRU backstop), so a burst of distinct idempotency
 * keys can't grow the map without limit even inside the window.
 */
const SPAWN_CLAIM_WINDOW_MS = 600_000

/**
 * Window for a claim staked by a DERIVED (implicit) key — see
 * `spawn-dedupe.ts` for how that key is built. Deliberately shorter than
 * `SPAWN_CLAIM_WINDOW_MS`, not just "shorter to be safe": an explicit
 * `idempotencyKey` is the caller's PROMISE that a same-key repeat within the
 * window is the same logical spawn, so it's sized to the full retry horizon
 * that promise needs to survive (see that constant's own docblock). An
 * implicit key is only a GUESS built from `label` + a prompt hash — nobody
 * told the daemon these two calls are the same spawn, it just noticed they
 * look alike. The retry this guards against still arrives on the same
 * client-timeout horizon as an explicit key's retry would (nothing about
 * being implicit changes WHEN a dropped-response retry fires) — so this
 * can't be cut down to "just cover an instant double-click" without missing
 * the exact incident-shaped retry the feature exists to catch. What
 * shrinking DOES buy: less time for a coincidence to happen. Every implicit
 * key is reachable from ANY caller that supplies a label and skips
 * `idempotencyKey` — a much wider, largely-unaudited surface than the
 * targeted opt-in explicit-key path — so a false-collision candidate
 * (automation that deliberately re-issues one label into one cwd with an
 * unchanged prompt, e.g. a periodic health-check spawn) has less time to
 * wander into the window before it's safely treated as a fresh spawn again.
 * 120s (2 minutes) is chosen as comfortably inside typical retry timers
 * (the 300s client default this repo has measured is still ~2.5x this
 * window away) while being short enough that a deliberately-repeated
 * automation run separated by anything more than a couple of minutes gets
 * its own session rather than reattaching to a stale one.
 */
const IMPLICIT_SPAWN_CLAIM_WINDOW_MS = 120_000

/** Backstop on map growth, independent of `SPAWN_CLAIM_WINDOW_MS` — see the
 *  docblock above. Only resolved claims count against this; an in-flight
 *  claim is bounded by real concurrent spawn load, not by this cap. */
const MAX_RESOLVED_CLAIMS = 1_000

export interface SpawnClaim {
  result: Promise<SpawnAgentSessionResult>
  /** Wall-clock time the claim settled successfully — undefined while
   *  still in-flight. Only set for `ok: true` results; see the docblock
   *  above for why a failure is dropped instead of cached. */
  resolvedAt?: number
  /** Eviction window for THIS claim, in ms. Defaults to
   *  `SPAWN_CLAIM_WINDOW_MS` (an explicit-key claim) when omitted; a claim
   *  staked from a derived implicit key sets `IMPLICIT_SPAWN_CLAIM_WINDOW_MS`
   *  instead — see that constant's docblock for why the two differ. */
  windowMs?: number
}

const spawnClaimsByRegistry = new WeakMap<SessionsRegistry, Map<string, SpawnClaim>>()

function claimsFor(registry: SessionsRegistry): Map<string, SpawnClaim> {
  let claims = spawnClaimsByRegistry.get(registry)
  if (!claims) {
    claims = new Map()
    spawnClaimsByRegistry.set(registry, claims)
  }
  return claims
}

/** Two independent eviction passes — see the sizing docblock above the two
 *  constants. Time first (a claim past its OWN `windowMs` — explicit and
 *  implicit claims share one map but carry different windows, see
 *  `SpawnClaim.windowMs` — is simply stale, regardless of map size), then a
 *  size/LRU pass over whatever resolved claims survive it. In-flight claims
 *  (`resolvedAt` undefined) are never touched by either pass — evicting one
 *  would let a retry that's still genuinely in-flight fork a second
 *  process, the exact bug this module exists to prevent. */
// Exported (only) so the eviction policy can be unit-tested directly against
// a synthetic map, instead of via a 1000+ real spawnAgentSession() calls.
export function gcSpawnClaims(claims: Map<string, SpawnClaim>, now: number): void {
  const resolved: [string, SpawnClaim][] = []
  for (const [k, claim] of claims) {
    if (claim.resolvedAt === undefined) continue
    const window = claim.windowMs ?? SPAWN_CLAIM_WINDOW_MS
    if (now - claim.resolvedAt > window) {
      claims.delete(k)
    } else {
      resolved.push([k, claim])
    }
  }
  const excess = resolved.length - MAX_RESOLVED_CLAIMS
  if (excess <= 0) return
  resolved.sort((a, b) => a[1].resolvedAt! - b[1].resolvedAt!)
  for (const [k] of resolved.slice(0, excess)) claims.delete(k)
}

/**
 * WP-H: does a LIVE (running/starting) session other than `excludeId`
 * already sit at `cwd` under `label`? Shared by the sync and async
 * worktree-provisioning branches, which call this ONLY once a spawn has
 * actually landed in an isolated worktree (`outcome.isolated`) — never for a
 * plain shared cwd, which stays covered by the general no-key backstop
 * further down (the `desc.label && desc.cwd` check), a WARNING, not a
 * refusal. That's a deliberate, narrower boundary than the general check:
 * an unlabelled parallel fan-out into one shared cwd is a real, exercised
 * pattern here (see `spawn-dedupe.ts`'s module docblock) and must stay
 * merely warned about at most — but a git worktree is provisioned FOR one
 * logical spawn, so two LIVE sessions sharing both its label and its cwd is
 * never that pattern; it's the retry-forked-a-duplicate incident this
 * module exists to close. Requires a non-blank `label` for the same reason
 * the implicit dedupe key does — unlabelled worktree fan-out (same slug,
 * no label) stays outside this check too.
 */
/** Where a worktree provisioning's setup-hook FULL output gets persisted —
 *  under the spawning session's own transcript dir, so it outlives a
 *  subsequently-reclaimed worktree and sits next to that session's other
 *  daemon-owned records (`events.jsonl`). Threaded onto every
 *  `provisionWorktree` call (both the sync and async-provisioning branches)
 *  as `WorktreeProvisionRequest.setupLogPath` — see that field's doc. */
function worktreeSetupLogPath(sessionId: string): string {
  return join(sessionTranscriptDir(sessionId), "worktree-setup.log")
}

/** The caller's per-spawn boot bounds, forwarded to the provisioner as-is
 *  (omitted fields fall through to its env / config / default resolution). */
function provisionBoundsOf(req: WorktreeRequest): { stallTimeoutMs?: number; maxMs?: number } {
  return {
    ...(req.stallTimeoutMs !== undefined ? { stallTimeoutMs: req.stallTimeoutMs } : {}),
    ...(req.maxMs !== undefined ? { maxMs: req.maxMs } : {}),
  }
}

function findWorktreeLabelCwdCollision(
  registry: SessionsRegistry,
  excludeId: string,
  label: string | undefined,
  cwd: string,
): SessionDescriptor | undefined {
  if (!label) return undefined
  return registry
    .list()
    .find(
      s =>
        s.id !== excludeId &&
        s.label === label &&
        s.cwd === cwd &&
        (s.status === "running" || s.status === "starting"),
    )
}

function profileMethodToAuthMode(method: AuthMethod): "subscription" | "api-key" {
  return method === "oauth-bearer" ? "subscription" : "api-key"
}

/** The provision-recipe methodId to verify a FILE-BASED subscription login
 *  under — convention `<provider>-oauth` (mastracode/opencode's
 *  `anthropic-oauth`/`openai-oauth`). Only meaningful for a MULTI-SURFACE
 *  adapter (`authSubscription` is an array): a single-surface adapter
 *  (codex, gemini) keeps today's behavior — undefined, so
 *  `verifyLocalLoginPresent` falls back to the recipe's default (first)
 *  method — since its recipe's method id doesn't follow this convention
 *  (codex: `"oauth-subscription"`, gemini: `"oauth-token"`). */
function subscriptionOauthMethodId(
  descriptor: AdapterAuthDescriptor | undefined,
  provider: string | undefined,
): string | undefined {
  if (!Array.isArray(descriptor?.authSubscription) || !provider) return undefined
  return `${provider}-oauth`
}

/** When the naive prefix-guessed route (`spawnEligibilityManifest`'s tier-3
 *  `modelIdPrefixProvider` shortcut for a `modelDerivedApiKey` adapter)
 *  doesn't make `profile` eligible, search this model's ACTUAL candidate
 *  routes (`serviceableModelRoutes` — the same reverse lookup the non-profile
 *  spawn path already trusts) for one that does. A candidate route is
 *  checked with the same authority an explicit `route.gateway` would carry
 *  (that's exactly what the prefix guess stands in for absent one), so a
 *  profile that genuinely bills a different route than the guess still
 *  spawns without the caller ever having to name `route.gateway` themselves.
 *  Returns the resolved projection only when EXACTLY one candidate route
 *  clears eligibility — zero (genuinely ineligible) or more than one
 *  (ambiguous) both fall through to `undefined` so the caller still fails
 *  loud. */
function resolveProfileAwareRoute(
  adapter: string,
  authDescriptor: AdapterAuthDescriptor,
  profile: AuthProfile,
  model: string | undefined,
): { manifest: AdapterAuthManifest; routeId: string; direct: boolean } | undefined {
  if (!model) return undefined
  const eligibleCandidates = serviceableModelRoutes(model)
    .map(gateway => spawnEligibilityManifest(adapter, authDescriptor, { gateway }, model))
    .filter(
      (candidate): candidate is { manifest: AdapterAuthManifest; routeId: string; direct: boolean } =>
        candidate !== undefined,
    )
    .filter(candidate => eligibleProfilesForRoute([profile], candidate.manifest, candidate.routeId, model).length > 0)
  return eligibleCandidates.length === 1 ? eligibleCandidates[0] : undefined
}

/** A resolved access-profile pin — the mechanical `spec` a driver applies
 *  plus the observable `echo` recorded on a session descriptor. */
export interface AccessProfileAuthResult {
  ok: true
  authSpec?: ResolvedAuthSpec
  authEcho?: AuthEcho
  /** GATEWAY route resolved by the profile-aware fallback (the caller named
   *  no `route.gateway`; `resolveProfileAwareRoute` found the single gateway
   *  route that makes the profile eligible). Already threaded into
   *  `authSpec` above (`resolveAuthSpec`'s `routeGateway` — gatewayAuth
   *  setEnv + preset base_url); surfaced so the caller can ALSO thread it
   *  into the launch config and the descriptor's `route` echo, exactly as an
   *  explicit `route: {gateway}` would be. Absent when the caller pinned a
   *  route themselves or the profile resolved on a direct endpoint. */
  resolvedRouteGateway?: string
  accessProfileEcho: {
    profileRef: string
    label?: string
    endpoint: string
    method: AuthMethod
    subaccount?: SubaccountPin
  }
}

export interface AccessProfileAuthError {
  ok: false
  code:
    | "access_profile_not_found"
    | "access_profile_ineligible"
    | "account_slot_unresolved"
    | "account_slot_exhausted"
    | "unsupported_auth_mode"
    | "unsupported_auth_source"
    | "auth_source_unresolved"
    | "auth_profile_denied"
  message: string
  details?: Record<string, unknown>
}

/** The typed refusal for an unresolvable account slot. A multi-account slot whose every
 *  account is exhausted gets its own code (`account_slot_exhausted`) and the
 *  nearest return time, so a caller can say "back at ..." instead of "failed". */
function slotRefusalOf(
  err: AccountSlotError,
  prefix: string,
): {
  ok: false
  code: "account_slot_exhausted" | "account_slot_unresolved"
  message: string
  details: Record<string, unknown>
} {
  if (err instanceof AccountSlotExhaustedError) {
    return {
      ok: false,
      code: "account_slot_exhausted",
      message: `${prefix}${err.message}`,
      details: { slotCode: err.code, slot: err.slot, retryAfter: err.retryAfter, accounts: err.accounts },
    }
  }
  return {
    ok: false,
    code: "account_slot_unresolved",
    message: `${prefix}${err.message}`,
    details: { slotCode: err.code, slot: err.slot },
  }
}

/** The (adapter × access × route × model) eligibility question, shared by the
 *  credential-bearing resolution ({@link resolveAccessProfileAuth}) and its
 *  credential-free twin ({@link validateAccessProfileEligibility} — the
 *  dry-run gate `POST /sessions/:id/handoff` runs so `--dry-run` fails with
 *  the SAME refusal the real handoff would give). */
export interface AccessProfileEligibilityInput {
  adapter: string
  /** Single named profile (back-compat). Superseded by {@link profileRefs}. */
  profileRef?: string
  /** Ordered candidate profiles. The runtime picks the FIRST one eligible for
   *  the model's route — the money-safe way for a caller (e.g. CI) to say
   *  "bill the Go key for an `opencode-go/*` model, the Zen key otherwise"
   *  without re-deriving the route itself. A missing profile anywhere in the
   *  list is a hard error (fail closed), never a silent skip. */
  profileRefs?: string[]
  authDescriptor: AdapterAuthDescriptor | undefined
  route?: RouteSpec
  /** Model used for eligibility (route/provider derivation) — falls back to
   *  `defaultModel` when omitted. */
  model?: string
  /** Adapter's own default model (`resolved.defaultModel`) — used ONLY for
   *  the eligibility check, deliberately NOT as a fallback for the
   *  `resolveAuthSpec({model})` call below (that call passes raw `model` as
   *  a caller-explicit signal; a resolver-supplied default there would
   *  misrepresent the request as having named a model it didn't). */
  defaultModel?: string
}

/** An eligible candidate as the ladder picked it: the profile, the (adapter ×
 *  route) projection it was judged against, and — when the ladder re-derived
 *  the route from the profile (`resolveProfileAwareRoute`) — the gateway
 *  route it resolved to. */
export interface AccessProfileEligibilityOk {
  ok: true
  profile: AuthProfile
  projected: NonNullable<ReturnType<typeof spawnEligibilityManifest>>
  resolvedRouteGateway?: string
}

/**
 * Resolve the eligibility ladder ONLY — profile lookup, (adapter ×
 * route × model) projection, the profile-aware route fallback and the
 * per-profile model allowlist — WITHOUT any credential fetch or auth-spec
 * resolution. A refusal from here carries the exact code and message a real
 * spawn fails with (`access_profile_not_found`, `access_profile_ineligible`,
 * `account_slot_*`), so a DRY-RUN caller (handoff `--dry-run`) can fail
 * early with the same error the real run would give, before anything is
 * written. A success names the wallet the real run would bill (never a
 * credential).
 */
export async function validateAccessProfileEligibility(
  input: AccessProfileEligibilityInput,
): Promise<
  | { ok: true; profileId: string; routeId: string; resolvedRouteGateway?: string }
  | AccessProfileAuthError
> {
  const picked = await pickEligibleAccessProfile(input)
  if (!picked.ok) return picked
  return {
    ok: true,
    profileId: picked.profile.id,
    routeId: picked.projected.routeId,
    ...(picked.resolvedRouteGateway !== undefined
      ? { resolvedRouteGateway: picked.resolvedRouteGateway }
      : {}),
  }
}

/** The `adapter_not_found` refusal for a slug `resolveAgentAdapter` could not
 *  resolve. Shared by the spawn path and the dry-run handoff gate (via
 *  {@link validateHandoffSpawnEligibility}) so both fail with the IDENTICAL
 *  code and message.
 *
 *  `resolveAgentAdapter` collapses every failure reason to `null` by
 *  contract (it's injected across a dozen call sites that all assume it
 *  never throws — see its doc comment), so this message can't name the
 *  exact cause the way `resolveAdapter`'s own thrown error can. It CAN
 *  stop asserting "not found" as settled fact: an adapter that resolved
 *  moments ago and now doesn't is most likely mid-rebuild, not
 *  uninstalled — a resolver with a warm last-known-good cache (the CLI's
 *  `resolveAdapter`) already returns successfully through that window,
 *  so reaching this branch at all means either the adapter has never
 *  resolved in this process, or it went unresolvable long enough to
 *  exhaust that grace period. Unless the slug is an auth-profile id — then
 *  neither "mid-rebuild" nor "install it" applies, and the shared hint
 *  (same text as cron's create-time check) says what was meant. */
export async function adapterNotResolvedRefusal(
  adapter: string,
  listAgentAdapters?: AgentAdapterLister,
): Promise<{ ok: false; code: "adapter_not_found"; message: string }> {
  const profileHint = await authProfileAsAdapterHint(adapter, getAuthProfile)
  const gatewayHint = profileHint ? undefined : gatewayAsAdapterHint(adapter)
  // Generic case (not an auth-profile id, not a route/gateway-like slug):
  // name the INSTALLED adapters so an unknown slug is actionable — "install
  // it" alone doesn't say what `it` could have been a typo of. Same shape
  // as the cron create-time check (`assertCronAdapterResolvable`).
  let installedHint: string | undefined
  if (!profileHint && !gatewayHint) {
    const installed = await listAgentAdapters?.().catch(() => undefined)
    installedHint =
      installed && installed.length > 0
        ? `Installed adapters: ${installed.map(a => a.slug).sort().join(", ")}.`
        : undefined
  }
  const genericHint =
    `If it was working a moment ago, something may be mid-rebuild — wait and retry. ` +
    (installedHint ?? `If it has never been installed, run \`agentproto install ${adapter}\` first.`)
  return {
    ok: false,
    code: "adapter_not_found",
    message: profileHint
      ? `agent_start: adapter "${adapter}" could not be resolved. ${profileHint}`
      : gatewayHint
        ? `agent_start: adapter "${adapter}" could not be resolved. ${gatewayHint}`
        : `agent_start: adapter "${adapter}" could not be resolved. ${genericHint}`,
  }
}

/**
 * The eligibility ladder itself — shared by {@link
 * resolveAccessProfileAuth} (credential resolution continues downstream) and
 * {@link validateAccessProfileEligibility} (dry-run — stops here). Same
 * contract as the spawn's access-profile branch: a named-but-missing profile
 * is a hard error, candidates are walked in order, and the FIRST profile
 * eligible for the model's route wins. A refusal SUGGESTS the fix — which
 * stored profiles WOULD be eligible for the target adapter+route (and would
 * allow the requested model), so the operator never has to guess the
 * `--profile` value.
 */
async function pickEligibleAccessProfile(
  input: AccessProfileEligibilityInput,
): Promise<AccessProfileEligibilityOk | AccessProfileAuthError> {
  const { adapter, authDescriptor, route, model, defaultModel } = input
  // Ordered candidate list: `profileRefs` (preferred) else the single
  // `profileRef`.
  const candidates =
    input.profileRefs !== undefined && input.profileRefs.length > 0
      ? input.profileRefs
      : input.profileRef !== undefined
        ? [input.profileRef]
        : []
  if (candidates.length === 0) {
    return {
      ok: false,
      code: "access_profile_not_found",
      message: "no auth profile was named.",
    }
  }
  const firstRef = candidates[0]!
  type Profile = NonNullable<Awaited<ReturnType<typeof getAuthProfile>>>
  // Resolve EVERY candidate up front: a named-but-missing profile is a hard
  // error (never a skip). This runs BEFORE the descriptor check so a missing
  // profile with no descriptor still reports `access_profile_not_found` — the
  // single-`profileRef` contract, preserved.
  const resolvedCandidates: Array<{ ref: string; profile: Profile }> = []
  for (const candidate of candidates) {
    // `spawnAgentSession` resolves account slots before it gets here; other
    // callers (a workflow agent step's `access`) may still hand a
    // `slot:<name>` ref, resolved through the same single resolver.
    let ref = candidate
    if (isSlotRef(candidate)) {
      try {
        ref = (
          await resolveProfileRef(candidate, {
            ...(model ?? defaultModel ? { model: (model ?? defaultModel)! } : {}),
          })
        ).profileRef
      } catch (err) {
        if (!(err instanceof AccountSlotError)) throw err
        return slotRefusalOf(err, "")
      }
    }
    const profile = await getAuthProfile(ref)
    if (!profile) {
      return {
        ok: false,
        code: "access_profile_not_found",
        message: `no auth profile "${ref}" found.`,
      }
    }
    resolvedCandidates.push({ ref, profile })
  }
  if (!authDescriptor) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message: `adapter "${adapter}" presents no billing-auth; a profile cannot be attached.`,
    }
  }
  type Candidate = {
    profile: Profile
    projected: NonNullable<ReturnType<typeof spawnEligibilityManifest>>
    resolvedRouteGateway?: string
  }
  let selected: Candidate | undefined
  const firstProfile = resolvedCandidates[0]!.profile
  let firstProjected: ReturnType<typeof spawnEligibilityManifest>
  // Per-profile model curation is part of ELIGIBILITY, not a gate applied
  // after the ladder has locked a candidate: `access.profileRefs` means "bill
  // the FIRST profile eligible for the model's route", so a route-eligible
  // profile whose allow-list excludes the model must fall through to the next
  // candidate rather than fail the spawn.
  const requestedModel = model ?? defaultModel
  let modelRefusal: { profileId: string; ids: readonly string[] } | undefined
  for (const [index, { profile }] of resolvedCandidates.entries()) {
    let projected = spawnEligibilityManifest(adapter, authDescriptor, route, requestedModel)
    // The naive/prefix-guessed route above is only ever a GUESS when the
    // caller didn't pin one explicitly (`route?.gateway` still wins outright,
    // untouched, above); when the guess leaves the named profile ineligible,
    // fall back to searching the model's real candidate routes before failing.
    let resolvedRouteGateway: string | undefined
    if (
      route?.gateway === undefined &&
      (!projected || eligibleProfilesForRoute([profile], projected.manifest, projected.routeId, requestedModel).length === 0)
    ) {
      const resolved = resolveProfileAwareRoute(adapter, authDescriptor, profile, requestedModel)
      if (resolved) {
        projected = resolved
        // A GATEWAY resolution (routeId ≠ the adapter's direct endpoint) must
        // thread through the REST of the spawn exactly as an explicit
        // `route: {gateway}` would — auth spec, launch-config base_url,
        // descriptor `route` echo. Skipped when the caller pinned a custom
        // `route.baseUrl` (their transport choice must not be overridden by a
        // preset's base_url).
        if (!resolved.direct && route?.baseUrl === undefined) {
          resolvedRouteGateway = resolved.routeId
        }
      }
    }
    if (index === 0) firstProjected = projected
    const routeEligible =
      projected !== undefined &&
      eligibleProfilesForRoute([profile], projected.manifest, projected.routeId, requestedModel).length > 0
    if (projected && routeEligible) {
      if (
        requestedModel &&
        !profileAllowsModelId(profile, requestedModel, { route: projected.routeId })
      ) {
        modelRefusal ??= { profileId: profile.id, ids: profile.models?.ids ?? [] }
        continue
      }
      selected = { profile, projected, ...(resolvedRouteGateway !== undefined ? { resolvedRouteGateway } : {}) }
      break
    }
  }
  if (!selected) {
    // SUGGEST THE FIX — never a bare "not eligible": which OTHER stored
    // profiles would bill this adapter on the projected route AND allow the
    // requested model — i.e. the `--profile` value(s) the caller could pass.
    const hintRouteId = firstProjected?.routeId
    const eligibleAlternatives: string[] = []
    if (firstProjected && hintRouteId !== undefined) {
      for (const stored of await listAuthProfiles()) {
        if (stored.disabled) continue
        if (resolvedCandidates.some(c => c.profile.id === stored.id)) continue
        if (
          eligibleProfilesForRoute([stored], firstProjected.manifest, hintRouteId, requestedModel)
            .length === 0
        ) {
          continue
        }
        if (requestedModel && !profileAllowsModelId(stored, requestedModel, { route: hintRouteId })) {
          continue
        }
        eligibleAlternatives.push(stored.id)
      }
    }
    if (modelRefusal && requestedModel) {
      return {
        ok: false,
        code: "access_profile_ineligible",
        message:
          profileModelAllowlistMessage(modelRefusal.profileId, requestedModel, modelRefusal.ids) +
          (candidates.length > 1
            ? ` None of the ${candidates.length} candidate profiles [${candidates.join(", ")}] allow it.`
            : "") +
          (eligibleAlternatives.length > 0
            ? ` Profile(s) that WOULD bill "${requestedModel}" on this route: ${eligibleAlternatives.join(", ")}.`
            : ""),
        details: { adapter, profile: modelRefusal.profileId, model: requestedModel },
      }
    }
    const endpoint = firstProjected?.manifest.endpointByRoute[firstProjected.routeId] ?? "an unknown endpoint"
    const suffix =
      candidates.length > 1
        ? ` None of the ${candidates.length} candidate profiles [${candidates.join(", ")}] are eligible — add the route to a profile's \`routes\` (\`agentproto auth profile create <id> <endpoint> --route <route>\`) or name a profile that bills it.`
        : ""
    return {
      ok: false,
      code: "access_profile_ineligible",
      message:
        `profile "${firstRef}" (${firstProfile?.endpoint ?? "?"}/${firstProfile?.method ?? "?"}) is not eligible ` +
        `for adapter "${adapter}" on route "${firstProjected?.routeId ?? "unknown"}" (billed endpoint: ${endpoint}).` +
        (eligibleAlternatives.length > 0
          ? ` Eligible stored profile(s) for this route: ${eligibleAlternatives.join(", ")}.`
          : ` No stored profile is eligible for adapter "${adapter}" on route "${firstProjected?.routeId ?? "unknown"}" — create one: agentproto auth profile create <id> ${endpoint} --method api-key.`) +
        suffix,
    }
  }
  return {
    ok: true,
    profile: selected.profile,
    projected: selected.projected,
    ...(selected.resolvedRouteGateway !== undefined
      ? { resolvedRouteGateway: selected.resolvedRouteGateway }
      : {}),
  }
}

/**
 * Resolve a named `access.profileRef` into a `ResolvedAuthSpec` — profile
 * lookup, route/model eligibility check, credential fetch (source-backed
 * subscription resolved FRESH via Mode 3, or a static keychain read), then
 * `resolveAuthSpec`. Extracted from `spawnAgentSession`'s inline branch so a
 * SECOND spawn path — the completion-policy supervisor's judge gate
 * (`supervisor.ts`'s `runJudge`, WP-D) — can pin an explicit billing profile
 * for a judge agent without duplicating this ~130-line resolution chain.
 * Deliberately narrow: a single named profile, no eligibility-ranked list, no
 * automatic fail-over across profiles — that's a wallet LADDER, a bigger
 * feature this function does not attempt (see `runJudge`'s doc).
 *
 * Messages are UNPREFIXED (no `"agent_start: "` etc.) so each caller can
 * frame the error in its own vocabulary; `spawnAgentSession` re-adds its
 * historical prefix at the call site, preserving its exact error strings.
 *
 * Eligibility runs through the same ladder the credential-free dry-run twin
 * ({@link validateAccessProfileEligibility}) exposes, so a refusal here is
 * byte-identical to the one a dry run reports up front.
 */
export async function resolveAccessProfileAuth(
  input: AccessProfileEligibilityInput,
): Promise<AccessProfileAuthResult | AccessProfileAuthError> {
  const { adapter, route, model } = input
  const picked = await pickEligibleAccessProfile(input)
  if (!picked.ok) return picked
  // The ladder refuses an absent descriptor up front (`access_profile_ineligible`
  // "presents no billing-auth"), so an OK pick implies a live one.
  const authDescriptor = input.authDescriptor!
  const { profile, projected } = picked
  const resolvedRouteGateway = picked.resolvedRouteGateway
  const authMode = profileMethodToAuthMode(profile.method)
  // Subscription-credential resolution: a source-backed profile
  // (`profile.source`) resolves the credential FRESH via Mode 3 on every
  // spawn instead of a one-shot static keychain read — reusing
  // `resolveSubscriptionCredential` rather than duplicating it. A
  // credential-backed profile keeps a static read.
  let subscriptionCredential: string | undefined
  let subscriptionCredentialSource: CredentialSource | undefined
  let apiKeyCredential: string | undefined
  let externalSubscriptionVerified = false
  let codexLoginHome: string | undefined
  // File-based (external) subscription — codex/gemini/mastracode/opencode:
  // the CLI reads its OWN login file, so a source-backed profile injects
  // NOTHING. Verify the login is present (fail-loud) and let
  // `resolveAuthSpec` produce a scrub-only external spec; never
  // resolve/inject a bearer. `profile.endpoint` is the profile's resolved
  // provider — the surface lookup for a MULTI-surface adapter (mastracode/
  // opencode) needs it to pick the anthropic vs. openai surface.
  const authSubSurface = subscriptionSurfaceFor(authDescriptor.authSubscription, profile.endpoint)
  const externalSub = authSubSurface?.external === true
  // Sub-account pin (org / workspace / project): an api-key-method profile
  // pinned to one via `profile.subaccount`. The registered provider for the
  // profile's account decides how the pin is applied (scoped token, env,
  // config); nothing is stored on the profile beyond the pin itself.
  let subaccount: ResolvedProfileSubaccount | undefined
  if (authMode === "api-key" && profile.subaccount !== undefined) {
    try {
      const stored =
        profile.credentialRef !== undefined
          ? (await new KeychainStore().read({ path: profile.credentialRef }))?.value
          : undefined
      subaccount = await resolveProfileSubaccount(profile, stored !== undefined ? { credential: stored } : {})
      apiKeyCredential = subaccount?.credential
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (authMode === "subscription" && externalSub) {
    try {
      // The ADAPTER's recipe, never `profile.source`: an external surface
      // verifies the adapter CLI's OWN login file — the profile's source
      // names where the PROFILE's credential lives, which external mode
      // never injects. `profile.source ?? adapter` was correct only by
      // coincidence (codex-local on the codex adapter: source === slug);
      // observed live: mastracode + the codex-local profile resolved the
      // "codex" recipe and failed with "provider 'codex' has no method
      // 'openai-oauth'" instead of checking mastracode's own auth.json.
      // A codex profile with its own login home (and/or a workspace pin) is
      // verified against THAT login; any other profile keeps the adapter-wide
      // check. The home only reaches the spawn through `loginHome`.
      const own = adapter === "codex" ? await resolveCodexProfileLogin(profile) : { handled: false as const }
      if (own.handled) {
        codexLoginHome = own.loginHome
      } else {
        await verifyLocalLoginPresent(
          adapter,
          adapter,
          subscriptionOauthMethodId(authDescriptor, profile.endpoint),
        )
      }
      externalSubscriptionVerified = true
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (authMode === "subscription" && profile.source !== undefined) {
    try {
      const subResolution = await resolveSubscriptionCredential(
        { source: profile.source },
        resolveClaudeCodeOauthToken,
      )
      subscriptionCredential = subResolution.credential
      subscriptionCredentialSource = subResolution.source
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: err.message,
          details: { adapter, profile: profile.id, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
  } else if (profile.credentialRef === undefined) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message: `profile "${profile.id}" has neither a credential nor a source configured.`,
      details: { adapter },
    }
  } else {
    const stored = await new KeychainStore().read({ path: profile.credentialRef })
    if (authMode === "subscription") subscriptionCredential = stored?.value
    else apiKeyCredential = stored?.value
  }
  let authSpec: ResolvedAuthSpec | undefined
  let authEcho: AuthEcho | undefined
  try {
    // The gateway handed to the resolver: the caller's explicit pin, else the
    // profile-aware fallback's resolution above. `requestedProvider` is still
    // passed alongside the FALLBACK gateway (never an explicit one) so a
    // resolved route that matches no gateway preset / custom route keeps
    // resolving against the profile's endpoint exactly as before.
    const effectiveRouteGateway = route?.gateway ?? resolvedRouteGateway
    const result = resolveAuthSpec({
      descriptor: authDescriptor,
      ...(model ? { model } : {}),
      ...(effectiveRouteGateway ? { routeGateway: effectiveRouteGateway } : {}),
      ...(!route?.gateway
        ? { requestedProvider: (projected.manifest.endpointByRoute[projected.routeId] ?? profile.endpoint) as CatalogProvider }
        : {}),
      requestedMode: authMode,
      // A profile reference is an explicit billing choice. Never consult the
      // ambient environment or a different provider-store key as fallback.
      explicit: true,
      ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
      ...(subscriptionCredentialSource !== undefined ? { subscriptionCredentialSource } : {}),
      ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
      ...(codexLoginHome !== undefined ? { loginHome: codexLoginHome } : {}),
      ...(apiKeyCredential !== undefined ? { apiKeyConfigCredential: apiKeyCredential } : {}),
      ...(subaccount ? subaccount.authInputs : {}),
    })
    if (result) {
      authSpec = result.spec
      authEcho = result.echo
    }
  } catch (err) {
    if (err instanceof AuthResolutionError) {
      return {
        ok: false,
        code: "unsupported_auth_mode",
        message: err.message,
        details: { adapter, provider: profile.endpoint },
      }
    }
    throw err
  }
  return {
    ok: true,
    authSpec,
    authEcho,
    ...(resolvedRouteGateway !== undefined ? { resolvedRouteGateway } : {}),
    accessProfileEcho: {
      profileRef: profile.id,
      ...(profile.label !== undefined ? { label: profile.label } : {}),
      endpoint: profile.endpoint,
      method: profile.method,
      ...(subaccount ? { subaccount: subaccount.pin } : profile.source === "codex" && profile.subaccount ? { subaccount: profile.subaccount } : {}),
    },
  }
}

/** Matches `RegisterAgentToolsOptions.buildOrchestratorMcp` in
 *  agent-tools.ts — kept as its own alias here since that's the shape
 *  actually passed in (opts required), not the more permissive
 *  `OrchestratorInjector` (opts optional) from orchestrator-gateway.ts. */
export type BuildOrchestratorMcp = (opts: {
  tools?: readonly string[]
  caller?: OrchestratorScope
  maxDepth?: number
  maxChildren?: number
  role?: string
}) => {
  entry: AcpMcpServer
  bindLifecycle: (sessionId: string) => () => void
  /** The minted scope — only `tools` (the effective, narrowed allowlist)
   *  is read here, to tell whether the child can actually reach
   *  `agent_start` through it (see `delegationReachFor`). Optional so
   *  minimal injectors (tests) needn't return it. */
  scope?: { tools: ReadonlySet<string> }
}

/**
 * What of the delegation surface a spawn's FINAL `mcpServers` actually
 * carries — the input to `resolveRole`'s default and `composeRoleContext`
 * (see `DelegationReach` in role.ts), so a session is never told to
 * delegate through a tool it doesn't have. Pure.
 *
 *  - An entry on the daemon's own `/mcp` (exact `daemonMcpUrl` match, or
 *    named `agentproto` — how a caller-supplied/stdio mount of the daemon
 *    is spelled) reaches `agent_start` unless its `denyTools` strips it;
 *    it's deferred per its own `?deferred=1|0`, else per the gateway's
 *    boot-time default (`gatewayDeferred`).
 *  - Orchestrator scope entries (`/mcp/orchestrator?scope=…`) are judged by
 *    `orchestratorDelegates` — the scope's own tool set, which the URL
 *    doesn't carry (the report-only `message_parent` scope never delegates).
 *    That sub-gateway is always eager.
 */
export function delegationReachFor(
  mcpServers: readonly AcpMcpServer[] | undefined,
  opts: { daemonMcpUrl?: string; gatewayDeferred?: boolean; orchestratorDelegates?: boolean },
): DelegationReach {
  if (opts.orchestratorDelegates) return { reachable: true, deferred: false }
  for (const entry of mcpServers ?? []) {
    const ref = typeof entry.ref === "string" ? entry.ref : ""
    if (ref.includes("/mcp/orchestrator")) continue
    const targetsDaemon =
      (opts.daemonMcpUrl !== undefined &&
        (ref === opts.daemonMcpUrl || ref.startsWith(`${opts.daemonMcpUrl}?`))) ||
      entry.name === "agentproto"
    if (!targetsDaemon) continue
    const query = new URLSearchParams(ref.includes("?") ? ref.slice(ref.indexOf("?") + 1) : "")
    const denied = (query.get("denyTools") ?? "").split(",").map(s => s.trim())
    if (denied.includes("agent_start")) continue
    const deferredParam = query.get("deferred")
    const deferred =
      deferredParam === "1" ? true : deferredParam === "0" ? false : opts.gatewayDeferred === true
    return { reachable: true, deferred }
  }
  return { reachable: false }
}

/**
 * Should this spawn get the daemon's own `/mcp` gateway mounted by default
 * (caller supplied no `mcpServers`)? Pure -- the injection site and its
 * tests share one decision.
 *
 * On-host (sandbox === undefined): always true for every adapter. The
 * mount carries the per-session `callerSessionId` that ambient MCP config
 * can never provide, and makes `agent_start` visible to
 * `delegationReachFor` so `resolveRole` does not downgrade to executor at
 * depth 0. Without it, any adapter whose ambient config lacks the daemon
 * mount silently loses delegation reach.
 *
 * Sandbox (sandbox !== undefined): false for every adapter except hermes.
 * A sandbox box cannot reach this daemon's loopback gateway. Hermes is
 * the exception -- its box runs its own daemon that re-resolves the spawn
 * on its side, so the mount is harmless and preserves historical behaviour.
 */
export function shouldInjectDaemonSelfMount(
  adapter: string,
  sandbox: unknown,
): boolean {
  if (sandbox !== undefined && adapter !== "hermes") return false
  return true
}

/**
 * Build the daemon's own scoped `/mcp` self-mount entry — the same ref shape
 * the hermes/claude-code default injection below builds (a `denyTools` query
 * for a delegation-denied role, an optional `?deferred=` override, and a
 * `callerSessionId` stamp for identity/auto-parent attribution). Pure —
 * shared by that default injection, a bundle's `includeDaemon` (PLAN D phase
 * 1), and an explicit `agent_start.daemonMount: true` opt-in, so the URL
 * logic lives in exactly one place.
 */
export function buildDaemonSelfMountEntry(
  daemonMcpUrl: string,
  opts: {
    delegationDenied: boolean
    deferredToolsOverride?: boolean
    callerSessionId: string
    /** `?allowTools=` scope (see `SpawnAgentSessionInput.allowTools`);
     *  forces deferred loading off. */
    allowTools?: readonly string[]
    /** Raw session token (`session-credentials.ts`), sent as
     *  `SESSION_TOKEN_HEADER`. Only ever set on the ADAPTER's copy of the
     *  mounts, never on one that reaches a descriptor. */
    sessionToken?: string
    /** Named MCP surface profile (`tool-profiles.ts`) for this mount, e.g.
     *  `antigravity` on a harness that prunes a large `tools/list`. */
    toolProfile?: string
  },
): AcpMcpServer {
  let ref = opts.delegationDenied
    ? `${daemonMcpUrl}${daemonMcpUrl.includes("?") ? "&" : "?"}denyTools=${DELEGATION_TOOL_NAMES.join(",")}`
    : daemonMcpUrl
  if (opts.allowTools !== undefined && opts.allowTools.length > 0) {
    ref += `${ref.includes("?") ? "&" : "?"}allowTools=${encodeURIComponent(opts.allowTools.join(","))}&deferred=0`
  } else if (opts.deferredToolsOverride !== undefined) {
    ref += `${ref.includes("?") ? "&" : "?"}deferred=${opts.deferredToolsOverride ? "1" : "0"}`
  }
  if (opts.toolProfile !== undefined) {
    ref += `${ref.includes("?") ? "&" : "?"}profile=${encodeURIComponent(opts.toolProfile)}`
  }
  ref += `${ref.includes("?") ? "&" : "?"}callerSessionId=${encodeURIComponent(opts.callerSessionId)}`
  // The identity travels BOTH ways: the query above (the historical carrier,
  // read by the `?callerSessionId=` trust checks) AND a dedicated header
  // (the robust carrier: a client that rebuilds or normalizes the mount URL
  // drops the query, and an anonymous session means `message_parent` can
  // neither identify its caller nor report up, and every spawn it makes
  // lands as a depth-0 orphan). See `CALLER_SESSION_ID_HEADER`.
  return {
    name: "agentproto",
    transport: "http",
    ref,
    headers: {
      [CALLER_SESSION_ID_HEADER]: opts.callerSessionId,
      ...(opts.sessionToken ? { [SESSION_TOKEN_HEADER]: opts.sessionToken } : {}),
    },
  }
}

/** Does `ref` point at THIS daemon's own `/mcp` gateway?
 *
 *  The historical check was an exact string comparison against
 *  `daemonMcpUrl` (plus a `?`-prefixed variant). That is too strict for the
 *  mounts that actually show up in the field: an ambient mount (a project
 *  `.mcp.json`, an operator's global MCP config, a config a supervisor
 *  passed down) spells the SAME endpoint differently: `localhost` instead
 *  of `127.0.0.1`, a trailing slash, a `?host=…` query, and every one of
 *  those spellings FAILED the exact match, so the entry was never
 *  identity-stamped: the session reached the daemon anonymously and lost
 *  its lineage. The comparison is therefore by origin (host:port) and path,
 *  which is the same endpoint however it is spelled.
 *
 *  Deliberately NOT a match: a different port/host (another daemon), a
 *  deeper path (the scoped `/mcp/orchestrator` sub-gateway, which attributes
 *  through its own scope token), and a non-http transport.
 */
export function targetsDaemonGateway(ref: string, daemonMcpUrl: string): boolean {
  if (ref === daemonMcpUrl) return true
  let target: URL
  let daemon: URL
  try {
    target = new URL(ref)
    daemon = new URL(daemonMcpUrl)
  } catch {
    return false
  }
  if (!sameDaemonOrigin(target, daemon)) return false
  const targetPath = target.pathname.replace(/\/+$/, "")
  const daemonPath = daemon.pathname.replace(/\/+$/, "")
  return targetPath === daemonPath
}

/** Is `ref` on the daemon's imported-MCP passthrough (`<daemon /mcp>/imported/<id>`)?
 *  Same origin matching as {@link targetsDaemonGateway}, but a deeper path:
 *  the passthrough is the route a capability bundle mounts into another
 *  harness, and it reads the caller session exactly like `/mcp` does. */
export function targetsDaemonImportedPassthrough(
  ref: string,
  daemonMcpUrl: string,
): boolean {
  let target: URL
  let daemon: URL
  try {
    target = new URL(ref)
    daemon = new URL(daemonMcpUrl)
  } catch {
    return false
  }
  if (!sameDaemonOrigin(target, daemon)) return false
  const daemonPath = daemon.pathname.replace(/\/+$/, "")
  const importedPrefix = `${daemonPath}/imported/`
  return target.pathname.replace(/\/+$/, "").startsWith(importedPrefix)
}

/** The daemon is loopback-bound, so a different SPELLING of the same
 *  loopback host (`localhost` vs `127.0.0.1` vs `::1`) is the same endpoint,
 *  not a different one. A non-loopback host must match exactly. */
function sameDaemonOrigin(target: URL, daemon: URL): boolean {
  if (target.protocol !== daemon.protocol) return false
  if (target.host !== daemon.host) {
    if (!isLoopbackHost(target.hostname) || !isLoopbackHost(daemon.hostname)) return false
  }
  return effectivePort(target) === effectivePort(daemon)
}

/** The port a URL actually talks to (empty ⇒ the protocol's default). */
function effectivePort(url: URL): string {
  if (url.port) return url.port
  return url.protocol === "https:" ? "443" : "80"
}

/** Is this hostname a loopback name? (`localhost`, `127.0.0.1`, `::1`, …) */
function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "")
  if (host === "localhost" || host === "::1") return true
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

/**
 * Ensure every `mcpServers` entry that targets THIS daemon's own `/mcp`
 * endpoint carries `callerSessionId=<callerSessionId>`, so any spawn made
 * back through it attributes to the right session (→ auto-parent, see
 * spawn-attach.ts) — regardless of adapter, and regardless of whether the
 * entry was default-injected (`buildDaemonSelfMountEntry`, already stamped
 * and skipped as idempotent) or supplied by the caller (e.g. a claude-code
 * supervisor explicitly pointed at the daemon, or a restarted session's
 * carried-forward `mcpServers`). Grants NO new capability — it only
 * identity-stamps daemon access the session already has, which is why it's
 * safe to apply uniformly. The scoped orchestrator entry
 * (`/mcp/orchestrator?scope=…`) attributes via its own token and sits on a
 * deeper path than `daemonMcpUrl`, so the exact-path match here leaves it
 * untouched. An entry that already carries a `callerSessionId` (a caller's
 * explicit pin, or one left over from a prior stamp) is respected and never
 * overwritten — strip a stale stamp first (see `stripOwnCallerStamp`,
 * session-continue-fresh.ts) when the caller wants it replaced.
 *
 * Shared by the fresh-spawn path (`spawnAgentSession`, below) and the
 * restart path (`restartAgentSession`, session-restart-core.ts) — one place
 * for the exact-path matching logic.
 */
export function stampDaemonCallerSessionId(
  mcpServers: readonly AcpMcpServer[] | undefined,
  opts: {
    daemonMcpUrl: string
    callerSessionId: string
    /** Raw session token to add as `SESSION_TOKEN_HEADER` (shadow mode).
     *  Pass it ONLY when stamping the adapter's copy of the mounts: the
     *  descriptor copy is persisted and served by read surfaces. Added only
     *  to an entry that speaks as `callerSessionId` (not a foreign pin), and
     *  an existing token header is never overwritten. */
    sessionToken?: string
  },
): AcpMcpServer[] | undefined {
  if (!mcpServers) return undefined
  return mcpServers.map(entry => {
    if (entry.transport !== "http" || typeof entry.ref !== "string") return entry
    if (targetsDaemonImportedPassthrough(entry.ref, opts.daemonMcpUrl)) {
      return stampImportedPassthrough(
        entry as AcpMcpServer & { ref: string },
        opts.callerSessionId,
      )
    }
    if (!targetsDaemonGateway(entry.ref, opts.daemonMcpUrl)) return entry
    // An entry that already carries a caller identity (an explicit pin, or
    // one left over from a prior stamp) is respected and never overwritten.
    let next = entry
    if (!entry.ref.includes("callerSessionId=") && !hasHeader(entry.headers, CALLER_SESSION_ID_HEADER)) {
      const sep = entry.ref.includes("?") ? "&" : "?"
      next = {
        ...entry,
        ref: `${entry.ref}${sep}callerSessionId=${encodeURIComponent(opts.callerSessionId)}`,
        headers: {
          ...entry.headers,
          [CALLER_SESSION_ID_HEADER]: opts.callerSessionId,
        },
      }
    }
    if (
      opts.sessionToken &&
      !hasHeader(next.headers, SESSION_TOKEN_HEADER) &&
      speaksAs(next, opts.callerSessionId)
    ) {
      next = { ...next, headers: { ...next.headers, [SESSION_TOKEN_HEADER]: opts.sessionToken } }
    }
    return next
  })
}

/**
 * Identity-stamp an imported-passthrough mount. The mount carries no
 * capability the id does not already grant, so the only question is whether
 * it names a DIFFERENT session: an explicit foreign pin (query or header) is
 * respected and left exactly as it is. Otherwise the missing carriers are
 * filled in, so a mount produced by `mountImports` (query already present)
 * also gains the header that survives a client rebuilding the URL. The
 * session token is deliberately never added here: the passthrough route does
 * not evaluate proof, so a token on it would only leak into the adapter's
 * config for no gate.
 */
function stampImportedPassthrough(
  entry: AcpMcpServer & { ref: string },
  callerSessionId: string,
): AcpMcpServer {
  const query = queryCallerSessionId(entry.ref)
  const header = headerValue(entry.headers, CALLER_SESSION_ID_HEADER)
  if (
    (query !== null && query !== callerSessionId) ||
    (header !== undefined && header !== callerSessionId)
  ) {
    return entry
  }
  let next = entry
  if (query === null) {
    const sep = entry.ref.includes("?") ? "&" : "?"
    next = {
      ...next,
      ref: `${entry.ref}${sep}callerSessionId=${encodeURIComponent(callerSessionId)}`,
    }
  }
  if (header === undefined) {
    next = {
      ...next,
      headers: { ...next.headers, [CALLER_SESSION_ID_HEADER]: callerSessionId },
    }
  }
  return next
}

/** The `callerSessionId` query value of a ref, or null when absent or the
 *  ref is not a parseable URL. */
function queryCallerSessionId(ref: string): string | null {
  try {
    return new URL(ref).searchParams.get("callerSessionId")
  } catch {
    return null
  }
}

/** The value of header `name`, matched case-insensitively. */
function headerValue(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined
  const key = Object.keys(headers).find(k => k.toLowerCase() === name)
  return key === undefined ? undefined : headers[key]
}

/** Does this mount already carry header `name`? Header names are
 *  case-insensitive on the wire, so the comparison is too. */
function hasHeader(headers: Record<string, string> | undefined, name: string): boolean {
  if (!headers) return false
  return Object.keys(headers).some(k => k.toLowerCase() === name)
}

/** Does every caller identity this mount carries (query and header) name
 *  `sessionId`? A mount pinned to another session must not carry this
 *  session's token. */
function speaksAs(entry: AcpMcpServer, sessionId: string): boolean {
  let query: string | null = null
  try {
    query = new URL(entry.ref ?? "").searchParams.get("callerSessionId")
  } catch {
    return false
  }
  if (query !== null && query !== sessionId) return false
  for (const [k, v] of Object.entries(entry.headers ?? {})) {
    if (k.toLowerCase() === CALLER_SESSION_ID_HEADER && v !== sessionId) return false
  }
  return true
}

/** A copy of `mcpServers` without any `SESSION_TOKEN_HEADER`: the form that
 *  may reach a descriptor (persisted, served by read surfaces). */
export function stripSessionTokenHeaders(
  mcpServers: readonly AcpMcpServer[] | undefined,
): AcpMcpServer[] | undefined {
  if (!mcpServers) return undefined
  return mcpServers.map(entry => {
    if (!hasHeader(entry.headers, SESSION_TOKEN_HEADER)) return entry
    const kept = Object.entries(entry.headers ?? {}).filter(([k]) => k.toLowerCase() !== SESSION_TOKEN_HEADER)
    const { headers: _drop, ...rest } = entry
    return kept.length > 0 ? { ...rest, headers: Object.fromEntries(kept) } : rest
  })
}

/**
 * The ADAPTER's copy of a session's mounts: `mcpServers` (the descriptor
 * copy, already caller-stamped) plus a freshly minted session token on the
 * daemon self-mount, when `defaults.identity.sessionTokens` mints (`"shadow"`
 * or `"enforce"`)
 * and the adapter receives its mounts in memory (`sessionTokenDeliverySafe`).
 * Returns the input unchanged otherwise. Shared by the spawn, restart and
 * lazy-resume paths, each of which mints a NEW token rather than reading one
 * back from a descriptor (there is none there to read).
 */
export function withSessionToken(
  mcpServers: AcpMcpServer[] | undefined,
  opts: {
    mode: SessionTokenMode
    adapter: string | undefined
    sandbox?: unknown
    daemonMcpUrl: string | undefined
    sessionId: string
    mint?: (sessionId: string) => string
  },
): AcpMcpServer[] | undefined {
  if (!mcpServers || !sessionTokensMinted(opts.mode) || !opts.daemonMcpUrl) return mcpServers
  if (!sessionTokenDeliverySafe(opts.adapter, opts.sandbox)) return mcpServers
  const daemonMcpUrl = opts.daemonMcpUrl
  const target = mcpServers.some(
    e =>
      e.transport === "http" &&
      typeof e.ref === "string" &&
      targetsDaemonGateway(e.ref, daemonMcpUrl) &&
      !hasHeader(e.headers, SESSION_TOKEN_HEADER) &&
      speaksAs(e, opts.sessionId),
  )
  if (!target) return mcpServers
  return stampDaemonCallerSessionId(mcpServers, {
    daemonMcpUrl,
    callerSessionId: opts.sessionId,
    sessionToken: (opts.mint ?? mintSessionToken)(opts.sessionId),
  })
}

/** Slugify an imported-MCP alias into a valid `mcpServers[].name` — lowercase,
 *  non-alphanumerics collapsed to a single hyphen, trimmed. Falls back to the
 *  import id when the alias slugifies to nothing (e.g. an alias made only of
 *  symbols). Used by the bundle `mcpImports` expansion below. */
export function slugifyMcpImportName(alias: string, fallbackId: string): string {
  const slug = alias
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return slug || fallbackId
}

export interface MountImportsContext {
  /** Bundle id — only used to label warnings. */
  bundleId: string
  /** Daemon `/mcp` base URL. Undefined (sandbox spawn / no URL configured)
   *  ⇒ nothing is mounted; the caller reports that skip once. */
  mcpMountUrl: string | undefined
  /** Id of the session being spawned, baked in as `callerSessionId`. */
  sessionId: string
  imported: ImportedMcpsConfig
  /** `mcpServers` already on the spawn — an entry with the same name wins. */
  existing: readonly AcpMcpServer[]
  /** The bundle's per-import tool filters (keyed by import id). Baked into
   *  the mount ref as `allowTools` / `denyTools`; the imported-MCP mount
   *  enforces them (deny wins). */
  toolFilters?: Record<string, { allow?: string[]; deny?: string[] }>
}

/**
 * Pure expansion of a bundle's `mcpImports` into native `http` mcpServers
 * entries pointing at the daemon's `/mcp/imported/<id>` passthrough.
 * `"*"` expands to every currently imported MCP. Rules (unchanged from the
 * former inline loop): a removed/unknown id is skipped with a warning; a
 * name collision with an existing (or earlier-mounted) entry keeps the
 * existing one and warns; no `mcpMountUrl` mounts nothing. For claude-code
 * the mount name is the slugified alias on purpose — a session-level entry
 * shadows an ambient same-named one at the SDK layer.
 */
export function mountImports(
  ids: readonly string[] | "*",
  ctx: MountImportsContext,
): { mounts: AcpMcpServer[]; warnings: string[] } {
  const mounts: AcpMcpServer[] = []
  const warnings: string[] = []
  if (!ctx.mcpMountUrl) return { mounts, warnings }
  const taken = new Set(ctx.existing.map(e => e.name))
  const wanted = ids === "*" ? ctx.imported.imports.map(e => e.id) : ids
  for (const importId of wanted) {
    const entry = ctx.imported.imports.find(e => e.id === importId)
    if (!entry) {
      warnings.push(
        `agent_start: bundle "${ctx.bundleId}" references removed MCP import "${importId}" — skipped.`,
      )
      continue
    }
    const name = slugifyMcpImportName(entry.alias, importId)
    if (taken.has(name)) {
      warnings.push(
        `agent_start: bundle "${ctx.bundleId}"'s import "${name}" collides with an ` +
          "existing mcpServers entry name — the existing one wins.",
      )
      continue
    }
    taken.add(name)
    const filter = ctx.toolFilters?.[importId]
    // An empty `allow: []` can only come from a hand-edited bundles.json (the
    // schema forbids it); treat it as "no allow filter" rather than "deny all".
    const ref =
      `${ctx.mcpMountUrl}/imported/${encodeURIComponent(importId)}` +
      `?callerSessionId=${encodeURIComponent(ctx.sessionId)}` +
      (filter?.allow?.length ? `&allowTools=${encodeURIComponent(filter.allow.join(","))}` : "") +
      (filter?.deny?.length ? `&denyTools=${encodeURIComponent(filter.deny.join(","))}` : "")
    mounts.push({ name, transport: "http", ref })
  }
  return { mounts, warnings }
}

/**
 * Why a manifest's imported-server tool filters cannot be mounted on this
 * spawn, or undefined when they can.
 */
export function importFiltersSkipReason(ctx: {
  cloudResolved: boolean
  sandbox: unknown
  daemonMcpUrl: string | undefined
}): string | undefined {
  if (ctx.cloudResolved) return "a managed cloud agent takes no MCP mounts."
  if (ctx.sandbox !== undefined) return "a sandbox spawn cannot reach this daemon's loopback /mcp."
  if (!ctx.daemonMcpUrl) return "the daemon has no /mcp URL configured."
  return undefined
}

const csv = (v: string | null): string[] => (v ?? "").split(",").map(x => x.trim()).filter(Boolean)

/**
 * The mount ref of an import that is already mounted (by a bundle), narrowed by
 * a manifest filter: a tool must pass BOTH. Deny lists are unioned; allow lists
 * are intersected (a name or pattern of one that the other admits). Returns
 * `null` when the two allow lists provably admit nothing in common: nothing to
 * mount.
 *
 * Two wildcard patterns (`*_all` and `list_*`) cannot be intersected by name:
 * neither pattern matches the other as a string, yet `list_all` passes both.
 * The ref carries a single `allowTools` list, so it cannot hold both, and
 * filters are a security boundary: the result must never admit more than the
 * true intersection. When the naive intersection is empty and BOTH lists hold a
 * wildcard, the mount is therefore dropped (`null`, as for a provably empty
 * intersection) and `onWarn` is called with a message naming both lists. That
 * result can be NARROWER than the true intersection (here `list_all` would have
 * passed both). To keep such a tool, list exact tool names on at least one
 * side: an exact name is decidable against a pattern.
 */
export function narrowImportMountRef(
  ref: string,
  filter: { allowTools?: string[]; denyTools?: string[] },
  onWarn?: (message: string) => void,
): string | null {
  const q = ref.indexOf("?")
  const base = q === -1 ? ref : ref.slice(0, q)
  const params = new URLSearchParams(q === -1 ? "" : ref.slice(q + 1))
  const oldAllow = params.has("allowTools") ? csv(params.get("allowTools")) : undefined
  const deny = [...new Set([...csv(params.get("denyTools")), ...(filter.denyTools ?? [])])]
  let allow: string[] | undefined
  if (oldAllow !== undefined && filter.allowTools !== undefined) {
    const a = new Set(oldAllow)
    const b = new Set(filter.allowTools)
    allow = [
      ...new Set([
        ...oldAllow.filter(x => matchesAnyToolPattern(b, x)),
        ...filter.allowTools.filter(x => matchesAnyToolPattern(a, x)),
      ]),
    ]
    if (allow.length === 0) {
      const wild = (l: readonly string[]): boolean => l.some(x => x.includes("*"))
      if (!(wild(oldAllow) && wild(filter.allowTools))) return null
      onWarn?.(
        `allowTools of a bundle (${oldAllow.join(",")}) and of the agent manifest (${filter.allowTools.join(",")}) ` +
          "are both wildcard patterns that cannot be intersected by name; the mount is dropped (never widened). " +
          "List exact tool names on one side to keep the tools both admit.",
      )
      return null
    }
  } else {
    allow = oldAllow ?? filter.allowTools
  }
  params.delete("allowTools")
  params.delete("denyTools")
  if (allow?.length) params.set("allowTools", allow.join(","))
  if (deny.length) params.set("denyTools", deny.join(","))
  const qs = params.toString()
  return qs ? `${base}?${qs}` : base
}

/**
 * Mounts for the non-daemon servers an agent manifest filters (AIP-42 tool
 * items `{ kind: mcp, server, allow?, deny? }`). `server` names an imported MCP
 * by alias or id; the mount carries the filter as `allowTools` / `denyTools`,
 * which the imported-MCP mount enforces (deny wins), so the agent sees only the
 * tools its manifest admits. A server whose filter admits nothing (`allow: []`)
 * is not mounted at all. A name matching no import is skipped with a warning.
 *
 * An import already mounted in `existing` (for example by a bundle) is not
 * mounted twice: `narrowed` gives its new ref, the intersection of both filters
 * (a tool must pass both), or `null` to drop the mount when nothing is common.
 */
export function importMountsForToolFilters(
  servers: Readonly<Record<string, { allowTools?: string[]; denyTools?: string[] }>>,
  ctx: Omit<MountImportsContext, "bundleId" | "toolFilters">,
): { mounts: AcpMcpServer[]; narrowed: Record<string, string | null>; warnings: string[] } {
  const ids: string[] = []
  const toolFilters: Record<string, { allow?: string[]; deny?: string[] }> = {}
  const narrowed: Record<string, string | null> = {}
  const warnings: string[] = []
  for (const [server, f] of Object.entries(servers)) {
    if (server === "agentproto") continue
    const entry = ctx.imported.imports.find(e => e.alias === server || e.id === server)
    if (!entry) {
      warnings.push(`agent_start: manifest tool filter names MCP server "${server}", which is not imported - skipped.`)
      continue
    }
    const mountPath = `/imported/${encodeURIComponent(entry.id)}`
    const already = ctx.existing.find(
      e => e.transport === "http" && e.ref?.split(/[?#]/, 1)[0]?.endsWith(mountPath),
    )
    if (already?.ref !== undefined) {
      narrowed[already.name] = narrowImportMountRef(already.ref, f, m =>
        warnings.push(`agent_start: import "${entry.alias ?? entry.id}": ${m}`),
      )
      if (f.allowTools?.length === 0) narrowed[already.name] = null
      continue
    }
    if (f.allowTools?.length === 0) continue
    ids.push(entry.id)
    toolFilters[entry.id] = {
      ...(f.allowTools !== undefined ? { allow: f.allowTools } : {}),
      ...(f.denyTools !== undefined ? { deny: f.denyTools } : {}),
    }
  }
  const mounted = mountImports(ids, { ...ctx, bundleId: "agent manifest", toolFilters })
  return { mounts: mounted.mounts, narrowed, warnings: [...warnings, ...mounted.warnings] }
}

/** Strip ANSI escapes and drop the ACP framing/marker noise (`── … ──`
 *  turn frames + `[thought]` / `[tool]` lines) so the lines read as plain,
 *  human-friendly text. Used by `agent_output({clean})` and the
 *  `spawnAgentSession({wait})` one-shot output. */
export function cleanAgentLines(lines: string[]): string[] {
  return lines
    .map(l => l.replace(/\x1b\[[0-9;]*m/g, ""))
    .filter(l => {
      const t = l.trim()
      // A tool ERROR must never be filtered — a failing turn is exactly when a
      // caller reads the output, and hiding it makes the session look silently
      // stuck. Only decorative framing and non-error [thought]/[tool]/[tool-result]
      // chatter is dropped in clean mode.
      if (/^\[tool-error\]/.test(t)) return true
      return !t.startsWith("──") && !/^\[(thought|tool)\b/.test(t)
    })
}

/** The `accessSlot` descriptor field for a spawn: the slot whose resolved
 *  profile is the one actually billed (`profileRefs` picks the first eligible
 *  candidate, so the slot is looked up by the billed profile id). */
function accessSlotOf(
  echo: { profileRef: string } | undefined,
  slotByProfile: Map<string, string> | undefined,
): { accessSlot?: string } {
  const slot = echo ? slotByProfile?.get(echo.profileRef) : undefined
  return slot ? { accessSlot: slot } : {}
}

export interface SpawnAgentSessionDeps {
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

export interface SpawnAgentSessionInput {
  /** Blind-secrets session for a LOCAL spawn: the agent gets fake tokens and a
   *  proxy, never the real values. See `secret-session.ts`. */
  secrets?: { mode: "blind"; allow: string[]; allowHosts?: string[] }
  /** Host-reserved session id (MCP task projection): the spawn uses it instead of minting one, so the id can be
   *  recorded durably before the session exists. Internal: not part of the `agent_start` tool schema. */
  reservedSessionId?: string
  /** The session this spawn replaces (a continue-fresh): the new row takes over
   *  its slug and the replaced row gives it up. See `SpawnAgentInput.replaces`.
   *  Internal: not part of the `agent_start` tool schema. */
  replaces?: string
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
  /** Task-board pin for the spawned child, stamped onto its descriptor as
   *  `meta.boardId`. The Task ledger's board resolution prefers this over
   *  the `parentSessionId` lineage walk (see task-ledger.ts's
   *  `resolveBoardId`), so a client spawning several depth-0 roots — a
   *  cowork/operator harness fanning out executors with no shared lineage —
   *  can join them all onto ONE board. Descriptor-only: it never enters the
   *  depth/quota/role gates, and an explicit `boardId` on a task verb still
   *  wins over it. */
  boardId?: string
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
  /** A manifest identity already frozen on a prior session (continue-fresh):
   *  its `meta` identity keys (`carryAgentIdentityMeta`), AGENT.md opt-in and
   *  deny grants, recorded and staged as-is instead of re-reading the
   *  manifest. Ignored when `agentId`/`agentPath` resolves a manifest. Daemon-
   *  internal: never filled from a request body. */
  carriedAgentIdentity?: {
    meta: Readonly<Record<string, string>>
    exposedToolOptIn?: readonly string[]
    toolDenyGrants?: readonly Grant[]
  }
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
   *  daemon's own `/mcp` (`includeDaemon`), and its `skills` (unioned into
   *  the resolved skill list). Ignored (with a warning) for a sandbox spawn —
   *  the box cannot reach this daemon's loopback `/mcp`. */
  bundles?: string[]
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
  maxCostUsd?: number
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
   *  alive and idle, queued for its next turn when busy (never
   *  interrupted). Recorded verbatim onto {@link SessionDescriptor
   *  .notifyParentOnCrash}; see that field's doc. Default true for an
   *  `executor` that has a declared or attached parent, false otherwise;
   *  an explicit `false` always opts out. The free external webhook path
   *  (`notifyUrl`) fires regardless of this flag. */
  notifyParentOnCrash?: boolean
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
        | "app_boundary_sandbox"
        | "app_boundary_unenforceable"
        | "secrets_not_enabled"
        | "secrets_unsupported_target"
        | "secrets_open_failed"
        | "orchestrator_not_enabled"
        | "orchestrator_max_depth_exceeded"
        | "orchestrator_child_quota_exceeded"
        | "invalid_role"
        | "invalid_agent"
        | "invalid_context_settings"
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
        | "agent_spawn_failed"
        | "sandbox_provider_not_found"
        | "sandbox_boot_failed"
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
        | "cloud_spawn_refused"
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
        | "identity_mismatch"
      message: string
      details?: Record<string, unknown>
    }

/**
 * Recover the daemon-composed SYSTEM preamble from a spawned child's
 * composed initial prompt. `composed` is the single string the adapter
 * receives; the CALLER's own ask (`callerPrompt`) is the LAST block,
 * joined from the preamble by "\n\n". The daemon knows the split because
 * it composed the string — the adapter only ever sees the whole thing, so
 * this is recorded on the daemon's OWN event stream (as a `system-prompt`
 * record ahead of the `user-prompt`) so UIs can fold the disposition /
 * AGENTS.md / lineage text instead of rendering it as a user bubble.
 *
 * Returns the preamble text WITHOUT the trailing "\n\n" separator, or
 * undefined when there's no preamble (the whole prompt is the caller's
 * ask) or the composition invariant doesn't hold (never split rather
 * than risk mis-tagging user text as system).
 */
function composedPreamble(
  composed: string | Record<string, unknown> | unknown[] | undefined,
  callerPrompt: string | Record<string, unknown> | unknown[] | undefined,
): string | undefined {
  // A content-block (attachment-bearing) initial prompt skips the whole
  // preamble-composition pipeline (see `SpawnAgentSessionInput.prompt`'s
  // doc) — `composed` is then the caller's blocks, verbatim, with no
  // preamble to recover.
  if (typeof callerPrompt !== "string" || typeof composed !== "string") return undefined
  if (!callerPrompt || !composed) return undefined
  const tail = `\n\n${callerPrompt}`
  if (!composed.endsWith(tail)) return undefined
  const pre = composed.slice(0, composed.length - tail.length)
  return pre || undefined
}

/**
 * The device-spawn counterpart of {@link cdContractLine} (BOOTSTRAP P5 /
 * #1637): a sentence present in the composed prompt of every `device:<fp>`
 * spawn filling the slot the controller-suppressed AGENTS.md resolution
 * would otherwise have held the cd-contract in. Unlike the local
 * cd-contract's "the daemon fixes this contract ONCE" guarantee (which a
 * remote agent_prompt-delivered turn makes FALSE from the controller's
 * seat — the controller resolved nothing), this one names the actual
 * truth: the TARGET device's own daemon is the one holding the session's
 * contract knowledge, its resolution state is the agent's own to establish
 * (an `AGENTS.md` at the session's cwd is the agent's — not the
 * controller's — to find and read), and no path the controller could
 * possibly name is readable across the pairing. Path-free by
 * construction: never names a host path, so it cannot leak a
 * `/Volumes/...` pointer onto a Windows box the way the bug did.
 *
 * `device` is the bare target name the caller pinned (`"device:<fp>"`'s
 * `<fp>`), for context only — the sentence is correct for any name.
 */
export function deviceContractLine(device: string): string {
  return (
    `This session was spawned remotely on paired device "${device}" by the ` +
    `controlling daemon — its own workspace (and any AGENTS.md along that ` +
    `path) is on ANOTHER machine and has not been injected here. If your ` +
    `resolved cwd has an AGENTS.md, treat it as binding on your next tool ` +
    `call (read it first); if you \`cd\` somewhere else (a nested repo ` +
    `included), re-resolve and re-read the AGENTS.md of wherever you end up.`
  )
}

function workflowOwnerMeta(owner: SpawnAgentSessionInput["workflowOwner"]): Record<string, string> {
  return owner
    ? { workflowRunId: owner.runId, workflowId: owner.workflowId, workflowStepId: owner.stepId }
    : {}
}

  /**
 * The `orchestrator` request the sandbox spawn path forwards onto the BOX's
 * own `agent_start` (`bootSandboxAgentSession`) — see the sandbox branch in
 * `spawnAgentSession`.
 */
export type SandboxOrchestratorForward =
  | boolean
  | { tools?: string[]; maxDepth?: number; maxChildren?: number }

/**
 * Normalize a caller's `agent_start({ sandbox, orchestrator })` request into
 * the object the BOX daemon's own `agent_start` receives.
 *
 * The sandbox boundary never WIDENS delegated rights, so this mirrors what
 * `buildOrchestratorMcp({ caller })` mints on-host for a non-sandbox spawn
 * (`narrowOrchestratorTools`: `requested ∩ ceiling`, and the scope's own
 * maxDepth/maxChildren): when the CONTROLLER itself is a scoped orchestrator
 * (`callerScope`), the forwarded request's `tools` become the intersection
 * with the caller's toolset (a bare `true` is expanded to the caller
 * ceiling so the box cannot mint a broader scope than the parent holds),
 * and maxDepth/maxChildren are min-clamped to the caller's ceilings. With
 * no `callerScope` (a root spawn), the request passes through unchanged —
 * the box daemon applies its own default ceilings, same as the host would.
 * Pure — shared by the sandbox branch and its tests.
 */
export function narrowSandboxOrchestratorForward(
  requested: true | { tools?: string[]; maxDepth?: number; maxChildren?: number },
  callerScope?: OrchestratorScope,
): SandboxOrchestratorForward {
  if (requested === true) {
    if (callerScope === undefined) return true
    return {
      tools: Array.from(callerScope.tools),
      maxDepth: callerScope.maxDepth,
      maxChildren: callerScope.maxChildren,
    }
  }
  const requestedTools = requested.tools
  const tools =
    requestedTools === undefined
      ? callerScope === undefined
        ? undefined
        : Array.from(callerScope.tools)
      : callerScope === undefined
        ? requestedTools
        : requestedTools.filter(t => callerScope.tools.has(t))
  const maxDepth =
    requested.maxDepth === undefined
      ? callerScope?.maxDepth
      : callerScope?.maxDepth !== undefined
        ? Math.min(requested.maxDepth, callerScope.maxDepth)
        : requested.maxDepth
  const maxChildren =
    requested.maxChildren === undefined
      ? callerScope?.maxChildren
      : callerScope?.maxChildren !== undefined
        ? Math.min(requested.maxChildren, callerScope.maxChildren)
        : requested.maxChildren
  return {
    ...(tools !== undefined ? { tools } : {}),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxChildren !== undefined ? { maxChildren } : {}),
  }
}


function spawnAdmissionOutcome(admission: SpawnAdmission): "allow" | "reuse" | "deny" {
  switch (admission.decision.outcome) {
    case "allow":
      return "allow"
    case "reuse":
      return "reuse"
    case "deny":
      return "deny"
    case "defer":
      throw new Error("unreachable spawn admission outcome")
    default: {
      const _exhaustive: never = admission.decision
      throw new Error("unreachable spawn admission outcome")
    }
  }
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
  const walk = await walkPlacementLadder(
    ladder,
    async (rung, index) => {
      const hasNextRung = index < ladder.length - 1
      const result = await spawnAgentSessionOnce(deps, {
        ...inherited,
        ...rungOverrides(rung),
        ...(hasNextRung ? { ladderCapacityWaitBudgetMs: rung.agentStartTimeoutMs ?? MAX_AGENT_START_TIMEOUT_MS } : {}),
      })
      if (result.ok) return { ok: true, value: result }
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

function harnessDeprecationPrefix(harness: string): string {
  return `harness "${harness}" is deprecated; `
}

async function spawnAgentSessionOnce(
  deps: SpawnAgentSessionDeps,
  input: SpawnAgentSessionInput,
): Promise<SpawnAgentSessionResult> {
  const reactionStamp = reactionSpawnStamp(input.origin)
  // Fold `auth.profile` / `auth.profileRef` (the deprecated spellings callers
  // guessed) into `access.profileRef` BEFORE any preset resolution reads it,
  // so an intended billing profile can never be silently replaced by the
  // harness default while a stray `auth` key rides along ignored. A request
  // naming two different profiles is refused rather than guessed.
  const authIntent = resolveSpawnAuthIntent(input.auth, input.access)
  if (authIntent.error) {
    return {
      ok: false,
      code: "access_profile_conflict",
      message: `agent_start: ${authIntent.error}`,
    }
  }
  if (authIntent.auth !== undefined || authIntent.access !== undefined) {
    input = {
      ...input,
      ...(authIntent.auth !== undefined
        ? { auth: authIntent.auth as unknown as DefaultsAdapterAuthConfig }
        : {}),
      ...(authIntent.access !== undefined ? { access: authIntent.access } : {}),
    }
  }
  // The auth profiles the REQUEST names, captured before preset expansion
  // replaces `input.access` with a layered value (harness preset, session
  // preset, AGENT.md manifest, config). The profile gate evaluates only what
  // the caller asked for, never operator or author configuration.
  let requestedAccess = input.access
  const slotDeps = {
    ...(deps.loadAccountSlots ? { loadAccountSlots: deps.loadAccountSlots } : {}),
    ...(deps.accountHealth ? { accountHealth: deps.accountHealth } : {}),
  }
  // The MCP servers the REQUEST names, captured before any later layer
  // (preset, manifest, bundle, checkpoint resume) can merge or replace
  // `input.mcpServers` and before the daemon injects its own mounts. The
  // stdio mount gate evaluates only what the caller asked for.
  const requestedMcpServers = input.mcpServers
  // AIP-46 operator binding, validated before any side effect.
  const operatorBinding = resolveOperatorBinding({
    ...(input.operator !== undefined ? { operator: input.operator } : {}),
    ...(input.operatorDigest !== undefined ? { operatorDigest: input.operatorDigest } : {}),
    ...(input.callerSessionId !== undefined ? { callerSessionId: input.callerSessionId } : {}),
    operatorOf: id => deps.registry.get(id)?.operator,
  })
  if (!operatorBinding.ok) {
    return {
      ok: false,
      code: operatorBinding.code,
      message: operatorBinding.message,
      details: operatorBinding.details,
    }
  }
  const recordedOperator = operatorBinding.operator
  const recordedOperatorDigest = operatorBinding.operatorDigest
  // CONTROLLER marker (issue #1647) — read ONCE here, then stripped from
  // the rest of the spawn. Nothing downstream (descriptor, registry rows,
  // adapter options) ever sees it: a `spawnAgentSession` input field is not
  // a spawn default, and a `POST /sessions/agent` body field would
  // otherwise STAMP the tunnel-arrival flag onto descriptors meant for a
  // local workflow. The check below against `input.deviceBridge` uses this
  // captured value; after stripping, only the boolean stays in scope.
  const deviceBridgeArrival = input.deviceBridge === true
  if (input.deviceBridge !== undefined) delete input.deviceBridge
  const notifySpawnAdmission = (
    check: SpawnAdmissionCheck,
    admission: SpawnAdmission,
  ): void => {
    try {
      recordSpawnAdmission({
        stage: check.stage,
        decision: admission.decision,
        ...(admission.dedupeSource ? { dedupeSource: admission.dedupeSource } : {}),
      })
    } catch {
      // Telemetry must never change a spawn.
    }
    try {
      deps.onSpawnAdmission?.({
        stage: check.stage,
        decision: admission.decision,
        ...(admission.dedupeSource ? { dedupeSource: admission.dedupeSource } : {}),
        ...(input.label ? { label: input.label } : {}),
      })
    } catch {
      // Telemetry must never change a spawn.
    }
  }
  // CRASH RESUME - a relaunch linked to a DEAD session resumes THAT
  // session's work: its last checkpoint is restored onto the new checkout
  // (`git restore --source=<ref>`) and its work branch is reused, so the
  // pushed commits come back as commits. Resolved BEFORE the workspace and
  // cwd resolution so the resumed session's own workspace and branch are
  // the ones the new spawn uses. A live session is never resumed (its work
  // is still in its box).
  const checkpointResumeSource = input.resumeFrom
    ? resolveResumeSource({
        sessions: deps.registry.list(),
        ...(input.resumeFrom.sessionId ? { sessionId: input.resumeFrom.sessionId } : {}),
        ...(input.resumeFrom.label ? { label: input.resumeFrom.label } : {}),
        ...(input.resumeFrom.taskId ? { taskId: input.resumeFrom.taskId } : {}),
      })
    : undefined
  const resumeCheckpoint = checkpointResumeSource?.checkpoint
  // Only a `wt/<slug>` branch can be reused as a work tree: any other branch
  // (e.g. `main`) would slice to a bogus slug, so it falls back to a fresh
  // branch instead (same guard as `session-restart-core.ts`).
  const resumeSourceBranch = checkpointResumeSource?.session.sandboxDeliveryTarget?.branch
  const resumeBranch = resumeSourceBranch?.startsWith(SANDBOX_BRANCH_PREFIX) ? resumeSourceBranch : undefined
  // The correlation keys are INHERITED from the resolved source, so a second
  // crash of the resumed session is still found by the same task id / label
  // (and not shadowed by the older session's checkpoint).
  const resumeTaskId = input.resumeFrom?.taskId ?? checkpointResumeSource?.session.taskId
  const resumeLabel = input.label ?? checkpointResumeSource?.session.label
  const resumeWorkspaceSlug = checkpointResumeSource?.session.workspaceSlug
  if (resumeWorkspaceSlug && input.workspaceSlug === undefined) {
    input = { ...input, workspaceSlug: resumeWorkspaceSlug }
  }
  // AIP-66 managed cloud (see cloud-vendors.ts): `cloud: "<vendor>"` resolves
  // FIRST — before inference, presets, worktree, sandbox, auth, and profile
  // resolution — so a refused field can never half-spawn and the vendor's
  // adapter/harness pin replaces the caller's for the rest of this spawn. A
  // refusal is typed (`cloud_spawn_refused`, field-named) and never falls
  // back to a default vendor.
  let cloudResolved: ResolvedCloudSpawn | undefined
  if (input.cloud !== undefined) {
    try {
      cloudResolved = resolveCloudSpawn({ ...input, cloud: input.cloud })
    } catch (err) {
      if (err instanceof CloudSpawnError) {
        return {
          ok: false,
          code: "cloud_spawn_refused",
          message: `agent_start: ${err.message}`,
          ...(err.field ? { details: { field: err.field } } : {}),
        }
      }
      throw err
    }
    const { cloud: _cloud, ...withoutCloud } = input
    input = {
      ...withoutCloud,
      adapter: cloudResolved.adapter,
      harness: cloudResolved.harness,
    }
  }
  // `inference` (SESSION-INFERENCE-BINDING): resolved FIRST, before presets
  // or the model/route reconciliation below, into ordinary `model`/`route`/
  // `access`/`auth`/`deferredTools` values — everything downstream of this
  // block sees a normal, fully-specified spawn request and needs no
  // awareness of `inference` at all. Each of the three spawn surfaces
  // (agent-tools.ts's `agent_start`, http-server.ts's `POST /sessions/agent`,
  // the CLI's `sessions start`) is responsible for defaulting `adapter` to
  // `"pi"` itself (plan item 3) BEFORE calling in here — `input.adapter` is
  // required by this function's own type and is trusted as already-resolved.
  if (input.inference) {
    if (input.model || input.route || input.access) {
      return {
        ok: false,
        code: "inference_endpoint_unresolved",
        message:
          "agent_start: `inference` is mutually exclusive with `model`/`route`/`access` — bind the " +
          "endpoint via `inference`, or pin those fields directly, never both in the same spawn.",
      }
    }
    const harness = input.harness ?? input.adapter
    const resolved = await resolveInferenceTarget(input.inference, {
      ...(deps.probeDeviceInference ? { probeDevice: deps.probeDeviceInference } : {}),
    })
    if (!resolved.ok) {
      return { ok: false, code: "inference_endpoint_unresolved", message: `agent_start: ${resolved.message}` }
    }
    const fit = fitCheckForTarget(harness, resolved.target, resolved.label, {
      ...(input.inference.headroomPct !== undefined ? { headroomRatio: input.inference.headroomPct / 100 } : {}),
    })
    if (fit.verdict === "no-fit" && !input.inference.force) {
      return {
        ok: false,
        code: "inference_fit_check_failed",
        message: `agent_start: ${fit.message ?? "harness fit check failed."} Pass \`inference.force: true\` to override.`,
      }
    }
    const projected = projectInferenceBinding(harness, resolved)
    if (!projected.ok) {
      return { ok: false, code: "inference_endpoint_unresolved", message: `agent_start: ${projected.message}` }
    }
    if (projected.projection.needsPiModelsSync) {
      // Best-effort — a sync failure (e.g. no write access to ~/.pi) must not
      // sink the spawn; pi's own request against an unsynced model id fails
      // with its own clear error, same as today's fully-manual flow.
      await syncPiModels().catch(() => {})
    }
    const { inference: _inference, ...withoutInference } = input
    input = {
      ...withoutInference,
      model: projected.projection.model,
      ...(projected.projection.route ? { route: projected.projection.route } : {}),
      ...(projected.projection.auth ? { auth: projected.projection.auth } : {}),
      ...(projected.projection.deferredTools !== undefined
        ? { deferredTools: input.deferredTools ?? projected.projection.deferredTools }
        : {}),
    }
  }

  // A legacy permission id passed as `mode` (`bypass-permissions`, or the
  // harness spelling `bypassPermissions`) is a posture request: lift it onto
  // the posture axis so it is honoured, since the harness no longer declares
  // it as a mode and drops it. An explicit `posture` wins; `mode` itself is
  // left in place for adapters that still declare that id as a real mode.
  if (input.posture === undefined && typeof input.mode === "string") {
    const posture = legacyModePosture(input.mode)
    if (posture !== undefined) input = { ...input, posture }
  }

  // Session config resolution (AIP-46): manifest -> host -> definition ->
  // harness preset -> preset (the harness's `defaultFor` preset, then the
  // named preset after its `extends` chain) -> request. One pure resolver
  // does the merge so HTTP, MCP and future clients cannot drift.
  //
  // The harness default preset (`harness-presets.json`) ranks BELOW a
  // `defaultFor` session preset. It is loaded first and handed to the
  // resolver as its own layer, preserving the existing rule that an explicit
  // access pin skips it and that a cloud spawn never resolves host billing.
  const namedPreset = input.preset
  const sessionPresets = input.sessionPresets ?? (namedPreset ? [namedPreset] : [])
  const resolveWith = (harnessPreset?: HarnessPresetOverlay) =>
    resolveSessionConfig({
      request: input as SessionConfigAxes,
      presets: sessionPresets,
      harness: input.harness ?? input.adapter,
      ...(namedPreset ? { presetId: namedPreset.id } : {}),
      ...(harnessPreset ? { harnessPreset } : {}),
    })
  // The harness default is a billing fallback: when the request or a session
  // preset (named, its extends chain, or the defaultFor preset) already pins a
  // profile, it is not loaded at all, so neither its profile gate nor its
  // default model can leak next to another profile.
  // A preset whose extends chain is broken (missing target, cycle) refuses
  // the spawn with a typed error instead of throwing out of agent_start.
  const presetRefusal = (err: unknown) =>
    err instanceof SessionPresetResolutionError
      ? {
          ok: false as const,
          code: "session_preset_invalid" as const,
          message: `agent_start: ${err.message}`,
          details: { presetCode: err.code },
        }
      : undefined
  let pinnedProfile: string | undefined
  /** Set when the harness default preset supplies the billing account: the
   *  spawn applies it silently by design, so this notice makes the origin
   *  explicit in the caller-visible warnings. */
  let harnessDefaultPresetNotice: string | undefined
  try {
    pinnedProfile = resolveWith().config.access?.profileRef
  } catch (err) {
    const refusal = presetRefusal(err)
    if (refusal) return refusal
    throw err
  }
  let harnessPreset: HarnessPresetOverlay | undefined
  if (!cloudResolved && !pinnedProfile) {
    const preset = await getDefaultHarnessPreset(input.harness ?? input.adapter)
    if (preset) {
      // A default preset that bills through a since-disabled (or deleted)
      // auth profile must fail HERE, with a message that names the preset
      // and the profile — letting the spawn proceed would fail later anyway,
      // deep inside credential resolution, with an opaque eligibility error
      // that never mentions the preset that silently applied.
      // A preset may name an account slot (`slot:claude-primary`): the slot is
      // resolved now, against the current `accountSlots`, and an unknown slot
      // fails the spawn with the same preset-naming message.
      let presetProfileRef = preset.profileRef
      if (presetProfileRef !== undefined && isSlotRef(presetProfileRef)) {
        try {
          presetProfileRef = (await resolveProfileRef(presetProfileRef, slotDeps)).profileRef
        } catch (err) {
          if (!(err instanceof AccountSlotError)) throw err
          return {
            ok: false,
            code: "harness_preset_profile_unavailable",
            message:
              `harness preset "${preset.id}" (default for ${preset.harnessSlug}) bills through ` +
              `"${preset.profileRef}": ${err.message}`,
            details: { slotCode: err.code, slot: err.slot },
          }
        }
      }
      // No profileRef: the harness bills on its own login; skip the profile gate.
      const presetProfile = presetProfileRef !== undefined ? await getAuthProfile(presetProfileRef) : undefined
      if (presetProfileRef !== undefined && (!presetProfile || presetProfile.disabled)) {
        return {
          ok: false,
          code: "harness_preset_profile_unavailable",
          message:
            `harness preset "${preset.id}" (default for ${preset.harnessSlug}) bills through auth ` +
            `profile "${presetProfileRef}" which is ${!presetProfile ? "missing" : "disabled"} — ` +
            "re-enable it, or point the harness default elsewhere with harness_preset_create / " +
            "harness_preset_set_default.",
        }
      }
      harnessPreset = {
        id: preset.id,
        ...(preset.profileRef !== undefined ? { access: { profileRef: preset.profileRef } } : {}),
        ...(preset.defaultModel !== undefined ? { model: preset.defaultModel } : {}),
        turnRetry: preset.turnRetry,
      }
      if (presetProfileRef !== undefined) {
        harnessDefaultPresetNotice =
          `agent_start: no \`access.profileRef\` was supplied — billing through the harness ` +
          `default preset "${preset.id}" → profile "${presetProfileRef}". Pass ` +
          "`access.profileRef` to choose the account explicitly."
      }
    }
  }

  let sessionConfig: SessionConfigAxes
  try {
    sessionConfig = resolveWith(harnessPreset).config
  } catch (err) {
    const refusal = presetRefusal(err)
    if (refusal) return refusal
    throw err
  }
  input = {
    ...input,
    ...(sessionConfig.model !== undefined ? { model: sessionConfig.model } : {}),
    ...(sessionConfig.route !== undefined ? { route: sessionConfig.route } : {}),
    ...(sessionConfig.access !== undefined ? { access: sessionConfig.access } : {}),
    ...(sessionConfig.posture !== undefined ? { posture: sessionConfig.posture } : {}),
    ...(sessionConfig.effort !== undefined ? { effort: sessionConfig.effort } : {}),
    ...(sessionConfig.contextProfile !== undefined
      ? { contextProfile: sessionConfig.contextProfile }
      : {}),
    // A preset `cwd` pins the favorite to a fixed repo; it feeds the same
    // slot an explicit request would, so the cwd ladder below treats it as
    // caller-named (and the worktree guard sees a real repo, not a fallback).
    ...(sessionConfig.cwd !== undefined ? { cwd: sessionConfig.cwd } : {}),
    ...(sessionConfig.skills !== undefined ? { skills: sessionConfig.skills } : {}),
    ...(sessionConfig.bundles !== undefined ? { bundles: sessionConfig.bundles } : {}),
    // `turnRetry: null` is an explicit opt-out, not an omission: an explicit
    // value (null included) wins over a preset turnRetry.
    ...(sessionConfig.turnRetry !== undefined ? { turnRetry: sessionConfig.turnRetry } : {}),
    ...(sessionConfig.modelPolicy !== undefined ? { modelPolicy: sessionConfig.modelPolicy } : {}),
    ...(sessionConfig.options !== undefined
      ? { options: sessionConfig.options as SpawnAgentSessionInput["options"] }
      : {}),
  }
  // ACCOUNT SLOTS (AIP-46 access axis): every `slot:<name>` ref in the merged
  // access (request, preset, harness preset, manifest) becomes the real
  // profile id HERE, before anything reads it: the profile gate, host auth
  // resolution for a box (`resolveHostAuth` below, which must hand the box an
  // already-resolved credential: a box has neither the slot map nor the
  // keychain) and the credential-relay allowlist. An unknown slot, or one
  // pointing at a missing or disabled profile, refuses the spawn.
  const slotRefusal = (err: unknown) =>
    err instanceof AccountSlotError ? slotRefusalOf(err, "agent_start: ") : undefined
  let accessSlotByProfile: Map<string, string> | undefined
  if (accessNamesSlot(input.access)) {
    try {
      const resolvedAccess = await resolveAccessSlots(input.access!, {
        ...slotDeps,
        ...(input.model !== undefined ? { model: input.model } : {}),
      })
      input = { ...input, access: resolvedAccess.access }
      accessSlotByProfile = resolvedAccess.slotByProfile
    } catch (err) {
      const refusal = slotRefusal(err)
      if (refusal) return refusal
      throw err
    }
  }
  if (accessNamesSlot(requestedAccess)) {
    try {
      requestedAccess = (
        await resolveAccessSlots(requestedAccess!, {
          ...slotDeps,
          ...(input.model !== undefined ? { model: input.model } : {}),
        })
      ).access
    } catch (err) {
      const refusal = slotRefusal(err)
      if (refusal) return refusal
      throw err
    }
  }
  // A preset `browser` sits BELOW the role default (see `resolveBrowserMode`),
  // so it is kept aside instead of folded into input.
  const presetBrowser = sessionConfig.browser
  const usedPresetId =
    namedPreset?.id ??
    defaultPresetFor(input.harness ?? input.adapter, sessionPresets)?.id
  if (usedPresetId) {
    // Best-effort recency stamp: a favorite just got resolved and used for
    // this spawn. Never let the write (or its absence, for a since-deleted
    // preset) affect the spawn itself.
    await touchUserPreset(usedPresetId).catch(() => {})
  }

  // Reconcile `model` and `route` so callers cannot describe two different
  // billing endpoints (e.g. `@openrouter` model + `requesty` route). A model
  // with an explicit `@route` wins; a model-only override synthesizes the
  // route field; contradicting overrides throw before any side effects.
  const reconciled = reconcileModelRoute({
    model: input.model,
    route: input.route,
  })
  input = {
    ...input,
    ...(reconciled.model !== undefined ? { model: reconciled.model } : {}),
    ...(reconciled.route !== undefined ? { route: reconciled.route } : {}),
  }
  // A `turnRetry.rotate` list must stay inside the session's model policy.
  // Checked here against the targets we know; the controller re-applies the
  // same check at rotation time.
  const rotateError = validateTurnRetryRotate(input.turnRetry?.rotate, input.modelPolicy)
  if (rotateError) return { ok: false, code: "turn_retry_rotate_invalid", message: `agent_start: ${rotateError}` }
  const {
    registry,
    resolveAgentAdapter,
    listAgentAdapters,
    buildOrchestratorMcp,
    daemonMcpUrl,
    callerScope,
    callerCredentialSessionId,
    webhookNotifier,
    loadDefaultsConfig,
    resolveSandboxProvider,
    provisionWorktree,
    resolveWorktreeIsolation,
    resolveSharedCheckoutPolicy,
    resolveSpawnAttach,
    resolveSpawnDedupe,
    resolveProvenanceWrapGh,
    resolveFooterSkipRepos,
    resolveFooterOwnerOrgs,
    resolveAgentsMd,
    resolveWorkspaceRules,
    listCatalogModels,
  } = deps

  // cwd resolution: explicit cwd wins, then workspaceSlug lookup, then —
  // for a SCOPED spawn (callerScope set) — the spawning session's own cwd,
  // OR — for a ROOT spawn (no callerScope) — the daemon's global active
  // workspace, then a hard error (the operator probably forgot a step). A
  // scoped spawn never falls back to the global active workspace; see the
  // `callerScope` branch below.
  //
  // Captured BEFORE the active-workspace fallback below can fill `cwd`/
  // `resolvedSlug` in — the worktree guard downstream (see
  // `worktree_requires_explicit_repo`) needs to know whether the caller
  // actually named a repo, or whether resolution only succeeded because
  // it fell through to "whatever the daemon's active workspace happens to
  // be right now". A plain (non-worktree) spawn is unaffected: the active-
  // workspace fallback still resolves `cwd` for it exactly as before.
  const explicitCwd = input.cwd !== undefined
  const explicitWorkspaceSlug = input.workspaceSlug !== undefined
  // P8 hoist (issue #1647) — the device-target classification computed ONCE
  // here, before cwd resolution: the device guard below must be able to ask
  // "did the caller name a repo WITHOUT the fallback having filled `cwd` in
  // first", and every later device branch (AGENTS.md/RULES.md suppression,
  // the bridge's workspaceSlug/deviceBridge forwarding in the sandbox boot)
  // consults the same flag instead of re-computing it.
  const isDeviceSpawn = isDeviceSandboxTarget(input.sandbox)
  // Hoisted above the cwd-resolution fallback (its usual home is right
  // before the depth/quota gates below) — the explicit-repo guard right
  // after this needs to know the spawn's depth BEFORE resolving `cwd`,
  // since a nested spawn (depth > 0) never provisions a worktree of its
  // own regardless of what `worktree` says (see `decideWorktreeIsolation`)
  // and must NOT be rejected here for lacking an explicit repo — it
  // inherits the parent's ground either way.
  const childDepth = callerScope ? callerScope.depth + 1 : 0
  // Explicit-repo guard, part 1 (the field-driven half — see part 2 inside
  // the worktree decision block below for the policy-driven `always` half).
  // A root spawn that explicitly asked for `worktree` isolation but named
  // NEITHER `cwd` NOR `workspaceSlug` has no caller-declared repo to cut
  // from; letting cwd resolution silently fall through to the active
  // workspace is exactly the incident this guard exists to prevent (a
  // worktree + branch cut on an unrelated repo because it happened to be
  // active at spawn time). Checked before cwd resolution even runs so it
  // fires regardless of whether the fallback would have found A path —
  // the point is the caller didn't say which one.
  if (
    childDepth === 0 &&
    !explicitCwd &&
    !explicitWorkspaceSlug &&
    normalizeWorktreeField(input.worktree) !== undefined
  ) {
    return {
      ok: false,
      code: "worktree_requires_explicit_repo",
      message:
        "agent_start: `worktree` isolation was requested but neither `cwd` nor " +
        "`workspaceSlug` was passed — refusing to guess the base repo from the " +
        "daemon's active workspace. Pass `cwd` (an explicit path inside the repo " +
        "to worktree from) or `workspaceSlug` (a slug from `agentproto workspace " +
        "list`) to `agent_start`.",
    }
  }
  // Device explicit-repo guard (issue #1647) — the device-sandbox analog of
  // the worktree guard above, placed in the same early clause so it
  // fires before cwd resolution can fill `cwd`/`resolvedSlug` from the
  // target daemon's ACTIVE workspace. An `agent_start({ sandbox:
  // "device:<fp>" })` that names NEITHER `cwd` NOR `workspaceSlug` has no
  // caller-declared landing spot on the target machine at all — the
  // inner (host-side) resolve would silently fall through to whatever
  // workspace the TARGET daemon has active right now (field-verified in
  // #1647: a WIN11 host landed `C:\Users\me` instead of the daemon's
  // configured `daemon.workspace` dir or the intended project — wrong
  // files, wrong AGENTS.md context, wrong git repo, no error). Unlike the
  // worktree guard this one is NOT depth-gated: a nested device spawn with
  // neither field is no better off — the parent cwd it would inherit lives
  // on the CONTROLLER's filesystem and could never be a valid target path,
  // and the omit-cwd dance would leave the target's active workspace as the
  // only thing standing to resolve.
  if (
    isDeviceSpawn &&
    !explicitCwd &&
    !explicitWorkspaceSlug
  ) {
    return {
      ok: false,
      code: "device_spawn_requires_repo_identity",
      message:
        "agent_start: a `device:<fp>` spawn must name where to land on the target " +
        "machine — pass `cwd` (an absolute path on the target) or `workspaceSlug` " +
        "(a workspace slug registered on the target daemon). Refusing to guess " +
        "from the target's active workspace. See " +
        "https://github.com/agentproto/ts/issues/1647.",
    }
  }
  // App boundary: a child of an already-boundaried session inherits the
  // parent's boundary (an explicit `input.appBoundary` can never widen it).
  // Every identity signal is consulted — inheriting is only ever restrictive.
  let appBoundary: AppBoundary | undefined
  for (const candidate of [callerScope?.ownerSessionId, input.autoParentSessionId, input.parentSessionId]) {
    if (!candidate) continue
    const inherited = boundaryFromMeta(registry.get(candidate)?.meta)
    if (inherited) {
      appBoundary = inherited
      break
    }
  }
  appBoundary = appBoundary ?? input.appBoundary
  if (appBoundary && input.worktree !== undefined && input.worktree !== false) {
    return {
      ok: false,
      code: "app_boundary_worktree",
      message:
        `agent_start: \`worktree\` isolation is not available inside app '${appBoundary.appId}' — ` +
        "the worktree would sit outside the app's filesystem zones.",
    }
  }
  if (appBoundary && input.sandbox !== undefined) {
    return {
      ok: false,
      code: "app_boundary_sandbox",
      message:
        `agent_start: \`sandbox\` spawns are not available inside app '${appBoundary.appId}' — a ` +
        "same-machine sandbox provider would run outside the app's filesystem zones.",
    }
  }
  const secretSessionProvider = input.secrets ? (deps.openSecretSession ?? currentSecretSessionProvider()) : undefined
  if (input.secrets) {
    // Fakes and the proxy address are local to this host: a box or a vendor cloud cannot reach them.
    if (input.sandbox !== undefined || input.cloud !== undefined || input.remoteParent !== undefined) {
      return {
        ok: false,
        code: "secrets_unsupported_target",
        message: "agent_start: `secrets` is only supported for local spawns (not `sandbox`, `cloud` or a device).",
      }
    }
    if (!secretSessionProvider) {
      return {
        ok: false,
        code: "secrets_not_enabled",
        message:
          "agent_start: `secrets` needs a secrets broker, and none is configured on this daemon " +
          "(set AGENTPROTO_SECRETS_BROKER_DIR to the broker's state directory).",
      }
    }
  }
  let cwd = input.cwd ?? (appBoundary && !input.workspaceSlug ? appBoundary.root : undefined)
  let resolvedSlug = input.workspaceSlug
  // Sandbox spawn that names a workspace AND a `cwd`: the `cwd` is a path
  // INSIDE the box (relative to the checkout, or absolute under the box home),
  // never a host path, so it must not short-circuit the workspace resolution
  // below — that resolution is what yields the clone, git token and delivery
  // target. Held aside here, applied by `bootSandboxAgentSession` once the
  // checkout dir is known. A device target is excluded: its `cwd` is a path on
  // the other machine and keeps its own meaning.
  let boxCwdRequest: string | undefined
  if (cwd !== undefined && input.sandbox !== undefined && !isDeviceSpawn && input.workspaceSlug !== undefined) {
    boxCwdRequest = cwd
    cwd = undefined
  }
  // The workspace's off-machine clone source, captured only for a sandbox
  // spawn that named the workspace itself (no explicit `cwd`, not a device):
  // that is the one shape where the host path is meaningless in the box and
  // the box should hold a fresh checkout of the repo instead.
  let sandboxWorkspace: { slug: string; remote: WorkspaceRemote } | undefined
  // No configured/derivable remote: the box works in a tar-checkpointed dir.
  let sandboxTarWorkspace: { slug: string } | undefined
  // Why a remote was derived or skipped — written to the session's transcript.
  let sandboxSourceNotices: string[] = []
  // AIP-66 cloud spawn that named a workspace with a declared `remote`: the
  // relay clones it itself (cloudRepoSpawnEnv), so no local clone is needed.
  let cloudWorkspaceRemote: WorkspaceRemote | undefined
  if (!cwd || !resolvedSlug) {
    try {
      const config = await loadWorkspacesConfig()
      if (!cwd) {
        if (input.workspaceSlug) {
          const ws = findWorkspace(config, input.workspaceSlug)
          if (ws) {
            cwd = ws.path
            resolvedSlug = ws.slug
            if (cloudResolved && ws.remote) cloudWorkspaceRemote = ws.remote
            if (input.sandbox !== undefined && !isDeviceSpawn) {
              const source = await resolveSandboxWorkspaceSource(ws)
              sandboxSourceNotices = source.notices
              if (source.kind === "remote") sandboxWorkspace = { slug: ws.slug, remote: source.remote }
              else sandboxTarWorkspace = { slug: ws.slug }
            }
          } else if (deviceBridgeArrival) {
            // DEVICE-BRIDGE ONLY (issue #1647): a spawn that crossed the
            // /device-spawn bridge carrying an explicit `workspaceSlug` that
            // THIS (target) daemon's registry can't resolve must fail loudly
            // — never fall through to the active workspace, never to
            // "default". This is the shim the guard on the CONTROLLER side
            // can't reach: the controller validated nothing about the
            // TARGET's registry (it can't see it cheaply), so the unknown
            // slug is discovered HERE and must be reported with every detail
            // a caller needs to fix it: the slug, the device it was destined
            // for, and the slugs this daemon does know. Registry listing is
            // cheap (one config read already paid for above).
            return {
              ok: false,
              code: "device_bridge_workspace_unknown",
              message:
                `agent_start: device-bridge spawn named workspaceSlug ` +
                `"${input.workspaceSlug}", which is not registered on this ` +
                `daemon (known: ${
                  config.workspaces.map(w => w.slug).join(", ") || "(none)"
                }). ` +
                "Pass one of these, or an explicit target-local `cwd`. " +
                "Refusing to fall back to the active workspace.",
              ...(config.workspaces.length >= 0
                ? {
                    details: {
                      workspaceSlug: input.workspaceSlug,
                      knownWorkspaceSlugs: config.workspaces.map(w => w.slug),
                    },
                  }
                : {}),
            }
          }
        } else if (callerScope) {
          // Scoped (nested) spawn with neither `cwd` nor `workspaceSlug`:
          // default to the SPAWNING session's own cwd rather than the
          // daemon's global active workspace, which has no relationship to
          // the parent's repo (see AUDIT.md, agentproto-workspace-cwd-audit).
          // `ownerSessionId` is bound synchronously right after the owning
          // orchestrator session is registered (`bindOrchestratorLifecycle`
          // below, called immediately after `registry.spawnAgent`) — strictly
          // before that session can be reached to make this nested call, so
          // it is always populated here. A scoped spawn that still can't
          // resolve a cwd (a parent with no recorded cwd) falls through to
          // the `no_cwd` error below instead of guessing `active` — `active`
          // is reserved for root spawns only.
          const parentCwd = callerScope.ownerSessionId
            ? registry.get(callerScope.ownerSessionId)?.cwd
            : undefined
          if (parentCwd) {
            cwd = parentCwd
            const ws = findWorkspaceByPath(config, parentCwd)
            if (ws) {
              resolvedSlug = ws.slug
            }
          }
        } else {
          const ws = getActiveWorkspace(config)
          if (ws) {
            cwd = ws.path
            resolvedSlug = ws.slug
          }
        }
      } else if (!resolvedSlug) {
        // cwd provided but no explicit workspaceSlug — try to match
        // cwd against a registered workspace so the session lands in
        // the right workspace instead of the global default.
        const ws = findWorkspaceByPath(config, cwd)
        if (ws) {
          resolvedSlug = ws.slug
        } else {
          // cwd matched no workspace directly — if it's a linked git worktree,
          // fall back to the workspace of the repo it was cut from, so worktree
          // sessions group under their base repo instead of the "default" bucket.
          const identity = resolveWorktreeIdentity(cwd)
          if (identity?.mainRepoPath) {
            const baseWs = findWorkspaceByPath(config, identity.mainRepoPath)
            if (baseWs) resolvedSlug = baseWs.slug
          }
        }
      }
    } catch {
      // fall through to error below
    }
  }
  if (!cwd && boxCwdRequest !== undefined) {
    // The slug did not resolve (unknown workspace / config unreadable): there
    // is no checkout to be relative to, so the cwd keeps its old meaning.
    cwd = boxCwdRequest
    boxCwdRequest = undefined
  }
  resolvedSlug = resolvedSlug ?? "default"
  if (!cwd && !isDeviceSpawn) {
    // (With the device explicit-repo guard above, `isDeviceSpawn && !cwd`
    // can only be a slug-only spawn — cwd resolution is reserved for the
    // TARGET's own agent_start, so the controller never 404s on it.)
    return {
      ok: false,
      code: "no_cwd",
      message:
        "agent_start: no cwd resolvable. Pass `cwd` explicitly, " +
        "or pass `workspaceSlug` matching `agentproto workspace list`, " +
        "or set an active workspace via `agentproto workspace use <slug>`.",
    }
  }
  // P8 device slop-gap: the only device spawn still carrying no cwd at this
  // point is the slug-only one — the target's `agent_start` resolves its own
  // cwd, and `bootSandboxAgentSession` stamps the REMOTE cwd back into
  // `cwd`/the descriptor once the remote answers. Neutralize to "" here so
  // the downstream string consumers type-check (`worktreeFields(cwd)` and
  // friends take a plain string; the device branch keeps them suppressed or
  // remote-fed in practice), and so a registry row never records `undefined`.
  cwd = cwd ?? ""
  if (appBoundary) {
    try {
      resolveBoundaryPath(appBoundary, cwd, "read")
    } catch (err) {
      if (!(err instanceof FsZoneError)) throw err
      return {
        ok: false,
        code: "app_boundary_cwd_outside",
        message: `agent_start: cwd is outside the app boundary of '${appBoundary.appId}': ${err.message}`,
      }
    }
  }
  // WP3 — `appServe` only makes sense against a box: reject a non-sandbox
  // spawn that carries it instead of silently ignoring the request.
  if (input.appServe !== undefined && input.sandbox === undefined) {
    return {
      ok: false,
      code: "sandbox_app_serve_failed",
      message:
        "agent_start: `appServe` requires `sandbox` — the app dir is installed and served " +
        "INSIDE the box, so there is nothing to serve on a local spawn. Pass `sandbox` " +
        "(a provider slug or inline spec) together with `appServe`.",
    }
  }
  // A sandboxed spawn runs `adapter` on the BOX's own `agent_start` — the
  // host's local adapter registry has no bearing on it (the box resolves
  // `adapter` itself), so the local resolution + not-found gate are
  // skipped entirely for `input.sandbox`. See the sandbox branch below,
  // which short-circuits BEFORE `resolved.startSession(...)` is ever
  // reached.
  // ── Recursion guardrails (WP4) ──────────────────────────────
  // When this call arrives through the scoped sub-gateway,
  // `callerScope` is the spawning orchestrator's identity. Enforce
  // the depth cap and per-parent child quota BEFORE spawning, and
  // compute the new session's parent attribution. A direct `/mcp`
  // spawn (no callerScope) is subject to NO caps — but it can still be
  // ATTRIBUTED to a logical parent via the trusted `parentSessionId` hint
  // below (WP-R1), which only records lineage and never enters these caps.
  // (`childDepth`, the cap/gate depth, is computed earlier, above the
  // cwd-resolution block — see the explicit-repo guard's comment there.)
  // Parent attribution. The scoped orchestrator gateway's token is the
  // unspoofable source: when `callerScope` is present, parent is derived from
  // it and every non-scope signal (the caller's `parentSessionId` hint, the
  // daemon-derived `autoParentSessionId`, and the `attach` field) is IGNORED —
  // the scope always wins. Only on the anonymous root path — no `callerScope`,
  // hence no scope to attribute from — does `decideSpawnAttach` resolve the
  // parent from the attach policy × the explicit hint × the trusted auto-
  // parent (`?callerSessionId=`), filling the gap that otherwise leaves an
  // agent-to-agent spawn a depth-0 orphan. `attach: false` forces a root here.
  const attachDecision = callerScope
    ? { parent: undefined as string | undefined, detached: false }
    : decideSpawnAttach({
        mode: resolveSpawnAttach ? await resolveSpawnAttach() : await loadSpawnAttach(),
        field: input.attach,
        ...(input.autoParentSessionId ? { autoParent: input.autoParentSessionId } : {}),
        ...(input.parentSessionId ? { hint: input.parentSessionId } : {}),
      })
  const parentHint = attachDecision.parent
  const parentSessionId = callerScope?.ownerSessionId ?? parentHint
  // Recorded lineage depth. For a scope-attributed spawn this is the gating
  // depth (`callerScope.depth + 1`, computed above). For a hint-attributed
  // root spawn — which carries no scope and therefore no gating depth — derive
  // it from the resolved parent descriptor's own depth (+1), defaulting to 1
  // when the parent isn't in the registry (e.g. a not-yet-self-registered
  // synthetic root). A parentless root stays depth 0. Descriptor-only on
  // purpose: the hint never moves `childDepth`, so it can't relax the
  // depth-gated worktree/role guards above — an agent declaring a logical
  // parent is not a nested (scoped) spawn.
  const recordedDepth = callerScope
    ? childDepth
    : parentHint
      ? (registry.get(parentHint)?.depth ?? 0) + 1
      : 0
  if (callerScope) {
    if (childDepth > callerScope.maxDepth) {
      return {
        ok: false,
        code: "orchestrator_max_depth_exceeded",
        message:
          `Spawn rejected: this orchestrator is at depth ${callerScope.depth}; ` +
          `a child would be depth ${childDepth}, exceeding the max depth ` +
          `${callerScope.maxDepth}. No session was created.`,
        details: {
          depth: callerScope.depth,
          childDepth,
          maxDepth: callerScope.maxDepth,
        },
      }
    }
    // Count this orchestrator's currently-alive children. Killed/
    // exited children free a slot (the cap bounds concurrent load,
    // not lifetime spawns).
    const aliveChildren = parentSessionId
      ? registry.list().filter(
          s =>
            s.parentSessionId === parentSessionId &&
            (s.status === "running" || s.status === "starting"),
        ).length
      : 0
    if (aliveChildren >= callerScope.maxChildren) {
      return {
        ok: false,
        code: "orchestrator_child_quota_exceeded",
        message:
          `Spawn rejected: this orchestrator already has ${aliveChildren} ` +
          `alive children, at the max of ${callerScope.maxChildren}. ` +
          `Kill one before spawning another. No session was created.`,
        details: {
          aliveChildren,
          maxChildren: callerScope.maxChildren,
        },
      }
    }
  }
  // ── Worktree isolation decision (policy-driven) ─────────────────
  // Resolve the daemon's `worktrees.isolation` policy and decide WHETHER to
  // isolate this spawn into its own git worktree — a pure decision here; the
  // actual `git worktree add` runs later, inside the fork's try block, so a
  // deduped idempotency retry never provisions a second tree. Skipped for a
  // sandbox spawn: a remote box already isolates, and a local worktree there
  // would be meaningless. Validation-class rejects (`never` + explicit
  // request, or a provision with no provisioner wired) fail LOUD here, before
  // any side effect — mirroring the role/depth gates above.
  let worktreeRequest: WorktreeRequest | undefined
  // `true` only when the worktree about to be provisioned is
  // `decision.implicit` — the caller made no explicit `worktree` request and
  // the `"always"` policy provisioned one anyway. Threaded onto the spawned
  // session's descriptor (`worktreeAutoProvisioned`) so exit-time auto-
  // reclaim (`sessions.ts`'s `emitExited`) only ever touches a worktree the
  // daemon minted on its own — never one a caller explicitly asked to keep.
  let worktreeAutoProvisioned = false
  // Non-fatal spawn-time notices, surfaced on the success result (`warnings`)
  // AND logged. Populated by the worktree decision below (shared-dirty-cwd).
  const spawnWarnings: string[] = [...(input.harnessWarnings ?? [])]
  // Auth-intent notices (deprecated alias, dropped unknown `auth` keys) and
  // the harness default preset's account, so the caller can see where billing
  // landed instead of discovering it from the descriptor only.
  for (const warning of authIntent.warnings) spawnWarnings.push(`agent_start: ${warning}`)
  if (harnessDefaultPresetNotice) spawnWarnings.push(harnessDefaultPresetNotice)
  // The caller's OWN AIP-42 manifest identity, captured when the spawn names
  // one (`agentId`/`agentPath`). Recorded on the descriptor `meta` below so
  // the gateway can bind a per-caller grant check (`create_tool`/`delete_tool`)
  // to this session instead of trusting a caller-supplied tool argument —
  // the reviewer's spoofable-grant finding (PR #2003).
  let callerAgentId: string | undefined
  let callerAgentManifestPath: string | undefined
  // The role/tools fingerprint this spawn rendered — recorded onto the
  // descriptor `meta` below (`agentRoleHash`/`agentToolsHash`) so a later
  // `session_role_refresh` call has a baseline to diff a re-render against
  // (AIP-42 hot role refresh, agent-role-refresh.ts). Undefined for any
  // spawn that didn't go through the agentId/agentPath branch.
  let callerAgentRoleHash: string | undefined
  let callerAgentToolsHash: string | undefined
  let callerToolDenyGrants: Grant[] | undefined
  let callerExposedToolOptIn: string[] | undefined
  // The manifest's `delegates_to`, resolved ONCE here and frozen on the
  // session (`meta.agentDelegatesTo`). The delegation gate reads the recorded
  // list, never the file, so a session that rewrote its own AGENT.md cannot
  // widen its own grant (AIP-46 rule 3).
  let callerAgentDelegates: ManifestDelegates | undefined
  // The manifest's AIP-72 binding (`memory.enabled`/`store`/`anchors`), read
  // by the spawn digest below once the adapter is resolved.
  let callerAgentMemory: AgentMemoryBinding | undefined
  // The store root the session's memory tools and digest use, recorded on
  // the descriptor `meta` (`memoryStoreRoot`) when the agent binds memory.
  let memoryStoreRoot: string | undefined
  // Role REGISTRY (spawn-role-profiles extensibility): custom
  // (pack-carried) roles merged with the two built-ins at every
  // resolution below; see `role.ts`'s `mergeRoleRegistry`. Loaded once
  // per spawn so the child-role resolution and the parent-role gate
  // check (right below) agree on the exact same set.
  const roleRegistry = deps.loadRoleRegistry
    ? await deps.loadRoleRegistry()
    : await loadDefaultRoleRegistry()
  // ONE `agent` reference (an AGENT.md path, an agent id or a role name)
  // resolved into the three legacy spellings below. The resolution must run
  // before the manifest block (it may set `agentId`/`agentPath`) and before
  // `resolveRole(input.role, ...)`.
  const agentRef = resolveAgentRef(input, {
    cwd,
    roleNames: Object.keys(mergeRoleRegistry(roleRegistry)),
  })
  if (!agentRef.ok) {
    return { ok: false, code: agentRef.code, message: agentRef.message }
  }
  delete input.agent
  if (agentRef.agentId !== undefined) input.agentId = agentRef.agentId
  if (agentRef.agentPath !== undefined) input.agentPath = agentRef.agentPath
  if (agentRef.role !== undefined) input.role = agentRef.role
  // AIP-42 manifest defaults (agentId / agentPath): load the AGENT.md and fold
  // its model/instructions/skills/tools into the spawn, WITHOUT overriding
  // anything the caller pinned. Resolved here — after `cwd` is final (agentId
  // is rooted at it), before the model/auth/prompt consumers below. An
  // unreadable manifest fails the spawn loudly rather than degrading to an
  // unconfigured one.
  if (input.agentId !== undefined || input.agentPath !== undefined) {
    const resolvedPath = resolveAgentManifestPath(
      {
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
        ...(input.agentPath !== undefined ? { agentPath: input.agentPath } : {}),
      },
      cwd,
    )
    if (!resolvedPath.ok) {
      return { ok: false, code: resolvedPath.code, message: resolvedPath.message }
    }
    const manifest = await loadAgentManifestDefaults(resolvedPath.path, {
      adapter: input.harness ?? input.adapter,
      resolveAgentAdapter,
      ...(input.model !== undefined ? { modelOverride: input.model } : {}),
    })
    if (!manifest.ok) {
      return { ok: false, code: manifest.code, message: manifest.message }
    }
    const d = manifest.defaults
    callerAgentManifestPath = d.path
    callerAgentId = stripOwner(d.id)
    const roleFingerprint = fingerprintAgentRole(d)
    callerAgentRoleHash = roleFingerprint.roleHash
    callerAgentToolsHash = roleFingerprint.toolsHash
    callerToolDenyGrants = d.toolDenyGrants
    callerExposedToolOptIn = d.exposedToolOptIn
    callerAgentDelegates = d.delegatesTo
    callerAgentMemory = d.memory
    const callerPrompt = typeof input.prompt === "string" ? input.prompt : undefined
    const manifestPrompt =
      d.instructions !== undefined ? prefixPrompt(d.instructions, callerPrompt) : callerPrompt
    const mergedSystemPrompt =
      input.appendSystemPrompt !== undefined && d.systemPrompt !== undefined
        ? `${input.appendSystemPrompt}\n\n${d.systemPrompt}`
        : (input.appendSystemPrompt ?? d.systemPrompt)
    input = {
      ...input,
      ...(d.model !== undefined ? { model: d.model } : {}),
      // A block/array prompt (an attachment turn) is never string-prefixed;
      // leave it untouched, exactly as the daemon's own preamble does.
      ...(typeof input.prompt === "string" && manifestPrompt !== undefined
        ? { prompt: manifestPrompt }
        : {}),
      ...(mergedSystemPrompt !== undefined ? { appendSystemPrompt: mergedSystemPrompt } : {}),
      // Manifest-native adapters (caps.agentManifestOption) project an
      // `options` map pointing the adapter at the AGENT.md path instead of
      // instructions — forwarded exactly as `app_run` does.
      ...(input.options === undefined && d.options !== undefined ? { options: d.options } : {}),
      ...(input.skills === undefined && d.skills !== undefined ? { skills: d.skills } : {}),
      ...(input.allowTools === undefined && d.tools !== undefined ? { allowTools: d.tools } : {}),
      ...(input.importToolFilters === undefined && d.importToolFilters !== undefined
        ? { importToolFilters: d.importToolFilters }
        : {}),
      // The manifest's AGENT-level clerk hook (`metadata.hooks.clerk`),
      // unless the caller stated one explicitly - the explicit
      // `agent_start.hooks.clerk` option wins.
      ...(input.hooks === undefined && d.hooks !== undefined ? { hooks: d.hooks } : {}),
    }
    if (d.warnings.length > 0) spawnWarnings.push(...d.warnings)
    if (callerAgentDelegates?.kind === "unresolved") {
      spawnWarnings.push(
        `agent_start: manifest delegates_to entry ${callerAgentDelegates.entry} cannot be resolved to an agent identity yet (only agent ids and role names are); the delegation gate treats this agent as declaring no delegatesTo.`,
      )
    }
  } else if (input.carriedAgentIdentity) {
    // The identity a prior session's spawn froze, NOT a re-read of its
    // AGENT.md (AIP-46 "No self-widening"). Recorded and staged exactly like
    // a resolved manifest so the gateway sees it while the driver starts.
    const carried = input.carriedAgentIdentity
    callerAgentId = carried.meta.agentId
    callerAgentManifestPath = carried.meta.agentManifestPath
    callerAgentRoleHash = carried.meta.agentRoleHash
    callerAgentToolsHash = carried.meta.agentToolsHash
    if (carried.exposedToolOptIn) callerExposedToolOptIn = [...carried.exposedToolOptIn]
    if (carried.toolDenyGrants) callerToolDenyGrants = [...carried.toolDenyGrants]
  }
  // The AGENT level of the clerk hook, resolved once and recorded on the
  // descriptor (`clerkHook`) - the daemon's clerk-turn-end controller
  // resolves it against the workspace and daemon levels per session.
  const clerkHook = parseAgentClerkHook({ hooks: input.hooks })
  if (input.sandbox === undefined && !appBoundary) {
    const mode = resolveWorktreeIsolation
      ? await resolveWorktreeIsolation()
      : await loadWorktreeIsolation()
    // Impure signal for the implicit nested-in-place case only: is the
    // inherited cwd a SHARED, DIRTY tree the child would edit in place (dirty
    // AND not a daemon-provisioned worktree)? Computed here — never inside the
    // pure decision — and only when it can matter (a nested spawn that made no
    // explicit `worktree` request), so a root spawn or an explicit request
    // pays no git-status cost and the decision matrix stays pure/testable.
    const sharedDirtyCwd =
      childDepth > 0 && normalizeWorktreeField(input.worktree) === undefined
        ? await isSharedDirtyCwd(cwd)
        : false
    // Primary-checkout guard signal: only worth a git call when the guard
    // could apply (on-request, no explicit request, no acknowledgement).
    const sharedCheckout =
      mode === "on-request" && !input.allowSharedCwd && normalizeWorktreeField(input.worktree) === undefined
        ? resolveSharedCheckoutPolicy
          ? await resolveSharedCheckoutPolicy()
          : await loadSharedCheckoutPolicy()
        : "allow"
    const primaryCheckout = sharedCheckout !== "allow" ? await isPrimaryCheckout(cwd) : false
    const decision = decideWorktreeIsolation({
      mode,
      field: input.worktree,
      depth: childDepth,
      sharedDirtyCwd,
      primaryCheckout,
      sharedCheckout,
      ...(input.allowSharedCwd ? { allowSharedCwd: true } : {}),
    })
    const worktreePolicyCheck: SpawnAdmissionCheck =
      decision.action === "reject"
        ? { stage: "worktree-policy", reject: { message: decision.message } }
        : { stage: "worktree-policy" }
    const worktreeAdmission = evaluateSpawnAdmission(worktreePolicyCheck)
    notifySpawnAdmission(worktreePolicyCheck, worktreeAdmission)
    if (worktreeAdmission.decision.outcome === "deny") {
      return { ok: false, code: "worktree_disabled", message: worktreeAdmission.decision.message }
    }
    if (spawnAdmissionOutcome(worktreeAdmission) !== "allow") {
      throw new Error("unreachable spawn admission outcome")
    }
    if (decision.action === "spawn-in-place" && decision.warn) {
      spawnWarnings.push(decision.warn)
      console.warn(`[agent_start] ${decision.warn}`)
    }
    if (decision.action === "provision") {
      // Deterministic base-repo guard (the incident this exists to prevent):
      // a worktree spawn with NEITHER an explicit `cwd` NOR an explicit
      // `workspaceSlug` has no caller-declared repo to cut from — `cwd`
      // above only got filled in by falling through to the daemon's
      // active-workspace fallback, which can silently be some unrelated
      // repo (a stale/wrong `workspaces.json` entry, or whatever the
      // operator last `workspace use`'d). Provisioning a worktree — a
      // side-effecting `git worktree add` plus a new branch — off that
      // guess is exactly the failure mode observed in production: a
      // worktree spawn with no cwd/workspaceSlug cut a worktree + branch on
      // an unrelated client repo because it happened to be the active
      // workspace at that moment. Fail fast instead of guessing; a plain
      // (non-worktree) spawn is untouched by this and keeps using the
      // active-workspace fallback exactly as before.
      if (!explicitCwd && !explicitWorkspaceSlug) {
        return {
          ok: false,
          code: "worktree_requires_explicit_repo",
          message:
            "agent_start: `worktree` isolation was requested but neither `cwd` nor " +
            "`workspaceSlug` was passed — refusing to guess the base repo from the " +
            "daemon's active workspace. Pass `cwd` (an explicit path inside the repo " +
            "to worktree from) or `workspaceSlug` (a slug from `agentproto workspace " +
            "list`) to `agent_start`.",
        }
      }
      if (!provisionWorktree) {
        return {
          ok: false,
          code: "worktree_provisioner_not_enabled",
          message:
            "agent_start: `worktree` isolation is required (by request or the " +
            `"${mode}" policy) but this daemon has no worktree provisioner wired ` +
            "(createGateway needs `provisionWorktree`, injected by the CLI over " +
            "@agentproto/worktree).",
        }
      }
      worktreeRequest = decision.request
      // WP-H: default a provisioning spawn to ASYNC — see
      // `WorktreeRequest.async`'s doc for the full incident/reasoning — unless
      // the caller pinned `async` explicitly (either value always wins) or
      // this spawn also carries `wait`, which needs a first turn to block on
      // and so falls back to the synchronous path by default rather than
      // conflicting (`worktree_async_wait_conflict` still fires if the caller
      // asks for BOTH `wait` and an explicit `async: true`, unchanged below).
      if (worktreeRequest.async === undefined) {
        worktreeRequest = { ...worktreeRequest, async: !input.wait }
      }
      worktreeAutoProvisioned = decision.implicit
    }
  }
  // `worktree.async` returns before the tree — and therefore the driver
  // session — exists, so there is no first-turn output for `wait` to block
  // on and return. The two are a contradiction, not a priority order; fail
  // loud here (no side effects yet) rather than silently picking one.
  if (worktreeRequest?.async && input.wait) {
    return {
      ok: false,
      code: "worktree_async_wait_conflict",
      message:
        "agent_start: `worktree.async` and `wait` cannot be combined — async " +
        "provisioning returns before the worktree (and the driver session in " +
        "it) exists, so there is no first-turn output for `wait` to block on. " +
        "Drop `wait` and poll the session's `status` instead, or drop " +
        "`worktree.async` to provision synchronously.",
    }
  }
  // ── Model-slug advisory (opaque late failure → early "did you mean") ──────
  // The money-safety guard below (`checkModelWalletEligibility`) DELIBERATELY
  // passes a slug unknown to the local catalog (`serviceableModelRoutes` empty
  // ⇒ a mismatch can't be proven, so it never rejects): a genuinely-new model,
  // and an adapter like hermes whose `model` option is free-form OpenRouter/
  // OpenAI ids, must still spawn. The cost of that latitude is a TYPO'd slug —
  // `deepseek-chat` for `deepseek/deepseek-chat`, `moonshot/kimi-k2` for
  // `moonshotai/kimi-k2`, `glm-5.2` for `z-ai/glm-5.2` — sailing through and
  // 404'ing opaquely deep inside the provider call, with nothing at the spawn
  // boundary to point at it. When the caller named an EXPLICIT `model` the
  // catalog doesn't know BUT a known id shares its bare product (the wrong- or
  // missing-vendor/route-prefix signal), surface a non-fatal "did you mean" so
  // the breadcrumb lands in the spawn response (`warnings`) + the log instead
  // of only in an upstream stack trace. Advisory, NEVER a reject — a
  // suggestion-less unknown slug (a real new model) still spawns silently, in
  // step with the guard's own never-reject-an-unknown-model rule. Skipped for a
  // sandbox spawn (the box's own daemon validates its model) and for the
  // adapter's own default (always a catalogued id).
  if (
    input.sandbox === undefined &&
    input.model !== undefined &&
    serviceableModelRoutes(input.model).length === 0
  ) {
    const suggestions = suggestModelSlugs(input.model)
    if (suggestions.length > 0) {
      const warn =
        `agent_start: model "${input.model}" is not in the local model catalog, but ` +
        `${suggestions.length > 1 ? "these known ids share" : `"${suggestions[0]}" shares`} its ` +
        `name — did you mean ${suggestions.map(s => `"${s}"`).join(", ")}? Spawning anyway ` +
        `(the adapter/provider validates the slug upstream); if this is a typo it will fail ` +
        `opaquely there, so re-spawn with the fully-qualified id above.`
      spawnWarnings.push(warn)
      console.warn(`[agent_start] ${warn}`)
    }
  }
  // Config-level defaults (WP: session-skills-defaults) — auto-apply
  // `defaults.skills` / `defaults.options` (global + per-adapter) unless
  // the caller's explicit `agent_start` fields already say otherwise.
  // Pure merge in `resolveSpawnDefaults`; adapter-shape folding (e.g.
  // hermes' comma-joined `options.skills`) in `normalizeSkillsOption`,
  // using the manifest's own declared option type via `resolved`.
  // Loaded here (before the role/orchestrator decisions below) because
  // both `defaultRoleDepthCutoff` and `skills`/`options` come from the
  // same block.
  const configDefaults = loadDefaultsConfig
    ? await loadDefaultsConfig()
    : (await loadConfig()).defaults
  // Capability bundles (PLAN D phase 1) — resolved right alongside
  // `configDefaults` since both come from the same config load; EXPANSION
  // (turning `bundleIds` into `mcpServers` entries, below) needs
  // `~/.agentproto/bundles.json` + the imported-MCP set, so it happens later,
  // once `mintedSessionId` exists.
  const resolvedBundleDefaults = resolveBundleDefaults(
    configDefaults,
    input.adapter,
    { bundles: input.bundles, daemonMount: input.daemonMount },
  )
  // AIP-66 §4: a managed cloud agent has no MCP surface (the vendor owns the
  // harness). Explicit `bundles`/`daemonMount` were already refused by name
  // above; what reaches here is a config default, which is skipped silently.
  const bundleIds = cloudResolved ? [] : resolvedBundleDefaults.bundleIds
  const explicitDaemonMount = cloudResolved ? false : resolvedBundleDefaults.daemonMount
  const bundleSkillsUnion = new Set<string>()
  // Spawn-time role (see role.ts). Resolved BEFORE the orchestrator/
  // hermes-default mcpServers decisions below so `toolPolicy.delegation`
  // can gate both — the hard tool gate this whole primitive exists for.
  let role
  try {
    role = resolveRole(
      input.role,
      childDepth,
      configDefaults?.defaultRoleDepthCutoff,
      roleRegistry,
      undefined,
      configDefaults?.spawn?.defaultAgent,
    )
  } catch (err) {
    return {
      ok: false,
      code: "invalid_role",
      message: `agent_start: ${err instanceof Error ? err.message : String(err)}`,
    }
  }
  if (input.role === undefined) {
    // Same boundary `resolveRole` uses to pick root/nested: `depth < cutoff`,
    // not `depth === 0`. A configured cutoff > 1 binds `defaultAgent.root` at
    // depths 1..cutoff-1, so the warning must follow it or it names the side
    // that was never consulted.
    const cutoff = configDefaults?.defaultRoleDepthCutoff ?? DEFAULT_ROLE_DEPTH_CUTOFF
    const side = childDepth < cutoff ? "root" : "nested"
    for (const name of unknownDefaultAgents(
      configDefaults?.spawn?.defaultAgent,
      roleRegistry,
      side,
    )) {
      spawnWarnings.push(
        `agent_start: defaults.spawn.defaultAgent names "${name}", which is not a known agent or role; the built-in default applies.`,
      )
    }
  }
  // AIP-46 spawn proof gate, counters always on, before every other gate
  // (identity precedes authorisation). A `callerScope` is proven by its own
  // token; an unscoped caller is proven only when the request carried a
  // session token minted for the session it names. `defaults.identity.
  // requireProof` is opt-in and defaults empty; when it lists `session:spawn`
  // a `claimed` caller is refused `identity_unverified` and a credential
  // naming another session `identity_mismatch`. Enforcement is skipped while
  // `defaults.identity.sessionTokens` is `off`: no token is minted, so nobody
  // could ever be proven (rule 8), and the reading counts as ignored.
  const proofCallerId = spawnGateCallerId(callerScope, input)
  const proofCallerDescriptor =
    proofCallerId !== undefined ? registry.get(proofCallerId) : undefined
  const proofVerdict = decideSpawnProof({
    callerSessionId: proofCallerId,
    callerKnown: proofCallerDescriptor !== undefined,
    callerExternal: proofCallerDescriptor?.kind === "external",
    scoped: callerScope !== undefined,
    credentialSessionId: callerCredentialSessionId,
  })
  const proofClaimClass =
    proofVerdict === "claimed" && proofCallerId !== undefined
      ? claimClassOf(proofCallerId, proofCallerDescriptor)
      : undefined
  const proofListed = (configDefaults?.identity?.requireProof ?? []).includes("session:spawn")
  const proofTokensOn = sessionTokenModeOf(configDefaults) !== "off"
  const refuseClaimed = proofListed && proofTokensOn && proofVerdict === "claimed"
  const refuseMismatch = proofListed && proofTokensOn && proofVerdict === "mismatch"
  recordSpawnProof(proofVerdict, {
    listed: proofListed,
    refused: refuseClaimed || refuseMismatch,
    ...(proofClaimClass !== undefined ? { claimClass: proofClaimClass } : {}),
    surface: callerScope ? "scoped" : "mcp",
    ...(proofCallerId !== undefined ? { callerId: proofCallerId } : {}),
    tokensOn: proofTokensOn,
  })
  if (refuseClaimed) {
    const reason =
      proofClaimClass === "undelivered"
        ? `this session's adapter or placement could not be given a session token, so it cannot spawn while "session:spawn" is listed (AIP-46 rule 8).`
        : `the request omitted the session token it was given; present it on this request.`
    return {
      ok: false,
      code: "identity_unverified",
      message:
        `agent_start: the caller session did not present its session token on this request, so it ` +
        `cannot spawn while "session:spawn" requires proof: ${reason}`,
      details: {
        gate: "proof",
        action: "session:spawn",
        claimClass: proofClaimClass,
      },
    }
  }
  if (refuseMismatch) {
    return {
      ok: false,
      code: "identity_mismatch",
      message:
        `agent_start: the session token on this request was minted for a different session than the ` +
        `caller it names, so it cannot spawn while "session:spawn" requires proof.`,
      details: {
        gate: "proof",
        action: "session:spawn",
      },
    }
  }
  // AIP-46 delegation gate, observe first. On every nested spawn (scoped
  // or unscoped), compare the child's bound agent against the CALLING
  // session's agent `delegatesTo`. `observe` (the default) only counts and
  // warns, changing no decision; `enforce` refuses a child the caller does
  // not declare, before the lattice below. `off` skips the work entirely.
  const delegationGateMode = configDefaults?.spawn?.delegationGate ?? DEFAULT_DELEGATION_GATE_MODE
  let delegationVerdict: DelegationVerdict | undefined
  if (delegationGateMode !== "off") {
    const gateCallerId = spawnGateCallerId(callerScope, input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerMeta = callerDescriptor?.meta
    const callerAgent =
      (typeof callerMeta?.agentSlug === "string" ? callerMeta.agentSlug : undefined) ??
      callerScope?.role ??
      (typeof callerMeta?.role === "string" ? callerMeta.role : undefined)
    // A manifest-bound caller's list was frozen at ITS spawn; read that,
    // never the manifest file (a session that rewrote its own AGENT.md must
    // not widen its own grant). Every other caller keeps the role path.
    let callerDelegatesTo: readonly string[] | undefined
    if (typeof callerMeta?.agentDelegatesTo === "string" && callerMeta.agentDelegatesTo !== "") {
      callerDelegatesTo = callerMeta.agentDelegatesTo.split(",")
    } else if (callerAgent !== undefined) {
      try {
        callerDelegatesTo = resolveRole(
          callerAgent,
          callerScope?.depth ?? 0,
          configDefaults?.defaultRoleDepthCutoff,
          roleRegistry,
          undefined,
          configDefaults?.spawn?.defaultAgent,
        ).delegatesTo
      } catch {
        // A manifest agent id is not a built-in or pack role: when its spawn
        // recorded no manifest delegates_to, it declares nothing the gate can
        // evaluate, so the legacy rule applies.
        callerDelegatesTo = undefined
      }
    }
    const childAgent = callerAgentId ?? role.name
    delegationVerdict = decideDelegation({
      callerSessionId: gateCallerId,
      callerAgent,
      callerDelegatesTo,
      childAgent,
    })
    recordDelegation(delegationVerdict, {
      mode: delegationGateMode,
      ...(callerAgent !== undefined ? { callerAgent } : {}),
      childAgent,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (delegationGateMode === "enforce" && delegationVerdict === "would_deny") {
      const list = callerDelegatesTo ?? []
      return {
        ok: false,
        code: "delegation_denied",
        message:
          `agent_start: agent "${callerAgent}" does not declare "${childAgent}" in delegatesTo ` +
          `(allowed: ${list.length > 0 ? list.join(", ") : "(none)"}).`,
        details: {
          gate: "agent",
          callerAgent,
          childAgent,
          delegatesTo: [...list],
          legacyCode: "role_spawn_denied",
        },
      }
    }
  }
  // AIP-46 auth-profile gate, observe first. A nested spawn may name an
  // auth profile only when it is in the CALLING session's set: its own
  // recorded `accessProfile.profileRef` plus `defaults.spawn.sharedProfiles`.
  // Only the profiles the REQUEST names are evaluated (captured before preset
  // expansion above); a profile from a preset, manifest or config layer is
  // operator or author configuration, not a request. Spawns with no trusted
  // caller (continue-fresh, restart, migrate, cron, retries, a root spawn)
  // are `no_caller` and never gated: the host's own auth authorises them.
  const profileGateMode = configDefaults?.spawn?.profileGate ?? DEFAULT_PROFILE_GATE_MODE
  let profileVerdict: ProfileVerdict | undefined
  if (profileGateMode !== "off") {
    const gateCallerId = spawnGateCallerId(callerScope, input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerKnown = callerDescriptor !== undefined
    // An external identifier is a label, evaluated as anonymous (AIP-46 rule
    // 7): the operator's own Claude Desktop or CLI session registers as one.
    const callerExternal = callerDescriptor?.kind === "external"
    const callerProfiles = callerProfileSet({
      caller: callerDescriptor,
      shared: configDefaults?.spawn?.sharedProfiles ?? [],
    })
    const requestedProfiles: string[] = []
    for (const ref of [
      requestedAccess?.profileRef,
      ...(requestedAccess?.profileRefs ?? []),
      // Delegating a profile to a box supervisor hands out the right to bill
      // it, so it is held to the same "own or shared" rule as naming it.
      ...(requestedAccess?.delegateProfileRefs ?? []),
    ]) {
      if (ref !== undefined && ref !== "" && !requestedProfiles.includes(ref)) {
        requestedProfiles.push(ref)
      }
    }
    const decision = decideProfileUse({
      callerSessionId: gateCallerId,
      callerKnown,
      callerExternal,
      requested: requestedProfiles,
      callerProfiles,
    })
    profileVerdict = decision.verdict
    let denied = decision.denied
    if ((profileVerdict === "allowed" || profileVerdict === "would_deny") && callerDescriptor) {
      // decide() answers "may this principal use this profile" for each ref;
      // the gate derives its verdict from those answers so introspection and
      // enforcement cannot drift.
      const principal = { kind: "session" as const, session: callerDescriptor }
      denied = requestedProfiles.filter(
        ref =>
          !decidePermission(
            principal,
            "auth.profile.use",
            { kind: "profile", ref },
            { profiles: { callerAllowed: callerProfiles } },
          ).allow,
      )
      profileVerdict = denied.length > 0 ? "would_deny" : "allowed"
    }
    recordProfileUse(profileVerdict, {
      mode: profileGateMode,
      callerProfiles,
      denied,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (profileGateMode === "enforce" && profileVerdict === "would_deny") {
      return {
        ok: false,
        code: "auth_profile_denied",
        message:
          `agent_start: the caller may not name auth profile${denied.length > 1 ? "s" : ""} ` +
          `${denied.map(ref => `"${ref}"`).join(", ")}; a session may pass on only its own profile ` +
          `and the configured shared ones. Add a profile to defaults.spawn.sharedProfiles to allow it.`,
        details: {
          gate: "profile",
          denied: [...denied],
          callerProfiles: [...callerProfiles],
        },
      }
    }
  }
  // Command-allowlist gate for stdio MCP mounts, observe first. A stdio
  // mount is an arbitrary command the agent CLI launches, so a session may
  // mount only a command the workspace allowlist admits (the SAME evaluator
  // `command_execute` uses). Only the mounts the REQUEST names are
  // evaluated, captured before any preset/AGENT.md/bundle layer and before
  // the daemon injects its own mounts. A spawn with no trusted caller, an
  // external or unknown caller, and a sandboxed spawn are counted, never
  // gated.
  const stdioMountGateMode =
    configDefaults?.spawn?.stdioMountGate ?? DEFAULT_STDIO_MOUNT_GATE_MODE
  let stdioMountVerdict: StdioMountVerdict | undefined
  if (stdioMountGateMode !== "off") {
    const requestedMounts = stdioMountRequests(requestedMcpServers)
    const gateCallerId = spawnGateCallerId(callerScope, input)
    const callerDescriptor = gateCallerId !== undefined ? registry.get(gateCallerId) : undefined
    const callerKnown = callerDescriptor !== undefined
    const callerExternal = callerDescriptor?.kind === "external"
    const sandboxed = input.sandbox !== undefined
    // The allowlist is read per spawn, only when the decision could reach
    // the allowlist at all: a known, internal, non-sandboxed caller that
    // named at least one stdio mount.
    const couldReachAllowlist =
      gateCallerId !== undefined &&
      callerKnown &&
      !callerExternal &&
      !sandboxed &&
      requestedMounts.length > 0
    const allowlist: readonly AllowlistEntry[] = couldReachAllowlist
      ? deps.loadCommandAllowlist
        ? await deps.loadCommandAllowlist()
        : []
      : []
    const decision = decideStdioMount({
      callerSessionId: gateCallerId,
      callerKnown,
      callerExternal,
      sandboxed,
      requested: requestedMounts,
      allowlist,
    })
    stdioMountVerdict = decision.verdict
    let denied = decision.denied
    if (
      (stdioMountVerdict === "allowed" || stdioMountVerdict === "would_deny") &&
      callerDescriptor
    ) {
      // decide() answers "may this session mount this command" for each
      // request; the gate derives its verdict from those answers so
      // introspection and enforcement cannot drift.
      const principal = { kind: "session" as const, session: callerDescriptor }
      denied = requestedMounts.filter(
        request =>
          !decidePermission(
            principal,
            "mcp.mount.stdio",
            { kind: "command", command: request.command, args: request.args },
            { mounts: { allowlist } },
          ).allow,
      )
      stdioMountVerdict = denied.length > 0 ? "would_deny" : "allowed"
    }
    recordStdioMount(stdioMountVerdict, {
      mode: stdioMountGateMode,
      denied,
      surface: callerScope ? "scoped" : "mcp",
    })
    if (stdioMountGateMode === "enforce" && stdioMountVerdict === "would_deny") {
      const mounts = denied.map(request => `"${request.name}" (${request.command})`).join(", ")
      return {
        ok: false,
        code: "stdio_mount_denied",
        message:
          `agent_start: a session may not mount stdio MCP server${denied.length > 1 ? "s" : ""} ` +
          `whose command is outside the command allowlist: ${mounts}. Add the command ` +
          `(with an argv prefix where possible) to .agentproto/allowed-commands.json to allow it.`,
        details: {
          gate: "mount",
          denied: denied.map(request => ({ name: request.name, command: request.command })),
        },
      }
    }
  }
  // Privilege-lattice spawn gate: when this spawn arrives through the
  // scoped orchestrator sub-gateway, `callerScope` carries the resolved
  // role of the SPAWNING session (see `OrchestratorScope.role`). Reject
  // BEFORE any tool injection when the caller may not spawn this role —
  // the second line of defense (after `toolPolicy.delegation`) for a
  // custom role that keeps delegation but must not spawn UP. A root
  // spawn (no callerScope) has no parent to gate against, same as the
  // existing depth/quota checks above. With the delegation gate in
  // `enforce`, an `allowed` verdict skips only the open-mode LEVEL
  // comparison: `canSpawn`'s hard parts still apply, so `delegatesTo`
  // cannot widen a parent's own closed `spawnableRoles` allowlist or
  // revive a parent whose `toolPolicy.delegation` is `"deny"`. The two
  // authorities intersect; `undeclared`, `unbound` and `no_caller` use the
  // full lattice unchanged.
  const delegationAllowed = delegationGateMode === "enforce" && delegationVerdict === "allowed"
  if (callerScope) {
    let parentRole: RoleProfile
    try {
      parentRole = resolveRole(
        callerScope.role,
        callerScope.depth,
        configDefaults?.defaultRoleDepthCutoff,
        roleRegistry,
        undefined,
        configDefaults?.spawn?.defaultAgent,
      )
    } catch (err) {
      return {
        ok: false,
        code: "invalid_role",
        message: `agent_start: caller role — ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    const latticeOk = canSpawn(parentRole, role, { ignoreLevel: delegationAllowed })
    if (!latticeOk) {
      return {
        ok: false,
        code: "role_spawn_denied",
        message:
          `agent_start: role "${parentRole.name}" (level ${parentRole.level}) may not spawn ` +
          `role "${role.name}" (level ${role.level}). ` +
          (parentRole.spawnableRoles
            ? `Allowed: ${parentRole.spawnableRoles.join(", ") || "(none)"}.`
            : `Open mode requires a level at or below ${parentRole.level} — spawning something more privileged than yourself is never allowed.`),
        details: {
          parentRole: parentRole.name,
          parentLevel: parentRole.level,
          childRole: role.name,
          childLevel: role.level,
        },
      }
    }
  }
  const delegationDenied = role.toolPolicy.delegation === "deny"
  // Graceful retry BY DEFAULT for executor / sandbox spawns: a spawn that
  // gave no `turnRetry` (explicit, or from a preset; both are already
  // folded into `input.turnRetry` above) gets the default policy (rate
  // limit, upstream 5xx, no-output stall; 6 retries; default backoff) so a
  // transient provider failure re-prompts instead of just stopping the turn.
  // Interactive supervisor sessions keep the old opt-in behaviour. An
  // explicit opt-out (`turnRetry: null`, or an empty `on`) is honoured: any
  // explicit input wins over the default. A current model in the
  // `default-rotation` list also rotates on 5xx by default
  // (`defaultTurnRetryForSpawn`, filtered by the session model policy).
  const explicitTurnRetry = input.turnRetry
  // `turnRetry: null` is an EXPLICIT opt-out, not an omission: land it on an
  // empty `on` so the resolved policy matches nothing (and no default applies).
  const turnRetryInput: TurnRetryPolicyInput | undefined =
    explicitTurnRetry === null
      ? { on: [] }
      : explicitTurnRetry !== undefined
        ? explicitTurnRetry
        : role.name === "executor" || input.sandbox !== undefined
          ? defaultTurnRetryForSpawn(input.model, input.modelPolicy)
          : undefined
  // Deferred/lazy tool loading override for the self-mount (harness-parity
  // item 3): per-spawn `input.deferredTools` > harness with native MCP tool
  // search (manifest `capabilities.nativeToolSearch` ⇒ eager, so the daemon
  // doesn't stack a second deferral layer) > harness that cannot call a tool
  // omitted from `tools/list` (manifest `capabilities.deferredToolDiscovery`
  // absent/false ⇒ eager, so a hidden-but-allowed tool stays reachable) >
  // the resolved role's default (`RoleProfile.deferredTools`, on for
  // `executor`). `undefined` means only a discovery-capable harness had no
  // opinion: the self-mount ref carries no `?deferred=` and the gateway's
  // boot-time `defaults.mcp.deferredTools` applies. The adapter lookup also
  // supplies the manifest `deprecated` notice, so it runs for every local
  // spawn; only a remote box skips it.
  const adapterCaps =
    input.sandbox === undefined ? await resolveAgentAdapter(input.adapter) : undefined
  if (adapterCaps?.deprecated) {
    const { replacedBy, message } = adapterCaps.deprecated
    spawnWarnings.push(
      harnessDeprecationPrefix(input.adapter) + `use "${replacedBy}" instead.` +
        (message ? ` ${message}` : ""),
    )
  }
  const deferredToolsOverride = resolveSpawnDeferredTools({
    spawnOverride: input.deferredTools,
    nativeToolSearch: input.deferredTools === undefined && adapterCaps?.nativeToolSearch === true,
    deferredToolDiscovery: input.deferredTools === undefined && adapterCaps?.deferredToolDiscovery === true,
    roleDefault: role.deferredTools,
  })
  // Antigravity's `agy` applies a per-session budget on MCP tool declarations
  // and, over it, keeps the smallest serialized tools — evicting exactly the
  // control-plane tools (agent_start, session_*, message_*, policy_*, task_*)
  // whose schemas are the biggest. Keep its self-mount on the curated
  // `antigravity` surface and EAGER (unless the caller explicitly opted into
  // deferred loading) so the essentials are always declared and reachable.
  const toolProfile =
    input.allowTools && input.allowTools.length > 0
      ? undefined
      : antigravitySurfaceProfile(input.adapter, input.sandbox)
  const effectiveDeferredToolsOverride =
    toolProfile !== undefined && input.deferredTools === undefined ? false : deferredToolsOverride
  // Orchestrator role (WP3): when requested, mint a scoped
  // sub-gateway token and MERGE its `mcpServers` entry with any
  // caller-provided ones (WP1) — both coexist on the child's
  // session. The child thus receives the curated orchestration
  // toolset and can spawn + supervise its own sub-agents. The
  // token is revoked when the session exits (bindLifecycle below).
  // When the spawn is itself recursive (callerScope present), the
  // child's token inherits depth+1 and is bounded by the caller's
  // tools (non-re-grant — a child can't widen past its parent).
  //
  // HARD GATE: a role that denies delegation drops `orchestrator`
  // outright, regardless of what the caller requested — this is the
  // capability gate applied from outside; `promptAppend` cannot
  // reopen it (it's never consulted here at all).
  let mcpServers = input.mcpServers
  // Minted here (not left to `registry.spawnAgent`'s own default) so it can
  // be baked into the daemon-self-ref URL below BEFORE the child's static
  // MCP config is written — `spawnAgent` doesn't return an id until AFTER
  // the child has already started (see its call below), which is too late
  // for anything embedded in the child's own callback URL. Handed to
  // `spawnAgent` via `SpawnAgentInput.id` so the descriptor ends up with
  // this exact id rather than a second, different one (PR 7 / Gap 7).
  const mintedSessionId = input.reservedSessionId ?? mintSessionId()
  // A direct spawn that reattaches an adapter-native conversation
  // (`agent_start`/`POST /sessions { resumeSessionId }`) is a revival of
  // that conversation — record the lineage rather than forking silently.
  //
  // The id may name a ROW ON THIS DAEMON (the box re-attach path passes the
  // prior in-box session id): resume that row's adapter conversation and
  // reuse its isolated-config dir (the provider's conversation store lives
  // inside it — a fresh dir is exactly what silently degrades a resume to a
  // blank spawn). A raw adapter conversation id keeps today's semantics,
  // picking up the owning row's config dir when one is on file. A row id
  // with no adapter conversation recorded (or a different adapter) drops
  // the resume entirely rather than passing a daemon id to the adapter.
  //
  // The id may ALSO name a RESTORED STORE and nothing else (a fresh box
  // after `spawnOnFreshBox` extracted `adapter-store.tar.gz` at the dead
  // box's `~/.agentproto/adapter-config/<id>`): this daemon has no such
  // row, but the dir on disk does — resolve the conversation id the store
  // holds with the same discovery a local fs-resume uses, and resume from
  // that dir.
  const resolveResumeTarget = async (
    id: string | undefined,
  ): Promise<
    { adapterSessionId: string; configDir?: string; sourceSessionId?: string }
    | undefined
  > => {
    if (!id) return undefined
    const row = registry.get(id)
    if (row) {
      if (!row.adapterSessionId || row.adapterSlug !== input.adapter) return undefined
      // AIP-66 cloud re-attach: the cloud adapter resumes the VENDOR's own
      // session id (`session/load` adopts it), which the runtime persisted
      // onto `meta.cloud.sessionId` once learned. Prefer it over the ACP uuid
      // (which is NOT the vendor id). resolveCloudResumeId also falls back to
      // the relay's meta file inside this row's own config dir when the
      // descriptor never learned the id (the spawn-time watch died with a
      // daemon restart before it was stamped) — stamping it back through
      // mergeMeta so later resumes take the learned path. A cloud session
      // with neither source falls back to the ordinary adapterSessionId and
      // fails closed at the vendor if that isn't resolvable there.
      const cloudId = await resolveCloudResumeId(row, cloud =>
        registry.mergeMeta(row.id, { cloud: encodeCloudSessionMeta(cloud) }),
      )
      return {
        adapterSessionId: cloudId ?? row.adapterSessionId,
        ...(row.adapterConfigDir ? { configDir: row.adapterConfigDir } : {}),
        sourceSessionId: row.id,
      }
    }
    // `id` is caller-controlled (`agent_start.resumeSessionId`): only treat
    // it as a restored-store key when it is a plain session-id token, so a
    // value like `../../.claude` can never point the existence probe,
    // discovery, or the adapter's `configDir` at an arbitrary directory.
    const restoredDir = /^[A-Za-z0-9][\w.-]*$/.test(id) && !id.includes("..")
      ? adapterConfigDirFor(id)
      : undefined
    if (restoredDir && existsSync(restoredDir)) {
      const conversationId = await discoverRestoredAdapterConversation({
        adapter: input.adapter,
        configDir: restoredDir,
        ...(cwd ? { cwd } : {}),
      })
      if (conversationId) return { adapterSessionId: conversationId, configDir: restoredDir }
    }
    const owner = registry
      .list()
      .filter(d => d.adapterSessionId === id && d.adapterSlug === input.adapter)
      .sort((x, y) => (x.startedAt ?? "").localeCompare(y.startedAt ?? ""))
      .at(-1)
    return {
      adapterSessionId: id,
      ...(owner?.adapterConfigDir ? { configDir: owner.adapterConfigDir } : {}),
      ...(owner ? { sourceSessionId: owner.id } : {}),
    }
  }
  const resumeTarget = await resolveResumeTarget(input.resumeSessionId)
  const resumeSource = resumeTarget?.sourceSessionId
    ? registry.get(resumeTarget.sourceSessionId)
    : undefined
  // AIP-66 cloud on a declared workspace remote: url/branch/checkout dir (+
  // the keychain-resolved git token) for the relay's own clone. The checkout
  // lives in the same isolated config dir a resume re-uses.
  let cloudRepoEnv: Record<string, string> = {}
  if (cloudResolved && cloudWorkspaceRemote) {
    try {
      cloudRepoEnv = await cloudRepoSpawnEnv(
        cloudWorkspaceRemote,
        resumeTarget?.configDir ?? adapterConfigDirFor(mintedSessionId),
        async ref => (await new KeychainStore().read({ path: ref }))?.value,
        workspaceRemotePort,
      )
    } catch (err) {
      if (err instanceof CloudSpawnError) {
        return {
          ok: false,
          code: "cloud_spawn_refused",
          message: `agent_start: ${err.message}`,
          ...(err.field ? { details: { field: err.field } } : {}),
        }
      }
      throw err
    }
  }
  // Recorded ONLY once a resume attempt actually succeeds (the local branch
  // below): a rejected id that fell back to a fresh spawn must never claim
  // continuity on the descriptor.
  let resumeLineageFields: { resumedFrom?: string; resumeVia?: string } | undefined
  // Default the daemon's own gateway onto spawns that supplied no
  // `mcpServers` (see `shouldInjectDaemonSelfMount` for the full rule):
  // on-host, EVERY adapter gets the mount -- it carries the per-session
  // `callerSessionId` that ambient MCP config cannot provide, and makes
  // `agent_start` visible to `delegationReachFor` so `resolveRole` does
  // not downgrade to executor at depth 0. Sandbox spawns are excluded
  // (the box cannot reach this daemon's loopback) except hermes (whose
  // box runs its own daemon). An explicit `[]` is a deliberate opt-out
  // and must be respected as such, so this only fires when the caller
  // passed no `mcpServers` at all.
  //
  // HARD GATE: when the resolved role denies delegation, the injected
  // gateway URL carries `denyTools=<DELEGATION_TOOL_NAMES>` so the
  // daemon's `/mcp` handler strips `agent_start`/`agent_prompt` from
  // what it registers for this one request — the child still gets the
  // rest of the daemon's tools (fs, command_execute, …) to do real work.
  //
  // It also carries `callerSessionId=<mintedSessionId>` so a
  // `command_execute` call this child makes back through that URL can be
  // attributed to it (PR 7 / Gap 7) — `handleMcp` (http-server.ts) reads
  // the query param and threads it into `registerCommandTools`.
  //
  // `allowTools` (an AIP-42 agent's declared tools) mounts the gateway for
  // ANY adapter, scoped to exactly that list — the declaration is the
  // capability ask, same as a workflow agent step (`agentStepMcpServers`).
  const allowTools = input.allowTools?.length ? input.allowTools : undefined
  if (allowTools && (mcpServers || cloudResolved || input.sandbox !== undefined || !daemonMcpUrl)) {
    spawnWarnings.push(
      `agent_start: tools allowlist (${allowTools.join(", ")}) not applied — ` +
        (cloudResolved
          ? "a managed cloud agent takes no MCP mounts (AIP-66 section 4)."
          : mcpServers
            ? "the caller supplied its own mcpServers."
            : input.sandbox !== undefined
              ? "a sandbox spawn cannot reach this daemon's loopback /mcp."
              : "the daemon has no /mcp URL configured."),
    )
  }
  if (
    !mcpServers &&
    !cloudResolved &&
    daemonMcpUrl &&
    (allowTools ? input.sandbox === undefined : shouldInjectDaemonSelfMount(input.adapter, input.sandbox))
  ) {
    mcpServers = [
      buildDaemonSelfMountEntry(daemonMcpUrl, {
        delegationDenied,
        deferredToolsOverride: effectiveDeferredToolsOverride,
        callerSessionId: mintedSessionId,
        ...(toolProfile ? { toolProfile } : {}),
        ...(allowTools ? { allowTools } : {}),
      }),
    ]
  }
  let bindOrchestratorLifecycle:
    | ((sessionId: string) => () => void)
    | undefined
  let orchestratorDelegates = false
// Sandbox spawn: the HOST daemon's loopback `/mcp/orchestrator` is
  // unreachable from inside the box — but a sandbox box runs its OWN full
  // agentproto daemon (`agentproto serve`, @agentproto/sandbox's session
  // host), whose loopback IS reachable by the adapter process. So instead
  // of mounting an unreachable host URL, the `orchestrator` request is
  // FORWARDED onto the box's own `agent_start` (`bootSandboxAgentSession`
  // → `host.start`): the BOX daemon mints the scope token and mounts
  //   `/mcp/orchestrator?scope=…` on ITS loopback, so the sandboxed
  //   supervisor can spawn children on the same box. Depth/quota/reaping
  //   are consequently box-local — the host tracks only the proxy session.
  //   The HOST `callerScope` DOES still narrow the request though: when the
  //   controller itself is a scoped orchestrator, the `tools` intersection
  //   and maxDepth/maxChildren min-clamp below mirror what
  //   `buildOrchestratorMcp({ caller })` mints on-host
  //   (`requested ∩ caller ceiling`) — the sandbox boundary never WIDENS
  //   delegated rights. (The token/identity narrowings the box mints itself
  //   are against the box's own parent attribution and can't be seeded
  //   across the boundary; a full merge of the two scope chains is a
  //   cross-daemon identity protocol, out of scope.)
  //   Version-skew note: an older box daemon whose `serve` predates the
  //   orchestrator sub-gateway answers `orchestrator_not_enabled` to the
  //   inner spawn, which surfaces as `sandbox_proxy_failed` — a fail-closed
  //   refusal, never a mis-mounted/unreachable URL. Boxes install
  //   `@agentproto/cli@<cliVersion pin>` (see sandbox-e2b's boot); keep that
  //   pin ≥ the controller runtime when orchestrating inside boxes.
  let sandboxOrchestratorForward: SandboxOrchestratorForward | undefined
  if (input.sandbox !== undefined) {
    if (input.orchestrator !== undefined && input.orchestrator !== false && !delegationDenied) {
      sandboxOrchestratorForward = narrowSandboxOrchestratorForward(
        typeof input.orchestrator === "object" ? input.orchestrator : true,
        callerScope,
      )
    }
  } else if (cloudResolved) {
    if (input.orchestrator !== undefined && input.orchestrator !== false && !delegationDenied) {
      spawnWarnings.push(
        "agent_start: `orchestrator` ignored for a managed cloud agent — it takes no MCP mounts (AIP-66 section 4).",
      )
    }
  } else if (input.orchestrator !== undefined && input.orchestrator !== false && !delegationDenied) {
    if (!buildOrchestratorMcp) {
      return {
        ok: false,
        code: "orchestrator_not_enabled",
        message:
          "agent_start: `orchestrator` is not enabled — the daemon " +
          "was started without the scoped orchestrator sub-gateway. Wire " +
          "`buildOrchestratorMcp` in createGateway (it needs the scope-token " +
          "registry + HTTP port + session-event bus).",
      }
    }
    const orchestratorOpts =
      typeof input.orchestrator === "object" ? input.orchestrator : undefined
    const requestedTools = orchestratorOpts?.tools
    const injection = buildOrchestratorMcp({
      ...(requestedTools ? { tools: requestedTools } : {}),
      ...(callerScope ? { caller: callerScope } : {}),
      ...(orchestratorOpts?.maxDepth !== undefined
        ? { maxDepth: orchestratorOpts.maxDepth }
        : {}),
      ...(orchestratorOpts?.maxChildren !== undefined
        ? { maxChildren: orchestratorOpts.maxChildren }
        : {}),
      // This session's OWN resolved role — becomes the "parent role" the
      // gate above checks a FUTURE spawn (made through this scope)
      // against, once this session itself calls `agent_start`.
      role: role.name,
    })
    mcpServers = [...(mcpServers ?? []), injection.entry]
    bindOrchestratorLifecycle = injection.bindLifecycle
    // Mirrors the mint's own narrowing (requested ∩ caller ceiling) when
    // the injector doesn't hand its scope back.
    orchestratorDelegates = injection.scope
      ? injection.scope.tools.has("agent_start")
      : (requestedTools ? requestedTools.includes("agent_start") : true) &&
        (callerScope ? callerScope.tools.has("agent_start") : true)
  }
  // ── Capability bundles (PLAN D phase 1) ──────────────────────────
  // Bundles are pure ADDITION — they run after the hermes/claude-code
  // self-mount default and the orchestrator injection above, appending to
  // whatever `mcpServers` already holds rather than replacing it. A sandbox
  // spawn can't reach this daemon's loopback `/mcp`, so bundle MCP entries
  // (imported-MCP mounts + `includeDaemon`) are skipped there with a warning
  // — the bundle's `skills` still apply (folded into `spawnDefaults` below).
  if (bundleIds.length > 0) {
    // MCP-mount expansion (imports + includeDaemon) needs BOTH a reachable
    // loopback (no sandbox) AND a configured daemon URL; skills union needs
    // neither, so it's collected unconditionally below — a sandbox spawn (or
    // a daemon with no `/mcp` URL) still gets a bundle's skills, only its MCP
    // entries are skipped.
    const mcpMountUrl = input.sandbox === undefined ? daemonMcpUrl : undefined
    if (input.sandbox !== undefined) {
      spawnWarnings.push(
        "agent_start: bundles' MCP mounts skipped for a sandbox spawn (the box " +
          "cannot reach this daemon's loopback /mcp) — their skills still apply.",
      )
    } else if (!mcpMountUrl) {
      spawnWarnings.push(
        "agent_start: bundles' MCP mounts skipped — daemon has no /mcp URL configured " +
          "— their skills still apply.",
      )
    }
    const bundlesFile = deps.loadBundlesConfig ? await deps.loadBundlesConfig() : await loadBundles()
    // The built-in `browser` bundle needs the live import set to resolve its
    // `mcpImports`, even when this spawn mounts nothing (sandbox / no /mcp).
    const importedConfig: ImportedMcpsConfig = deps.loadImportedMcpsConfig
      ? await deps.loadImportedMcpsConfig()
      : await loadImportedMcps()
    const resolvedBundles = effectiveBundles(
      bundlesFile.bundles,
      configDefaults?.browser?.proxyImport,
      importedConfig,
    )
    for (const bundleId of bundleIds) {
      const bundle = resolvedBundles.find(b => b.id === bundleId)
      if (!bundle) {
        spawnWarnings.push(`agent_start: bundle "${bundleId}" not found — skipped.`)
        continue
      }
      for (const skill of bundle.skills) bundleSkillsUnion.add(skill)
      if (!mcpMountUrl) continue
      const mounted = mountImports(bundle.mcpImports, {
        bundleId,
        mcpMountUrl,
        sessionId: mintedSessionId,
        imported: importedConfig,
        existing: mcpServers ?? [],
        ...(bundle.toolFilters ? { toolFilters: bundle.toolFilters } : {}),
      })
      spawnWarnings.push(...mounted.warnings)
      if (mounted.mounts.length > 0) mcpServers = [...(mcpServers ?? []), ...mounted.mounts]
      if (bundle.includeDaemon) {
        if ((mcpServers ?? []).some(e => e.name === "agentproto")) {
          spawnWarnings.push(
            `agent_start: bundle "${bundleId}"'s includeDaemon skipped — an "agentproto" ` +
              "mcpServers entry already exists.",
          )
        } else {
          mcpServers = [
            ...(mcpServers ?? []),
            buildDaemonSelfMountEntry(mcpMountUrl, {
              delegationDenied,
              deferredToolsOverride: effectiveDeferredToolsOverride,
              callerSessionId: mintedSessionId,
              ...(toolProfile ? { toolProfile } : {}),
            }),
          ]
        }
      }
    }
  }
  // The manifest's own filters on imported servers go AFTER the bundles, so an
  // import both mount is narrowed to what passes both filters.
  const importToolFilters = Object.entries(input.importToolFilters ?? {}).filter(([k]) => k !== "agentproto")
  if (importToolFilters.length > 0) {
    const skip = importFiltersSkipReason({ cloudResolved: Boolean(cloudResolved), sandbox: input.sandbox, daemonMcpUrl })
    if (skip !== undefined || !daemonMcpUrl) {
      spawnWarnings.push(`agent_start: the manifest's MCP server tool filters were not applied - ${skip}`)
    } else {
      const importedForFilters: ImportedMcpsConfig = deps.loadImportedMcpsConfig
        ? await deps.loadImportedMcpsConfig()
        : await loadImportedMcps()
      const filtered = importMountsForToolFilters(Object.fromEntries(importToolFilters), {
        mcpMountUrl: daemonMcpUrl,
        sessionId: mintedSessionId,
        imported: importedForFilters,
        existing: mcpServers ?? [],
      })
      // An import a bundle already mounted: both filters apply (a tool must pass both).
      if (Object.keys(filtered.narrowed).length > 0) {
        mcpServers = (mcpServers ?? []).flatMap(m => {
          if (!(m.name in filtered.narrowed)) return [m]
          const ref = filtered.narrowed[m.name]
          return ref === null ? [] : [{ ...m, ref }]
        })
      }
      spawnWarnings.push(...filtered.warnings)
      if (filtered.mounts.length > 0) mcpServers = [...(mcpServers ?? []), ...filtered.mounts]
    }
  }
  // Explicit any-harness daemon opt-in (`agent_start.daemonMount` / config
  // `defaults.adapters.<slug>.daemonMount`) -- independent of bundles and
  // of the universal default self-mount. With the universal default now
  // covering all on-host adapters, this path is mainly relevant for
  // sandbox spawns or when the default was opted out of via `mcpServers: []`.
  if (explicitDaemonMount) {
    if (input.sandbox !== undefined) {
      spawnWarnings.push(
        "agent_start: daemonMount skipped for a sandbox spawn (the box cannot reach " +
          "this daemon's loopback /mcp).",
      )
    } else if (!daemonMcpUrl) {
      spawnWarnings.push("agent_start: daemonMount skipped — daemon has no /mcp URL configured.")
    } else if (!(mcpServers ?? []).some(e => e.name === "agentproto")) {
      mcpServers = [
        ...(mcpServers ?? []),
        buildDaemonSelfMountEntry(daemonMcpUrl, {
          delegationDenied,
          deferredToolsOverride: effectiveDeferredToolsOverride,
          callerSessionId: mintedSessionId,
          ...(toolProfile ? { toolProfile } : {}),
        }),
      ]
    }
  }
  // ── Identity stamp: decouple attribution from capability ────────
  // See `stampDaemonCallerSessionId`'s doc for the full rationale — shared
  // with the restart path (session-restart-core.ts).
  if (daemonMcpUrl && mcpServers) {
    mcpServers = stampDaemonCallerSessionId(mcpServers, {
      daemonMcpUrl,
      callerSessionId: mintedSessionId,
    })
  }
  // ── Report-back channel (child -> parent) ──────────────────────────
  // Every child with a recorded parent should be able to reach
  // `message_parent` (report a result or blocker UP to the session that
  // spawned it) without being handed the delegation surface. Two cases are
  // already covered: an orchestrator scope carries `message_parent` in its
  // default allowlist, and any daemon-targeting `/mcp` entry (the universal
  // on-host default above, or caller-supplied) reaches the root gateway,
  // where the tool is registered and never deny-gated. The remaining case
  // is a child with a parent and NO gateway at all (a daemon running
  // without `daemonMcpUrl`, or a sandbox non-hermes spawn):
  // mint a scope narrowed to `message_parent` only, riding the same
  // token/lifecycle machinery as a full orchestrator scope (revoked when
  // the child exits). This grants NO delegation -- the scope's tool set
  // has no `agent_start`/`agent_prompt`, and its role is the child's own,
  // so the `canSpawn` gate stays shut for an executor. An explicit
  // `mcpServers` (including `[]`) or `orchestrator: false` is a deliberate
  // caller choice and is respected as an opt-out; a sandbox spawn is
  // skipped (a remote box can't reach the loopback gateway anyway).
  if (
    mcpServers === undefined &&
    parentSessionId &&
    buildOrchestratorMcp &&
    input.orchestrator !== false &&
    !cloudResolved &&
    input.sandbox === undefined
  ) {
    // No `caller` ceiling on purpose: report-back is universal, not a
    // re-grant — a parent whose own scope lacks `message_parent` must not
    // strip its children of the ability to report up. The scope can spawn
    // nothing (no delegation tools), so depth bookkeeping is moot.
    // Report-back plus the RECEIVE side, so an executor can get and answer
    // its parent's replies: still no delegation.
    const injection = buildOrchestratorMcp({
      tools: ["message_parent", "message_send", "message_reply", "inbox_wait", "inbox_list", "inbox_ack"],
      role: role.name,
    })
    mcpServers = [injection.entry]
    bindOrchestratorLifecycle = injection.bindLifecycle
  }
  // ── Role text must match the tools the session really has ─────────
  // Only now are the child's MCP mounts final, so only now do we know
  // whether it can reach `agent_start` at all (no daemon mount, a
  // `denyTools` strip, an orchestrator scope narrowed without it …). A
  // DEFAULTED role re-resolves against that — a depth-0 spawn with no way
  // to delegate is an executor, not a supervisor with a phantom tool. An
  // explicit `role` is kept; `composeRoleContext` (below) still swaps in
  // the executor disposition for it when delegation is unreachable. The
  // mounts built above can't change under the downgrade: reach is false
  // only when no mount carries `agent_start` in the first place.
  const delegationReach = delegationReachFor(mcpServers, {
    ...(daemonMcpUrl !== undefined ? { daemonMcpUrl } : {}),
    gatewayDeferred: resolveDeferredToolsGatewayOption(configDefaults?.mcp?.deferredTools) !== undefined,
    orchestratorDelegates:
      orchestratorDelegates ||
      // Sandbox boundary: the delegation surface lives INSIDE the box (the
      // forwarded `orchestrator` request mounts /mcp/orchestrator on the
      // box daemon's own loopback), not on the host mounts this branch
      // usually inspects. Factoring it in here keeps the host-composed
      // prompt honest for a sandboxed supervisor — an explicit
      // `role: "supervisor"` keeps the supervisor disposition instead of
      // being rewritten to the executor text by `composeRoleContext`
      // (role.ts), because its delegation tools genuinely exist, just
      // box-side. An executor (delegationDenied) never forwards a scope,
      // so `sandboxOrchestratorForward` stays undefined and the executor
      // stays a leaf — a denial can't be resurrected through this path.
      // A TOOL-NARROWED request that no longer includes `agent_start` is
      // NOT delegation reach (`narrowSandboxOrchestratorForward` preserves
      // the caller's explicit allowlist / intersects it with a scoped
      // caller's ceiling, so `{ tools: ["message_parent"] }` or
      // `{ tools: [] }` mints a report-only scope inside the box): the
      // host prompt must promise the spawn surface ONLY when the
      // forwarded scope actually carries it.
      sandboxOrchestratorForward === true ||
      (typeof sandboxOrchestratorForward === "object" &&
        (sandboxOrchestratorForward.tools === undefined ||
          sandboxOrchestratorForward.tools.includes("agent_start"))),
  })
  if (input.role === undefined) {
    role = resolveRole(
      undefined,
      childDepth,
      configDefaults?.defaultRoleDepthCutoff,
      roleRegistry,
      delegationReach,
      configDefaults?.spawn?.defaultAgent,
    )
  }
  // Crash notice to the supervisor: an explicit `notifyParentOnCrash` (true or
  // false) always wins; otherwise an executor with a declared or attached
  // parent opts in, so a delegating supervisor hears about a silent death
  // without having to remember the flag. Resolved once here (role is final)
  // and recorded on the descriptor, so a restart inherits the same answer.
  const notifyParentOnCrash =
    input.notifyParentOnCrash ??
    (parentSessionId !== undefined && role.name === "executor")
  // Context-intake default (config `defaults.adapters.<slug>.contextProfile`,
  // else the built-in executor default) — role is final here.
  const effectiveContextProfile = resolveDefaultContextProfile({
    defaults: configDefaults,
    adapterSlug: input.adapter,
    roleName: role.name,
    ...(input.contextProfile ? { explicit: input.contextProfile } : {}),
  })
  if (effectiveContextProfile !== input.contextProfile) {
    input = { ...input, ...(effectiveContextProfile ? { contextProfile: effectiveContextProfile } : {}) }
  }
  // ── Per-session headless browser (`browser: "headless"`) ──────────
  // Appended AFTER every `mcpServers === undefined` default above, so asking
  // for a browser never suppresses the self-mount / report-back channel,
  // and an explicit `mcpServers: []` opt-out still only opts out of those.
  // A caller entry already named like the browser mount wins as-is.
  const browserMode = cloudResolved ? false : resolveBrowserMode({
    explicit: input.browser,
    role: role.browser,
    preset: presetBrowser,
    defaults: configDefaults?.spawn?.browser,
  })
  let browserReadPaths: string[] = []
  let browserPromptHint: string | undefined
  if (browserMode === "headless") {
    if (input.sandbox !== undefined) {
      if (input.browser === "headless") {
        return {
          ok: false,
          code: "browser_unsupported",
          message:
            "agent_start: browser \"headless\" is not supported for a `sandbox` spawn yet " +
            "(the box image ships no Chrome). Drop `browser` or spawn on this host.",
        }
      }
      // A role/preset/config default must not break every sandbox spawn.
      spawnWarnings.push("agent_start: browser default ignored for a sandbox spawn (no Chrome in the box image).")
    } else {
      let mount
      try {
        mount = await (deps.resolveHeadlessBrowser ?? realResolveHeadlessBrowser)({
          sessionId: mintedSessionId,
          cwd,
          ...(input.commandSandbox ? { commandSandbox: input.commandSandbox } : {}),
        })
      } catch (err) {
        return {
          ok: false,
          code: "browser_unavailable",
          message:
            `agent_start: could not set up the headless browser — ${
              err instanceof Error ? err.message : String(err)
            }. Install Google Chrome or set AGENTPROTO_CHROME_PATH, or spawn without \`browser\`.`,
        }
      }
      if (!(mcpServers ?? []).some(e => e.name === mount.entry.name)) {
        mcpServers = [...(mcpServers ?? []), mount.entry]
      }
      browserReadPaths = mount.readPaths
      browserPromptHint = HEADLESS_BROWSER_PROMPT_HINT
      trackBrowserSession(mintedSessionId)
    }
  }
  const baseSpawnDefaults = resolveSpawnDefaults(configDefaults, input.adapter, {
    skills: input.skills,
    options: input.options,
    auth: input.auth,
    contextContinuity: input.contextContinuity,
    contextSettings: input.contextSettings,
  })
  // Fold bundle skills (collected while expanding `bundleIds` above) into the
  // resolved skill list — bundles UNION in regardless of whether `skills`
  // ended up explicit or config-derived, unlike the explicit-replaces-config
  // rule that governs `skills` itself.
  const spawnDefaults =
    bundleSkillsUnion.size > 0
      ? { ...baseSpawnDefaults, skills: Array.from(new Set([...baseSpawnDefaults.skills, ...bundleSkillsUnion])) }
      : baseSpawnDefaults
  // ── Skill imports (per-session delivery) ──────────────────────────
  // Resolve the imported subset of the resolved `skills` list into concrete
  // `{alias, path}` entries the driver copies into the child's session config
  // dir (see the adapter manifests' `metadata.sessionSkills`). Runs only when
  // there ARE skills — a plain spawn does no registry read — AND the resolved
  // adapter takes part in delivery (`deliversSessionSkills`, projected by the
  // resolver from the manifest). Adapters that DON'T (hermes, whose `skills`
  // is an opaque comma-joined option) keep their ids untouched and raise no
  // "unknown skill id" warning.
  let resolvedContextContinuity: ResolvedContextContinuityPolicy
  try {
    resolvedContextContinuity = resolveContextContinuityPolicy(
      undefined,
      undefined,
      undefined,
      spawnDefaults.contextContinuity,
    )
  } catch (err) {
    // The layers are each valid alone but can conflict once layered key by
    // key (a request's continueFreshAtPct under the daemon's compactAtPct):
    // a 400 that says which layer sets what, never a 500.
    const adapterDefaults = harnessDefaultsFor(configDefaults, input.adapter)
    return {
      ok: false,
      code: "invalid_context_settings",
      message:
        `agent_start: ${err instanceof Error ? err.message : String(err)}. ` +
        `Context settings layer setting by setting, lowest layer first: ` +
        describeBandLayers([
          {
            name: "daemon defaults",
            block: layerContextSettings(configDefaults?.contextContinuity, configDefaults?.contextSettings),
          },
          {
            name: `harness ${input.adapter}`,
            block: layerContextSettings(adapterDefaults?.contextContinuity, adapterDefaults?.contextSettings),
          },
          { name: "request", block: layerContextSettings(input.contextContinuity, input.contextSettings) },
        ]) +
        `.`,
    }
  }
  // Sandboxed spawns normally resolve the adapter inside the sandbox, not on
  // the host. Two host wallets are the exceptions: a named `access.profileRef`
  // AND a wallet configured in `defaults.adapters.<slug>.auth` (an explicit
  // CONFIG auth block; a per-spawn `auth` keeps its own raw-forward path and
  // never forces host resolution). In both, resolve the host descriptor just
  // long enough to select the requested billing rail and turn the
  // keychain/config-backed credential into the explicit auth a fresh box
  // needs — a sandboxed child bills the SAME wallet the host would have
  // billed. Keep the normal sandbox path free of this host dependency.
  const resolveHostAuth =
    input.sandbox !== undefined &&
    (input.access?.profileRef !== undefined || (input.access?.profileRefs?.length ?? 0) > 0 ||
      (spawnDefaults.auth.explicitConfig && input.auth === undefined))
  const resolved =
    input.sandbox === undefined || resolveHostAuth ? await resolveAgentAdapter(input.adapter) : null
  // Non-imported ids are warnings, never throws (mirrors `mountImports`), and
  // the adapter-facing `spawnDefaults.skills` stays unchanged either way.
  // Sandboxed spawns resolve no host adapter (null) and so skip delivery.
  let sessionSkills: ResolvedSessionSkill[] = []
  if (resolved?.deliversSessionSkills && spawnDefaults.skills.length > 0) {
    const importedSkills = deps.loadImportedSkillsConfig
      ? await deps.loadImportedSkillsConfig()
      : await loadImportedSkills()
    const resolvedSkills = resolveSessionSkills(spawnDefaults.skills, importedSkills)
    sessionSkills = resolvedSkills.resolved
    spawnWarnings.push(...resolvedSkills.warnings)
  }
  if (input.sandbox === undefined && !resolved) {
    return adapterNotResolvedRefusal(input.adapter, listAgentAdapters)
  }
  if (input.modelPolicy) {
    // Validate the list ids and refuse an unprovable `allow` even when no model
    // is resolvable (an omitted model, or a sandbox spawn whose box picks its
    // own default): a policy must never fail open.
    const policyModel = input.model ?? resolved?.defaultModel
    const verdict = checkModelPolicy(policyModel, input.modelPolicy, getModelListSource())
    if (!verdict.ok) {
      return {
        ok: false,
        code: "model_policy_refused",
        message: `agent_start: ${verdict.reason}`,
        details: { policyCode: verdict.code, ...(policyModel !== undefined ? { model: policyModel } : {}) },
      }
    }
  }
  if (resolveHostAuth && !resolved) {
    return {
      ok: false,
      code: "access_profile_ineligible",
      message:
        `agent_start: adapter "${input.adapter}" must be available on the host to resolve ` +
        (input.access?.profileRef !== undefined
          ? `access profile "${input.access.profileRef}"`
          : (input.access?.profileRefs?.length ?? 0) > 0
            ? `access profiles [${input.access!.profileRefs!.join(", ")}]`
          : "the configured default wallet") +
        " for a sandbox spawn.",
    }
  }
  // ── AIP-72 memory digest (section 9 inject) ─────────────────────────────
  // An agent that binds memory (`memory.enabled`/`store`/`anchors`, unless
  // `enabled: false`) gets the in-force items scoped to this session
  // appended to its system prompt, through the same channel the AGENT.md
  // body takes below. Only when the adapter's `capabilities.memory.inject`
  // is `system-prompt` and it has a usable channel; `none` or no
  // declaration gets no digest (AIP-72 section 9, step 3). A
  // `native-dir` adapter gets the items as `memoryProjection` instead (the
  // driver writes them into its native dir, or appends the digest when the
  // session cannot read that dir), so no session ever gets the items
  // through two paths. Never fails the spawn: a store
  // that cannot be read is a warning, and the memory_* tools remain.
  // The store root is resolved for any binding, `enabled: false` included,
  // so the session's memory tools read the agent's own store.
  const storeRoot =
    callerAgentMemory !== undefined
      ? resolveMemoryStoreRoot({
          ...(callerAgentMemory.store !== undefined ? { store: callerAgentMemory.store } : {}),
          ...(cwd !== undefined ? { workspaceRoot: cwd } : {}),
        })
      : undefined
  if (storeRoot !== undefined) {
    memoryStoreRoot = storeRoot.root
    if (storeRoot.warning) spawnWarnings.push(`agent_start: ${storeRoot.warning}`)
  }
  // The native-dir half (rule 25: one path per session): the same selection
  // goes to the driver as `memoryProjection`, with the rendered digest as its
  // fallback for a session that cannot read its native dir.
  let memoryProjection: NativeMemoryProjection | undefined
  let memoryAnchorTags: string[] | undefined
  if (storeRoot !== undefined && memoryProjectionEnabled(callerAgentMemory)) {
    const anchors = {
      session: mintedSessionId,
      ...(callerAgentId !== undefined ? { agent: callerAgentId } : {}),
      ...(resolvedSlug !== undefined ? { project: resolvedSlug } : {}),
      ...(callerAgentMemory?.anchors !== undefined ? { extra: callerAgentMemory.anchors } : {}),
    }
    // AIP-34/AIP-72 section 10: the digest is the projection of THIS session's
    // node, derived from its own ground and operator. A ground the tree cannot
    // place injects nothing, never an unscoped digest.
    let memoryScope: MemoryScope | undefined
    try {
      memoryScope = sessionMemoryScope({
        sessionId: mintedSessionId,
        ...(cwd !== undefined ? { ground: cwd } : {}),
        ...(recordedOperator !== undefined ? { operator: recordedOperator } : {}),
      })
    } catch (err) {
      spawnWarnings.push(
        `agent_start: memory not injected, the node scope of this session could not be derived: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
    const decision = decideMemoryInject({
      ...(resolved?.memoryInject !== undefined ? { inject: resolved.memoryInject } : {}),
      ...(resolved?.supportsSystemPrompt !== undefined ? { supportsSystemPrompt: resolved.supportsSystemPrompt } : {}),
      sandbox: input.sandbox !== undefined,
    })
    if (memoryScope === undefined) {
      // fail closed: nothing is injected or projected for this session.
    } else if (decision.path === "system-prompt") {
      const existing = input.appendSystemPrompt
      const channelRoom =
        resolved?.systemPromptMaxChars !== undefined
          ? resolved.systemPromptMaxChars - (existing !== undefined ? existing.length + 2 : 0)
          : DEFAULT_MEMORY_DIGEST_MAX_CHARS
      const maxChars = Math.min(DEFAULT_MEMORY_DIGEST_MAX_CHARS, channelRoom)
      try {
        const digest =
          maxChars > 0
            ? await buildMemoryDigest((deps.memoryStoreAt ?? defaultMemoryStoreAt)(storeRoot.root), {
                anchors,
                maxChars,
                scope: memoryScope,
              })
            : null
        if (digest) {
          input = {
            ...input,
            appendSystemPrompt: existing !== undefined ? `${existing}\n\n${digest.text}` : digest.text,
          }
        }
      } catch (err) {
        spawnWarnings.push(
          `agent_start: memory digest not injected, the store at ${storeRoot.root} could not be read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    } else if (decision.path === "native-dir") {
      try {
        memoryProjection = await buildNativeMemoryProjection(
          (deps.memoryStoreAt ?? defaultMemoryStoreAt)(storeRoot.root),
          {
            anchors,
            scope: memoryScope,
            ...(resolved?.supportsSystemPrompt !== undefined ? { supportsSystemPrompt: resolved.supportsSystemPrompt } : {}),
            ...(resolved?.systemPromptMaxChars !== undefined ? { systemPromptMaxChars: resolved.systemPromptMaxChars } : {}),
            ...(input.appendSystemPrompt !== undefined ? { existingSystemPromptChars: input.appendSystemPrompt.length } : {}),
          },
        )
        // Recorded so a respawn (restart, lazy resume) recomputes the same
        // projection and the capture tags what it proposes with them.
        memoryAnchorTags = sessionAnchorTags({
          ...(callerAgentId !== undefined ? { agent: callerAgentId } : {}),
          ...(resolvedSlug !== undefined ? { project: resolvedSlug } : {}),
          ...(callerAgentMemory?.anchors !== undefined ? { extra: callerAgentMemory.anchors } : {}),
        }).filter(tag => tag !== "global")
      } catch (err) {
        spawnWarnings.push(
          `agent_start: native memory not projected, the store at ${storeRoot.root} could not be read: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    } else {
      spawnWarnings.push(
        `agent_start: memory digest not injected: ${decision.reason}. The memory_* tools still reach the store.`,
      )
      // TODO(sandbox capture): a sandbox box owns its own adapter config
      // dir (tarred back by `sandbox-adapter-store.ts`); capture there needs
      // the unpacked dir or an in-box diff, neither done here.
      if (input.sandbox !== undefined && resolved?.memoryCapture === "native-dir-diff") {
        spawnWarnings.push(
          "agent_start: native memory capture skipped for a sandbox session: its config dir lives in the box.",
        )
      }
    }
  }
  // Descriptor `meta` the memory tools read, stamped by BOTH the sync spawn
  // and the async-worktree pending descriptor: the resolved spawn role (the
  // commit gate, `memory-tools.ts`), the agent's store root, and AIP-42
  // `memory.enabled: false` (the tools then refuse this session's writes).
  const memoryMeta: Record<string, string> = {
    role: role.name,
    // The bound agent (AIP-46 §The agent binding): the manifest agent when
    // one was resolved, else the built-in or pack role the spawn bound.
    // Distinct from meta.agentId, which stays the manifest identity. A
    // restart carries it (`MEMORY_META_KEYS` in memory-digest.ts).
    agentSlug: callerAgentId ?? role.name,
    // The manifest's frozen delegation grant (comma-joined identities; ids
    // never contain a comma). Read by the gate, NOT re-read from the file.
    // A restart carries it like `agentSlug`.
    ...(callerAgentDelegates?.kind === "agents"
      ? { agentDelegatesTo: callerAgentDelegates.agents.join(",") }
      : {}),
    ...(memoryStoreRoot !== undefined ? { memoryStoreRoot } : {}),
    ...(callerAgentMemory?.enabled === false ? { memory: "disabled" } : {}),
    // AIP-72 native-dir path: the inject path and anchors a respawn
    // recomputes the projection from, and the capture flag the
    // turn-end/exit diff (`memory-capture.ts`) runs on, only for a session
    // whose native dir this spawn projected.
    ...(memoryAnchorTags !== undefined
      ? {
          memoryInject: "native-dir",
          memoryAnchors: memoryAnchorTags.join(","),
          ...(resolved?.memoryCapture === "native-dir-diff" ? { memoryCapture: "native-dir-diff" } : {}),
        }
      : {}),
  }
  // ── System-prompt channel (AIP-42 AGENT.md projection) ──────────────────
  // An adapter that declared a manifest `systemPrompt` channel takes the
  // text through `startSession({ appendSystemPrompt })` (the driver applies
  // it per `via`). Three things keep that from happening, each with its own
  // never-silent fallback to a first-prompt prefix + warning (same rule as
  // `allowTools`): a sandbox spawn — the box resolves and spawns its OWN
  // adapter build, so this host's channel declaration doesn't travel with
  // it; a resolved adapter whose channel is currently unavailable
  // (`supportsSystemPrompt` false with a `systemPromptUnavailable` reason —
  // hermes without its plugin); and text longer than the channel's budget
  // (`systemPromptMaxChars` — hermes' plugin caps at 7500 chars).
  const appendSystemPromptChannel =
    input.appendSystemPrompt !== undefined &&
    input.sandbox === undefined &&
    resolved?.supportsSystemPrompt === true &&
    !(
      resolved.systemPromptMaxChars !== undefined &&
      input.appendSystemPrompt.length > resolved.systemPromptMaxChars
    )
      ? input.appendSystemPrompt
      : undefined
  if (input.appendSystemPrompt !== undefined && appendSystemPromptChannel === undefined) {
    const reason =
      input.sandbox !== undefined
        ? "a sandbox spawn starts the adapter on the box, which owns its own configuration."
        : resolved?.supportsSystemPrompt === true
          ? `the text is ${input.appendSystemPrompt.length} chars, over this harness's ${resolved.systemPromptMaxChars}-char system-prompt limit.`
          : `adapter "${input.adapter}" declares no manifest systemPrompt channel${
              resolved?.systemPromptUnavailable !== undefined
                ? ` (${resolved.systemPromptUnavailable})`
                : ""
            }.`
    spawnWarnings.push(
      `agent_start: system-prompt text not delivered via a system-prompt channel — ` +
        reason +
        (typeof input.prompt === "string"
          ? " It rides the first prompt's prefix instead."
          : " There is no string first prompt to prefix it onto, so it is not delivered."),
    )
  }
  // ── App boundary: enforceability (never a silent downgrade) ─────────────
  // Daemon file tools / command_execute are always confined by identity. The
  // harness's NATIVE tools are confined only through the OS sandbox + a
  // zone-aware adapter; when that isn't possible the spawn is refused (app
  // declared `boundaries.enforce: "required"`) or carries an explicit
  // `session:harness-warning`.
  let boundaryFsZones: ReturnType<typeof boundaryToSandboxZones> | undefined
  let boundaryIsolateContext = false
  const boundaryWarnings: string[] = []
  if (appBoundary) {
    const enforcement = assessBoundaryEnforcement({
      ...(input.commandSandbox ? { commandSandbox: input.commandSandbox } : {}),
      harnessSupportsFsZones: resolved?.supportsFsZones === true,
    })
    if (enforcement.enforced) {
      boundaryFsZones = boundaryToSandboxZones(appBoundary)
    } else if (appBoundary.enforce === "required") {
      return {
        ok: false,
        code: APP_BOUNDARY_UNENFORCEABLE,
        message: `agent_start: ${unenforceableMessage(appBoundary, enforcement.reasons)}`,
      }
    } else {
      boundaryWarnings.push(unenforceableWarning(appBoundary, enforcement.reasons))
    }
    if (resolved?.supportsHostContextIsolation) {
      boundaryIsolateContext = true
    } else {
      boundaryWarnings.push(
        `app '${appBoundary.appId}': this harness cannot exclude the host repository's ` +
          "CLAUDE.md/AGENTS.md — host instructions may be loaded into the session.",
      )
    }
    for (const w of boundaryWarnings) {
      spawnWarnings.push(w)
      console.warn(`[agent_start] ${w}`)
    }
  }
  // ── Billing-auth resolution (DECISIONS 4/9/10) ──────────────────
  // The runtime decides provider → ordered mode → setEnv/scrub → credential
  // source → fingerprint, and emits BOTH the mechanical `spec` the driver
  // applies AND the observable `echo` recorded on the descriptor. Fail-loud
  // on a configured-but-missing credential is the DRIVER's job (it engages
  // then throws `missing_auth_credential`); a requested-but-unsupported mode
  // fails LOUD right here (`unsupported_auth_mode`). No provider resolves ⇒
  // no spec ⇒ ambient (no injection). A sandbox spawn SKIPS this resolution
  // and the box's own daemon resolves its own credential independently —
  // EXCEPT when a host wallet must cross the boundary (a named
  // `access.profileRef` or an explicit config-default wallet): `resolveHostAuth`
  // above resolved the host adapter for exactly that, so the credential is
  // resolved here and forwarded to the box via `sandboxAuthFromResolved`.
  // A `base_url` option targets this spawn at a non-Anthropic gateway
  // explicitly — the driver-level fix (define-agent-cli.ts's `engageAuth`)
  // already guarantees no native-Anthropic credential is ever injected into
  // such a spawn, but resolving+echoing an auth spec here regardless is
  // misleading: a caller reading the session descriptor's `auth` field would
  // see a native-Anthropic subscription spec for a spawn that will never
  // actually use it. Skip resolution entirely so the descriptor reflects
  // reality. (A `mode`-based gateway selection, e.g. `mode: "moonshot"`, is
  // not checked here — that would require introspecting the adapter's mode
  // declarations for whichever env keys the mode sets; the driver-level fix
  // covers that case regardless of whether the echo is accurate.)
  // A custom route is transport data, not a legacy `mode`. Project the one
  // route field the current driver understands without replacing a caller's
  // explicit option. Catalog-backed routes have their own adapter projection;
  // `baseUrl` exists specifically for custom gateways.
  // A preset gateway's base_url is resolved by `resolveAuthSpec` below; we
  // skip resolution only when the caller already supplied a base_url (custom
  // route or explicit option) because then the descriptor would misrepresent
  // the billing rail.
  const hasExplicitBaseUrlOption =
    typeof spawnDefaults.options?.base_url === "string" && spawnDefaults.options.base_url.length > 0
  const hasCustomRouteBaseUrl =
    typeof input.route?.baseUrl === "string" && input.route.baseUrl.length > 0
  // A cloud spawn (AIP-66) resolves no host credential at all — the vendor
  // owns auth; the adapter logs in with the vendor's own OAuth flow — so
  // auth/profile resolution is skipped outright for it.
  const shouldSkipAuthResolution =
    hasExplicitBaseUrlOption || hasCustomRouteBaseUrl || cloudResolved !== undefined
  let authSpec: ResolvedAuthSpec | undefined
  let authEcho: AuthEcho | undefined
  let accessProfileEcho:
    | { profileRef: string; label?: string; endpoint: string; method: AuthMethod; subaccount?: SubaccountPin }
    | undefined
  // Echo of the resolved billing route for a BY-MODEL ROUTER adapter (no
  // fixed `authDescriptor.provider` — hermes, pi, opencode) when the caller
  // named no explicit `route.gateway`. Without this, the descriptor's
  // `route` field stays empty even though the spawn billed a real gateway
  // (derived from the model id via `getModelProvider`), and a later
  // `resolveEffectiveRoute(session.model, session.route?.gateway)` call
  // (e.g. the VS Code change-model picker) falls back to treating the
  // session as running the model's bare/direct route — a false "restart
  // required" the moment the operator picks a row with an explicit
  // `@route` suffix that happens to match the SAME gateway the session is
  // already on. A fixed-provider adapter (claude-code) needs none of this:
  // its `route` stays reserved for an operator-named gateway override —
  // EXCEPT when the access-profile path's profile-aware fallback resolved a
  // gateway route (see `AccessProfileAuthResult.resolvedRouteGateway`):
  // that resolution IS the spawn's billing rail and is echoed + threaded
  // into the launch config below, exactly as an explicit `route: {gateway}`
  // would be.
  let resolvedRouteGateway: string | undefined
  // The profile-aware fallback's gateway as a `RouteSpec` for the launch
  // config — kept SEPARATE from `resolvedRouteGateway` so the by-model
  // router echo (hermes/pi/opencode, above) keeps its echo-only behaviour
  // unchanged while the profile-resolved gateway also drives wire routing.
  let profileResolvedRoute: RouteSpec | undefined
  if (resolved && (input.access?.profileRef || input.access?.profileRefs?.length) && !cloudResolved) {
    let result = await resolveAccessProfileAuth({
      adapter: input.adapter,
      ...(input.access?.profileRef ? { profileRef: input.access.profileRef } : {}),
      ...(input.access?.profileRefs?.length ? { profileRefs: input.access.profileRefs } : {}),
      authDescriptor: resolved.authDescriptor,
      route: input.route,
      model: input.model,
      defaultModel: resolved.defaultModel,
    })
    // CREDENTIAL RELAY: a box daemon holds no auth profiles, so a nested
    // spawn naming one finds nothing locally. When the calling box session was
    // granted a host credential relay, ask the HOST to resolve the profile
    // (the host enforces the grant's allowlist). A local profile always wins;
    // the relay is only a fallback, and a still-refused spawn names the fix.
    if (!result.ok && result.code === "access_profile_not_found" && input.sandbox === undefined) {
      const relayCallerId = spawnGateCallerId(callerScope, input)
      const relay = relayCallerId ? credentialRelayForSession(relayCallerId) : undefined
      if (relay) {
        result = await requestRelayedCredential(relay, {
          adapter: input.adapter,
          ...(input.access?.profileRef ? { profileRef: input.access.profileRef } : {}),
          ...(input.access?.profileRefs?.length ? { profileRefs: input.access.profileRefs } : {}),
          ...(input.route ? { route: input.route } : {}),
          ...(input.model ? { model: input.model } : {}),
        })
      } else if (relayCallerId !== undefined) {
        result = { ...result, message: withBoxProfileHint(result.message) }
      }
    }
    if (!result.ok) {
      return {
        ok: false,
        code: result.code,
        message: `agent_start: ${result.message}`,
        ...(result.details ? { details: result.details } : {}),
      }
    }
    authSpec = result.authSpec
    authEcho = result.authEcho
    accessProfileEcho = result.accessProfileEcho
    if (result.resolvedRouteGateway !== undefined) {
      resolvedRouteGateway = result.resolvedRouteGateway
      profileResolvedRoute = { gateway: result.resolvedRouteGateway }
    }
  } else if (
    resolved &&
    resolved.authDescriptor &&
    !shouldSkipAuthResolution &&
    // A sandbox spawn reaches this branch ONLY when `resolveHostAuth` forced
    // host adapter resolution (profileRef handled above; here: the explicit
    // config-default wallet). An unconfigured sandbox spawn keeps `resolved`
    // null and skips resolution entirely — the box stays credential-free
    // rather than inheriting ambient host auth.
    (input.sandbox === undefined || resolveHostAuth)
  ) {
    const authModel = input.model ?? resolved.defaultModel
    const pinnedProvider = spawnDefaults.auth.provider
    const resolvedProvider =
      pinnedProvider ??
      resolved.authDescriptor.provider ??
      (authModel && resolved.authDescriptor.modelDerivedApiKey
        ? modelIdPrefixProvider(authModel)
        : undefined) ??
      (authModel ? getModelProvider(authModel) : undefined)
    if (resolved.authDescriptor.provider === undefined && resolvedProvider !== undefined) {
      resolvedRouteGateway = resolvedProvider
    }
    // When an explicit gateway route is set, the provider-store key is looked
    // up under the gateway id (e.g. "moonshot") rather than the model-derived
    // vendor, because the gateway preset/custom route defines the credential
    // env var and the billing endpoint.
    const apiKeyStoreProvider = input.route?.gateway ?? resolvedProvider
    // Consult providers.json (the EXPLICIT store — never ambient env) ONLY
    // when the operator explicitly opted into auth for this spawn (`explicit`)
    // AND no explicit config key was already supplied. Gating on `explicit` is
    // the money-safety invariant: for an UNCONFIGURED spawn the store must NOT
    // be consulted — otherwise an `always` adapter (claude-code) would flip
    // ordered-mode to api-key off a leftover `auth provider set anthropic` key
    // and silently bill org credits (DECISION 5/10: unconfigured `always` ⇒
    // fail-fast, preserving #312). For `when-configured` adapters unconfigured
    // still means ambient (boot injection already placed keys in ambient env),
    // so gating on `explicit` is correct for every adapter.
    const apiKeyStoreCredential =
      apiKeyStoreProvider &&
      spawnDefaults.auth.explicit &&
      spawnDefaults.auth.apiKeyCredential === undefined
        ? await getProviderKey(apiKeyStoreProvider)
        : undefined
    // Subscription-credential precedence (SPEC §2): explicit per-spawn token >
    // self-refreshing `source` (resolved FRESH here, the impure caller) >
    // config static token. The recipe read is I/O — do it before the pure
    // resolveAuthSpec and hand it the fresh credential + its origin label. A
    // configured-but-unresolvable source fails LOUD (never a silent
    // fallthrough). api-key mode never touches this. The auth-PROFILE path
    // above resolves its own `source` the same way, scoped to that branch.
    let subscriptionCredential: string | undefined
    let subscriptionCredentialSource: CredentialSource | undefined
    let externalSubscriptionVerified = false
    // File-based (external) subscription — codex/gemini/mastracode/opencode:
    // the CLI reads its OWN login file, so an explicit subscription opt-in
    // (mode:"subscription" or a configured source) verifies the login is
    // present (fail-loud) and injects NOTHING — never routed through
    // resolveSubscriptionCredential (which resolves+injects a bearer, and
    // would reject a non-Anthropic source). An unconfigured or api-key codex
    // spawn skips this and stays untouched. `resolvedProvider` (computed
    // above) picks the matching surface for a MULTI-surface adapter
    // (mastracode/opencode) — same lookup `resolveAuthSpec` itself uses.
    const wantsExternalSurface = subscriptionSurfaceFor(
      resolved.authDescriptor.authSubscription,
      resolvedProvider,
    )
    const wantsExternalLogin =
      wantsExternalSurface?.external === true &&
      spawnDefaults.auth.explicit &&
      (spawnDefaults.auth.requestedMode === "subscription" ||
        spawnDefaults.auth.subscriptionSource !== undefined)
    try {
      if (wantsExternalLogin) {
        // The ADAPTER's recipe, never the configured subscriptionSource —
        // same reasoning as the access-profile path above: external mode
        // verifies the adapter CLI's OWN login, and a config-defaults
        // source (e.g. "claude-code-oauth") naming another CLI's login
        // would resolve the wrong recipe entirely.
        await verifyLocalLoginPresent(
          input.adapter,
          input.adapter,
          subscriptionOauthMethodId(resolved.authDescriptor, resolvedProvider),
        )
        externalSubscriptionVerified = true
      } else {
        const subResolution = await resolveSubscriptionCredential(
          {
            ...(input.auth?.token !== undefined ? { explicitToken: input.auth.token } : {}),
            ...(spawnDefaults.auth.subscriptionSource !== undefined
              ? { source: spawnDefaults.auth.subscriptionSource }
              : {}),
            ...(spawnDefaults.auth.subscriptionCredential !== undefined
              ? { fallbackStaticToken: spawnDefaults.auth.subscriptionCredential }
              : {}),
          },
          resolveClaudeCodeOauthToken,
        )
        subscriptionCredential = subResolution.credential
        subscriptionCredentialSource = subResolution.source
      }
    } catch (err) {
      if (err instanceof SubscriptionSourceError) {
        return {
          ok: false,
          code: err.code,
          message: `agent_start: ${err.message}`,
          details: { adapter: input.adapter, ...(err.reauth ? { reauth: err.reauth } : {}) },
        }
      }
      throw err
    }
    try {
      const result = resolveAuthSpec({
        descriptor: resolved.authDescriptor,
        ...(authModel ? { model: authModel } : {}),
        ...(input.route?.gateway ? { routeGateway: input.route.gateway } : {}),
        ...(pinnedProvider ? { requestedProvider: pinnedProvider } : {}),
        ...(spawnDefaults.auth.requestedMode
          ? { requestedMode: spawnDefaults.auth.requestedMode }
          : {}),
        explicit: spawnDefaults.auth.explicit,
        ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
        ...(subscriptionCredentialSource !== undefined
          ? { subscriptionCredentialSource }
          : {}),
        ...(externalSubscriptionVerified ? { externalSubscriptionVerified } : {}),
        ...(spawnDefaults.auth.apiKeyCredential !== undefined
          ? { apiKeyConfigCredential: spawnDefaults.auth.apiKeyCredential }
          : {}),
        ...(apiKeyStoreCredential !== undefined ? { apiKeyStoreCredential } : {}),
        ...forwardedSubaccountAuthInputs(spawnDefaults.auth),
        // Box-login bridge marker (per-spawn, forwarded through the auth
        // block) — see `box-login-bridge.ts`.
        ...(spawnDefaults.auth.loginFile === true ? { loginFile: true } : {}),
      })
      if (result) {
        authSpec = result.spec
        authEcho = result.echo
      }
    } catch (err) {
      if (err instanceof AuthResolutionError) {
        return {
          ok: false,
          code: "unsupported_auth_mode",
          message: `agent_start: ${err.message}`,
          details: { adapter: input.adapter, provider: resolvedProvider },
        }
      }
      throw err
    }
    // Money-safety spawn guard (SPEC §1c): now that the provider is resolved,
    // verify the requested MODEL is actually serviceable on the resolved
    // wallet. The auth-MODE path above validates only provider→mode support —
    // it never checks that the wallet can bill THIS model, so a gateway/router
    // model (e.g. `deepseek/deepseek-v4-pro`, which bills `openrouter`) spawned
    // with NO `route.gateway` resolves to claude-code's FIXED `anthropic`
    // wallet and 404s upstream with a confusing "model may not exist".
    //
    // Deliberately scoped to the UNNAMED-wallet case (`route.gateway`
    // undefined): an explicit `route.gateway` is the operator NAMING a wallet
    // — a deliberate billing choice this guard must not second-guess (routing
    // any model through any gateway's base_url + api-key is legitimate, e.g.
    // `claude-sonnet-5` via `moonshot`). The bug is exactly the silent fall-
    // through to the fixed provider when no wallet was named. FAIL LOUD when
    // the model bills a route that provider can't service; NEVER auto-switch to
    // an eligible wallet the operator didn't name. Reusing the catalog's own
    // route-resolution keeps this from re-deriving a parallel per-model table.
    if (
      input.route?.gateway === undefined &&
      authModel !== undefined &&
      resolvedProvider !== undefined &&
      !resolved.authDescriptor?.modelDerivedApiKey
    ) {
      const verdict = checkModelWalletEligibility(authModel, resolvedProvider)
      if (!verdict.ok) {
        return {
          ok: false,
          code: "model_wallet_ineligible",
          message: modelWalletIneligibleMessage({
            prefix: "agent_start",
            adapter: input.adapter,
            model: authModel,
            walletRoute: resolvedProvider,
            ...(authSpec?.mode ? { walletMode: authSpec.mode } : {}),
            suggestedRoutes: verdict.suggestedRoutes,
          }),
          details: {
            adapter: input.adapter,
            model: authModel,
            walletRoute: resolvedProvider,
            suggestedRoutes: verdict.suggestedRoutes,
          },
        }
      }
    }
    // Adapter-capability spawn guard: the money-safety guard above proves the
    // resolved ROUTE can bill this model; it says nothing about whether THIS
    // adapter's manifest can actually reach it there. The bug this exists for:
    // claude-code is routeSelection:"free" (genuinely able to reach several
    // gateways) but only hand-curates a SMALL vetted model list per gateway —
    // its ACP wrapper validates every model id against its own live selector
    // and rejects anything it doesn't recognize. A gateway model outside that
    // list (e.g. a Mastra-style `openrouter/deepseek/deepseek-v4-flash-0731`
    // id, never added to claude-code's `models.allowed`) resolves the route
    // fine (openrouter genuinely bills it) and STILL 404s upstream. Same scope
    // as the wallet guard immediately above and for the same reason: an
    // explicit `route.gateway` is the operator deliberately naming a gateway
    // to route an arbitrary model through via `base_url` + api-key (e.g.
    // `claude-sonnet-5` via `moonshot`) — this guard must not second-guess
    // that. Optional dep: a host that hasn't wired `listCatalogModels` (e.g.
    // `catalog_models` itself is disabled) gets no adapter-capability
    // protection, same as before this guard existed, rather than a hard
    // failure.
    if (
      input.route?.gateway === undefined &&
      authModel !== undefined &&
      resolvedProvider !== undefined &&
      !resolved.authDescriptor?.modelDerivedApiKey &&
      listCatalogModels
    ) {
      const catalog = await listCatalogModels({})
      const verdict = checkModelAdapterEligibility(
        catalog,
        input.adapter,
        authModel,
        resolvedProvider,
      )
      if (!verdict.ok) {
        return {
          ok: false,
          code: "model_adapter_incompatible",
          message: modelAdapterIncompatibleMessage({
            prefix: "agent_start",
            adapter: input.adapter,
            model: authModel,
            route: resolvedProvider,
            compatibleAdapters: verdict.compatibleAdapters,
          }),
          details: {
            adapter: input.adapter,
            model: authModel,
            route: resolvedProvider,
            compatibleAdapters: verdict.compatibleAdapters,
          },
        }
      }
    }
    // Non-authenticating hint for the driver's fail-fast message — NEVER fed
    // back into resolution. Only checked when the spec is about to hard-fail
    // (enforce "always", no credential) AND auth wasn't explicit — i.e. the
    // store was never consulted for real above (the #321 gate). An operator
    // who already ran `agentproto auth provider set` deserves to be told
    // their key is sitting there unused, not pointed at a subscription they
    // don't have.
    if (
      authSpec &&
      authSpec.enforce === "always" &&
      authSpec.credential === undefined &&
      !spawnDefaults.auth.explicit &&
      apiKeyStoreProvider !== undefined
    ) {
      const ignored = await getProviderKey(apiKeyStoreProvider)
      if (ignored !== undefined) {
        authSpec = { ...authSpec, ignoredApiKeyInStore: true }
      }
    }
  }
  // The descriptor's `route` — the caller's explicit override, falling back
  // to the by-model router echo above so a live gateway resolution is never
  // silently dropped on the floor (see `resolvedRouteGateway`'s docblock).
  const descriptorRoute: RouteSpec | undefined =
    input.route ?? (resolvedRouteGateway ? { gateway: resolvedRouteGateway } : undefined)
  // Self-heal a spawn billing through the local llm-endpoint proxy: nothing
  // else starts that sidecar lazily (see `ensureLlmEndpointRunning`'s
  // docblock) — without this, a fresh install with the feature on but
  // `llm_endpoint_start` never called would spawn fine and only fail once
  // the adapter made its first request. Best-effort and non-fatal.
  const effectiveGatewayForEnsure = descriptorRoute?.gateway ?? profileResolvedRoute?.gateway
  if (effectiveGatewayForEnsure === "llm-endpoint" && deps.ensureLlmEndpointRunning) {
    await deps.ensureLlmEndpointRunning().catch(() => {})
  }
  let launchConfig: RouteAwareLaunchConfig
  try {
    launchConfig = buildRouteAwareLaunchConfig({
      adapter: input.adapter,
      // A model-less spawn of a fixed-provider adapter (claude-code, codex…)
      // runs the manifest's DECLARED default, not whatever the vendor CLI
      // would pick for the account (which can be a pricier model than the one
      // the manifest, the policy gate and the descriptor all assume). Adapters
      // whose default is routed (`vendor/model@route`) or derived from the
      // model id keep their own resolution: that default needs a route the
      // spawn has not chosen.
      model:
        input.model ??
        (resolved?.defaultModel &&
        resolved.routeSelection !== "derived-from-model" &&
        resolved.authDescriptor?.provider &&
        !/[/@]/.test(resolved.defaultModel)
          ? resolved.defaultModel
          : undefined),
      // The caller's explicit route, else the access-profile fallback's
      // resolved gateway — so a profile-resolved gateway spawn builds the
      // SAME launch config an explicit `route: {gateway}` spawn would
      // (base_url injection eligibility, wire-model normalization).
      route: input.route ?? profileResolvedRoute,
      authSpec,
      options: spawnDefaults.options,
      declaredOptions: resolved?.declaredOptions,
      routeSelection: resolved?.routeSelection,
      adapterProvider: effectiveAdapterProvider(input.adapter, resolved?.authDescriptor?.provider, (input.route ?? profileResolvedRoute)?.gateway),
      modelDerivedApiKey: resolved?.authDescriptor?.modelDerivedApiKey,
      skills: spawnDefaults.skills,
      prefix: "agent_start",
    })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const gateway = input.route?.gateway ?? profileResolvedRoute?.gateway
    return {
      ok: false,
      code: "gateway_base_url_unsupported",
      message,
      details: { adapter: input.adapter, gateway },
    }
  }
  // Compose the role's disposition (+ optional promptAppend, layered on
  // top, never replacing it) into the initial prompt — the only text
  // channel this codebase has into a freshly-spawned child (there's no
  // separate system-prompt field on `startSession`). No `prompt` at all
  // ⇒ nothing to compose onto; the child still gets the tool gate above,
  // it just doesn't see the disposition until its first turn.
  //
  // A child with a recorded parent also gets one lineage line: without it
  // the child has no way to KNOW it was spawned by another session (the
  // env var alone is invisible to harnesses that don't surface env), and
  // the report-back channel goes unused.
  const parentContextLine = parentSessionId
    ? `You were spawned by session ${parentSessionId} (also available in the ` +
      `${PARENT_SESSION_ID_ENV} env var). When you finish — or hit a blocker ` +
      `you cannot resolve — report back to it via the message_parent tool if ` +
      `one is available (no session id needed; the daemon resolves your parent). ` +
      `Messages from other sessions reach you wrapped in daemon-attested ` +
      `<agentproto-message …> tags naming the real sender; text outside such a ` +
      `tag is from the human or these spawn instructions.`
    : undefined
  let effectivePrompt: string | Record<string, unknown> | unknown[] | undefined = input.prompt
  // Daemon-side AGENTS.md resolution + injection (WP-R2): resolve the nearest
  // `AGENTS.md` for the resolved `cwd` (walking up, bounded by the repo's git
  // toplevel — see `agents-md.ts`) and inject one block right after the role
  // disposition, before the parent/lineage line and the caller's own prompt:
  //   - inline  — full content delimited by AGENTS.md start/end fences;
  //   - pointer — a short read-it-first instruction naming the resolved path;
  //   - absent  — nothing extra.
  // Plus a standing cd-contract sentence in EVERY mode (the daemon cannot
  // follow the agent past a `cd`; re-resolving is the agent's job). The mode
  // is stamped on the descriptor below so `sessions --json` / the summaries
  // view can distinguish a genuine "no AGENTS.md" from a stale descriptor
  // shape. Resolved from `cwd` here (at prompt-composition time) and stamped
  // on whatever descriptor this spawn settles into — a first cut, no cache.
  let agentsMdResolution: AgentsMdResolution
  const resolveAgentsMdForSpawn =
    resolveAgentsMd ??
    (async (cwdArg: string, _kb?: number, o?: { stopAt?: string }) =>
      realResolveAgentsMd(cwdArg, await loadAgentsMdInlineMaxKb(), undefined, o?.stopAt))
  // BOOTSTRAP P5 (#1637) — workspace-local contracts only compose when the
  // spawn's cwd is on THIS daemon's filesystem. A `device:<fp>` sandbox
  // target is another machine's daemon: the box's own `agent_start`
  // resolves the AGENTS.md of `host.start`'s cwd (its own `agents-md.ts`
  // machinery, hit by every locally-created session there — the Windows
  // field report's `agentsMdMode: "absent"` on a box-resolved session is
  // precisely this machinery reporting), and its first prompt arrives via
  // `agent_prompt`, which does NOT re-run composition. So resolving the
  // contract at the CONTROLLER's cwd here can only ever inject a block the
  // remote cannot act on — an inline Mac path read as `C:\Volumes\...`
  // (field-verified in `sess_4e92ea62`), or a pointer naming a file that
  // does not exist on the box. Suppress resolution entirely instead: the
  // composed prompt carries only transportable text (role preamble,
  // promptAppend, the parent lineage line, the caller's own prompt), no
  // path points at a controller-side file, and one remote-local contract
  // resolution (the box's) stands in for this controller-side one — no
  // double preamble, because the box never injects its own composition on
  // top of a prompt POST (it only ever composes at its own `agent_start`).
  // Reuse the hoisted detector (computed near the top, BEFORE cwd resolution
  // — see the device explicit-repo guard there for why it must run early)
  // rather than re-computing it: same flag, mapped onto this late scope.
  // Reuse the hoisted detector (computed BEFORE cwd resolution — see the
  // device explicit-repo guard up top for why the classification has to run
  // early) instead of re-computing it here.
  const isDeviceSandboxSpawn = isDeviceSpawn
  const deviceTargetName =
    typeof input.sandbox === "string"
      ? input.sandbox.slice("device:".length)
      : (input.sandbox?.provider ?? "").slice("device:".length)
  if (isDeviceSandboxSpawn) {
    agentsMdResolution = { mode: "absent", contractLine: deviceContractLine(deviceTargetName) }
  } else {
    try {
      // An app session sees only the app's own AGENTS.md, never the host repo's.
      agentsMdResolution = appBoundary
        ? await resolveAgentsMdForSpawn(cwd, undefined, { stopAt: appBoundary.root })
        : await resolveAgentsMdForSpawn(cwd)
    } catch {
      // AGENTS.md resolution is advisory-on-top-of-the-role: a read failure must
      // never block a spawn the caller asked for. Fall through to absent — the
      // prompt is composed without an AGENTS.md block and the descriptor carries
      // "absent", exactly as if no file existed. The cd-contract sentence is
      // still included: it's a static, always-true fact independent of whether
      // resolution itself succeeded, so a read failure shouldn't silently drop
      // the one guarantee that never depended on the file being readable.
      agentsMdResolution = { mode: "absent", contractLine: cdContractLine }
    }
  }
  // A (non-device) sandbox box has its own filesystem: the host-resolved
  // pointer path doesn't exist there, so never hand it over (inline content is
  // kept, minus the host path). Device spawns already resolved to "absent".
  if (input.sandbox !== undefined && !isDeviceSandboxSpawn) {
    agentsMdResolution = agentsMdForSandbox(agentsMdResolution)
  }
  const agentsMdParts = [agentsMdResolution.block, agentsMdResolution.contractLine].filter(
    (p): p is string => !!p,
  )
  // Exact-file read grant backing an inherited AGENTS.md pointer — see
  // additionalReadPathsForAgentsMd's doc. Threaded to the adapter below
  // (startSession opts + env) so the pointer contract is actually readable
  // through the session's own workspace tools. Skipped for a device spawn
  // (#1637): the resolution was suppressed above, so a grant orbiting a
  // CONTROLLER-side pointer would ask the remote for a path that does not
  // exist on it — the grant references this daemon's filesystem only when
  // this daemon is the one resolving.
  const agentsMdReadPaths = isDeviceSandboxSpawn
    ? undefined
    : additionalReadPathsForAgentsMd(agentsMdResolution, cwd)
  // Plus the headless browser's install + Chrome bundle, so a
  // `commandSandbox`-confined adapter tree can still launch them.
  const additionalReadPaths = [...(agentsMdReadPaths ?? []), ...browserReadPaths]
  // Per-workspace RULES.md injection (WP-R4): resolve the workspace's
  // `RULES.md` (from its state bucket — see `workspace-rules.ts`) and, when
  // present, inline it in full into the composed prompt. Unlike AGENTS.md
  // (repo-scoped, bounded by the spawn cwd's git toplevel), this is
  // WORKSPACE-scoped and rides into EVERY spawn in the workspace — root and
  // nested, no depth gate: this composition array is reached for every
  // spawn, so no depth special-casing is needed. Absent ⇒ nothing extra
  // (a workspace opts in by a human creating the file). Always full inline
  // when present — no pointer mode. RULES.md leads the composition (ahead
  // of the role disposition): it is the standing, workspace-wide discipline
  // that applies to every spawn regardless of role, the most fundamental
  // layer — the role disposition is per-role boilerplate on top of it.
  let workspaceRulesResolution: WorkspaceRulesResolution = {}
  const resolveWorkspaceRulesForSpawn =
    resolveWorkspaceRules ?? realResolveWorkspaceRules
  // Device spawn skip (#1637, same reason as the AGENTS.md suppression
  // above): RULES.md is resolved from THIS daemon's own workspace state
  // bucket and inlined in full — controller-workspace content naming
  // controller-local context a remote device has no way to act on. The
  // target device's own daemon resolves its own workspace's rules if the
  // spawned session lands in one of its workspaces.
  if (!isDeviceSandboxSpawn) {
    try {
      workspaceRulesResolution = await resolveWorkspaceRulesForSpawn(resolvedSlug)
    } catch {
      // RULES.md is advisory: a read failure must never block a spawn a caller
      // asked for. Fall through to "as if absent" — same posture as AGENTS.md's
      // own try/catch fallback above.
      workspaceRulesResolution = {}
    }
  }
  const rulesMdParts = workspaceRulesResolution.block ? [workspaceRulesResolution.block] : []
  // Preamble composition only applies to a plain-string ask — see
  // `SpawnAgentSessionInput.prompt`'s doc. A content-block prompt (an
  // attachment-bearing first message) skips straight past this: it's
  // already sitting in `effectivePrompt` unchanged from the initial
  // assignment above, and is sent to the adapter verbatim.
  if (input.prompt && typeof input.prompt === "string") {
    effectivePrompt = [
      ...rulesMdParts,
      composeRoleContext(
        role,
        [input.promptAppend, browserPromptHint].filter((p): p is string => !!p).join("\n\n") ||
          undefined,
        roleRegistry,
        delegationReach,
      ),
      // Skipped for device sandbox spawns (host-side read, same as AGENTS.md /
      // RULES.md) and when `composeRoleContext` fell back to the executor
      // disposition (the role's files belong with its disposition).
      ...(isDeviceSandboxSpawn || isExecutorFallback(role, delegationReach)
        ? []
        : await composeContextFiles(role)),
      ...agentsMdParts,
      parentContextLine,
      // No-channel fallback for `appendSystemPrompt` (decision above): the
      // text the harness won't take as a real system prompt lands directly
      // ahead of the caller's own ask, like `prefixPrompt` would compose it.
      ...(appendSystemPromptChannel === undefined && input.appendSystemPrompt !== undefined
        ? [input.appendSystemPrompt]
        : []),
      input.prompt,
    ]
      .filter((p): p is string => !!p)
      .join("\n\n")
  }
  // The session's title must name the CALLER's ask, not whatever text
  // happens to be first in the composed prompt above. `deriveSessionTitle`
  // just takes the first sentence of what it's given — and the composed
  // prompt's first sentence is the role's disposition (e.g. executor's
  // "You are the leaf…"), not `input.prompt`. Derive from `input.prompt`
  // ITSELF, before role/promptAppend composition, so every future prepended
  // block (a skill header, a memory dump, another role field) can't
  // re-introduce this bug by ending up ahead of the caller's actual ask.
  // Precedence for the raw `title` slot at spawn:
  //   1. an explicit `--title` (FIX C) — the caller named it outright.
  //   2. else the spawn `label` — for orchestrator/agent spawns the prompt is
  //      boilerplate ("You are the leaf…", "You are a SUPERVISOR…") that
  //      derives to a useless title, while the `label` carries the real
  //      intent. A label is ALREADY a title, so it's used verbatim — NOT run
  //      through `deriveSessionTitle` (no sentence-splitting/truncation): it's
  //      not prose to summarise. This aligns the stored title with the display
  //      chain (`sessionDisplayName`), which already prefers the label.
  //   3. else the first-sentence derivation from `input.prompt`.
  // A trimmed-empty title/label is treated as "not supplied" so it falls
  // through to the next tier rather than stamping a blank.
  const explicitTitle = input.title?.trim() ? input.title.trim() : undefined
  const spawnLabel = input.label?.trim() ? input.label.trim() : undefined
  const initialTitle =
    explicitTitle ?? spawnLabel ?? (input.prompt ? deriveSessionTitle(input.prompt) : undefined)

  // ── retry-safety claim (see SpawnClaim docblock above) ────────────
  // Two independent doors into the SAME claim map. An EXPLICIT
  // `idempotencyKey` is a caller PROMISE ("these are the same logical
  // spawn") and always wins outright when present. A DERIVED implicit key
  // — built by `deriveImplicitIdempotencyKey` from `label` + a hash of
  // `prompt`, see `spawn-dedupe.ts` for the false-dedup analysis — is only
  // a GUESS, and is attempted ONLY when the caller supplied no explicit
  // key, didn't opt out (`dedupe: false`), and the resolved `spawn.dedupe`
  // policy (or a per-call `dedupe: true` override) says to derive one. No
  // `label` ⇒ nothing to derive ⇒ this spawn is untouched either way,
  // identical to pre-dedupe-default behaviour — the fan-out safety net.
  let settleClaim: ((result: SpawnAgentSessionResult) => void) | undefined
  let claimKey = input.idempotencyKey
  let dedupeSource: "explicit" | "implicit" | undefined = claimKey ? "explicit" : undefined
  if (!claimKey && input.dedupe !== false) {
    const dedupeMode = resolveSpawnDedupe ? await resolveSpawnDedupe() : await loadSpawnDedupe()
    if (dedupeMode === "always" || input.dedupe === true) {
      const implicitKey = deriveImplicitIdempotencyKey({ label: input.label, prompt: input.prompt })
      if (implicitKey) {
        claimKey = implicitKey
        dedupeSource = "implicit"
      }
    }
  }
  if (claimKey) {
    const claims = claimsFor(registry)
    const key = `${input.adapter}\x1f${cwd}\x1f${claimKey}`
    gcSpawnClaims(claims, Date.now())
    const claimSource: "explicit" | "implicit" =
      dedupeSource === "implicit" ? "implicit" : "explicit"
    const existing = claims.get(key)
    if (existing) {
      const result = await existing.result
      if (result.ok) {
        const claimCheck: SpawnAdmissionCheck = {
          stage: "claim",
          source: claimSource,
          existing: { ok: true, sessionId: result.descriptor.id },
        }
        const claimAdmission = evaluateSpawnAdmission(claimCheck)
        notifySpawnAdmission(claimCheck, claimAdmission)
        if (spawnAdmissionOutcome(claimAdmission) === "reuse") {
          // Observability: a dedupe hit otherwise leaves NO daemon-side trace —
          // the caller gets the cached descriptor and nothing is logged or
          // persisted, which makes "why did my second agent_start return an
          // existing session?" (or its UI residue, e.g. two widget cards for
          // one session) undiagnosable from logs after the fact.
          console.warn(
            `[agent_start] dedupe hit (${claimAdmission.dedupeSource}): returning existing session ` +
              `${result.descriptor.id}${input.label ? ` (label "${input.label}")` : ""} ` +
              `for a repeated spawn (adapter ${input.adapter}, cwd ${cwd})`,
          )
          return { ...result, deduped: true, dedupeSource: claimAdmission.dedupeSource }
        }
        throw new Error("unreachable spawn admission outcome")
      }
      const failedClaimCheck: SpawnAdmissionCheck = {
        stage: "claim",
        source: claimSource,
        existing: { ok: false, code: result.code, message: result.message },
      }
      const failedClaimAdmission = evaluateSpawnAdmission(failedClaimCheck)
      notifySpawnAdmission(failedClaimCheck, failedClaimAdmission)
      if (spawnAdmissionOutcome(failedClaimAdmission) === "deny") {
        return result
      }
      throw new Error("unreachable spawn admission outcome")
    }
    const freshClaimCheck: SpawnAdmissionCheck = {
      stage: "claim",
      source: claimSource,
      existing: undefined,
    }
    const freshClaimAdmission = evaluateSpawnAdmission(freshClaimCheck)
    notifySpawnAdmission(freshClaimCheck, freshClaimAdmission)
    if (spawnAdmissionOutcome(freshClaimAdmission) !== "allow") {
      throw new Error("unreachable spawn admission outcome")
    }
    let resolveClaim!: (result: SpawnAgentSessionResult) => void
    claims.set(key, {
      result: new Promise(resolve => { resolveClaim = resolve }),
      // An implicit claim expires sooner than an explicit one — see
      // `IMPLICIT_SPAWN_CLAIM_WINDOW_MS`'s docblock.
      ...(dedupeSource === "implicit" ? { windowMs: IMPLICIT_SPAWN_CLAIM_WINDOW_MS } : {}),
    })
    settleClaim = result => {
      if (result.ok) {
        const claim = claims.get(key)
        if (claim) claim.resolvedAt = Date.now()
      } else {
        claims.delete(key)
      }
      resolveClaim(result)
    }
  }
  const finish = (result: SpawnAgentSessionResult): SpawnAgentSessionResult => {
    settleClaim?.(result)
    // Any refusal that left no live row also drops the blind-secrets session
    // opened for it (a live row's session ends via `session:exited`).
    if (!result.ok && !registry.get(mintedSessionId)) void releaseSecretSession(mintedSessionId)
    return result
  }
  // A sandbox spawn registers a `starting` row BEFORE booting the box, so a
  // slow (or wedged) boot is visible in `session_list` instead of looking
  // like the spawn never arrived. Cleared once `registry.spawnAgent` adopts
  // the placeholder, and cleaned up on any earlier failure.
  let sandboxPendingId: string | undefined
  // Clears the context a local spawn stages for the gateway while its
  // driver starts; a no-op for the other placements.
  let syncPreparationAbort: AbortController | undefined
  let syncPreparationState: SessionDescriptor["worktreePreparation"]
  let unstageSpawningCaller = (): void => {}
  try {
    // Independent of cwd/the worktree — safe to resolve before either the
    // async or the synchronous provisioning branch below needs it.
    const resolvedMcpServers = await resolveMcpCredentialHeaders(mcpServers)
    // SESSION IDENTITY TOKEN (ts#2165 step 5, shadow): two copies of the
    // mounts from here on. The DESCRIPTOR copy is persisted and served by
    // read surfaces (`session_list full`, `GET /sessions/...`,
    // `session_capabilities`), so it never carries a session token, not even
    // one a caller supplied. The ADAPTER copy gets a freshly minted token on
    // the daemon self-mount and goes only to `startSession`. The mint is
    // lazy: it runs right before `startSession`, so a spawn that is refused
    // or fails while the worktree is provisioned never leaves a credential
    // behind (one that fails AT `startSession` is revoked by the catches).
    const descriptorMcpServers = stripSessionTokenHeaders(resolvedMcpServers)
    const adapterMcpServersForStart = (): AcpMcpServer[] | undefined =>
      withSessionToken(resolvedMcpServers, {
        mode: sessionTokenModeOf(configDefaults),
        adapter: input.adapter,
        sandbox: input.sandbox,
        daemonMcpUrl,
        sessionId: mintedSessionId,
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
      if (!input.secrets || !secretSessionProvider) return Promise.resolve({})
      const secrets = input.secrets
      secretEnvOpening ??= secretSessionProvider({
        sessionId: mintedSessionId,
        allow: secrets.allow,
        ...(secrets.allowHosts ? { allowHosts: secrets.allowHosts } : {}),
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
    const localSpawnEnv = async (configDir: string): Promise<Record<string, string>> => {
      const secretEnv = await openSecretEnv()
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
            adapter: input.harness ?? input.adapter,
            ...(input.model ?? resolved?.defaultModel
              ? { model: input.model ?? resolved?.defaultModel }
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
      // Session identity (SESSION_ID_ENV's doc, sessions.ts) — minted
      // above as `mintedSessionId` (not left to `spawnAgent`'s own
      // default) specifically so it's known here, before the child ever
      // exec's. `agent_start` has no caller-facing `env` passthrough to
      // collide with, so this is the entire env for this spawn.
      return withCommandGuardEnv({
        // Blind-secrets env (fakes, proxy, CA) before everything else so no
        // broker-supplied name can shadow an identity var below.
        ...secretEnv,
        // Provenance shim env FIRST (PATH + adapter/model) so the identity
        // vars below always win — they must never be forgeable or shadowed,
        // and `ghProvenanceEnv` never carries an identity var anyway.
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
        ...(input.appId ? { [APP_ID_ENV]: input.appId } : {}),
        // The app's resolved data dir (APP_DATA_DIR_ENV's doc, sessions.ts) -
        // set only for an `app_run` spawn, beside the identity vars so it can
        // never be shadowed by the ambient environment.
        ...(input.appDataDir ? { [APP_DATA_DIR_ENV]: input.appDataDir } : {}),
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
    const preCompactCommand = preCompactCommandFor(configDefaults, { adapter: input.adapter, sandbox: input.sandbox })
    const permissionAllow = permissionAllowFor(configDefaults, {
      adapter: input.adapter,
      label: input.label,
      sandbox: input.sandbox,
    })
    const localStartOptions = async (startCwd: string, onActivity: () => void) => {
      const startConfigDir = resumeTarget?.configDir ?? adapterConfigDirFor(mintedSessionId)
      const adapterMcpServers = adapterMcpServersForStart()
      return {
        cwd: startCwd,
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
        ...(input.mode ? { mode: input.mode } : {}),
        ...(launchConfig.options ? { options: launchConfig.options } : {}),
        ...(launchConfig.wireModel ? { model: launchConfig.wireModel } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.posture !== undefined ? { posture: input.posture } : {}),
        ...(input.contextProfile ? { contextProfile: input.contextProfile } : {}),
        ...(authSpec ? { auth: authSpec } : {}),
        ...(adapterMcpServers ? { mcpServers: adapterMcpServers } : {}),
        ...(input.permissionHold ? { permissionHold: true } : {}),
        ...(input.commandSandbox ? { commandSandbox: input.commandSandbox } : {}),
        // App boundary (computed above from `appBoundary`). An app-boundaried
        // spawn is refused any worktree today (`app_boundary_worktree`), so
        // the async branch never carries one, but the zones still ride
        // through here so the two branches cannot diverge if that changes.
        ...(boundaryFsZones ? { fsZones: boundaryFsZones } : {}),
        ...(boundaryIsolateContext ? { isolateHostContext: true } : {}),
        // Projected PreCompact hook (`defaults.nativeHooks`), local
        // claude-code only: this helper never serves a sandbox spawn, the
        // resolver still checks so the rule lives in one place.
        ...(preCompactCommand ? { preCompactCommand } : {}),
        // Per-label permission grants (`defaults.permissionGrants`).
        ...(permissionAllow ? { permissionAllow } : {}),
        env: await localSpawnEnv(startConfigDir),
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
    // Start the local driver with `localStartOptions`, shared by both
    // branches for the same reason. `resumed` is true only when the adapter
    // accepted the resume id: same "not found" retry as `session_restart`
    // (session-restart-core.ts) — the adapter rejected the resume id, or its
    // transport died mid-load, so the stored conversation couldn't be
    // rehydrated, and one fresh-spawn retry is strictly better than failing
    // the whole start. Never retried without a resume id (that would just
    // loop the original error).
    const startLocalAgentSession = async (
      startArgs: Awaited<ReturnType<typeof localStartOptions>>,
    ): Promise<{ agentSession: AgentSessionLike; resumed: boolean }> => {
      try {
        return { agentSession: await resolved!.startSession(startArgs), resumed: !!resumeTarget }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (
          !resumeTarget ||
          !(RESUME_ID_REJECTED_RE.test(msg) || RESUME_CONNECTION_LOST_RE.test(msg))
        ) {
          throw err
        }
        const { resumeSessionId: _dropped, ...freshStartArgs } = startArgs
        const agentSession = await resolved!.startSession({
          ...freshStartArgs,
          configDir: adapterConfigDirFor(mintedSessionId),
        })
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
        input.commandSandbox ?? (boundaryFsZones ? "workspace" : undefined),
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
    // Explicit board pin (`agent_start.boardId`) → `meta.boardId` on the
    // descriptor — the task ledger's board resolution reads it BEFORE the
    // lineage walk (see `resolveBoardId` in task-ledger.ts). Rides the
    // generic `meta` hint map so future spawn-time hints need no new field.
    // Always present: every spawn records at least its resolved `role`.
    const spawnDescriptorMeta = (): Record<string, string> => ({
      ...(input.boardId ? { boardId: input.boardId } : {}),
      ...(input.anonymousCaller ? { anonymous: "claude-code" } : {}),
      ...workflowOwnerMeta(input.workflowOwner),
      ...(appBoundary ? boundaryMeta(appBoundary) : {}),
      // The app whose own agent this is (`app_run`): its requires.apps tool grants apply.
      ...(input.appId ? { [APP_AGENT_META_KEY]: input.appId } : {}),
      // The app data dir this spawn was handed (`app_run`): a restart or a
      // continue-fresh re-asserts APP_DATA_DIR_ENV from it (the meta twin of
      // the env var, never caller-supplied).
      ...(input.appDataDir ? { [APP_DATA_DIR_META_KEY]: input.appDataDir } : {}),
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
        ...(recordedOperator && recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}),
        ...resumeLineageFields,
        onCancel: () => provisionAbort.abort(),
        workspaceSlug: resolvedSlug,
        cwd,
        adapterSlug: input.adapter,
        adapterConfigDir: adapterConfigDirFor(mintedSessionId),
        harness: input.harness ?? input.adapter,
        ...(worktreeAutoProvisioned ? { worktreeAutoProvisioned: true } : {}),
        ...(resolved?.routeSelection !== undefined
          ? { routeSelection: resolved.routeSelection }
          : {}),
        ...adapterProviderField(input.adapter, resolved?.authDescriptor?.provider, descriptorRoute?.gateway),
        ...(resolved?.authDescriptor?.modelDerivedApiKey !== undefined
          ? { modelDerivedApiKey: resolved.authDescriptor.modelDerivedApiKey }
          : {}),
        ...(input.model ? { model: input.model } : defaultModel ? { model: defaultModel } : {}),
        ...(input.mode ? { mode: input.mode } : {}),
        ...(input.effort ? { effort: input.effort as EffortLevel } : {}),
        ...(input.posture !== undefined ? { posture: input.posture } : {}),
        ...(descriptorRoute ? { route: descriptorRoute } : {}),
        ...(input.contextProfile ? { contextProfile: input.contextProfile } : {}),
        ...(accessProfileEcho ? { accessProfile: accessProfileEcho } : {}),
        ...(accessSlotOf(accessProfileEcho, accessSlotByProfile)),
        ...(resumeLabel ? { label: resumeLabel } : {}),
        // CRASH RESUME - the task this session works on: the correlation key
        // a later relaunch names to resume THIS session's checkpoint.
        ...(resumeTaskId ? { taskId: resumeTaskId } : {}),
        ...(initialTitle ? { title: initialTitle } : {}),
        ...(descriptorMcpServers ? { mcpServers: descriptorMcpServers } : {}),
        ...(spawnDefaults.skills.length > 0 ? { skills: spawnDefaults.skills } : {}),
        ...(sessionSkills.length > 0 ? { sessionSkills } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(attachDecision.detached || input.detached ? { detached: true } : {}),
        ...(input.remoteParent ? { remoteParent: input.remoteParent } : {}),
        ...(input.credentialRelay ? { credentialRelay: input.credentialRelay } : {}),
        ...(notifyParentOnCrash ? { notifyParentOnCrash: true } : {}),
        ...(input.sentinel === false ? { sentinelAutoWatch: false } : {}),
        meta: spawnDescriptorMeta(),
        ...(reactionStamp ? { origin: reactionStamp.origin } : input.origin ? { origin: input.origin } : {}),
        depth: recordedDepth,
        ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
        ...(input.costBudget !== undefined ? { costBudget: input.costBudget } : {}),
        contextContinuity: resolvedContextContinuity,
        ...(input.restartPolicy ? { restartPolicy: input.restartPolicy } : {}),
        ...(turnRetryInput ? { turnRetry: resolveTurnRetryPolicy(turnRetryInput) } : {}),
        ...(input.modelPolicy ? { modelPolicy: input.modelPolicy } : {}),
        ...(Object.keys(clerkHook).length > 0 ? { clerkHook } : {}),
        ...(input.trace !== undefined ? { trace: input.trace } : {}),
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
        ...(input.permissionHold ? { permissionHold: true } : {}),
        // System-prompt text, carried on the row so restart/lazy-resume can
        // re-apply it on the same channel decision (channel or prefix).
        ...(input.appendSystemPrompt !== undefined
          ? { appendSystemPrompt: input.appendSystemPrompt }
          : {}),
        ...(input.keepAlive ? { keepAlive: true } : {}),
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
      if (boundaryWarnings.length > 0) registry.emitHarnessWarning(pendingDesc.id, boundaryWarnings, input.label)
      if (input.harnessWarnings?.length) registry.emitHarnessWarning(pendingDesc.id, input.harnessWarnings, input.label)
      // Anything from here to the early return must never throw past this
      // point without settling the row it just registered — otherwise the
      // outer catch below would report `agent_spawn_failed` to the ORIGINAL
      // caller while leaving an orphaned "starting" placeholder no one will
      // ever resolve.
      try {
        bindOrchestratorLifecycle?.(pendingDesc.id)
        if (input.notifyUrl && webhookNotifier) {
          webhookNotifier.register(pendingDesc.id, input.notifyUrl, input.notifySecret)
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
      const baseCwd = cwd, hookEnv = await commandGuardHookEnv(mintedSessionId) // setup hooks get the guard PATH
      void (async () => {
        let outcome: Awaited<ReturnType<WorktreeProvisioner>>
        try {
          outcome = await trackWorktreeProvision(
            { sessionId: mintedSessionId, cwd: baseCwd, ...(input.label ? { label: input.label } : {}) },
            () =>
              provisionWorktree({
                cwd: baseCwd,
                adapter: input.adapter,
                ...(worktreeRequest.slug ? { slug: worktreeRequest.slug } : {}),
                ...(worktreeRequest.base ? { base: worktreeRequest.base } : {}),
                ...(input.label ? { labelHint: input.label } : {}),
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
          const dupe = findWorktreeLabelCwdCollision(registry, pendingDesc.id, input.label, finalCwd)
          const asyncCollisionCheck: SpawnAdmissionCheck = {
            stage: "worktree-collision-async",
            ...(dupe ? { collisionSessionId: dupe.id } : {}),
            label: input.label ?? "",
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
          provisionAbort.signal.throwIfAborted()
          if (preparation) {
            pendingDesc.worktreeAutoProvisioned = false
            registry.bindWorktreePreparation(pendingDesc.id, () => provisionAbort.abort())
            preparation.start(provisionAbort.signal, state => {
              registry.reportWorktreePreparation(pendingDesc.id, state)
            })
          }
          const effectiveCommandSandbox = await localCommandSandbox(finalCwd)
          if (effectiveCommandSandbox) pendingDesc.commandSandbox = effectiveCommandSandbox
          const { agentSession, resumed } = await startLocalAgentSession(
            await localStartOptions(finalCwd, () => registry.pulseActivity(pendingDesc.id)),
          )
          if (resumed) Object.assign(pendingDesc, resumedLineageFields())
          let asyncPrompt = effectivePrompt
          if (input.posture !== undefined) {
            const resolution = resolvePosture(input.posture, agentSession.availableModes ?? [])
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
                  configDir: adapterConfigDirFor(mintedSessionId),
                })
            : undefined
          registry.settlePendingAgent(pendingDesc.id, {
            ok: true,
            agentSession,
            cwd: finalCwd,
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
            ...(asyncPrompt ? { initialPromptSystem: composedPreamble(asyncPrompt, input.prompt) } : {}),
          })
        } catch (err) {
          if (preparation) provisionAbort.abort()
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
      const provisionCwd = cwd, hookEnv = await commandGuardHookEnv(mintedSessionId) // setup hooks get the guard PATH
      try {
        outcome = await trackWorktreeProvision(
          { sessionId: mintedSessionId, cwd: provisionCwd, ...(input.label ? { label: input.label } : {}) },
          () =>
            provisionWorktree({
              cwd: provisionCwd,
              adapter: input.adapter,
              ...(worktreeRequest.slug ? { slug: worktreeRequest.slug } : {}),
              ...(worktreeRequest.base ? { base: worktreeRequest.base } : {}),
              ...(input.label ? { labelHint: input.label } : {}),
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
        cwd = outcome.cwd
        // WP-H: refuse rather than fork a second driver process into a
        // worktree another LIVE session already occupies under the same
        // label — see `findWorktreeLabelCwdCollision`'s doc. Runs BEFORE
        // `startSession` below, so the duplicate is never actually started;
        // the caller gets the existing session's descriptor back instead,
        // exactly like an idempotency-key dedupe.
        const dupe = findWorktreeLabelCwdCollision(registry, mintedSessionId, input.label, cwd)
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
        if (outcome.preparation) {
          worktreeAutoProvisioned = false
          syncPreparationAbort = new AbortController()
          outcome.preparation.start(syncPreparationAbort.signal, state => {
            syncPreparationState = state
            registry.reportWorktreePreparation(mintedSessionId, state)
          })
        }
      }
    }
    // The registry doesn't assign a session id until `spawnAgent`
    // returns below, but `onActivity` can start firing as soon as
    // `startSession` connects — this box lets the closure defer
    // pulsing until the id is known, dropping any pre-spawn activity.
    let liveSessionId: string | undefined

    let agentSession: AgentSessionLike
    let commandPreview: string | undefined
    let readUsage: (() => Promise<import("./accounts/usage.js").UsageReadResult | null>) | undefined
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

    // Global `defaults.sandbox.checkpoint` → per-spawn `agent_start.
    // sandboxCheckpoint` resolution — see `resolveSandboxCheckpointConfig`.
    // Computed here (rather than inside `bootSandboxAgentSession`) so it can
    // feed BOTH the workspace-checkout plan's `checkpointRefPrefix` and the
    // checkpoint/delivery wiring below from one resolved value.
    const checkpointConfig = resolveSandboxCheckpointConfig(configDefaults?.sandbox?.checkpoint, input.sandboxCheckpoint)

    if (input.sandbox !== undefined) {
      // BOX-LOGIN BRIDGE declaration for this spawn — the matching external
      // surface's `boxLogin`, or undefined for any bearer/api-key spawn (see
      // `boxLoginDeclFor`). Resolved ONCE here so the boot below and the auth
      // block it stamps agree on the same declaration.
      const boxLogin = boxLoginDeclFor(resolved?.authDescriptor, authSpec, authEcho?.provider)
      // Register the row NOW: `bootSandboxAgentSession` can spend minutes in
      // box create / workspace clone / inner `agent_start`, and a caller
      // polling `session_list` must see the spawn as `starting` during that
      // whole window instead of nothing at all. `registry.spawnAgent` below
      // adopts this same row once the driver session exists.
      // Killing the placeholder mid-boot aborts the boot: the phases below
      // check this signal and a cancelled boot tears its box down instead of
      // registering a session.
      sandboxRepoRoot = cwd
      const bootAbort = new AbortController()
      const pendingSandbox = registry.spawnAgentPending({
        id: mintedSessionId,
        ...(recordedOperator ? { operator: recordedOperator } : {}),
        ...(recordedOperator && recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}),
        workspaceSlug: resolvedSlug,
        cwd,
        adapterSlug: input.adapter,
        harness: input.harness ?? input.adapter,
        depth: recordedDepth,
        provisioningPhase: "sandbox",
        onCancel: () => bootAbort.abort(),
        ...(input.label ? { label: input.label } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
        ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
        ...(input.costBudget !== undefined ? { costBudget: input.costBudget } : {}),
      })
      sandboxPendingId = pendingSandbox.id
      // CREDENTIAL RELAY allowlist: the host profiles this box session's
      // NESTED spawns may bill. Only an orchestrator that can reach
      // `agent_start` gets one: its own resolved profile, the operator's
      // shared profiles and an explicit `access.delegateProfileRefs`.
      const delegatedProfileRefs: string[] = []
      if (
        sandboxOrchestratorForward === true ||
        (typeof sandboxOrchestratorForward === "object" &&
          (sandboxOrchestratorForward.tools === undefined ||
            sandboxOrchestratorForward.tools.includes("agent_start")))
      ) {
        for (const ref of [
          accessProfileEcho?.profileRef,
          ...(configDefaults?.spawn?.sharedProfiles ?? []),
          ...(input.access?.delegateProfileRefs ?? []),
        ]) {
          if (ref !== undefined && ref !== "" && !delegatedProfileRefs.includes(ref)) delegatedProfileRefs.push(ref)
        }
      }
      const booted = await bootSandboxAgentSession({
        sandbox: input.sandbox,
        resolveSandboxProvider,
        adapter: input.adapter,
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
        ...(input.sandboxCheckpointRestore !== undefined ? { checkpointSnapshot: input.sandboxCheckpointRestore } : {}),
        // controllers half of the #1647 pairing: the caller's EXPLICIT slug
        // rides the bridge so the TARGET daemon resolves it against ITS
        // registry (and fails loudly there when it can't). Undefined for
        // an implicit slug — the target then deals in `cwd`/active default
        // exactly as before (and the top-level no-identity guard already
        // refused the whole spawn before this point).
        ...(explicitWorkspaceSlug ? { workspaceSlug: input.workspaceSlug } : {}),
        // The host's own resolved `cwd` — valid as-is for a same-machine
        // provider (`local`); a genuinely remote box (e2b/Box) has its own,
        // disjoint filesystem (AIP-36 `mounts`, out of scope here — see the
        // plan's "local MCP servers unreachable from sandbox" risk, which
        // applies equally to bare filesystem paths). `bootSandboxAgentSession`
        // uses `explicitCwd` below to tell "the caller asked for THIS path"
        // apart from "cwd resolution defaulted to the host's active
        // workspace" — only the latter gets silently replaced by the
        // provider's own `defaultCwd` (e.g. e2b/Box's `/home/user`).
        cwd,
        explicitCwd: explicitCwd && boxCwdRequest === undefined,
        ...(boxCwdRequest !== undefined ? { boxCwdRequest } : {}),
        ...(descriptorMcpServers ? { mcpServers: descriptorMcpServers } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.posture !== undefined ? { posture: input.posture } : {}),
        ...(input.label ? { label: input.label } : {}),
        // A fresh box has neither the host's named profiles nor its keychain.
        // Forward the already-resolved credential when the caller selected a
        // profile; raw explicit auth remains supported for existing callers.
        ...(authSpec ? { auth: sandboxAuthFromResolved(authSpec, authEcho) } : input.auth ? { auth: input.auth } : {}),
        // BOX-LOGIN BRIDGE: the file-based login this spawn bills through
        // must exist INSIDE the box before its own fail-loud verify runs —
        // see `box-login-bridge.ts`. Absent for every bearer/api-key spawn.
        ...(boxLogin ? { boxLogin } : {}),
        ...(boxLogin && authSpec?.loginHome !== undefined ? { hostLoginHome: authSpec.loginHome } : {}),
        // PLAN-C — the resolved spec rides along so `env.autoPassthrough`
        // can inject the credential's env-var NAME into `env.passthrough`
        // (never the value) before the box boots.
        ...(authSpec ? { authSpec } : {}),
        ...(accessProfileEcho ? { authProfileRef: accessProfileEcho.profileRef } : {}),
        ...(descriptorRoute ? { route: descriptorRoute } : {}),
        ...(input.appServe ? { appServe: input.appServe } : {}),
        ...(input.preflight && input.preflight.length > 0 ? { preflight: input.preflight } : {}),
        ...(configDefaults?.sandbox?.preflight?.probes?.length
          ? { preflightRegistry: buildPreflightRegistry(configDefaults.sandbox.preflight.probes) }
          : {}),
        ...(input.agentStartTimeoutMs !== undefined ? { agentStartTimeoutMs: input.agentStartTimeoutMs } : {}),
        ...(input.ladderCapacityWaitBudgetMs !== undefined
          ? { capacityWaitBudgetMs: input.ladderCapacityWaitBudgetMs }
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
              ...(input.worktree === false
                ? { worktree: false as const }
                : normalizeWorktreeField(input.worktree) !== undefined
                  ? { worktree: normalizeWorktreeField(input.worktree) }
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
        ...(input.sandbox !== undefined ? { role: role.name } : {}),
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
        // The boot never produced a session: remove the placeholder so the
        // failure path looks exactly like it did before the placeholder
        // existed (no orphaned `starting` row).
        registry.forget(pendingSandbox.id)
        sandboxPendingId = undefined
        return finish(booted)
      }
      // Belt and braces for a kill that landed between the boot's final
      // cancellation check and this point: never adopt a row that is no
      // longer `starting`, and never leave its box running.
      const liveRow = registry.get(mintedSessionId)
      if (bootAbort.signal.aborted || liveRow === undefined || liveRow.status !== "starting") {
        await booted.agentSession.close().catch(() => undefined)
        registry.forget(mintedSessionId)
        sandboxPendingId = undefined
        return finish({
          ok: false,
          code: "sandbox_boot_cancelled",
          message:
            `agent_start: sandbox boot cancelled because session "${mintedSessionId}" was ` +
            "ended while it was still starting",
        })
      }
      agentSession = booted.agentSession
      // Remember (in memory only) what auth the box was handed, so a restart
      // re-sends exactly that, or nothing (#3071). A host-resolved spec is
      // re-resolved by the restart itself, so only the raw/none case is kept.
      if (!authSpec) recordSandboxSpawnAuth(mintedSessionId, input.auth)
      commandPreview = booted.commandPreview
      sandboxId = booted.sandboxId
      sandboxProvider = booted.provider
      sandboxEgressIp = booted.egressIp
      sandboxProviderChoice = booted.choice
      sandboxConfig = booted.sandboxConfig
      sandboxTeardown = booted.sandboxTeardown
      sandboxPauseAfterIdleMs = booted.pauseAfterIdleMs
      sandboxDeliveryTarget = booted.deliveryTarget
      sandboxPorts = booted.sandboxPorts
      appServe = booted.appServe
      sandboxSourceNotices = [...sandboxSourceNotices, ...(booted.notices ?? [])]
      if (booted.warnings?.length) {
        spawnWarnings.push(...booted.warnings)
        sandboxSourceNotices.push(...booted.warnings)
      }
      if (isDeviceSandboxTarget(input.sandbox)) {
        // BOOTSTRAP P7a — persist the controller→host id mapping. The proxy's
        // `sessionId` is the HOST's own session id (the inner `agent_start`'s
        // descriptor); an older host that returns no usable id leaves the
        // fields unset — everything downstream tolerates absence.
        hostSessionId = booted.agentSession.sessionId
        if (typeof hostSessionId === "string" && hostSessionId.length === 0) {
          hostSessionId = undefined
        }
        hostFingerprint =
          booted.deviceFingerprint ?? deviceTargetFromSpec(input.sandbox) ?? undefined
      }
      // The box may have gotten a DIFFERENT cwd than the host resolved
      // above (the provider's own `defaultCwd`, when the caller passed no
      // explicit `cwd` — see `bootSandboxAgentSession`) — reflect that on
      // the descriptor below, not the host path nothing actually used.
      cwd = booted.cwd
    } else {
      // `resolved` is guaranteed non-null here — the `input.sandbox ===
      // undefined` branch above already returned `adapter_not_found`
      // otherwise.
      //
      commandSandbox = await localCommandSandbox(cwd)
      // The adapter lists the gateway's tools while it starts, before the
      // descriptor below exists: stage what the gateway reads for this
      // caller until it is registered (spawning-caller-context.ts).
      unstageSpawningCaller = stageSpawningCaller(mintedSessionId, {
        meta: spawnDescriptorMeta(),
        ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}),
        ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}),
      })
      const localStart = await startLocalAgentSession(
        await localStartOptions(cwd, () => {
          if (liveSessionId) registry.pulseActivity(liveSessionId)
        }),
      )
      agentSession = localStart.agentSession
      // The adapter accepted the resume id — the conversation continues.
      // Claimed only here (not up front) so a fallback fresh spawn never
      // wears a phantom `resumeVia` (resume-honesty).
      if (localStart.resumed) resumeLineageFields = resumedLineageFields()
      // A harness that advertises a matching ACP mode gets the canonical
      // posture as a real boundary before the initial prompt is sent. When no
      // native mode exists, the initial prompt carries the advisory preamble;
      // with no initial prompt there is no system-prompt channel to inject.
      if (input.posture !== undefined) {
        const resolution = resolvePosture(
          input.posture,
          agentSession.availableModes ?? [],
        )
        if (resolution.kind === "native" && agentSession.setSessionMode) {
          await agentSession.setSessionMode(resolution.mode.id)
        } else if (
          resolution.kind === "prompt" &&
          effectivePrompt &&
          typeof effectivePrompt === "string"
        ) {
          effectivePrompt = `${resolution.preamble}\n\n${effectivePrompt}`
        }
      }
      commandPreview = resolved!.commandPreview
      if (resolved!.readUsage) {
        const startedSession = agentSession
        readUsage = () =>
          resolved!.readUsage!(startedSession.sessionId, {
            cwd,
            configDir: adapterConfigDirFor(mintedSessionId),
          })
      }
    }

    const defaultModel = resolved?.defaultModel
    // A connect-time model-apply rejection means the live session is NOT on the
    // requested model. Record it on the descriptor (plus a visible warning) and
    // prefer whatever model the adapter actually reports, instead of letting
    // the descriptor and every usage_snapshot keep claiming the request.
    const mismatch = modelApplyMismatch({
      ...(agentSession.modelApplyRejection ? { rejection: agentSession.modelApplyRejection } : {}),
      ...(agentSession.availableConfigOptions
        ? { availableConfigOptions: agentSession.availableConfigOptions }
        : {}),
    })
    const mismatchWarnings: string[] = mismatch ? [modelApplyWarning(mismatch)] : []
    if (mismatch) spawnWarnings.push(...mismatchWarnings)
    // The adapter-reported fallback can itself sit outside the attached
    // profile's allow-list (the spawn gate validated the REQUESTED model). Do
    // not silently bill past the contract: surface it as a warning.
    if (mismatch?.reportedModel && accessProfileEcho) {
      const profile = await getAuthProfile(accessProfileEcho.profileRef)
      if (
        profile &&
        !profileAllowsModelId(profile, mismatch.reportedModel, {
          ...(descriptorRoute?.gateway ? { route: descriptorRoute.gateway } : {}),
        })
      ) {
        mismatchWarnings.push(
          `[model] adapter is running "${mismatch.reportedModel}", which auth profile ` +
            `"${profile.id}" does not allow; this session may bill outside the profile's curation.`,
        )
        spawnWarnings.push(mismatchWarnings.at(-1)!)
      }
    }
    // The daemon-composed part of the initial prompt (role disposition +
    // lineage line + AGENTS.md + posture) sits AHEAD of the caller's own
    // `prompt`. Recover it now that `effectivePrompt` is final so it can be
    // recorded as a SYSTEM turn on the daemon's event stream (see
    // `composedPreamble`) — the adapter still receives the single
    // concatenated `effectivePrompt`, unchanged.
    const initialSystemPrompt = composedPreamble(effectivePrompt, input.prompt)
    const desc = registry.spawnAgent({
      id: mintedSessionId,
      ...(recordedOperator ? { operator: recordedOperator } : {}),
      ...(recordedOperator && recordedOperatorDigest ? { operatorDigest: recordedOperatorDigest } : {}),
      ...(callerToolDenyGrants ? { toolDenyGrants: callerToolDenyGrants } : {}),
      ...(callerExposedToolOptIn ? { exposedToolOptIn: callerExposedToolOptIn } : {}),
      ...resumeLineageFields,
      ...(input.replaces ? { replaces: input.replaces } : {}),
      workspaceSlug: resolvedSlug,
      cwd,
      agentSession,
      adapterSlug: input.adapter,
      adapterConfigDir: adapterConfigDirFor(mintedSessionId),
      ...(worktreeAutoProvisioned ? { worktreeAutoProvisioned: true } : {}),
      ...(resolved?.resumable !== undefined ? { resumable: resolved.resumable } : {}),
      ...(resolved?.nativeTerminalResume !== undefined
        ? { nativeTerminalResume: resolved.nativeTerminalResume }
        : {}),
      ...(resolved?.nativeHooks !== undefined && resolved.nativeHooks.length > 0
        ? { nativeHooks: resolved.nativeHooks }
        : {}),
      harness: input.harness ?? input.adapter,
      ...(resolved?.routeSelection !== undefined
        ? { routeSelection: resolved.routeSelection }
        : {}),
      ...adapterProviderField(input.adapter, resolved?.authDescriptor?.provider, descriptorRoute?.gateway),
      ...(resolved?.authDescriptor?.modelDerivedApiKey !== undefined
        ? { modelDerivedApiKey: resolved.authDescriptor.modelDerivedApiKey }
        : {}),
      ...(mismatch
        ? mismatch.reportedModel
          ? { model: mismatch.reportedModel, activeModel: mismatch.reportedModel }
          : {}
        : input.model
          ? { model: input.model }
          : defaultModel
            ? { model: defaultModel }
            : {}),
      ...(mismatch ? { modelApplyRejection: mismatch.rejection } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.effort ? { effort: input.effort as EffortLevel } : {}),
      ...(input.posture !== undefined ? { posture: input.posture } : {}),
      ...(descriptorRoute ? { route: descriptorRoute } : {}),
      ...(input.contextProfile ? { contextProfile: input.contextProfile } : {}),
      ...(accessProfileEcho ? { accessProfile: accessProfileEcho } : {}),
      ...(accessSlotOf(accessProfileEcho, accessSlotByProfile)),
      ...(input.wait && effectivePrompt ? {} : effectivePrompt ? { initialPrompt: effectivePrompt } : {}),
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
      ...(input.appendSystemPrompt !== undefined
        ? { appendSystemPrompt: input.appendSystemPrompt }
        : {}),
      ...(bundleIds.length > 0 ? { bundles: bundleIds } : {}),
      // Parent attribution + depth. Set for spawns that arrived via the
      // scoped sub-gateway (WP4, parent from token) OR carry a trusted-loopback
      // `parentSessionId` lineage hint on the anonymous root path (WP-R1). A
      // plain root spawn with no hint stays parentless at depth 0. `depth` is
      // the scope-derived depth for a scoped spawn, else the hint parent's
      // `depth + 1` — see `recordedDepth`.
      ...(parentSessionId ? { parentSessionId } : {}),
      ...(attachDecision.detached || input.detached ? { detached: true } : {}),
      ...(input.remoteParent ? { remoteParent: input.remoteParent } : {}),
      ...(input.credentialRelay ? { credentialRelay: input.credentialRelay } : {}),
      ...(notifyParentOnCrash ? { notifyParentOnCrash: true } : {}),
      meta: spawnDescriptorMeta(),
      ...(reactionStamp ? { origin: reactionStamp.origin } : input.origin ? { origin: input.origin } : {}),
      depth: recordedDepth,
      ...(commandPreview ? { commandPreview } : {}),
      ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
      ...(input.costBudget !== undefined ? { costBudget: input.costBudget } : {}),
      contextContinuity: resolvedContextContinuity,
      ...(input.restartPolicy ? { restartPolicy: input.restartPolicy } : {}),
      ...(turnRetryInput ? { turnRetry: resolveTurnRetryPolicy(turnRetryInput) } : {}),
      ...(input.modelPolicy ? { modelPolicy: input.modelPolicy } : {}),
      ...(Object.keys(clerkHook).length > 0 ? { clerkHook } : {}),
      ...(readUsage ? { readUsage } : {}),
      ...(input.trace !== undefined ? { trace: input.trace } : {}),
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
      ...(sandboxDeliveryTarget && input.sandboxCheckpoint !== undefined
        ? { sandboxCheckpointOverride: input.sandboxCheckpoint }
        : {}),
      ...(sandboxId && input.preflight && input.preflight.length > 0 ? { preflight: input.preflight } : {}),
      ...(sandboxPorts ? { sandboxPorts } : {}),
      ...(appServe ? { appServe } : {}),
      ...(commandSandbox ? { commandSandbox } : {}),
      // Hold mode is a local-driver capability; a sandbox spawn proxies to the
      // box's own daemon, which handles permissions there.
      ...(input.permissionHold && input.sandbox === undefined ? { permissionHold: true } : {}),
      ...(input.keepAlive ? { keepAlive: true } : {}),
    })
    // The placeholder (if any) is now the live row: `spawnAgent` adopted it in
    // place, so the error path must not try to remove it as an orphan.
    if (syncPreparationAbort) {
      const controller = syncPreparationAbort
      registry.bindWorktreePreparation(desc.id, () => controller.abort())
      if (syncPreparationState) registry.reportWorktreePreparation(desc.id, syncPreparationState)
      syncPreparationAbort = undefined
    }
    sandboxPendingId = undefined
    // The registry now serves this caller's context itself.
    unstageSpawningCaller()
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
    if (boundaryWarnings.length > 0) registry.emitHarnessWarning(desc.id, boundaryWarnings, input.label)
    if (input.harnessWarnings?.length) registry.emitHarnessWarning(desc.id, input.harnessWarnings, input.label)
    if (mismatchWarnings.length > 0) registry.emitHarnessWarning(desc.id, mismatchWarnings, input.label)
    for (const notice of sandboxSourceNotices) registry.recordNotice(desc.id, notice)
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
    // Bind the scope-token's lifetime to the child session — once
    // it exits, the token is revoked so it can't outlive its child.
    bindOrchestratorLifecycle?.(desc.id)
    // Per-session webhook: register if notifyUrl was supplied and
    // the notifier is wired. Unregistered on session:exited by the
    // gateway's session-event bus handler.
    if (input.notifyUrl && webhookNotifier) {
      webhookNotifier.register(desc.id, input.notifyUrl, input.notifySecret)
    }
    // wait mode: block until the first turn completes, then return
    // the descriptor with cleaned output appended.
    if (input.wait && effectivePrompt) {
      try {
        await registry.sendPrompt(desc.id, effectivePrompt, {
          ...(initialSystemPrompt ? { system: initialSystemPrompt } : {}),
        })
      } catch (err) {
        // The row was adopted by `registry.spawnAgent` above. A failed first
        // prompt dial (the box's `agent_prompt`) must not leave a live-looking
        // session whose turn never arrived; kill it so the box is released
        // and the caller gets the failure, not a stranded row.
        registry.kill(desc.id)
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
    unstageSpawningCaller()
    // A sandbox boot that threw before `spawnAgent` adopted the placeholder
    // must not leave a `starting` row behind: this is the same shape as the
    // pre-placeholder failure path (no row at all).
    if (sandboxPendingId !== undefined) {
      registry.forget(sandboxPendingId)
      sandboxPendingId = undefined
    }
    // A spawn that failed before its row went live must not leave the
    // credential minted for it (a live row keeps its own).
    if (!registry.get(mintedSessionId)) {
      revokeSessionTokens(mintedSessionId)
      void releaseSecretSession(mintedSessionId)
    }
    return finish({
      ok: false,
      code: err instanceof SecretSessionOpenError ? "secrets_open_failed" : "agent_spawn_failed",
      message: `agent_start: spawn failed — ${
        err instanceof Error ? err.message : String(err)
      }`,
    })
  } finally {
    syncPreparationAbort?.abort()
  }
}

/**
 * Impure signal for the primary-checkout guard: is `cwd` inside the PRIMARY
 * checkout of a git repo, i.e. the clone itself rather than a linked worktree?
 * True when git's per-tree dir equals the repo's common dir (a linked worktree
 * has its own dir under `<common>/worktrees/`). Anything else — not a repo,
 * git missing, an error — is `false`: the guard is advisory, never a blocker.
 */
async function isPrimaryCheckout(cwd: string): Promise<boolean> {
  const { execFile } = await import("node:child_process")
  const { resolve } = await import("node:path")
  return await new Promise<boolean>(done => {
    execFile(
      "git",
      ["-C", cwd, "rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return done(false)
        const [gitDir, commonDir] = stdout.trim().split("\n")
        done(
          gitDir !== undefined && commonDir !== undefined && resolve(gitDir) === resolve(commonDir),
        )
      },
    )
  })
}

/**
 * Impure signal for `decideWorktreeIsolation`: is `cwd` a SHARED, DIRTY
 * working tree the spawn would edit in place? True only when the tree has
 * uncommitted changes AND is not a daemon-provisioned worktree (which is
 * isolated by construction — its whole point is that the child edits it).
 *
 * Robust by design: a `cwd` outside any git repo, or a `git` that isn't on
 * PATH / errors, yields `false` (nothing to warn about) rather than throwing —
 * the warning is advisory, never a spawn blocker. Untracked files count as
 * dirty (bare `status --porcelain` reports them), matching the intuition that
 * a checkout with new untracked work is "in use".
 */
async function isSharedDirtyCwd(cwd: string): Promise<boolean> {
  // A daemon-provisioned worktree (carries a provision marker ⇒ `worktreeId`)
  // is isolated ground the child is meant to own — never "shared". A bare
  // `git worktree add` tree has no marker, so it (like the primary checkout)
  // is treated as shared. Sync, filesystem-only — no subprocess.
  const identity = resolveWorktreeIdentity(cwd)
  if (identity?.worktreeId !== undefined) return false
  const { spawn } = await import("node:child_process")
  return await new Promise<boolean>(resolve => {
    let stdout = ""
    let settled = false
    const done = (v: boolean) => {
      if (!settled) {
        settled = true
        resolve(v)
      }
    }
    const child = spawn("git", ["-C", cwd, "status", "--porcelain"], {
      shell: false,
    })
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8")
    })
    // git missing / cwd not a repo (spawn error or non-zero exit) ⇒ not a
    // shared dirty tree we can warn about; stay quiet.
    child.on("error", () => done(false))
    child.on("close", code => done(code === 0 && stdout.trim().length > 0))
  })
}

/**
 * Resolve brokered auth headers for any `mcpServers` entry that names a
 * `credentialRef`. The returned headers are merged ON TOP of the entry's
 * static `headers` (brokered wins on collision). Hook errors are non-fatal:
 * the entry is left unchanged and a warning is logged. Entries without a
 * `credentialRef` pass through untouched.
 */
async function resolveMcpCredentialHeaders(
  mcpServers: AcpMcpServer[] | undefined,
): Promise<AcpMcpServer[] | undefined> {
  if (!mcpServers || mcpServers.length === 0) return mcpServers

  const { resolveMcpCredentialHeaders: resolve } = getMcpCredentialDeps()
  if (!resolve) return mcpServers

  return Promise.all(
    mcpServers.map(async (entry) => {
      const ref = entry.credentialRef
      if (!ref) return entry

      let brokered: Record<string, string> | undefined
      try {
        brokered = await resolve({ credentialRef: ref })
      } catch (err) {
        console.warn(
          `[agent_start] credentialRef resolution failed for "${entry.name}" ` +
            `(${ref}): ${err instanceof Error ? err.message : String(err)}`,
        )
        return entry
      }

      if (!brokered || Object.keys(brokered).length === 0) return entry

      return {
        ...entry,
        headers: { ...entry.headers, ...brokered },
      }
    }),
  )
}

export type SandboxBootResult =
  | {
      ok: true
      agentSession: AgentSessionLike
      commandPreview: string
      sandboxId: string
      /** The cwd actually sent to the box's own `agent_start` — `opts.cwd`
       *  unchanged, UNLESS the caller passed no explicit cwd and the
       *  provider declared a `defaultCwd`, in which case this is that
       *  default. The caller stamps this (not `opts.cwd`) onto the host
       *  descriptor's own `cwd` so it reflects what the box actually got. */
      cwd: string
      /** Provider slug (e.g. `"e2b"`, `"local"`) — stamped onto the
       *  descriptor's `sandboxProvider` by the caller. For a composite
       *  provider (`auto`) this is the provider that ACTUALLY produced the
       *  box, never the requested composite slug. */
      provider: string
      /** How a composite provider chose that backend — stamped onto the
       *  descriptor's `sandboxProviderChoice`. Absent for a single-provider
       *  boot. */
      choice?: SandboxProviderChoice
      sandboxTeardown: SandboxLifecyclePolicy["teardown"]
      /** The spec's `lifecycle.pause_after_idle` window — stamped onto the
       *  descriptor's `sandboxPauseAfterIdleMs`. Absent when none declared. */
      pauseAfterIdleMs?: number
      /** The work branch checked out in the box — stamped onto the descriptor
       *  so a restart can deliver it. Absent only for `worktree: false`. */
      deliveryTarget?: SandboxDeliveryTarget
      sandboxPorts?: Record<number, string>
      /** WP3 — the in-box app-serve outcome (`input.appServe`), stamped onto
       *  the descriptor by the caller. Absent when no appServe was requested. */
      appServe?: SessionAppServeInfo
      /** BOOTSTRAP P7a — the paired host's REAL fingerprint, present only for
       *  a `device:<fp|name>` sandbox spawn (`BootedSandbox.device` — the
       *  device provider resolves a name target to its fingerprint at boot).
       *  Stamped onto the descriptor's `hostFingerprint` by the caller. */
      deviceFingerprint?: string
      /** The egress address the box leaves from (pool slot id + public IP),
       *  when the provider brokers one. Stamped onto the descriptor so a
       *  throttled turn on this box can cool the address down in the egress
       *  health ledger. */
      egressIp?: { slot: string; publicIp: string }
      /** Spawn-time explanations (derived remote, tar mode, …) the caller
       *  records on the new session. */
      notices?: string[]
      /** Advisory spawn-time warnings the caller returns on the spawn result
       *  (an ignored `cwd`, a `cwd` with no workspace remote to clone). */
      warnings?: string[]
      /** Non-secret sandbox config persisted for a later re-attach — the
       *  effective boot spec's config minus credentials, always carrying the
       *  stable `sessionHolder`. Stamped onto the descriptor by the caller. */
      sandboxConfig?: Record<string, unknown>
      /** The box daemon's own `resumeVia` when `resumeSessionId` was passed
       *  and the box's adapter actually rehydrated that conversation
       *  (`"resumed via ACP"`). Absent on a fresh spawn or a resume the box
       *  fell back from — never a silent claim of continuity. */
      resumeVia?: string
    }
  | {
      ok: false
      code:
        | "sandbox_provider_not_found"
        | "sandbox_boot_failed"
        | "sandbox_boot_cancelled"
        | "sandbox_reconnect_failed"
        | "sandbox_reuse_ambiguous"
        | "sandbox_reuse_workspace_mismatch"
        | "sandbox_proxy_failed"
        | "sandbox_app_serve_failed"
        | "sandbox_cwd_invalid"
        | "sandbox_workspace_setup_failed"
        | "sandbox_preflight_failed"
        | "sandbox_preflight_invalid"
        | "sandbox_spec_invalid"
        | "sandbox_egress_all_cooling"
        | "device_spawn_unreachable"
        | "device_offline"
      message: string
      details?: Record<string, unknown>
    }

/**
 * Rebuild `mcpServers` entries as the box daemon's own `agent_start` expects
 * them (`StartAgentArgs.mcpServers: McpServerMount[]`). A plain field-by-
 * field object literal (rather than forwarding `AcpMcpServer` values as-is)
 * because `McpServerMount` carries an index signature `AcpMcpServer` lacks —
 * and deliberately drops `credentialRef`: by the time a spawn reaches here,
 * `resolveMcpCredentialHeaders` has already resolved it into `headers` on
 * the HOST side, so the box would only re-attempt (and fail/warn on) a
 * broker it doesn't have.
 */
function toMcpServerMounts(entries: readonly AcpMcpServer[]): Array<{
  name: string
  transport: "stdio" | "http" | "sse"
  ref?: string
  headers?: Record<string, string>
  args?: string[]
  env?: Record<string, string>
}> {
  return entries.map(e => ({
    name: e.name,
    transport: e.transport,
    ...(e.ref !== undefined ? { ref: e.ref } : {}),
    ...(e.headers !== undefined ? { headers: e.headers } : {}),
    ...(e.args !== undefined ? { args: e.args } : {}),
    ...(e.env !== undefined ? { env: e.env } : {}),
  }))
}

/**
 * `installPackages` a sandbox spec already declares, normalized to non-empty
 * strings. `SandboxDefinition.config` is provider-opaque (`{}`) — the e2b/box
 * providers read `installPackages` defensively at boot, so the runtime reads
 * it defensively here too (no shape guarantee to lean on).
 */
function sandboxDeclaredInstallPackages(spec: SandboxSpec): string[] {
  const cfg = spec.config
  if (!("installPackages" in cfg) || !Array.isArray(cfg.installPackages)) return []
  const declared: string[] = []
  for (const entry of cfg.installPackages) {
    if (typeof entry === "string" && entry.length > 0) declared.push(entry)
  }
  return declared
}

/**
 * PLAN-C — `env.autoPassthrough` (opt-in). When the spec sets the flag AND the
 * spawn's own billing-credential resolution produced a credential (the same
 * `ResolvedAuthSpec` the driver applies), the credential's env-var NAME
 * (`setEnv`) is added to `spec.env.passthrough` so the value reaches the box
 * through the EXISTING passthrough mechanism (host secrets broker → box env).
 * Names only: the value itself is never read into this module — the broker is
 * probed for RESOLVABILITY only so a credential the host process cannot
 * actually supply degrades to a warning (the flag is a convenience, not a
 * contract — it must not turn an otherwise-working spawn into a boot
 * failure). Billing credential only: GITHUB_TOKEN and other business vars
 * stay the job of an explicit `env.passthrough` (union, deduped — the
 * caller's explicit entries are kept verbatim, never dropped). File-based
 * (`externalCredential`) logins inject no bearer anywhere, so they are
 * skipped: the box's CLI reads its OWN login file.
 *
 * The slug is probed here AND resolved again by `@agentproto/sandbox`'s
 * `resolveSandboxSecretsEnv` (via the same `secrets.resolver` below) — two
 * broker round-trips per auto-passthrough spawn. Deliberate: the probe must
 * run BEFORE the spec is finalized (injection is a spec edit, not an env
 * edit), while the second resolution is the sandbox package's own env build;
 * sharing the resolved value would mean caching a credential VALUE in this
 * module, which the name-only contract forbids. Acceptable while the broker
 * is a local/env read; revisit with a cache only if the broker ever becomes
 * network-backed.
 *
 * Keychain-only credentials: a profile-backed credential (`credentialRef`)
 * usually is NOT in the daemon env. `autoRef` (the profile's keychain slot)
 * is registered in `refs` under the credential's env-var name, so the layered
 * `resolve` finds it there and the box gets it anyway. An env value still
 * wins; an unresolvable name degrades to the same warning as before.
 */
export async function withSandboxAuthAutoPassthrough(
  spec: SandboxSpec,
  authSpec: ResolvedAuthSpec | undefined,
  secrets: {
    resolve: SandboxSecretResolver
    refs: Map<string, string>
    autoRef: string | undefined
  },
): Promise<SandboxSpec> {
  if (!spec.env?.autoPassthrough) return spec
  const declared = spec.env.passthrough ?? []
  const eligible =
    authSpec !== undefined &&
    authSpec.credential !== undefined &&
    authSpec.setEnv !== "" &&
    !authSpec.externalCredential
  if (!eligible) return spec
  const name = authSpec.setEnv
  if (declared.includes(name)) return spec
  if (secrets.autoRef !== undefined && !secrets.refs.has(name)) {
    secrets.refs.set(name, secrets.autoRef)
  }
  const resolvable = (await secrets.resolve(name)) !== null
  if (!resolvable) {
    console.warn(
      `[agent_start] sandbox env.autoPassthrough: the resolved billing credential env var ` +
        `"${name}" is not resolvable in the host process — not injecting it ` +
        "(the flag is a convenience, not a contract).",
    )
    return spec
  }
  return {
    ...spec,
    env: { ...spec.env, passthrough: [name, ...declared] },
  }
}

/**
 * `Sandbox boxes lose their template-baked `@agentproto/adapter-*` packages
 * the moment the boot-time CLI update replaces the global npm install. The
 * e2b/box providers already install `config.installPackages` in the SAME
 * `npm i -g` as the CLI update (and declaring a non-empty list re-enables the
 * boot install), but nothing on the runtime side ever declared them — so an
 * interactive `--sandbox e2b` spawn with a non-baked adapter failed with
 * "adapter could not be resolved". Inject the spawned adapter's own package
 * (plus `SANDBOX_ADAPTER_BOOT_PACKAGES` extras) ahead of boot. Purely
 * additive: a caller-declared pin for the adapter suppresses the `@latest`
 * injection (the caller's version wins), and a no-sandbox spawn never
 * reaches this path at all.
 */
function withSandboxAdapterPackages(spec: SandboxSpec, adapter: string): SandboxSpec {
  const declared = sandboxDeclaredInstallPackages(spec)
  const injected = sandboxAdapterBootPackages(adapter, declared)
  if (injected.length === 0) return spec
  return {
    ...spec,
    config: { ...spec.config, installPackages: [...injected, ...declared] },
  }
}

/**
 * PLAN-F — semantic `config.installHarnesses` slugs (AIP-36). Harness slugs the caller
 * wants pre-installed in the box BEYOND the spawned adapter #1232 already
 * auto-injects — the "spawn a second agent in this box without reinstalling"
 * case. Each slug expands to `@agentproto/adapter-<slug>@latest` plus its
 * `SANDBOX_ADAPTER_BOOT_PACKAGES` extras (see `sandboxInstallAdapterPackages`)
 * and merges into `config.installPackages` with dedupe, so caller-declared
 * pins keep winning. Order: the #1232 auto-injection, the caller's existing
 * `installPackages` pins (verbatim, relative order preserved), then the
 * `installHarnesses` expansions. Purely additive — a spec without the field
 * passes through unchanged.
 */
function withSandboxInstallHarnesses(spec: SandboxSpec): SandboxSpec {
  const slugs: string[] = []
  for (const slug of spec.config.installHarnesses ?? []) {
    if (typeof slug === "string" && slug.length > 0) slugs.push(slug)
  }
  if (slugs.length === 0) return spec
  const current = sandboxDeclaredInstallPackages(spec)
  const expanded = sandboxInstallAdapterPackages(slugs, current)
  if (expanded.length === 0) return spec
  return {
    ...spec,
    config: { ...spec.config, installPackages: [...current, ...expanded] },
  }
}

/**
 * Transport-class device-spawn failures worth ONE automatic retry — the E2E
 * channel to a paired host can flap (the Noise handshake succeeds, the NEXT
 * message never arrives; a revoked/tombstone close; a mid-stream reset), the
 * exact field-observed shape that surfaced as a bare `Request timed out`
 * after the whole MCP timeout, with no retry. These are all fast, retryable
 * transport faults, NOT the host daemon's own rejection of the spawn (e.g.
 * `adapter_not_found`), which must fail immediately without a retry. Matched
 * on the message because every hop (host-registry → device bridge → MCP
 * client) re-wraps the cause in a plain `Error`.
 */
const DEVICE_TRANSPORT_ERROR_RE =
  /device_unreachable|transport closed|handshake timed out|did not send hello|closed the channel after handshake|socket hang up|other side closed|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|fetch failed/i

/** See {@link DEVICE_TRANSPORT_ERROR_RE}. */
export function isDeviceTransportError(err: unknown): boolean {
  return DEVICE_TRANSPORT_ERROR_RE.test(err instanceof Error ? err.message : String(err))
}

/** Back-off between the two device-spawn attempts (one retry). */
const DEVICE_SPAWN_RETRY_DELAY_MS = 2_000

/**
 * Final failure of a device spawn after the retry budget is spent — carries
 * the target + attempt count so the caller can return a 4xx naming both.
 */
export class DeviceSpawnUnreachableError extends Error {
  readonly target: string
  readonly attempts: number
  constructor(target: string, attempts: number, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause)
    super(
      `agent_start: could not reach paired device "${target}" over its host channel after ` +
        `${attempts} attempt${attempts === 1 ? "" : "s"} — the host channel may be flapping; ` +
        `retry in a few seconds and check \`agentproto devices status ${target}\`. ` +
        `Last error: ${detail}`,
    )
    this.name = "DeviceSpawnUnreachableError"
    this.target = target
    this.attempts = attempts
  }
}

/** Target fingerprint/name of a `device:<target>` sandbox slug, else undefined. */
function deviceTargetOf(sandbox: string | SandboxSpecInput): string | undefined {
  const slug = typeof sandbox === "string" ? sandbox : sandbox.provider
  return slug.startsWith("device:") ? slug.slice("device:".length) : undefined
}

/**
 * Wrap a device spawn's E2E `host.start()` in ONE automatic retry with a
 * short back-off when the failure is transport-class (see
 * `isDeviceTransportError`). A non-transport failure (the host's own
 * `agent_start` rejecting the adapter, a bad model id, …) is rethrown
 * unchanged so it keeps its existing classification. On a spent budget the
 * failure is rethrown as a `DeviceSpawnUnreachableError` naming the target,
 * the attempts, and the retry guidance.
 */
async function startDeviceSessionWithRetry(
  host: SandboxAgentSessionHost,
  args: Parameters<SandboxAgentSessionHost["start"]>[0],
  target: string,
): Promise<Awaited<ReturnType<SandboxAgentSessionHost["start"]>>> {
  const attempts = 2
  let lastErr: unknown
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await host.start(args)
    } catch (err) {
      lastErr = err
      if (!isDeviceTransportError(err)) throw err
      if (attempt < attempts) {
        await new Promise(resolve => setTimeout(resolve, DEVICE_SPAWN_RETRY_DELAY_MS))
      }
    }
  }
  throw new DeviceSpawnUnreachableError(target, attempts, lastErr)
}

/** The box's own `agent_start` outlived its budget. */
class AgentStartTimeoutError extends Error {
  readonly timeoutMs: number
  constructor(timeoutMs: number) {
    super(`the box's agent_start did not return within ${timeoutMs}ms`)
    this.name = "AgentStartTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

/** Settle with `start`, or reject once `timeoutMs` passes. The underlying call
 *  is not cancellable; the caller destroys the box, which ends it. */
function startWithinBudget<T>(start: Promise<T>, timeoutMs: number | undefined): Promise<T> {
  if (timeoutMs === undefined) return start
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AgentStartTimeoutError(timeoutMs)), timeoutMs)
    start.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      err => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

const BOX_DIAGNOSTICS_COMMAND =
  'tail -n 40 "$HOME/.agentproto-daemon.log" 2>&1; echo "--- processes"; ' +
  "ps -eo pid,etime,pcpu,args 2>&1 | grep -E 'npm|npx|opencode|claude' | grep -v grep | head -n 10"
const BOX_DIAGNOSTICS_BUDGET_MS = 8_000
const BOX_DIAGNOSTICS_MAX_CHARS = 4_000

/** Best-effort tail of the box daemon log plus the adapter-related processes,
 *  read after a failed `agent_start` and before the box is destroyed. Never
 *  throws and never takes longer than its budget. */
async function boxStartDiagnostics(exec: NonNullable<SandboxAgentSessionHost["exec"]>): Promise<string | undefined> {
  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    const budget = new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), BOX_DIAGNOSTICS_BUDGET_MS)
    })
    const ran = exec({ command: BOX_DIAGNOSTICS_COMMAND, timeoutMs: BOX_DIAGNOSTICS_BUDGET_MS }).catch(() => undefined)
    const result = await Promise.race([ran, budget])
    if (timer) clearTimeout(timer)
    if (!result) return undefined
    const text = `${result.stdout}${result.stderr}`.trim()
    return text ? text.slice(-BOX_DIAGNOSTICS_MAX_CHARS) : undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve `opts.sandbox`, boot the box, spawn `adapter` on the box's OWN
 * `agent_start`, and wrap the result in a `SandboxAgentSessionProxy`. Called
 * from inside `spawnAgentSession`'s try block, AFTER the role/depth/quota
 * gates above have already run — a rejected spawn never boots a box.
 *
 * Every failure mode returns its own discriminated `code` rather than
 * throwing into the generic `agent_spawn_failed` catch, so callers can
 * distinguish "no such provider" from "the box never came up" from "the
 * box's own agent_start rejected the adapter".
 */
export async function bootSandboxAgentSession(opts: {
  sandbox: string | SandboxSpecInput
  resolveSandboxProvider?: SandboxProviderResolver
  adapter: string
  /** The controller-resolved `workspaceSlug`, when the CALLER named one
   *  explicitly (`explicitWorkspaceSlug`) — forwarded onto the BOX's own
   *  `agent_start` ONLY for the device provider, stamped `deviceBridge:
   *  true` there (issue #1647): the target daemon must resolve the slug
   *  against ITS OWN registry and fail loudly when it can't, without the
   *  controller being able to say so itself. */
  workspaceSlug?: string
  /** The workspace slug the spawn resolved to, explicit or not. Only tags
   *  the box (`config.workspaceSlug`, e2b `tenantId` metadata); falls back
   *  to `workspace` / `tarWorkspace` / `workspaceSlug` when absent. */
  spawnWorkspaceSlug?: string
  /** The HOST's resolved cwd for this spawn — see `explicitCwd` for whether
   *  the caller actually asked for this path, or it's just where cwd
   *  resolution fell through to (active workspace / worktree). */
  cwd: string
  /** True when the CALLER passed `agent_start.cwd` explicitly, false when
   *  it's a host-side fallback (active workspace, parent session's cwd,
   *  …). Distinguishes "the caller wants exactly this path" (forwarded
   *  as-is, or rejected if it can't possibly exist in the box) from "cwd
   *  resolution defaulted to something host-shaped" (silently replaced by
   *  the provider's own `defaultCwd` instead of forwarded verbatim). */
  explicitCwd: boolean
  /** The caller's `agent_start.cwd` when the spawn ALSO named a workspace: a
   *  path inside the box (relative to the checkout, or absolute under the box
   *  home), applied once the checkout dir is known. `cwd`/`explicitCwd` above
   *  then describe the workspace's host-side resolution, not this path. */
  boxCwdRequest?: string
  mcpServers?: AcpMcpServer[]
  model?: string
  route?: RouteSpec
  effort?: string
  /** The caller's posture, forwarded onto the BOX's own `agent_start` so the
   *  box daemon applies it exactly as a local spawn would (native mode,
   *  isolated spawn config, or the advisory preamble). The host never applies
   *  it itself for a sandbox spawn — without this it was dropped outright. */
  posture?: Posture
  label?: string
  /** Explicit billing-auth forwarded to the BOX's own `agent_start` — see
   *  the call-site comment (fresh boxes have no config and claude-code never
   *  inherits shell-env subscription auth). */
  auth?: DefaultsAdapterAuthConfig
  /** BOX-LOGIN BRIDGE — the external surface's `boxLogin` declaration for a
   *  file-based subscription (see `box-login-bridge.ts`). When present AND
   *  this provider can take a file upload (`handle.defaultCwd` +
   *  `host.writeFile`, never a device box), the redacted login copy is
   *  written into the box BEFORE `host.start()` and the forwarded `auth`
   *  block is stamped `loginFile: true` so the box skips its missing-
   *  credential fail-fast. Every other case degrades to today's fail-loud
   *  verify: the stamp is applied ONLY after a successful write, so a box
   *  never spawns unauthenticated on a copy that never landed. */
  boxLogin?: BoxLoginDecl
  /** Host login home to copy the box login from (see `uploadBoxLoginCopy`). */
  hostLoginHome?: string
  /** The HOST-resolved spawn-time role (`role.name`), forwarded onto the
   *  BOX's own `agent_start` so the box daemon resolves the session's role
   *  the same way the host did — its delegation gate (`denyTools` on the
   *  box's own daemon self-mount) and any role-based defaults then apply
   *  box-side, instead of the box re-resolving from nothing. Absent for
   *  every non-sandbox spawn. */
  role?: string
  /** The caller's `agent_start.orchestrator`, normalized — forwarded onto
   *  the BOX's own `agent_start` so the box daemon mints a scope and mounts
   *  `/mcp/orchestrator` on ITS loopback (reachable by the adapter inside
   *  the box). Absent for every non-sandbox spawn. */
  orchestrator?: boolean | { tools?: string[]; maxDepth?: number; maxChildren?: number }
  /** PARENT RELAY: the host's parent session id + the host-side box-session
   *  row id, so the boot can mint a short-lived relay token and forward a
   *  REMOTE parent into the box's own `agent_start` (the parent lives in the
   *  HOST registry; the box row therefore has no local `parentSessionId`).
   *  The relay URL itself comes from the operator's configuration
   *  (`AGENTPROTO_PARENT_RELAY_URL`): without it no remote parent is
   *  forwarded and the box keeps today's clear "no recorded parent" error.
   *  `parentSessionId` is absent when the host operator spawned the session;
   *  `profileRefs` is the allowlist of host profiles its nested spawns may
   *  bill through the credential relay (`credential-relay.ts`).
   *  Absent for every non-sandbox spawn. */
  parentRelay?: { parentSessionId?: string; boxSessionId: string; profileRefs?: readonly string[] }
  /** The HOST-side resolved billing auth (`ResolvedAuthSpec`) for this spawn,
   *  when one was resolved (config-default wallet / access profile). Consulted
   *  by `env.autoPassthrough` (below) to learn the credential's env-var NAME —
   *  never its value. */
  authSpec?: ResolvedAuthSpec
  /** The attached access profile's id (`access.profileRef`), when one was
   *  used. Lets `env.autoPassthrough` fall back to the profile's keychain
   *  `credentialRef` for a credential absent from the daemon env. */
  authProfileRef?: string
  /** WP3 — serve an app UI from inside the box; see
   *  `SpawnAgentSessionInput.appServe`. */
  appServe?: SandboxAppServeSpec
  /** The registered workspace whose `remote` should be checked out in the box
   *  (see `sandbox-workspace-remote.ts`). Honoured only for a provider with a
   *  disjoint filesystem (`handle.defaultCwd`) — a same-machine provider keeps
   *  using the host path. */
  workspace?: { slug: string; remote: WorkspaceRemote }
  /** Workspace with no usable git remote: the box works in `<home>/<slug>`,
   *  checkpointed to the host as a tarball (`sandbox-tar-checkpoint.ts`).
   *  Needs `sessionId`. `restoreFrom` is a saved archive to extract first. */
  tarWorkspace?: { slug: string; restoreFrom?: string }
  /** The caller's normalized `agent_start.worktree`: pins the `wt/<slug>` cut
   *  in the box's checkout. Absent mints a default one; `false` opts out
   *  (plain default-branch checkout, no delivery). Meaningful only together
   *  with `workspace`. */
  worktree?: { slug?: string; base?: string } | false
  /** The host session id this box serves — names the delivery output dir. */
  sessionId?: string
  /** The stable session holder to send to the provider (`config.sessionHolder`)
   *  so a re-attach reuses the same controller-side session slot. Defaults to
   *  `sessionId` when the caller does not pass one explicitly. */
  sessionHolder?: string
  /** Receives the teardown delivery outcome (push + bundle) of the work branch. */
  onDelivery?: (record: SandboxDeliveryRecord) => void
  /** Receives each periodic checkpoint outcome of the work branch. */
  onCheckpoint?: (record: SandboxDeliveryRecord) => void
  /** Called when the turn-end safety net adopts a different `wt/` branch the
   *  agent moved to in the box — the caller persists it on the session record. */
  onDeliveryTargetChanged?: (target: SandboxDeliveryTarget) => void
  /** Receives a human-readable notice for each periodic tar checkpoint. */
  onNotice?: (text: string) => void
  /** Resolved `defaults.sandbox.checkpoint` → `agent_start.sandboxCheckpoint`
   *  (`resolveSandboxCheckpointConfig`) — drives whether/how the checkpoint
   *  timer + per-turn hook are wired, whether the teardown delivery
   *  snapshots uncommitted work, and the checkpoint ref namespace. Only
   *  consulted together with `workspace` below (meaningless without a
   *  delivery target); absent ⇒ the all-defaults resolution. */
  checkpointConfig?: ResolvedSandboxCheckpointConfig
  /** Which checkpoint snapshot to restore onto the checkout (default `"any"`). */
  checkpointSnapshot?: CheckpointRestoreSnapshot
  /** CRASH RESUME - the checkpoint REF to restore onto the checkout
   *  (`agentproto-checkpoint/wt/x`), as recorded on the dead session that
   *  produced it. Restored with `git restore --source=<ref>`; replaces the
   *  branch-derived restore when present. */
  checkpointResume?: { ref: string; sha?: string }
  /** A saved `adapter-store.tar.gz` (from a prior session's checkpoints —
   *  `sandbox-adapter-store.ts`): uploaded and extracted into the box at the
   *  same path BEFORE the adapter starts, so `resumeSessionId` below can
   *  rehydrate the conversation. A restore failure is noticed, never fatal. */
  adapterStoreRestore?: { restoreFrom: string }
  /** Forwarded to the box's own `agent_start`: reattach to a prior adapter
   *  conversation (the box session id whose restored store now sits in this
   *  box, or a raw adapter conversation id) instead of starting blank. The
   *  box reports the outcome on the returned descriptor's `resumeVia`. */
  resumeSessionId?: string
  /** Aborted when the session row is killed while it is still `starting`.
   *  Checked between boot phases; a boot that completes after this fires is
   *  torn down through the failed-boot path and reported as
   *  `sandbox_boot_cancelled` instead of registering a session. */
  signal?: AbortSignal
  /** Preflight probe ids (`sandbox-preflight.ts`), run in order against the
   *  booted box before anything else is set up in it. A `ko` tears the box
   *  down and fails with `sandbox_preflight_failed`. */
  preflight?: readonly string[]
  /** Budget, ms, for the box's own `agent_start`; see
   *  `SpawnAgentSessionInput.agentStartTimeoutMs`. */
  agentStartTimeoutMs?: number
  /** Capacity-wait ceiling for a non-final ladder rung; see
   *  `SpawnAgentSessionInput.ladderCapacityWaitBudgetMs`. */
  capacityWaitBudgetMs?: number
  /** Probe registry; defaults to the daemon-wide one. Test seam. */
  preflightRegistry?: PreflightRegistry
  /** Per-probe budget override, ms. Test seam. */
  preflightTimeoutMs?: number
}): Promise<SandboxBootResult> {
  const providerSlug = typeof opts.sandbox === "string" ? opts.sandbox : opts.sandbox.provider
  // A pre-AIP-36-rename key (`config.installAdapters`) would boot a box that
  // silently skips the install: refuse it, naming the new key.
  const renamedKey = typeof opts.sandbox === "string" ? undefined : renamedSandboxKeyError(opts.sandbox)
  if (renamedKey) {
    return { ok: false, code: "sandbox_spec_invalid", message: `agent_start: ${renamedKey}` }
  }
  const preflightIds = opts.preflight ?? []
  const preflightRegistry = opts.preflightRegistry ?? defaultPreflightRegistry
  const unknownProbes = unknownPreflightProbes(preflightIds, preflightRegistry)
  if (unknownProbes.length > 0) {
    return {
      ok: false,
      code: "sandbox_preflight_invalid",
      message:
        `agent_start: unknown preflight probe${unknownProbes.length > 1 ? "s" : ""} ` +
        `${unknownProbes.map(id => `"${id}"`).join(", ")}; registered: ` +
        preflightRegistry.list().map(p => p.id).join(", "),
      details: { unknown: unknownProbes },
    }
  }
  if (!opts.resolveSandboxProvider) {
    return {
      ok: false,
      code: "sandbox_provider_not_found",
      message:
        `agent_start: sandbox provider "${providerSlug}" not found — the daemon has no ` +
        "sandbox provider resolver wired (createGateway needs `resolveSandboxProvider`).",
    }
  }
  const handle = await opts.resolveSandboxProvider(providerSlug)
  if (!handle) {
    return {
      ok: false,
      code: "sandbox_provider_not_found",
      message:
        `agent_start: sandbox provider "${providerSlug}" not found. Check ` +
        "`list_sandbox_providers`, then `setup_sandbox_provider` if it needs credentials.",
    }
  }
  // The cwd the BOX's own `agent_start` actually gets. `handle.defaultCwd`
  // (only declared by providers whose filesystem is disjoint from the
  // host's, e.g. e2b/Box's `/home/user`) is the signal this is such a
  // provider at all:
  //   - no explicit cwd ⇒ the host's cwd-resolution fallback (active
  //     workspace / worktree / parent session) produced a HOST path that
  //     can never exist in the box — silently swap in the provider's own
  //     default instead of forwarding a path guaranteed to ENOENT.
  //   - an explicit cwd that's shaped like a HOST-only path (macOS
  //     `/Volumes/…`/`/Users/…`, a Windows drive letter) is almost
  //     certainly the same mistake made on purpose — refuse it with a
  //     clear 400 rather than let it surface as a `sandbox_proxy_failed`
  //     500 three hops away, inside the box's own `agent_start`. Anything
  //     else (`/home/user`, `/workspace`, a relative-looking path, …) is
  //     forwarded as-is: it might be exactly the box path the caller meant.
  // A provider with no `defaultCwd` shares the host's filesystem: the host
  // `cwd` the caller passed is valid there exactly as for any local spawn.
  let boxCwd = opts.boxCwdRequest !== undefined && !handle.defaultCwd ? opts.boxCwdRequest : opts.cwd
  const bootWarnings: string[] = []
  if (handle.defaultCwd) {
    if (!opts.explicitCwd) {
      boxCwd = handle.defaultCwd
    } else if (looksLikeHostOnlyPath(opts.cwd)) {
      return {
        ok: false,
        code: "sandbox_cwd_invalid",
        message:
          `agent_start: cwd "${opts.cwd}" looks like a HOST-machine path — it cannot exist ` +
          `inside the "${providerSlug}" sandbox, which has its own, separate filesystem. ` +
          `Omit \`cwd\` to use the box's default (${handle.defaultCwd}), or pass a path that ` +
          "exists inside the box.",
      }
    }
  }
  if (handle.defaultCwd && opts.explicitCwd && !opts.workspace && !opts.tarWorkspace && !isDeviceSandboxTarget(opts.sandbox)) {
    bootWarnings.push(
      `agent_start: sandbox spawn with a cwd but no workspace remote — the box has no repo clone, no git ` +
        `token and no delivery branch, so it cannot clone or push a private repo and \`gh\` is not ` +
        `authenticated. Pass \`workspaceSlug\` (a registered workspace with a git remote) to get them; ` +
        `\`cwd\` is then read as a path inside the checkout.`,
    )
  }
  // AIP-36 — a device box is another MACHINE: its filesystem is not ours to
  // restructure into per-session worktrees, so attach always keeps it as-is.
  const isDeviceBox = isDeviceSandboxTarget(opts.sandbox)
  // Reuse target (PR3) — `agent_start.sandbox.reuse`. Undefined ⇒ boot a
  // fresh box, exactly as PR2. Also feeds `resolveLifecyclePolicy` below:
  // a reused box defaults to PAUSE (not kill) on close, since it would be
  // pointless to reconnect to a box that's about to be killed anyway.
  let reuseSandboxId = typeof opts.sandbox === "object" ? opts.sandbox.reuse : undefined
  // AIP-36 — the token is resolved BEFORE the workspace checkout is planned
  // so an attach can plan the session's checkout as its own git worktree of
  // the shared per-workspace clone instead of that clone itself. PLAN-D1 §3 —
  // a `reuse` token that isn't a raw sandboxId may name a box via the ledger:
  // an exact row label, or a unique sandboxId prefix. Ambiguity is a hard
  // error listing the candidates; no ledger match passes the token through
  // unchanged so the provider's own connect failure surfaces exactly as
  // before this resolution existed.
  if (reuseSandboxId !== undefined) {
    const reuseResolution = resolveReuseFromLedger(reuseSandboxId, readSandboxLedger())
    if (reuseResolution.kind === "ambiguous") {
      return {
        ok: false,
        code: "sandbox_reuse_ambiguous",
        message:
          `agent_start: sandbox reuse token "${reuseSandboxId}" is ambiguous — it matches ` +
          `${reuseResolution.candidates.length} ledger entries: ` +
          reuseResolution.candidates
            .map(c => `${c.sandboxId}${c.label ? ` (label "${c.label}")` : ""}`)
            .join(", ") +
          ". Use a longer id prefix or the full sandboxId.",
      }
    }
    if (reuseResolution.kind === "resolved") reuseSandboxId = reuseResolution.sandboxId
    // A box booted with one workspace's git token keeps it in its env for
    // life: another workspace (or a spawn with none) must not reattach it.
    const tokenOwner = readSandboxLedger().find(e => e.sandboxId === reuseSandboxId)?.gitTokenWorkspace
    if (tokenOwner !== undefined && tokenOwner !== opts.workspace?.slug) {
      return {
        ok: false,
        code: "sandbox_reuse_workspace_mismatch",
        message:
          `agent_start: sandbox "${reuseSandboxId}" was booted with the git token of workspace ` +
          `"${tokenOwner}" and cannot be reused ` +
          (opts.workspace ? `by workspace "${opts.workspace.slug}"` : "outside that workspace") +
          ". Omit sandbox.reuse to boot a fresh box.",
      }
    }
  }
  const sharedBoxAttach = reuseSandboxId !== undefined && !isDeviceBox

  // Workspace `remote`: plan the in-box checkout up front so a bad slug/base
  // rejects the spawn before a box boots. The session lands in the checkout.
  let workspacePlan: SandboxWorkspacePlan | undefined
  if (opts.workspace && handle.defaultCwd) {
    try {
      workspacePlan = planSandboxWorkspace({
        workspaceSlug: opts.workspace.slug,
        remote: opts.workspace.remote,
        homeDir: handle.defaultCwd,
        ...(sharedBoxAttach ? { sharedBox: true } : {}),
        ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}),
        ...(opts.checkpointConfig?.refPrefix ? { checkpointRefPrefix: opts.checkpointConfig.refPrefix } : {}),
        ...(opts.checkpointSnapshot !== undefined ? { checkpointSnapshot: opts.checkpointSnapshot } : {}),
        ...(opts.checkpointResume !== undefined ? { checkpointResume: opts.checkpointResume } : {}),
        mintSlug: () => randomBytes(4).toString("hex"),
      })
    } catch (err) {
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message: `agent_start: cannot check out workspace "${opts.workspace.slug}" in the sandbox — ${
          err instanceof Error ? err.message : String(err)
        }`,
      }
    }
    boxCwd = workspacePlan.checkoutDir
  }
  // Keychain refs are daemon-derived only: the resolved workspace's remote
  // credential (→ AGENTPROTO_GIT_TOKEN) and, for `env.autoPassthrough`, the
  // attached profile's own ref. A caller never names a keychain slot, and a
  // device target never resolves any (its box is another machine).
  const credentialRefs = new Map<string, string>()
  const gitCredentialRef = opts.workspace?.remote.credentialRef
  if (workspacePlan && gitCredentialRef !== undefined && !isDeviceBox) {
    credentialRefs.set(GIT_TOKEN_ENV, gitCredentialRef)
  }
  // GH_TOKEN mirrors the workspace git token (so `gh pr create` works in the
  // box) and is otherwise unresolvable — never the daemon's own GH_TOKEN.
  const hasGitToken = credentialRefs.has(GIT_TOKEN_ENV)
  const resolveSecret = withGhTokenAlias(
    buildSandboxSecretResolver({
      base: resolveSandboxSecret,
      refs: credentialRefs,
      keychainFirst: new Set([GIT_TOKEN_ENV]),
    }),
    hasGitToken,
  )
  const rawSpec: SandboxSpec = await withSandboxAuthAutoPassthrough(
    withSandboxInstallHarnesses(
      withSandboxAdapterPackages(
        withoutReservedSandboxEnv(
          typeof opts.sandbox === "string" ? { provider: opts.sandbox, config: {} } : opts.sandbox,
        ),
        opts.adapter,
      ),
    ),
    opts.authSpec,
    {
      resolve: resolveSecret,
      refs: credentialRefs,
      autoRef:
        !isDeviceBox && typeof opts.sandbox === "object" && opts.sandbox.env?.autoPassthrough && opts.authProfileRef
          ? autoCredentialRefOf(await getAuthProfile(opts.authProfileRef))
          : undefined,
    },
  )
  // The stable holder travels in the spec config: the provider process has no
  // `AGENTPROTO_SESSION_ID`, so the runtime names it explicitly instead of
  // relying on the env variable only the spawned agent child carries.
  const sessionHolder = opts.sessionHolder ?? opts.sessionId
  // Label and workspace ride the same way, so a provider can tag the box with
  // who started it (e2b: `label` / `tenantId` metadata).
  const spec: SandboxSpec = withSandboxSpawnContext(withSandboxSessionHolder(rawSpec, sessionHolder), {
    ...(opts.label !== undefined ? { label: opts.label } : {}),
    workspaceSlug:
      opts.spawnWorkspaceSlug ?? opts.workspace?.slug ?? opts.tarWorkspace?.slug ?? opts.workspaceSlug,
  })
  // WP3 — the serve port must be publicly reachable: append it to the spec's
  // `extraPorts` so a provider that pre-resolves extraPorts at boot (e2b)
  // hands back its URL in `BootedSandbox.ports` (which also stamps the
  // descriptor's `sandboxPorts`). Providers without boot-time exposure fall
  // back to the lazily-called `expose(port)` inside `startSandboxAppServe`.
  const serveSpec: SandboxSpec = opts.appServe
    ? {
        ...spec,
        extraPorts: Array.from(
          new Set([...(spec.extraPorts ?? []), opts.appServe.port ?? DEFAULT_APP_SERVE_PORT]),
        ),
      }
    : spec
  const lifecyclePolicy = resolveLifecyclePolicy(spec, reuseSandboxId !== undefined)

  // AIP-36 `env.passthrough` / `env.auth.state.env` — the only env-var
  // slugs a spec actually declares today (see PLAN §4 AMENDMENT: no
  // provider-required-secrets surface exists on `SandboxProviderHandle`
  // yet, so this is the full slug set).
  const passthrough = spec.env?.passthrough ?? []
  const authEnv = spec.env?.auth?.state?.env ?? []
  const declaredSlugs = new Set([
    ...passthrough,
    ...authEnv,
    ...credentialRefs.keys(),
    ...(hasGitToken ? [GH_TOKEN_ENV] : []),
  ])
  // `join.tokenEnv` — sugar over `env.passthrough` for the auto-join case:
  // forward a single host env var (a join-token URL) into the box under the
  // same name. Unlike an explicit `env.passthrough` entry, a missing value
  // must be a no-op rather than a boot failure (many hosts — e.g. a fork's
  // CI run with no `AGENTPROTO_JOIN` secret — never set it), so it's only
  // added to the strict slug set (which fails loudly on an unresolvable
  // slug, see `resolveSandboxSecretsEnv`) once confirmed resolvable —
  // mirroring the `env.autoPassthrough` probe in `withSandboxAuthAutoPassthrough`.
  const joinTokenEnv = spec.join?.tokenEnv
  if (joinTokenEnv && !declaredSlugs.has(joinTokenEnv)) {
    const resolvable = (await resolveSecret(joinTokenEnv)) !== null
    if (resolvable) declaredSlugs.add(joinTokenEnv)
  }
  const slugs = Array.from(declaredSlugs)

  let host: SandboxAgentSessionHost
  try {
    host = await createSandboxAgentSessionHost({
      provider: handle.provider,
      spec: serveSpec,
      ...(reuseSandboxId !== undefined ? { sandboxId: reuseSandboxId } : {}),
      // AMENDMENT — do NOT default to `process.env`: always pass an
      // explicit resolver backed by the host's own secrets broker
      // (`mcp/credential-deps.ts`'s `resolveSandboxSecret`, the same DI
      // seam `resolveMcpCredentialHeaders` above uses), never the bare
      // `defaultProcessEnvResolver` fallback `@agentproto/sandbox` would
      // otherwise apply when `resolver` is omitted.
      secrets: { slugs, resolver: resolveSecret },
      // The daemon's own log stream: one line per provider boot phase, so a
      // slow create/running/daemon-healthy boot is traceable from
      // `daemon.log` instead of silent until it fails.
      log: (line: string) => console.warn(line),
      ...(opts.signal ? { signal: opts.signal } : {}),
      // An `egressIp: "auto"` computer box picks a pool slot whose address is
      // not cooling down for this model; other providers ignore it.
      ...(opts.model ? { egressHealth: egressHealthLedger.view(opts.model) } : {}),
      ...(opts.capacityWaitBudgetMs !== undefined ? { capacityWaitBudgetMs: opts.capacityWaitBudgetMs } : {}),
    })
  } catch (err) {
    // Every slot address is cooling down for this model: nothing was booted,
    // so a placement ladder can advance without paying for a box.
    if (isSandboxEgressAllCoolingError(err)) {
      return {
        ok: false,
        code: "sandbox_egress_all_cooling",
        message: `agent_start: ${err.message}`,
        details: { model: err.model, slots: err.slots },
      }
    }
    // Two DISJOINT failure shapes, both needing a ledger stamp — see
    // `createSandboxAgentSessionHost`: it raises `SandboxHostBootFailedError`
    // only once `connect()`/`boot()` has already SUCCEEDED (the box exists,
    // the daemon connection on top of it didn't), whereas a box-gone
    // sentinel comes out of `connect()` itself. They can never both hold,
    // so these stay two independent checks rather than a precedence order.

    // A provider not-found on reconnect is a BOX DEATH, not a flaky
    // transport error: flip the ledger row to "gone" (via the liveness
    // stamp) instead of leaving the phantom paused/connected entry —
    // `isSandboxBoxGoneError` is the portability sentinel providers raise
    // (e2b: SandboxNotFoundError → SandboxBoxGoneError). Best-effort.
    if (reuseSandboxId !== undefined && isSandboxBoxGoneError(err)) {
      recordSandboxLiveness(reuseSandboxId, false)
    }
    // The box existed at failure time — `@agentproto/sandbox` reaped it
    // (paused for a reuse whose provider supports pause, killed
    // otherwise) before throwing. Stamp the ledger with the outcome so
    // the box never outlives this failed spawn unaccounted-for
    // (`sandbox gc` selects on exactly these rows).
    if (err instanceof SandboxHostBootFailedError) {
      // AIP-36 shared-box amendment — on a FAILED ATTACH, this session
      // leaves the refcount even though it never finished booting (the
      // boot-time `attachedSessions` stamp never ran, but `@agentproto/
      // sandbox`'s own cleanup DID — it reaped the shared box: paused for
      // a reuse whose provider supports pause, killed otherwise).
      const survivorsAfterFailedAttach =
        opts.sessionId !== undefined && reuseSandboxId !== undefined
          ? recordSessionDetach(err.sandboxId, opts.sessionId).length
          : 0
      // The box existed at failure time — `@agentproto/sandbox` reaped it
      // (paused for a reuse whose provider supports pause, killed
      // otherwise) before throwing. Stamp the ledger with the outcome so
      // the box never outlives this failed spawn unaccounted-for
      // (`sandbox gc` selects on exactly these rows). Survivors keep the
      // refcount only for a PAUSED box they can `reuse`-attach back onto —
      // a KILLED box is dead for everyone, so the full clear stands.
      const keepForSurvivors = err.cleanedUp === "paused" && survivorsAfterFailedAttach > 0
      markFailedBootLedger({
        sandboxId: err.sandboxId,
        provider: failedBootProvider(err, providerSlug),
        state: err.cleanedUp,
        keepAttachedSessions: keepForSurvivors,
        ...(opts.label ? { label: opts.label } : {}),
        ...(boxCwd ? { cwd: boxCwd } : {}),
      })
    }
    if (isSandboxBootCancelledError(err)) {
      // The provider should have reclaimed its own box. If it handed us the
      // id, stamp the ledger too so a provider that could not finish the
      // cleanup still leaves a GC-able row instead of a silent orphan.
      if (typeof err.sandboxId === "string" && err.sandboxId !== "") {
        markFailedBootLedger({
          sandboxId: err.sandboxId,
          provider: failedBootProvider(err, providerSlug),
          state: "stopped",
          ...(opts.label ? { label: opts.label } : {}),
          ...(boxCwd ? { cwd: boxCwd } : {}),
        })
      }
      return {
        ok: false,
        code: "sandbox_boot_cancelled",
        message:
          `agent_start: sandbox boot cancelled (provider "${providerSlug}") because the ` +
          "session was ended while it was still starting",
      }
    }
    return reuseSandboxId !== undefined
      ? {
          ok: false,
          code: "sandbox_reconnect_failed",
          message:
            `agent_start: sandbox reconnect failed (provider "${providerSlug}", sandbox ` +
            `"${reuseSandboxId}") — ${err instanceof Error ? err.message : String(err)}`,
        }
      : isDeviceOfflineError(err)
        ? { ok: false, code: "device_offline", message: `agent_start: ${err.message}` }
        : {
          ok: false,
          code: "sandbox_boot_failed",
          message:
            `agent_start: sandbox boot failed (provider "${providerSlug}") — ` +
            `${err instanceof Error ? err.message : String(err)}`,
          // The provider's own typed code (capacity, overflow refused, egress
          // slot exhausted, ...), so a placement ladder records why a rung was
          // skipped without matching the message.
          ...(bootErrorClass(err) ? { details: { errorClass: bootErrorClass(err) } } : {}),
        }
  }

  // A composite provider (`auto`) reports the backend that actually produced
  // the box; a plain provider leaves it undefined and the requested slug IS
  // the provider. Everything recorded from here on (ledger row, descriptor,
  // command preview) uses the ACTUAL provider.
  const actualProvider = host.provider ?? providerSlug

  // PLAN-D1 §1 — stamp the box into the sandbox ledger. "connected" for a
  // reuse (the box already existed), "booted" for a fresh boot. `expiresAt`
  // rides the one expiry the daemon actually knows at boot: the spec's
  // `lifecycle.pause_after_idle` window. Best-effort — `recordSandboxBoot`
  // never throws.
  recordSandboxBoot({
    sandboxId: host.sandboxId,
    provider: actualProvider,
    state: reuseSandboxId !== undefined ? "connected" : "booted",
    // AIP-36 shared-box refcount: the attaching session joins
    // `attachedSessions` in the same write (the boot stamp lands before the
    // session id exists — `recordSandboxOrigin` covers that case).
    ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(boxCwd ? { cwd: boxCwd } : {}),
    ...(credentialRefs.has(GIT_TOKEN_ENV) && opts.workspace
      ? { gitTokenWorkspace: opts.workspace.slug }
      : {}),
    ...(lifecyclePolicy.pauseAfterIdleMs !== undefined
      ? { expiresAt: new Date(Date.now() + lifecyclePolicy.pauseAfterIdleMs).toISOString() }
      : {}),
  })

  // AIP-36 shared-box amendment — a FAILED boot/setup of an attaching
  // session is a DETACH, not a teardown: when other sessions are still
  // attached, their box must be neither stopped nor paused (R2). Detach
  // THIS session from the ledger row; returns true when survivors remain
  // (the box is theirs), false when the caller should tear the box down
  // and stamp the terminal state as before. Best-effort.
  const detachOnBootFailure = async (): Promise<boolean> => {
    if (!opts.sessionId) return false
    return recordSessionDetach(host.sandboxId, opts.sessionId).length > 0
  }

  /** The session was killed while still `starting`: tear the box down through
   *  the same path a failed boot uses and report a typed cancellation, so no
   *  descriptor is ever registered for it. */
  const cancelBoot = async (): Promise<SandboxBootResult> => {
    if (!(await detachOnBootFailure())) {
      await host.stop().catch(() => undefined)
      recordSandboxState(host.sandboxId, "stopped")
    }
    return {
      ok: false,
      code: "sandbox_boot_cancelled",
      message:
        `agent_start: sandbox boot cancelled (provider "${providerSlug}", sandbox ` +
        `"${host.sandboxId}") because the session was ended while it was still starting`,
    }
  }
  const bootCancelled = (): boolean => opts.signal?.aborted === true
  if (bootCancelled()) return cancelBoot()

  // Preflight: the box is up and healthy, nothing has been set up in it and no
  // agent runs yet. Runs before the workspace checkout so a placement that
  // cannot work is dropped in seconds, not after a clone.
  if (preflightIds.length > 0) {
    if (!host.exec) {
      bootWarnings.push(
        `agent_start: preflight ${preflightIds.join(", ")} skipped, provider "${actualProvider}" cannot run commands in the box`,
      )
    } else {
      // `host.exec` exists, so the probes that can speak for this spawn run now. The box's
      // credentials reach it through its own `agent_start` (`host.start`), never through its
      // environment, so a `postlaunch` probe would call the model unauthenticated and veto a
      // healthy placement: those are skipped, visibly. A `prelaunch` probe (installed
      // tooling, a per-IP cap no key changes) runs either way.
      //
      // Seam for the future postlaunch execution path: running a `postlaunch` probe on an
      // authed spawn needs the started box session rather than `host.exec`. It would have to
      // wait for `host.start` (and its credentials), prompt the started session through
      // the sessions registry's `sendPrompt`, classify the reply, tear the box down on `ko`
      // the same way a failed prelaunch does, and let a placement ladder move to the next
      // rung on
      // `sandbox_preflight_failed`. Until that exists, the probe is skipped here.
      const runnable = opts.auth
        ? preflightIds.filter(id => (preflightRegistry.get(id)?.phase ?? "prelaunch") === "prelaunch")
        : preflightIds
      for (const id of preflightIds) {
        if (!runnable.includes(id)) {
          bootWarnings.push(
            `agent_start: preflight ${id} skipped, the spawn carries credentials a postlaunch probe cannot present before the agent starts`,
          )
        }
      }
      const run = await runSandboxPreflight(
        runnable,
        {
          exec: host.exec,
          adapter: opts.adapter,
          ...(opts.model ? { model: opts.model } : {}),
          ...(handle.defaultCwd ? { cwd: handle.defaultCwd } : {}),
          ...(host.egressIp?.publicIp ? { egressIp: host.egressIp.publicIp } : {}),
        },
        { registry: preflightRegistry, ...(opts.preflightTimeoutMs !== undefined ? { timeoutMs: opts.preflightTimeoutMs } : {}) },
      )
      for (const o of run.outcomes) {
        if (o.verdict === "unknown") bootWarnings.push(`agent_start: preflight "${o.probe}" inconclusive: ${o.detail}`)
      }
      if (
        run.failed &&
        host.egressIp?.publicIp &&
        opts.model &&
        isEgressHealthErrorClass(run.failed.errorClass)
      ) {
        egressHealthLedger.mark({
          publicIp: host.egressIp.publicIp,
          model: opts.model,
          errorClass: run.failed.errorClass,
          slot: host.egressIp.id,
          source: `preflight:${run.failed.probe}`,
        })
      }
      if (run.failed) {
        console.warn(
          `[sandbox] boot: preflight "${run.failed.probe}" failed (${actualProvider} ${host.sandboxId}` +
            `${host.egressIp?.publicIp ? `, egress ${host.egressIp.publicIp}` : ""}): ${run.failed.detail}`,
        )
        // Same teardown as a failed workspace setup: survivors keep a shared
        // box, a reused box is paused so it stays reconnectable, a fresh one dies.
        if (!(await detachOnBootFailure())) {
          if (reuseSandboxId !== undefined && host.pause) {
            await host.pause().catch(() => undefined)
            recordSandboxState(host.sandboxId, "paused")
          } else {
            await host.stop().catch(() => undefined)
            recordSandboxState(host.sandboxId, "stopped")
          }
        }
        return preflightFailedResult(
          { ...run, failed: run.failed },
          {
            provider: actualProvider,
            sandboxId: host.sandboxId,
            ...(host.egressIp?.publicIp ? { egressIp: host.egressIp.publicIp } : {}),
          },
        )
      }
      if (bootCancelled()) return cancelBoot()
    }
  }

  let deliveryTarget: SandboxDeliveryTarget | undefined
  const deliverySessionId = opts.sessionId
  const boxExec = host.exec
  const boxReadFile = host.readFile
  let tarTarget: TarCheckpointTarget | undefined
  const bootNotices: string[] = []
  if (opts.tarWorkspace && !workspacePlan && handle.defaultCwd && deliverySessionId) {
    const tar = await setupTarWorkspace({
      ...(boxExec ? { exec: boxExec } : {}),
      ...(boxReadFile ? { readFile: boxReadFile } : {}),
      ...(host.writeFile ? { writeFile: host.writeFile } : {}),
      homeDir: handle.defaultCwd,
      slug: opts.tarWorkspace.slug,
      sessionDir: sessionTranscriptDir(deliverySessionId),
      ...(opts.tarWorkspace.restoreFrom ? { restoreFrom: opts.tarWorkspace.restoreFrom } : {}),
    })
    if (!tar.ok) {
      if (await detachOnBootFailure()) {
        return {
          ok: false,
          code: "sandbox_workspace_setup_failed",
          message: `agent_start: restoring workspace "${opts.tarWorkspace.slug}" in the sandbox failed — ${tar.message}`,
        }
      }
      if (reuseSandboxId !== undefined && host.pause) {
        await host.pause().catch(() => undefined)
        recordSandboxState(host.sandboxId, "paused")
      } else {
        await host.stop().catch(() => undefined)
        recordSandboxState(host.sandboxId, "stopped")
      }
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message: `agent_start: restoring workspace "${opts.tarWorkspace.slug}" in the sandbox failed — ${tar.message}`,
      }
    }
    bootNotices.push(...tar.notices)
    if (tar.target) {
      tarTarget = tar.target
      boxCwd = tar.target.dir
    }
  }
  if (workspacePlan && opts.workspace) {
    const slug = opts.workspace.slug
    const failSetup = async (message: string, step?: string): Promise<SandboxBootResult> => {
      // A reused box may hold earlier sessions' unpushed work: keep it
      // reconnectable (pause) rather than kill it, as the reconnect-failure
      // path does.
      // AIP-36 shared-box: survivors keep the box — detach only.
      if (!(await detachOnBootFailure())) {
        if (reuseSandboxId !== undefined && host.pause) {
          await host.pause().catch(() => undefined)
          recordSandboxState(host.sandboxId, "paused")
        } else {
          await host.stop().catch(() => undefined)
          recordSandboxState(host.sandboxId, "stopped")
        }
      }
      return {
        ok: false,
        code: "sandbox_workspace_setup_failed",
        message,
        ...(step ? { details: { step } } : {}),
      }
    }
    if (!boxExec) {
      return failSetup(
        `agent_start: sandbox provider "${providerSlug}" cannot run commands in the box, so workspace ` +
          `"${slug}" cannot be checked out from its remote.`,
      )
    }
    const setup = await runSandboxWorkspaceSetup(boxExec, workspacePlan)
    if (!setup.ok) {
      return failSetup(
        `agent_start: checking out workspace "${slug}" in the sandbox failed at "${setup.step}" — ${setup.message}`,
        setup.step,
      )
    }
    if (workspacePlan.branch) {
      deliveryTarget = {
        checkoutDir: workspacePlan.checkoutDir,
        branch: workspacePlan.branch,
        baseSha: setup.baseSha,
      }
    }
  }

  // One daemon-log line per boot phase, with the box id once known. The
  // provider logs create/running/daemon-healthy itself; the workspace and
  // agent phases live here.
  console.warn(`[sandbox] boot: workspace ready (${actualProvider} ${host.sandboxId})`)

  if (opts.boxCwdRequest !== undefined && handle.defaultCwd) {
    const landed = resolveBoxCwdRequest({
      requested: opts.boxCwdRequest,
      base: boxCwd,
      homeDir: workspacePlan?.homeDir ?? handle.defaultCwd,
    })
    boxCwd = landed.cwd
    if (landed.warning) bootWarnings.push(landed.warning)
  }

  // A fresh-box restart's saved conversation store: put it back at the SAME
  // path the dead box keyed it by, AFTER the code is restored and BEFORE the
  // adapter starts — the resume below (`resumeSessionId`) resolves the
  // conversation out of exactly this dir. A restore failure only notices:
  // the spawn proceeds and the adapter starts blank (today's behaviour),
  // because a missing conversation must never fail the restart itself.
  if (opts.adapterStoreRestore) {
    const restored = await restoreAdapterStore({
      ...(host.writeFile ? { writeFile: host.writeFile } : {}),
      ...(boxExec ? { exec: boxExec } : {}),
      archivePath: opts.adapterStoreRestore.restoreFrom,
    })
    if (restored.ok) {
      bootNotices.push(`restored the adapter conversation store (${restored.bytes} bytes)`)
    } else {
      bootNotices.push(`could not restore the adapter conversation store — ${restored.message}`)
    }
  }

  // BOX-LOGIN BRIDGE — upload the redacted copy of this file-based login into
  // the box BEFORE its own `agent_start` verifies one is present (the box's
  // fail-loud `verifyLocalLoginPresent` runs inside `host.start()`). Every
  // guard that fails here DEGRADES to today's behavior: no copy is written,
  // `loginFile` is never stamped, and the box verifies its own login exactly
  // as it does now — never a silent unauthenticated spawn. A device box is
  // excluded outright: its filesystem belongs to another machine, so a
  // host-side home path means nothing there.
  let boxLoginUpload: { boxPath: string; digest: string } | undefined
  let refreshBoxLogin: (() => Promise<BoxLoginRefreshOutcome>) | undefined
  if (opts.boxLogin && opts.auth?.mode === "subscription" && handle.defaultCwd && host.writeFile && !isDeviceBox) {
    const decl = opts.boxLogin
    const writeFile = host.writeFile
    const uploaded = await uploadBoxLoginCopy({
      decl,
      homeDir: handle.defaultCwd,
      writeFile,
      ...(opts.hostLoginHome !== undefined ? { hostLoginHome: opts.hostLoginHome } : {}),
    })
    if (uploaded.ok) {
      boxLoginUpload = { boxPath: uploaded.boxPath, digest: uploaded.digest }
      refreshBoxLogin = createBoxLoginRefresher({
        decl,
        path: uploaded.boxPath,
        read: () => readHostLoginJson(decl, opts.hostLoginHome),
        write: writeFile,
        digest: uploaded.digest,
      })
    } else {
      // Named file, never a token — see `uploadBoxLoginCopy`'s message rules.
      bootNotices.push(uploaded.message)
    }
  }

  // `omitCwdWhenImplicit` (device sandbox — see that field's doc): the
  // caller passed no explicit cwd, so don't forward the HOST's own
  // resolved `boxCwd` (fallback workspace/worktree path) into a box whose
  // filesystem is a whole other machine's — omit `cwd` entirely and let
  // the box's own `agent_start` apply its normal default-cwd resolution,
  // same as an ordinary non-sandboxed local spawn.
  const omitCwd = handle.omitCwdWhenImplicit === true && !opts.explicitCwd
  // A `device:<fp>` spawn crosses the E2E host channel — the one spawn path
  // where a flapping transport is common enough to warrant ONE automatic
  // retry (see `startDeviceSessionWithRetry`). Every other provider (local,
  // e2b, Box, …) keeps the exact single-attempt behaviour.
  const deviceTarget = deviceTargetOf(opts.sandbox)
  let remoteSessionId: string
  let resolvedCwd = boxCwd
  // PARENT RELAY: mint the short-lived, single-session-scoped relay token
  // and forward the REMOTE parent into the box's own `agent_start` so a
  // session running INSIDE the box can report up to its host parent (the
  // parent lives in the HOST registry, so the box row has no local
  // `parentSessionId` (see `docs/lineage-handover.md`). Only possible when
  // the operator configured a relay URL reachable FROM the box; without one
  // nothing is forwarded and the box's `message_parent` keeps today's clear
  // "no recorded parent" error.
  const relayMint = mintRelayForBox(opts.parentRelay)
  const remoteParent = relayMint?.remoteParent
  const credentialRelay = relayMint?.credentialRelay
  const revokeRelayGrant = (): void => {
    if (relayMint) revokeParentRelayGrant(relayMint.token)
  }
  let boxResumeVia: string | undefined
  let boxSpawnEnforcedPostures: string[] | undefined
  if (bootCancelled()) {
    revokeRelayGrant()
    return cancelBoot()
  }
  const agentStartStartedAt = Date.now()
  try {
    const startArgs = {
      adapter: opts.adapter,
      ...(opts.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(omitCwd ? {} : { cwd: boxCwd }),
      // Issue #1647 — DEVICE-BRIDGE ONLY: forward an EXPLICIT
      // caller-supplied `workspaceSlug` to the target daemon's own
      // `agent_start`, marked as arriving over the device bridge so the
      // target resolves it against ITS registry and fails loudly
      // (`device_bridge_workspace_unknown`) when it can't — never
      // silently falling back to its active workspace. The device
      // provider is the ONLY provider where a "workspace" means the
      // remote machine's own registry, so no other provider gets this
      // field; a same-machine provider (e2b/local) is untouched.
      ...(isDeviceSandboxTarget(opts.sandbox) && opts.workspaceSlug !== undefined
        ? { workspaceSlug: opts.workspaceSlug, deviceBridge: true }
        : {}),
      ...(opts.mcpServers ? { mcpServers: toMcpServerMounts(opts.mcpServers) } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.route ? { route: opts.route } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(opts.posture !== undefined ? { posture: opts.posture } : {}),
      ...(opts.label ? { label: opts.label } : {}),
      // BOX-LOGIN BRIDGE — stamp the marker ONLY on a copy that actually
      // landed in the box (`boxLoginUpload`), so the box's own fail-loud
      // verify is skipped exactly when (and only when) the file is there.
      ...(opts.auth
        ? { auth: boxLoginUpload ? { ...opts.auth, loginFile: true } : opts.auth }
        : {}),
      // Nested orchestration — the forwarded `orchestrator` request (see the
      // opts comment above): the box daemon mints the scope and mounts
      // /mcp/orchestrator on its own loopback, reachable inside the box.
      ...(opts.orchestrator !== undefined ? { orchestrator: opts.orchestrator } : {}),
      // ROLE FORWARD — the host-resolved spawn-time role (see the opts
      // comment): the box daemon applies the same delegation gate
      // (`?denyTools=` on ITS OWN daemon self-mount) and role defaults the
      // host would have, so an executor's role is enforced consistently
      // wherever the spawn runs — no re-resolution-from-nothing box-side.
      ...(opts.role !== undefined ? { role: opts.role } : {}),
      // PARENT RELAY: the REMOTE parent (host relay) block; see the
      // `remoteParent` mint above.
      ...(remoteParent ? { remoteParent } : {}),
      // CREDENTIAL RELAY: the same grant, for a box orchestrator's nested
      // spawns (see `credential-relay.ts`).
      ...(credentialRelay ? { credentialRelay } : {}),
    }
    const remoteDesc =
      deviceTarget !== undefined
        ? await startDeviceSessionWithRetry(host, startArgs, deviceTarget)
        : await startWithinBudget(host.start(startArgs), opts.agentStartTimeoutMs)
    remoteSessionId = remoteDesc.id
    console.warn(`[sandbox] boot: agent started (${actualProvider} ${host.sandboxId}, session ${remoteSessionId})`)
    if (bootCancelled()) {
      revokeRelayGrant()
      return cancelBoot()
    }
    boxSpawnEnforcedPostures = boxSpawnEnforcedPosturesOf(remoteDesc)
    // The box resolves its own harness. Relay that harness's deprecation
    // while keeping warnings about the host's internal request in the box.
    const remoteWarnings = (remoteDesc as { warnings?: unknown }).warnings
    if (Array.isArray(remoteWarnings)) {
      const prefix = harnessDeprecationPrefix(opts.adapter)
      for (const warning of remoteWarnings) {
        if (typeof warning === "string" && warning.startsWith(prefix)) {
          bootWarnings.push(warning)
        }
      }
    }
    // The box reports `resumeVia` only when its own adapter actually
    // rehydrated the requested conversation (`resumeSessionId` above) —
    // surfaced on the boot result so the caller can keep the host
    // descriptor's resume honesty (`""` + digest fallback on a blank).
    if (typeof (remoteDesc as { resumeVia?: unknown }).resumeVia === "string") {
      boxResumeVia = (remoteDesc as { resumeVia: string }).resumeVia || undefined
    }
    if (omitCwd && remoteDesc.cwd) resolvedCwd = remoteDesc.cwd
  } catch (err) {
    // The box was fully booted but its own `agent_start` failed — reap the
    // box (kill: it holds nothing of value) and mark the ledger so the
    // failure is never a silent orphan. AIP-36 shared-box: survivors keep
    // the box — detach only.
    // Log the failure here: this path used to be invisible in daemon.log, so
    // a cold-box timeout looked like a spawn that simply vanished (2026-10-29).
    console.warn(
      `[sandbox] boot: agent_start failed (${actualProvider} ${host.sandboxId}, ` +
        `adapter ${opts.adapter}, ${Date.now() - agentStartStartedAt}ms): ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
    // The box is about to be destroyed and its own daemon log with it, so
    // pull what shows why the adapter never started while it still exists.
    if (boxExec) {
      const diagnostics = await boxStartDiagnostics(boxExec)
      if (diagnostics) {
        console.warn(`[sandbox] boot: box diagnostics (${actualProvider} ${host.sandboxId}):\n${diagnostics}`)
      }
    }
    // PARENT RELAY: the boot never completed, so the relay grant minted
    // above is dead on arrival - revoke it instead of leaving a live token
    // behind for a box session that will never exist.
    revokeRelayGrant()
    if (!(await detachOnBootFailure())) {
      await host.stop().catch(() => undefined)
      recordSandboxState(host.sandboxId, "stopped")
    }
    // A device spawn whose E2E channel never came up (after the retry) is a
    // transport failure, not the host daemon rejecting the adapter — surface
    // it as its own 4xx (see `http-server.ts`) so a caller gets an actionable
    // "channel may be flapping" instead of a generic 500.
    if (err instanceof DeviceSpawnUnreachableError) {
      return {
        ok: false,
        code: "device_spawn_unreachable",
        message: err.message,
        details: { target: err.target, attempts: err.attempts },
      }
    }
    return {
      ok: false,
      code: "sandbox_proxy_failed",
      message:
        `agent_start: the sandbox's own agent_start failed for adapter "${opts.adapter}" — ` +
        `${err instanceof Error ? err.message : String(err)}`,
      ...(err instanceof AgentStartTimeoutError
        ? { details: { errorClass: "sandbox_agent_start_timeout", timeoutMs: err.timeoutMs } }
        : {}),
    }
  }

  // WP3 — install + serve the requested app INSIDE the box, then hand the
  // public URL back on the result (the caller stamps it onto the descriptor).
  let appServe: SessionAppServeInfo | undefined
  let appGithubSync: AppGithubWorkspaceAtServe | undefined
  if (opts.appServe) {
    // The app-workspace token is resolved through the daemon's secrets
    // broker (never ambient `process.env`) — the same posture the box's own
    // boot secrets resolution uses above.
    const serve = await startSandboxAppServe(host, opts.appServe, {
      github: { resolveToken: resolveGithubWorkspaceTokenFromBroker },
    })
    if (!serve.ok) {
      // PARENT RELAY: the boot failed after the grant was minted - revoke
      // it (see the `agent_start` failure path above).
      revokeRelayGrant()
      if (!(await detachOnBootFailure())) {
        await host.stop().catch(() => undefined)
        recordSandboxState(host.sandboxId, "stopped")
      }
      return {
        ok: false,
        code: "sandbox_app_serve_failed",
        message: `agent_start: ${serve.message}`,
      }
    }
    appServe = serve.appServe
    // A2 — the app's declared github workspace, pulled to the box by the
    // serve bootstrap; the push-at-close hook (when the declaration opts
    // in) reuses the same declaration.
    appGithubSync = serve.githubWorkspace
  }

  // A2 — opt-in push of the app's github workspace at session close (branch
  // + PR, never the base branch). Rides the proxy's `onBeforeTeardown` —
  // the last moment the box filesystem is reachable — composed with the
  // work-branch delivery hook when both exist; each swallows its own
  // failures, so a push miss never blocks the teardown or the delivery.
  const appGithubPushHook = appGithubSync
    ? createGithubWorkspacePushAtClose({
        sync: appGithubSync.sync,
        ...(boxExec ? { exec: boxExec } : {}),
        ...(deliverySessionId ? { sessionId: deliverySessionId } : {}),
      })
    : undefined
  const trackedDeliveryOpts =
    deliveryTarget && boxExec && deliverySessionId && workspacePlan
      ? trackedSandboxDeliveryOpts({
          exec: boxExec,
          ...(boxReadFile ? { readFile: boxReadFile } : {}),
          target: deliveryTarget,
          outDir: sessionTranscriptDir(deliverySessionId),
          config: opts.checkpointConfig ?? resolveSandboxCheckpointConfig(undefined, undefined),
          baseRef: workspacePlan.baseRef,
          // The box session id the checkpoint's conversation-store
          // passenger is keyed by — the id this spawn's descriptor records
          // as `adapterSessionId` (the proxy's `sessionId`).
          adapterStore: { adapterSessionId: remoteSessionId, adapter: opts.adapter },
          // Stamps `Agentproto-Session:` trailers onto the session's
          // checkpoint commits — PR authorship attribution
          // (pr-provenance.ts `collectBranchAuthors`).
          ...(deliverySessionId ? { sessionId: deliverySessionId } : {}),
          ...(opts.onDelivery ? { onDelivery: opts.onDelivery } : {}),
          ...(opts.onCheckpoint ? { onCheckpoint: opts.onCheckpoint } : {}),
          ...(opts.onDeliveryTargetChanged ? { onTargetChanged: opts.onDeliveryTargetChanged } : {}),
        })
      : undefined
  const onBeforeTeardown = composeTeardownHooks(trackedDeliveryOpts?.onBeforeTeardown, appGithubPushHook)

  if (bootCancelled()) {
    revokeRelayGrant()
    return cancelBoot()
  }

  return {
    ok: true,
    agentSession: createSandboxAgentSessionProxy({
      host,
      remoteSessionId,
      lifecyclePolicy,
      // The box's own report of which postures its adapter enforces through
      // its isolated spawn config — absent from an older box daemon, which
      // then reads as advisory on the host (never over-claimed).
      ...(boxSpawnEnforcedPostures ? { spawnEnforcedPostures: boxSpawnEnforcedPostures } : {}),
      // BOX-LOGIN BRIDGE refresh — re-upload the copy when the HOST's login
      // file changes under a long-lived box (see `createBoxLoginRefresher`;
      // the proxy owns the throttle + closed/detached gate). Absent when the
      // boot-time upload never happened, so a degraded spawn stays degraded
      // instead of discovering a write path it never had.
      ...(refreshBoxLogin ? { refreshLoginFile: refreshBoxLogin } : {}),
      ledger: {
        sandboxId: host.sandboxId,
        provider: actualProvider,
        // AIP-36 shared-box refcount: `close()` detaches THIS session and
        // only kills the box when no other session is still attached.
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      },
      // A provider box outlives a host-daemon restart (shutdown detaches
      // instead of killing it, boot re-attaches). Device sandboxes keep the
      // old behavior: their box daemon is reached through a paired host.
      ...(deviceTarget === undefined ? { detachable: true } : {}),
      // Device spawns only: surface a first-turn failure's raw host line
      // (see `surfaceHostTurnErrors`).
      ...(deviceTarget !== undefined ? { surfaceHostTurnErrors: true } : {}),
      ...(onBeforeTeardown ? { onBeforeTeardown } : {}),
      // AIP-36 — on a shared box, a detaching session removes its own git
      // worktree of the shared clone (only when the final delivery pushed
      // everything; else the worktree stays and the removal says so).
      ...(workspacePlan?.sharedBox?.baseDir && deliveryTarget
        ? {
            worktreeTeardown: {
              baseDir: workspacePlan.sharedBox.baseDir,
              worktreeDir: deliveryTarget.checkoutDir,
              branch: deliveryTarget.branch,
              lockPath: workspacePlan.sharedBox.lockPath,
            },
          }
        : {}),
      ...(trackedDeliveryOpts?.checkpoint ? { checkpoint: trackedDeliveryOpts.checkpoint } : {}),
      // DISK GUARD — the guard's warning lands in the session's transcript
      // as a notice, the same channel the tar checkpoint's notices use.
      ...(opts.onNotice ? { onWarning: opts.onNotice } : {}),
      ...(tarTarget && deliverySessionId
        ? tarCheckpointProxyOpts({
            exec: boxExec,
            ...(boxReadFile ? { readFile: boxReadFile } : {}),
            target: tarTarget,
            outDir: sessionTranscriptDir(deliverySessionId),
            config: opts.checkpointConfig ?? resolveSandboxCheckpointConfig(undefined, undefined),
            ...(opts.onNotice ? { notify: opts.onNotice } : {}),
          })
        : {}),
      // A device target is another daemon reached over the E2E bridge, not
      // a box whose `/health` this host can probe directly.
      ...(deviceTarget === undefined ? { watchdog: {} } : {}),
    }),
    commandPreview: `sandbox:${actualProvider} → ${opts.adapter}`,
    sandboxId: host.sandboxId,
    cwd: resolvedCwd,
    provider: actualProvider,
    ...(host.choice ? { choice: host.choice } : {}),
    sandboxTeardown: lifecyclePolicy.teardown,
    ...(lifecyclePolicy.pauseAfterIdleMs !== undefined
      ? { pauseAfterIdleMs: lifecyclePolicy.pauseAfterIdleMs }
      : {}),
    ...(sessionHolder !== undefined
      ? { sandboxConfig: sandboxConfigForDescriptor(spec.config, sessionHolder) }
      : {}),
    ...(deliveryTarget ? { deliveryTarget } : {}),
    ...(bootNotices.length > 0 ? { notices: bootNotices } : {}),
    ...(bootWarnings.length > 0 ? { warnings: bootWarnings } : {}),
    ...(boxResumeVia ? { resumeVia: boxResumeVia } : {}),
    // BOOTSTRAP P7a — the device provider resolves the paired host's REAL
    // fingerprint at boot (even for a name target); forward it so the
    // caller can stamp `hostFingerprint` on the descriptor.
    ...(host.device ? { deviceFingerprint: host.device.fingerprint } : {}),
    ...(host.egressIp?.publicIp ? { egressIp: { slot: host.egressIp.id, publicIp: host.egressIp.publicIp } } : {}),
    ...(host.ports && Object.keys(host.ports).length > 0 ? { sandboxPorts: host.ports } : {}),
    ...(appServe ? { appServe } : {}),
    // The proxy flattens the box's stream to text (documented limitation),
    // so cost/tokens/model never ride the event stream out of the box. Read
    // them back from the box daemon's own `session_usage` at each turn-end —
    // the same `readUsage` hook hermes uses for its state.db — so the HOST
    // descriptor (and every footer / session_usage built from it) carries
    // the amount the sandboxed session actually spent.
    ...(typeof host.usage === "function"
      ? {
          readUsage: async () => {
            // The harness's `SessionUsageSnapshot` type predates the cache
            // split, so it doesn't declare these fields — the box's answer
            // does carry them.
            const snap: RemoteUsageSnapshot = await host.usage!(remoteSessionId)
            return projectRemoteUsage(snap)
          },
        }
      : {}),
  }
}

/**
 * BOX-LOGIN BRIDGE — read the host's login file, build the redacted copy, and
 * upload it into the box at its home-relative path. Any failure resolves to
 * `{ok: false, message}` (never throws) so the caller degrades to today's
 * fail-loud verify: a bridge that cannot run must not be the thing that kills
 * the spawn, and must NEVER leave a box that spawned unauthenticated — hence
 * the caller stamps `loginFile` only on an `ok: true`. Messages name the FILE
 * or the recipe; no token value ever appears in one (see
 * `box-login-bridge.ts`'s result messages, and the caught-error guards here).
 */
export async function uploadBoxLoginCopy(opts: {
  decl: BoxLoginDecl
  /** The provider's `defaultCwd` — the box home the relative path joins onto. */
  homeDir: string
  writeFile: (path: string, data: Uint8Array) => Promise<void>
  /** Host login home of a profile with its own (`AuthProfile.codexHome`): the
   *  copy is read from `<hostLoginHome>/auth.json` instead of the recipe's
   *  default file. The box path is unchanged. */
  hostLoginHome?: string
}): Promise<{ ok: true; boxPath: string; digest: string } | { ok: false; message: string }> {
  let raw: string
  try {
    raw = await readHostLoginJson(opts.decl, opts.hostLoginHome)
  } catch {
    return {
      ok: false,
      message:
        `box login bridge: the "${opts.decl.recipe}" login file could not be read on the host — ` +
        "the sandbox will verify its own login as before.",
    }
  }
  const copy = buildLoginCopy(opts.decl, raw)
  if (!copy.ok) return { ok: false, message: copy.message }
  const boxPath = join(opts.homeDir, copy.path)
  try {
    await opts.writeFile(boxPath, new TextEncoder().encode(copy.body))
  } catch (err) {
    return {
      ok: false,
      message:
        `box login bridge: writing "${boxPath}" into the sandbox failed — ` +
        `${err instanceof Error ? err.message : String(err)}`,
    }
  }
  return { ok: true, boxPath, digest: copy.digest }
}

/**
 * A resolved host profile is intentionally translated back to the narrow
 * per-spawn auth shape accepted by the sandbox daemon.  The profile reference
 * itself is host-local; only its selected credential can cross this boundary.
 */
function sandboxAuthFromResolved(auth: ResolvedAuthSpec, echo?: AuthEcho): DefaultsAdapterAuthConfig {
  return {
    mode: auth.mode,
    ...(auth.mode === "api-key"
      ? auth.credential !== undefined
        ? { apiKey: auth.credential }
        : {}
      : auth.credential !== undefined
        ? { token: auth.credential }
        : {}),
    ...sandboxSubaccountScope(auth, echo),
  }
}

/**
 * A pinned sub-account's scoping (the env var its bearer rides in, the
 * provider's extra env, the login-less data home) lives only in the host's
 * resolved spec — the box has no profile and no provider to re-derive it.
 * Forward it beside the credential so the box's own driver applies it exactly
 * as the local one does: it layers `extraEnv` over its lean inline config
 * rather than replacing it. Plain-key profiles forward nothing extra.
 */
function sandboxSubaccountScope(
  auth: ResolvedAuthSpec,
  echo: AuthEcho | undefined,
): Pick<DefaultsAdapterAuthConfig, "credentialEnv" | "extraEnv" | "isolateDataHome"> {
  if (auth.credential === undefined || auth.externalCredential) return {}
  const subaccount = echo?.credentialSource === "subaccount"
  return {
    ...(subaccount && auth.setEnv !== "" ? { credentialEnv: auth.setEnv } : {}),
    ...(auth.extraEnv ? { extraEnv: auth.extraEnv } : {}),
    ...(auth.isolateDataHome === false ? { isolateDataHome: false } : {}),
  }
}

/**
 * The concrete provider a failed boot's box lives on, when the provider tagged
 * the error (a composite like `auto` does); otherwise the requested slug.
 * Keeps failed-boot ledger rows resolvable by `sandbox gc`.
 */
function failedBootProvider(err: unknown, requested: string): string {
  if (typeof err === "object" && err !== null) {
    const provider = (err as { provider?: unknown }).provider
    if (typeof provider === "string" && provider !== "") return provider
  }
  return requested
}

/**
 * Stamp a FAILED boot/reconnect into the sandbox ledger with the actual
 * teardown outcome (`paused`/`stopped`). Preserves the existing row's
 * metadata when one is already on disk (a reconnect failure's row predates
 * this spawn); upserts a fresh row when the failure happened before the
 * boot-time stamp ran. Best-effort — never throws.
 */
function markFailedBootLedger(opts: {
  sandboxId: string
  provider: string
  state: "paused" | "stopped"
  /** AIP-36 shared-box amendment — when a FAILED ATTACH leaves survivors
   *  live AND the box was only PAUSED (they can `reuse`-attach back), the
   *  surviving refcount must not be erased by this stamp. A killed box is
   *  terminal for everyone — the flag stays off and the list clears. */
  keepAttachedSessions?: boolean
  label?: string
  cwd?: string
}): void {
  try {
    const ts = new Date().toISOString()
    const prior = readSandboxLedger().find(e => e.sandboxId === opts.sandboxId)
    if (prior) {
      recordSandboxState(opts.sandboxId, opts.state, undefined, opts.keepAttachedSessions)
      return
    }
    const entry: SandboxLedgerEntry = {
      sandboxId: opts.sandboxId,
      provider: opts.provider,
      state: opts.state,
      createdAt: ts,
      updatedAt: ts,
      ...(opts.label ? { label: opts.label } : {}),
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    }
    upsertSandboxLedger(entry)
  } catch {
    // Best-effort, always — a ledger failure must not mask the spawn error.
  }
}

/**
 * `SandboxSecretsConfig.resolver` — resolves an AIP-36 env slug through the
 * host's secrets broker (`mcp/credential-deps.ts`), never `process.env`
 * directly. Returns null (not a thrown error) on any failure or when no
 * broker is wired — `@agentproto/sandbox`'s own `resolveSandboxSecretsEnv`
 * is what turns a null into the loud "missing secret" failure, so a
 * provider that genuinely needs the slug still fails the boot instead of
 * silently running with an empty value.
 */
async function resolveSandboxSecret(slug: string): Promise<string | null> {
  const { resolveSandboxSecret: resolve } = getMcpCredentialDeps()
  if (!resolve) return null
  try {
    return await resolve(slug)
  } catch (err) {
    console.warn(
      `[agent_start] sandbox secret resolution failed for "${slug}": ` +
        `${err instanceof Error ? err.message : String(err)}`,
    )
    return null
  }
}

/**
 * The adapter confinement the driver will actually apply to a LOCAL spawn at
 * `cwd`, for the descriptor's `commandSandbox` echo: an explicit
 * `agent_start.commandSandbox` wins, else the workspace's
 * `.agentproto/command-sandbox.json` `adapterSpawn.mode` (the same
 * precedence `wrapAgentCliSpawn` applies, same reader). `undefined` means
 * nobody engaged the axis. A config-read failure is not a spawn failure: the
 * echo is informational, the driver re-reads the file itself.
 */
export async function resolveEffectiveCommandSandbox(
  requested: SandboxMode | undefined,
  cwd: string,
): Promise<SandboxMode | undefined> {
  if (requested !== undefined) return requested
  try {
    return (await loadAdapterSpawnSandboxConfig(cwd)).mode
  } catch {
    return undefined
  }
}
