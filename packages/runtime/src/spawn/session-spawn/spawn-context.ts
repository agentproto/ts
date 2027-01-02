/** Mutable state shared by the `spawnAgentSessionOnce` steps. */
import type { SessionToolRestrictions } from "../../tools/session-restrictions/types.js"
import { BuildOrchestratorMcp } from "../session-spawn/profile-auth.js"
import type { AcpMcpServer } from "@agentproto/acp"
import { type SessionsRegistry, type SessionDescriptor } from "../../sessions/contract.js"
import { type ResolvedCloudSpawn } from "@agentproto/cloud-agent"
import { type TurnRetryPolicyInput } from "../../lifecycle/turn-retry-policy.js"
import type { AgentAdapterLister, AgentAdapterResolver, CatalogModelsLister } from "../../http/http-adapter-types.js"
import { type WorkspaceRemote } from "../../config/workspaces-config.js"
import type { OrchestratorScope } from "../../orchestration/orchestrator-gateway.js"
import type { WebhookNotifier } from "../../webhook-notifier.js"
import { type SpawnDefaultsConfig, type ResolvedAuthSpec, type AuthEcho } from "../../config/spawn-defaults.js"
import { type ResolvedSessionSkill } from "../../skill-imports.js"
import { type RouteAwareLaunchConfig } from "../../config/launch-config.js"
import { type AuthMethod, type SubaccountPin } from "@agentproto/auth"
import type { RouteSpec } from "../../config/session-config.js"
import { type ResolvedContextContinuityPolicy } from "../../lifecycle/context-continuity.js"
import type { AccountHealthStore } from "../../accounts/health.js"
import { type AccountSlots } from "../../accounts/slots.js"
import { type SpawnBrowserMode } from "../../browser/mount.js"
import { resolveRole, RoleProfile } from "../../orchestration/role.js"
import { type ManifestDelegates } from "../../permissions/delegation-gate.js"
import { type AgentsMdResolution } from "../../agents-md.js"
import { type WorkspaceRulesResolution } from "../../workspace-rules.js"
import { boundaryToSandboxZones, type AppBoundary } from "../../apps/boundary.js"
import { type SandboxProviderResolver } from "../../sandbox/adapters.js"
import { type SharedCheckoutPolicy, type WorktreeIsolationMode, type WorktreeProvisioner, type WorktreeRequest } from "../../git/isolation.js"
import { type SpawnAttachMode } from "../attach.js"
import { type SpawnDedupeMode } from "../dedupe.js"
import { type SpawnAdmission, type SpawnAdmissionCheck } from "../../action-hooks/spawn-admission.js"
import { type ClerkHookConfig } from "@agentproto/clerk"
import { type SecretSessionProvider } from "../../secret-session.js"
import { type ParsedEnvTemplate } from "../../secrets/env-template.js"
import type { Grant } from "@agentproto/policy"
import { type AgentMemoryBinding } from "../../memory/stores.js"
import { type NativeMemoryProjection } from "../../memory/digest.js"
import { type SandboxOrchestratorForward } from "./spawn-helpers.js"
import type { LaunchIdentity } from "../../approvals/native-lines/launch-identity.js"
import type { SpawnAgentSessionDeps, SpawnAgentSessionInput, SpawnAgentSessionResult } from "../session-spawn.js"

/**
 * Mutable state shared by the `spawnAgentSessionOnce` steps. Each step reads
 * what earlier steps produced and publishes what later steps consume; the
 * steps run once, in order, from `spawnAgentSessionOnce`.
 */
export interface SpawnContext {
  deps: SpawnAgentSessionDeps
  input: SpawnAgentSessionInput
  requestedAccess: { profileRef?: string; profileRefs?: string[]; delegateProfileRefs?: string[]; } | undefined
  /** The REQUEST's `auth` block, before `inference` or a preset touches it. */
  requestedAuth: SpawnAgentSessionInput["auth"]
  cwd: string
  role: ReturnType<typeof resolveRole>
  mcpServers: AcpMcpServer[] | undefined
  memoryStoreRoot: string | undefined
  authSpec: ResolvedAuthSpec | undefined
  resumeLineageFields: { resumedFrom?: string; resumeVia?: string } | undefined
  effectivePrompt: string | Record<string, unknown> | unknown[] | undefined
  sandboxPendingId: string | undefined
  sandboxSourceNotices: string[]
  unstageSpawningCaller: () => void
  slotDeps: { accountHealth?: AccountHealthStore | undefined; loadAccountSlots?: (() => Promise<AccountSlots>) | undefined; }
  callerScope: OrchestratorScope | undefined
  registry: SessionsRegistry
  cloudResolved: ResolvedCloudSpawn | undefined
  deviceBridgeArrival: boolean
  resolveSpawnAttach: (() => Promise<SpawnAttachMode>) | undefined
  authIntent: import("../../accounts/spawn-auth-intent.js").SpawnAuthIntent
  harnessDefaultPresetNotice: string | undefined
  resolveAgentAdapter: AgentAdapterResolver
  appBoundary: AppBoundary | undefined
  resolveWorktreeIsolation: (() => Promise<WorktreeIsolationMode>) | undefined
  childDepth: number
  resolveSharedCheckoutPolicy: (() => Promise<SharedCheckoutPolicy>) | undefined
  notifySpawnAdmission: (check: SpawnAdmissionCheck, admission: SpawnAdmission) => void
  explicitCwd: boolean
  explicitWorkspaceSlug: boolean
  provisionWorktree: WorktreeProvisioner | undefined
  worktreeRequest: WorktreeRequest | undefined
  spawnWarnings: string[]
  /** Unknown parentSessionId hint ignored for an attested caller (surfaced as a warning). */
  ignoredUnknownParentSessionId?: string
  /** Unknown attach.parent pin ignored for an attested caller (surfaced as a warning). */
  ignoredUnknownAttachParent?: string
  loadDefaultsConfig: (() => Promise<SpawnDefaultsConfig | undefined>) | undefined
  roleRegistry: Record<string, RoleProfile>
  callerCredentialSessionId: string | undefined
  callerAgentId: string | undefined
  requestedMcpServers: AcpMcpServer[] | undefined
  cloudWorkspaceRemote: WorkspaceRemote | undefined
  daemonMcpUrl: string | undefined
  delegationDenied: boolean
  /** The tool restrictions this spawn decided, recorded on the descriptor and staged for the gateway. */
  toolRestrictions: SessionToolRestrictions | undefined
  buildOrchestratorMcp: BuildOrchestratorMcp | undefined
  bundleIds: string[]
  configDefaults: SpawnDefaultsConfig | undefined
  bundleSkillsUnion: Set<string>
  explicitDaemonMount: boolean | undefined
  parentSessionId: string | undefined
  /** The trusted caller (scope owner, auto-parent or transport caller), kept apart from the parent. */
  launchedBySessionId: string | undefined
  /** Who the session is for the rules, once: read by the native lines before the descriptor exists and written on it by `spawnAgent`. */
  launchIdentity: LaunchIdentity
  presetBrowser: SpawnBrowserMode | undefined
  mintedSessionId: string
  listAgentAdapters: AgentAdapterLister | undefined
  callerAgentMemory: AgentMemoryBinding | undefined
  resolvedSlug: string
  recordedOperator: string | undefined
  callerAgentDelegates: ManifestDelegates | undefined
  spawnDefaults: import("../../config/spawn-defaults.js").ResolvedSpawnDefaults
  resolved: Awaited<ReturnType<AgentAdapterResolver>> | null
  resolveHostAuth: boolean
  listCatalogModels: CatalogModelsLister | undefined
  profileResolvedRoute: RouteSpec | undefined
  resolveAgentsMd: ((cwd: string, inlineMaxKb?: number, opts?: { stopAt?: string; }) => Promise<AgentsMdResolution>) | undefined
  isDeviceSpawn: boolean
  browserReadPaths: string[]
  resolveWorkspaceRules: ((slug: string | undefined) => Promise<WorkspaceRulesResolution>) | undefined
  browserPromptHint: string | undefined
  delegationReach: import("../../orchestration/role.js").DelegationReach
  appendSystemPromptChannel: string | undefined
  resolveSpawnDedupe: (() => Promise<SpawnDedupeMode>) | undefined
  /** The caller owns `input.label` exclusively (see `SpawnAgentSessionInput.exclusiveLabelOwner`). */
  exclusiveLabelOwner: boolean | undefined
  secretSessionProvider: SecretSessionProvider | undefined
  /** Vault spaces for the blind-secrets session, resolved and validated at intake. */
  secretSpaces?: string[]
  /** Parsed `secrets.envTemplate`, validated at intake. */
  secretEnvTemplate?: ParsedEnvTemplate
  resolveProvenanceWrapGh: (() => Promise<boolean>) | undefined
  resolveFooterSkipRepos: (() => Promise<readonly string[]>) | undefined
  resolveFooterOwnerOrgs: (() => Promise<readonly string[]>) | undefined
  cloudRepoEnv: Record<string, string>
  resumeTarget: { adapterSessionId: string; configDir?: string; sourceSessionId?: string; } | undefined
  sessionSkills: ResolvedSessionSkill[]
  launchConfig: RouteAwareLaunchConfig
  boundaryFsZones: ReturnType<typeof boundaryToSandboxZones> | undefined
  boundaryIsolateContext: boolean
  additionalReadPaths: string[]
  memoryProjection: NativeMemoryProjection | undefined
  resumeSource: SessionDescriptor | undefined
  callerAgentManifestPath: string | undefined
  callerAgentRoleHash: string | undefined
  callerAgentToolsHash: string | undefined
  memoryMeta: Record<string, string>
  reactionStamp: { origin: string; meta: { reactionDepth: string; causedByEventId: string; }; } | undefined
  recordedOperatorDigest: string | undefined
  recordedOperatorProved: boolean | undefined
  callerToolDenyGrants: Grant[] | undefined
  /** The refusals this session inherits, copied once when the spawn is prepared (see `inheritedAtSpawn`). */
  inheritedToolDenyGrants: Grant[] | undefined
  callerExposedToolOptIn: string[] | undefined
  worktreeAutoProvisioned: boolean
  descriptorRoute: RouteSpec | undefined
  accessIdentity?: string
  accessProfileEcho: | { profileRef: string; label?: string; endpoint: string; method: AuthMethod; subaccount?: SubaccountPin; ownLogin?: boolean }
    | undefined
  accessSlotByProfile: Map<string, string> | undefined
  resumeLabel: string | undefined
  resumeTaskId: string | undefined
  initialTitle: string | undefined
  attachDecision: import("../attach.js").AttachDecision
  notifyParentOnCrash: boolean; notifyParent: import("../../sessions/notify-parent.js").NotifyParentEvent[]
  recordedDepth: number
  resolvedContextContinuity: ResolvedContextContinuityPolicy
  turnRetryInput: TurnRetryPolicyInput | undefined
  clerkHook: Partial<ClerkHookConfig>
  authEcho: AuthEcho | undefined
  agentsMdResolution: AgentsMdResolution
  workspaceRulesResolution: WorkspaceRulesResolution
  boundaryWarnings: string[]
  bindOrchestratorLifecycle: | ((sessionId: string) => () => void)
    | undefined
  webhookNotifier: WebhookNotifier | undefined
  finish: (result: SpawnAgentSessionResult) => SpawnAgentSessionResult
  preparationLink: { start(preparation: import("../../git/isolation.js").WorktreePreparation, target?: { id?: string; controller?: AbortController; }): void; bind(id: string): void; abort(): void; discardUnbound(): void; }
  sandboxOrchestratorForward: SandboxOrchestratorForward | undefined
  resolveSandboxProvider: SandboxProviderResolver | undefined
  resumeCheckpoint: import("../../lifecycle/checkpoint-resume.js").SessionCheckpointRef | undefined
  boxCwdRequest: string | undefined
  sandboxTarWorkspace: { slug: string } | undefined
  sandboxWorkspace: { slug: string; remote: WorkspaceRemote } | undefined
  resumeBranch: string | undefined
}
