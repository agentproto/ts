/**
 * Zod mirror of `AgentprotoConfig` (`config.ts`) plus a declared registry of
 * every writable key path (`CONFIG_KEYS`) — apply timing, env override,
 * secret/lockout status, and section. `AgentprotoConfig` stays the source of
 * truth (loader/CLI code keeps using the plain interface); this schema exists
 * to VALIDATE what's on disk and to give a future `config_get`/`config_set`
 * (PR-2, see `.plans/agentproto-config/PLAN.md`) one declared surface instead of N bespoke tools.
 *
 * Every object schema is `.passthrough()` so an unknown key survives a
 * validate-then-resave round trip exactly like `loadConfig`/`saveConfig`
 * already preserve unknown keys today (`config.ts:525-526`) — this schema narrows, it never drops.
 */
import { CODEX_DESKTOP_THREAD_ID } from "../codex-desktop-wake.js"
import { trustedSendersSchema } from "../desktop-trusted-senders.js"
import { z } from "zod"
import { contextContinuityPolicySchema } from "./schemas/context-continuity.js"
import { sudoPolicySchema } from "../sudo/contract.js"
import { DEFAULT_APPROVAL_TTL_MS } from "../approvals/types.js"
import type { Grant } from "@agentproto/policy"
import { CatalogProviderSchema } from "@agentproto/model-catalog"
import { sentinelRoutesSchema, sentinelRoutingModeSchema } from "@agentproto/sentinel"
import { adapterDeprecation } from "../harness-alias.js"
import { TASK_BURST_CONFIG_KEYS, taskBurstConfigSchema } from "./task-burst-config.js"
import { USAGE_CONFIG_KEYS, usageConfigSchema } from "./usage-journal-config.js"
import { BUNDLE_VALIDATION_CONFIG_KEYS, bundleValidationConfigSchema } from "./bundle-validation-config.js"
import { FOLLOWUPS_CONFIG_KEYS, followupsConfigSchema, followupsLauncherSchema } from "../followups/config-schema.js"
export { followupsLauncherSchema }
import { TOOLS_DETACH_CONFIG_KEYS, toolsDetachSchema } from "./tools-detach-schema.js"; import { INHERIT_DENY_CONFIG_KEYS } from "./inherit-deny-config.js"; import { REACH_TELLS_CONFIG_KEYS, reachTellsSchema } from "../reach/tells-config.js"; import { CHECKPOINT_PUSH_CONFIG_KEYS } from "./checkpoint-push-config.js"; import { APP_CALL_DECLARED_CONFIG_KEYS } from "./app-call-declared-config.js"; import { APPS_ISOLATED_CONFIG_KEYS, appsIsolatedValueSchema } from "./app-isolated-config.js"; import { APPS_DOOR_CONFIG_KEYS, appsDoorValueSchema } from "./app-door-config.js"; import { APPS_LINK_POLICY_CONFIG_KEYS, APPS_OWNER_OPENING_CONFIG_KEYS } from "./app-owner-opening-config.js"; import { ACCESS_CONFIG_KEYS, accessValueSchema } from "./access-door-config.js"; import { ACCOUNTS_PHONE_CONNECT_CONFIG_KEYS } from "./accounts-phone-connect-config.js"; import { LINK_ANSWER_BOTS_CONFIG_KEYS } from "./link-answer-bots-config.js"
import { MEMORY_CONFIG_KEYS, memoryConfigSchema } from "./memory-config.js"
import { TASK_STEWARD_CONFIG_KEYS, taskStewardSchema } from "./task-steward-config.js"
import { SESSION_ARTIFACT_CONFIG_KEYS, sessionArtifactAllowedDirsSchema } from "./artifact-allowlist-config.js"
import { DAEMON_SERVICE_KEYS } from "./daemon-service-keys.js"; import { WORKTREE_GC_CONFIG_KEYS } from "./worktree-gc-config.js"; import { FOLLOW_CONFIG_KEYS } from "./follow-config-schema.js"
import { APPROVAL_GRANTS_CONFIG_KEYS } from "../approvals/grants-config.js"
import { ANONYMOUS_OPERATOR_CONFIG_KEYS, ANONYMOUS_OPERATOR_SCHEMA, ORIGIN_AS_TOKEN_SCHEMA } from "../operator-proof/config-key.js"
import { APP_DATA_BINDS_CONFIG_KEYS, appDataBindsSchema } from "../apps/data-bindings-config.js"
import { ACCOUNT_SLOT_NAME_RE, SLOT_REF_PREFIX } from "../accounts/slot-ref.js"
// The browser entry: the same pure URL helpers, without pulling node:crypto in.
import { resolvePairPageUrl, DEFAULT_PAIR_PAGE } from "@agentproto/secrets/pairing/browser"
import type {
  AgentprotoConfig,
  AcpAgentConfigEntry, AgentsMdConfig,
  CatalogConfig,
  DaemonConfig,
  FeaturesConfig,
  McpConfig,
  PairingConfig,
  ProfileConfig,
  DeliveryConfig,
  ProvenanceConfig,
  SentinelConfig,
  ApprovalsConfig,
  ReachConfig,
  SessionsConfig,
  SpawnConfig,
  TerminalPreset,
  TitlerConfig,
  TunnelConfig,
  IngressConfig,
  WorktreesConfig,
  MaintainConfig,
  MaintainNotifyConfig,
  HostGuardConfig,
  HostGuardHealthConfig,
} from "./config.js"
import type {
  DefaultsAdapterAuthConfig, DefaultsAdapterConfig, McpDefaultsConfig, SpawnDefaultsConfig,
} from "./spawn-defaults.js"
import type { DeferredToolsConfig } from "../tools/deferred-tools.js"
import type { SpawnBrowserMode } from "../browser/mount.js"
import { DEFAULT_CHECKPOINT_DEADLINE_MS, DEFAULT_CHECKPOINT_INTERVAL_MS, type SandboxCheckpointConfig } from "../sandbox/delivery.js"
import { CHECKPOINT_BRANCH_PREFIX } from "../sandbox/workspace-remote.js"
import {
  checkpointRefPrefixSchema,
  sandboxCheckpointConfigShape,
  sandboxCheckpointOnSchema,
} from "../sandbox/checkpoint-schema.js"

import {
  DEFAULT_WORKTREE_ISOLATION,
  DEFAULT_WORKTREE_PROVISION_CONCURRENCY,
  DEFAULT_WORKTREE_PROVISION_MAX_MS,
  DEFAULT_WORKTREE_PROVISION_STALL_TIMEOUT_MS,
  WORKTREE_ISOLATION_ENV,
  WORKTREE_SHARED_CHECKOUT_ENV,
  DEFAULT_SHARED_CHECKOUT_POLICY,
  WORKTREE_PROVISION_CONCURRENCY_ENV,
  WORKTREE_PROVISION_MAX_ENV,
  WORKTREE_PROVISION_STALL_TIMEOUT_ENV,
} from "../config-constants/worktree-isolation.js"
import { DEFAULT_SPAWN_ATTACH, SPAWN_ATTACH_ENV } from "../config-constants/spawn-attach.js"
import { DEFAULT_SPAWN_DEDUPE, SPAWN_DEDUPE_ENV } from "../config-constants/spawn-dedupe.js"
import { DEFAULT_ATTENTION_DELAY_SEC, ATTENTION_DELAY_ENV } from "../sessions/status.js"
import { DEFAULT_PERMISSION_GRANTS, PERMISSION_RULE_PATTERN } from "../permissions/permission-grants.js"
import {
  TERMINAL_CELL_SIZE_ENV,
  TERMINAL_CELL_SIZE_PATTERN,
  TERMINAL_GRAPHICS_ENV,
  TERMINAL_NAME_ENV,
  TERMINAL_NAME_PATTERN,
  TERMINAL_QUERIES_ENV,
} from "../terminal-query-responder.js"
import { DEFAULT_WRAP_GH, PROVENANCE_WRAP_GH_ENV } from "../config-constants/gh-provenance.js"
import { DEFAULT_AGENTS_MD_INLINE_MAX_KB } from "../config-constants/agents-md.js"
import { DEFAULT_TITLER_MODEL } from "../config-constants/session-titler.js"
import { DEFAULT_MODEL_ROLES, MODEL_ROLE_PRESETS, MODEL_ROLE_PRESET_NAMES } from "../model-roles.js"
import { DEFAULT_BG_TASK_WAKE_GRACE_MS } from "../automation/background-task-wake.js"
import { DEFAULT_NESTED_AGENT, DEFAULT_ROLE_DEPTH_CUTOFF, DEFAULT_ROOT_AGENT } from "../orchestration/role.js"
import { DEFAULT_DELEGATION_GATE_MODE, type DelegationGateMode } from "../permissions/delegation-gate.js"
import { DEFAULT_PROFILE_GATE_MODE, type ProfileGateMode } from "../accounts/profile-gate.js"
import { DEFAULT_STDIO_MOUNT_GATE_MODE, type StdioMountGateMode } from "../permissions/stdio-mount-gate.js"
import {
  DEFAULT_BRAIN_MAX_TRANSCRIPT_BYTES,
  DEFAULT_BRAIN_MAX_TRANSCRIPT_TEXT_BYTES,
  DEFAULT_BRAIN_MAX_INDEX_DOCS,
} from "../memory/brain-ingest-limits.js"
// ── nested zod schemas, one per `config.ts` / `spawn-defaults.ts` interface ──

const deferredToolsConfigSchema: z.ZodType<DeferredToolsConfig> = z.union([
  z.boolean(),
  z.object({ alwaysOn: z.array(z.string()) }).passthrough(),
])

const spawnBrowserModeSchema: z.ZodType<SpawnBrowserMode> = z.union([
  z.literal("headless"),
  z.literal(false),
])

const delegationGateModeSchema: z.ZodType<DelegationGateMode> = z.union([
  z.literal("off"),
  z.literal("observe"),
  z.literal("enforce"),
])

const profileGateModeSchema: z.ZodType<ProfileGateMode> = z.union([
  z.literal("off"),
  z.literal("observe"),
  z.literal("enforce"),
])

const stdioMountGateModeSchema: z.ZodType<StdioMountGateMode> = z.union([
  z.literal("off"),
  z.literal("observe"),
  z.literal("enforce"),
])

const sandboxCheckpointConfigSchema: z.ZodType<SandboxCheckpointConfig> = z
  .object(sandboxCheckpointConfigShape)
  .passthrough()

const optionsMapSchema = z.record(z.string(), z.union([z.boolean(), z.number(), z.string()]))

const defaultsAdapterAuthConfigSchema: z.ZodType<DefaultsAdapterAuthConfig> = z
  .object({
    mode: z.enum(["subscription", "api-key"]).optional(),
    token: z.string().optional(),
    source: z.string().optional(),
    apiKey: z.string().optional(),
    provider: CatalogProviderSchema.optional(),
    // BOX-LOGIN BRIDGE — declared because the runtime's
    // `DefaultsAdapterAuthConfig` carries it, but deliberately PER-SPAWN ONLY:
    // `resolveSpawnDefaults` reads `loginFile` from the call's own auth block
    // (the host stamps it just before `host.start()`, and the box forwards the
    // one it received), never from this block. A static
    // `defaults.adapters.<slug>.auth.loginFile` would outlive the file it
    // describes, so it is accepted and ignored — see `box-login-bridge.ts`.
    loginFile: z.boolean().optional(),
  })
  .passthrough()

const defaultsAdapterConfigSchema: z.ZodType<DefaultsAdapterConfig> = z
  .object({
    skills: z.array(z.string()).optional(),
    options: optionsMapSchema.optional(),
    auth: defaultsAdapterAuthConfigSchema.optional(),
    contextContinuity: contextContinuityPolicySchema.optional(),
    contextSettings: contextContinuityPolicySchema.optional(),
    bundles: z.array(z.string()).optional(),
    daemonMount: z.boolean().optional(),
    contextProfile: z.string().optional(),
  })
  .passthrough()

const mcpDefaultsConfigSchema: z.ZodType<McpDefaultsConfig> = z
  .object({
    deferredTools: deferredToolsConfigSchema.optional(),
    profile: z.string().optional(),
  })
  .passthrough()

/**
 * `defaults.messaging.grants` - explicit AIP-38 grants the messaging ACL and
 * the drive gate honor. The accepted shape is a strict subset of an AIP-38
 * `Grant`: a string principal, at least one `session:message`,
 * `session:prompt` or `session:control` action (with an optional scope),
 * `ttl_seconds`, `granted_at` and `revoked`. Other actions, an object-form
 * principal and conditions are rejected here. This is the one list of
 * session-to-session grants: it keeps its `defaults.messaging` name.
 */
const unsupportedSessionGrantMessage =
  "only session:message, session:prompt and session:control grants with a string principal are honored here"
const sessionGrantActions = ["session:message", "session:prompt", "session:control"] as const
/** `defaults.permissionGrants`: session label -> Claude Code allow rules
 *  (`permission-grants.ts`). */
const permissionGrantsSchema = z.record(
  z.string().min(1).max(128),
  z.array(z.string().regex(PERMISSION_RULE_PATTERN)).max(20),
)

const configMessageGrantSchema: z.ZodType<Grant> = z
  .object({
    principal: z.unknown(),
    effect: z.unknown().optional(),
    actions: z.unknown(),
    conditions: z.unknown().optional(),
    ttl_seconds: z.unknown().optional(),
    granted_at: z.unknown().optional(),
    revoked: z.unknown().optional(),
  })
  .strict()
  .superRefine((g, ctx) => {
    const issue = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: "custom", path, message })
    if (typeof g.principal !== "string" || g.principal.length === 0) {
      issue(["principal"], unsupportedSessionGrantMessage)
    }
    if (g.effect !== undefined && g.effect !== "allow" && g.effect !== "deny") {
      issue(["effect"], 'effect must be "allow" or "deny"')
    }
    if (!Array.isArray(g.actions) || g.actions.length === 0) {
      issue(["actions"], unsupportedSessionGrantMessage)
    } else {
      g.actions.forEach((a: unknown, i) => {
        const action =
          typeof a === "object" && a !== null ? (a as { action?: unknown }).action : undefined
        if (
          typeof action !== "string" ||
          !(sessionGrantActions as readonly string[]).includes(action)
        ) {
          issue(["actions", i, "action"], unsupportedSessionGrantMessage)
          return
        }
        const scope = (a as { scope?: unknown }).scope
        if (scope !== undefined && typeof scope !== "string") issue(["actions", i, "scope"], "scope must be a string")
      })
    }
    if (g.conditions !== undefined) issue(["conditions"], unsupportedSessionGrantMessage)
    if (
      g.ttl_seconds !== undefined &&
      !(typeof g.ttl_seconds === "number" && Number.isFinite(g.ttl_seconds) && g.ttl_seconds > 0)
    ) {
      issue(["ttl_seconds"], "ttl_seconds must be a positive number")
    }
    if (g.granted_at !== undefined && typeof g.granted_at !== "string") {
      issue(["granted_at"], "granted_at must be an ISO 8601 string")
    }
    if (g.revoked !== undefined && typeof g.revoked !== "boolean") {
      issue(["revoked"], "revoked must be a boolean")
    }
  })
  .transform(v => v as Grant)
const messagingGrantsSchema = z.array(configMessageGrantSchema)

const spawnDefaultsConfigSchema: z.ZodType<SpawnDefaultsConfig> = z
  .object({
    skills: z.array(z.string()).optional(),
    options: optionsMapSchema.optional(),
    harnesses: z.record(z.string(), defaultsAdapterConfigSchema).optional(),
    adapters: z.record(z.string(), defaultsAdapterConfigSchema).optional(),
    bundles: z.array(z.string()).optional(),
    browser: z
      .object({
        // "on" is the retired chrome-live mode, still accepted so an old
        // config boots; resolveBrowserBuiltin reads it as "proxy".
        builtin: z.enum(["off", "proxy", "on"]).optional(),
        proxyImport: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
    contextContinuity: contextContinuityPolicySchema.optional(),
    contextSettings: contextContinuityPolicySchema.optional(),
    defaultRoleDepthCutoff: z.number().optional(),
    maxGrantableDelegation: z.number().optional(),
    langfuseTracing: z.boolean().optional(),
    backgroundTaskWake: z
      .object({ enabled: z.boolean().optional(), graceMs: z.number().optional() })
      .passthrough()
      .optional(),
    traceRedactor: z.string().optional(),
    agentPromptInterrupt: z.boolean().optional(),
    apps: z
      .object({
        exposeProvider: z.string().min(1).optional(),
        exposedTools: z.enum(["off", "read", "all"]).optional(),
      })
      .passthrough()
      .optional(),
    messaging: z
      .object({
        allowSiblings: z.boolean().optional(),
        allowSameWorkspace: z.boolean().optional(),
        labelAddressing: z.enum(["open", "tree", "operator"]).optional(),
        peerGroups: z.array(z.array(z.string().min(1))).optional(),
        grants: z.array(configMessageGrantSchema).optional(),
        peerBinding: z.enum(["slug", "verified"]).optional(),
        agentInterrupt: z.enum(["allow", "deny"]).optional(),
        pendingPromptStaleMinutes: z.number().positive().optional(),
        anonymousSend: z.enum(["block", "label"]).optional(),
      })
      .passthrough()
      .optional(),
    identity: z
      .object({
        sessionTokens: z.enum(["off", "shadow", "enforce"]).optional(),
        requireProof: z.array(z.literal("session:spawn")).optional(), anonymousOperator: ANONYMOUS_OPERATOR_SCHEMA.optional(), originAsToken: ORIGIN_AS_TOKEN_SCHEMA.optional(),
      })
      .passthrough()
      .optional(),
    permissionGrants: permissionGrantsSchema.optional(),
    nativeHooks: z
      .object({
        preCompactCheckpoint: z.enum(["off", "on"]).optional(),
        command: z.string().min(1).optional(),
      })
      .passthrough()
      .optional(),
    reactions: z
      .object({
        brainIngest: z
          .object({
            workspaces: z.array(z.string().min(1)).optional(),
            maxTranscriptBytes: z.number().positive().optional(),
            maxTranscriptTextBytes: z.number().positive().optional(),
            maxIndexDocs: z.number().int().positive().optional(),
          })
          .passthrough()
          .optional(),
        clerk: z
          .object({
            workspaces: z.array(z.string().min(1)).optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    prProvenance: z
      .object({
        footer: z
          .object({
            skipRepos: z.array(z.string().min(1)).optional(),
            ownerOrgs: z.array(z.string().min(1)).optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
    tasks: z
      .object({ operatorDelegates: z.array(z.string()).optional(), steward: taskStewardSchema.optional(), burst: taskBurstConfigSchema.optional() }).passthrough().optional(),
    mcp: mcpDefaultsConfigSchema.optional(),
    spawn: z
      .object({
        browser: spawnBrowserModeSchema.optional(),
        defaultAgent: z
          .object({ root: z.string().min(1).optional(), nested: z.string().min(1).optional() })
          .passthrough()
          .optional(),
        delegationGate: delegationGateModeSchema.optional(),
        profileGate: profileGateModeSchema.optional(),
        stdioMountGate: stdioMountGateModeSchema.optional(),
        bundleValidation: bundleValidationConfigSchema.optional(),
        sharedProfiles: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    sandbox: z
      .object({
        checkpoint: sandboxCheckpointConfigSchema.optional(),
        /** Config-declared preflight probes: one shell command in the box, read as yes/no.
         *  Reference them by id from `agent_start({ preflight: [...] })` or a placement rung. */
        preflight: z
          .object({
            probes: z
              .array(
                z.object({
                  id: z.string().min(1),
                  description: z.string().optional(),
                  command: z.string().min(1),
                  okExitCode: z.number().int().optional(),
                  okStdoutMatches: z.string().optional(),
                  koWhen: z
                    .array(
                      z.object({
                        match: z.string().min(1),
                        errorClass: z.enum(["usage-limit", "rate-limit", "auth", "other"]).optional(),
                      }),
                    )
                    .optional(),
                  failAs: z.enum(["ko", "unknown"]).optional(),
                  timeoutMs: z.number().int().positive().optional(),
                  /** When the probe can run; defaults to `prelaunch`. */
                  phase: z.enum(["prelaunch", "postlaunch"]).optional(),
                  /** @deprecated Use `phase`. `true` => prelaunch, `false` => postlaunch. */
                  runsWithSpawnAuth: z.boolean().optional(),
                }),
              )
              .optional(),
          })
          .passthrough()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

const mcpConfigSchema: z.ZodType<McpConfig> = z
  .object({
    noCallerIdentity: z.enum(["block", "ask", "accept"]).optional(),
    modernEra: z.boolean().optional(),
    humanGate: z.boolean().optional(),
    extensions: z.object({ skills: z.boolean().optional() }).passthrough().optional(),
    eventsExtension: z.boolean().optional(),
    eventsStream: z.boolean().optional(),
    humanGateApprovals: z.boolean().optional(),
    humanGateRuns: z.boolean().optional(),
    tasks: z.boolean().optional(),
    tasksTools: z.enum(["both", "agent_start", "agent_prompt"]).optional(),
    tasksTtlMs: z.number().int().positive().optional(),
    tasksMaxTtlMs: z.number().int().positive().optional(),
    tasksMaxPerPrincipal: z.number().int().positive().optional(),
    tasksResultMaxChars: z.number().int().positive().optional(),
  })
  .passthrough()

const daemonConfigSchema: z.ZodType<DaemonConfig> = z
  .object({
    workspace: z.string().optional(),
    port: z.number().optional(),
    bind: z.string().optional(),
    allowedOrigins: z.array(z.string()).optional(),
    frameAncestors: z.union([z.array(z.string()), z.string()]).optional(),
    mcpAppSandbox: z
      .object({
        mode: z.enum(["subdomain", "port", "off"]).optional(),
        port: z.number().optional(),
        publicOrigin: z.string().optional(),
      })
      .strict()
      .optional(),
    strictOrigins: z.boolean().optional(),
    label: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    authToken: z.string().optional(),
    resumeSessionsOnBoot: z.boolean().optional(),
    bootResumePolicy: z.enum(["all", "keepalive"]).optional(),
    bootResumeKeepAliveMaxIdleMinutes: z.number().optional(),
    resumeServicesOnBoot: z.boolean().optional(),
    deliverySupervision: z.object({ enabled: z.boolean().optional(), alertSessionId: z.string().optional() }).passthrough().optional(),
    continueInterruptedOnBoot: z.boolean().optional(),
    idleReapAfterMs: z.number().optional(),
    sandboxIdleReapAfterMs: z.number().optional(),
    crashDetectIntervalMs: z.number().optional(),
    restartSweepIntervalMs: z.number().optional(),
    sandboxGoneRestartDefault: z.boolean().optional(),
    turnStallAfterMs: z.number().optional(),
    reviewSessionRetentionDays: z.number().optional(),
    sessionRetentionDays: z.number().optional(),
    harnessCacheRetentionDays: z.number().optional(),
    adapterCacheRetentionDays: z.number().optional(),
    claudeSocketWake: z.boolean().optional(),
    codexDesktopWakeThreadIds: z.array(z.string().regex(CODEX_DESKTOP_THREAD_ID)).optional(),
    codexDesktopWakeDirectThreadIds: z.array(z.string().regex(CODEX_DESKTOP_THREAD_ID)).optional(),
    desktopTrustedSenders: trustedSendersSchema.optional(),
    desktopTrustedSendersByThread: z.record(z.string().regex(CODEX_DESKTOP_THREAD_ID), trustedSendersSchema).optional(),
  })
  .passthrough()

const titlerConfigSchema: z.ZodType<TitlerConfig> = z
  .object({
    enabled: z.boolean().optional(),
    model: z.string().optional(),
  })
  .passthrough()

const catalogConfigSchema: z.ZodType<CatalogConfig> = z
  .object({
    sources: z.array(z.object({ url: z.string() }).passthrough()).optional(),
    defaultSource: z.union([z.string(), z.literal(false)]).optional(),
  })
  .passthrough()

const tunnelConfigSchema: z.ZodType<TunnelConfig> = z
  .object({
    host: z.string().optional(),
    token: z.string().optional(),
    autoconnect: z.boolean().optional(),
    e2e: z.boolean().optional(),
  })
  .passthrough()

const featuresConfigSchema: z.ZodType<FeaturesConfig> = z
  .object({
    pty: z.boolean().optional(),
    llmEndpoint: z.boolean().optional(),
    deviceInferenceShare: z.boolean().optional(),
    deviceSpawnAllow: z.boolean().optional(),
  })
  .passthrough()

const worktreesConfigSchema: z.ZodType<WorktreesConfig> = z
  .object({
    root: z.string().optional(),
    extraRoots: z.array(z.string()).optional(),
    isolation: z.enum(["always", "on-request", "never"]).optional(),
    sharedCheckout: z.enum(["allow", "warn", "isolate", "reject"]).optional(), gcOnPrEnd: z.boolean().optional(),
    provisionConcurrency: z.number().int().min(0).optional(),
    provisionConcurrencyByRepo: z.record(z.string(), z.number().int().min(0)).optional(),
    provisionLoadFactor: z.number().min(0).optional(),
    provisionStallTimeoutMs: z.number().int().min(0).optional(),
    provisionMaxMs: z.number().int().min(0).optional(),
  })
  .passthrough()

const maintainNotifyConfigSchema: z.ZodType<MaintainNotifyConfig> = z
  .object({
    provider: z.enum(["telegram", "agentpush"]).optional(),
    alias: z.string().min(1).optional(),
    address: z.string().min(1).optional(),
    source: z.string().min(1).optional(),
    channel: z.string().min(1).optional(),
  })
  .passthrough()

/** Default `maintain.concurrency`: maintain runs (one per repo) executing at once. */
export const DEFAULT_MAINTAIN_CONCURRENCY = 2

/** `maintain` block (see `MaintainConfig`). Exported so `maintain-repos.ts`
 *  validates the section with the same schema `config_set` uses. */
export const maintainConfigSchema: z.ZodType<MaintainConfig> = z
  .object({
    workspaces: z.boolean().optional(),
    discover: z.boolean().optional(),
    repos: z.array(z.string().min(1)).optional(),
    exclude: z.array(z.string().min(1)).optional(),
    maxReviews: z.number().int().min(1).optional(),
    reviewPreset: z.enum(MODEL_ROLE_PRESET_NAMES).optional(),
    notify: maintainNotifyConfigSchema.optional(),
    concurrency: z.number().int().min(1).optional(),
    salvage: z.object({ openDraftPrs: z.boolean().optional() }).passthrough().optional(),
  })
  .passthrough()

const hostGuardHealthConfigSchema: z.ZodType<HostGuardHealthConfig> = z
  .object({
    warnLoadPerCore: z.number().nonnegative().optional(),
    critLoadPerCore: z.number().nonnegative().optional(),
    warnSwapPercent: z.number().nonnegative().optional(),
    critSwapPercent: z.number().nonnegative().optional(),
    warnMemAvailablePercent: z.number().nonnegative().optional(),
    critMemAvailablePercent: z.number().nonnegative().optional(),
    warnDaemonUptimeSec: z.number().nonnegative().optional(),
    warnDaemonMemGb: z.number().nonnegative().optional(),
    warnSessions: z.number().nonnegative().optional(),
    critSessions: z.number().nonnegative().optional(),
    warnBusySessions: z.number().nonnegative().optional(),
    critBusySessions: z.number().nonnegative().optional(),
    warnOrphans: z.number().nonnegative().optional(),
    critOrphans: z.number().nonnegative().optional(),
    warnBusyOrphans: z.number().nonnegative().optional(),
    critBusyOrphans: z.number().nonnegative().optional(),
    warnDiskFreeGb: z.number().nonnegative().optional(),
    critDiskFreeGb: z.number().nonnegative().optional(),
  })
  .passthrough()

const hostGuardConfigSchema: z.ZodType<HostGuardConfig> = z
  .object({
    health: hostGuardHealthConfigSchema.optional(),
  })
  .passthrough()

const spawnConfigSchema: z.ZodType<SpawnConfig> = z
  .object({
    attach: z.enum(["always", "on-request"]).optional(),
    dedupe: z.enum(["always", "on-request"]).optional(),
  })
  .passthrough()

const provenanceConfigSchema: z.ZodType<ProvenanceConfig> = z
  .object({ wrapGh: z.boolean().optional() })
  .passthrough()

/** A numeric Telegram user id, digits only (`approvals.humanTelegramIds`). */
const telegramUserIdString = z.string().regex(/^\d+$/, "a Telegram user id is digits only")

export const approvalDecisionAdaptersSchema = z.array(z.object({
  package: z.string().regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/),
  secret: z.string().min(1),
}))

const approvalsConfigSchema: z.ZodType<ApprovalsConfig> = z
  .object({
    decisionAdapters: approvalDecisionAdaptersSchema.optional(),
    webOrigins: z.array(z.string()).optional(),
    telegramBotSecret: z.string().optional(),
    permissionTelegramChatId: z.string().optional(),
    permissionTelegramUserIds: z.array(z.string()).optional(),
    permissionTelegramAlias: z.string().optional(), linkAnswerBots: z.array(z.string()).optional(),
    permissionTelegramTools: z.array(z.string()).optional(),
    telegramApprovalCards: z.boolean().optional(),
    telegramAttachments: z.boolean().optional(),
    humanTelegramIds: z.array(telegramUserIdString).optional(),
    uiBaseUrl: z.url({ protocol: /^https?$/ }).optional(),
    defaultTtlMs: z.number().int().min(0).optional(),
  })
  .passthrough()

/** One adapter instance of a `reach.routes.<principal>` route, by kind. */
const reachRouteEntrySchema = z.discriminatedUnion("kind", [
  z.object({ id: z.string().min(1), kind: z.literal("telegram"), alias: z.string().min(1).optional() }).passthrough(),
  z
    .object({
      id: z.string().min(1),
      kind: z.literal("webhook"),
      url: z.url({ protocol: /^https?$/ }),
      secret: z.string().regex(/^whsec_/, "a webhook secret starts with whsec_"),
      timeoutMs: z.number().int().positive().optional(),
    })
    .passthrough(),
  z
    .object({
      id: z.string().min(1),
      kind: z.literal("chat-sdk"),
      platform: z.literal("whatsapp"),
      to: z.string().regex(/^\d{6,15}$/, "a WhatsApp id is E.164 digits, no +"),
      whatsapp: z
        .object({
          phoneNumberId: z.string().regex(/^\d+$/, "a Cloud API phone number id is digits only"),
          accessToken: z.string().min(1),
        })
        .passthrough(),
      timeoutMs: z.number().int().positive().optional(),
    })
    .passthrough(),
])
const reachRouteSchema = z.array(reachRouteEntrySchema)

const reachConfigSchema: z.ZodType<ReachConfig> = z
  .object({ routes: z.record(z.string(), reachRouteSchema).optional(), tells: reachTellsSchema.optional() })
  .passthrough()

const sessionsConfigSchema: z.ZodType<SessionsConfig> = z
  .object({
    attentionDelaySec: z.number().optional(),
    eventsDir: z.string().optional(),
    artifactAllowedDirs: sessionArtifactAllowedDirsSchema.optional(),
    terminalQueries: z.enum(["auto", "off"]).optional(),
    terminalGraphics: z.boolean().optional(),
    terminalCellSize: z.string().regex(TERMINAL_CELL_SIZE_PATTERN).optional(),
    terminalName: z.string().regex(TERMINAL_NAME_PATTERN).optional(),
  })
  .passthrough()

const agentsMdConfigSchema: z.ZodType<AgentsMdConfig> = z
  .object({ inlineMaxKb: z.number().optional() })
  .passthrough()

/** `pairing.pairPage`: a plain http(s) URL, or a template with `{fp}` in the
 *  hostname — the exact check `pair offer --qr` applies (`resolvePairPageUrl`),
 *  run against a sample fingerprint so a bad template is refused at write
 *  time, not at the next offer. */
const pairPageSchema = z.string().superRefine((value, ctx) => {
  try {
    resolvePairPageUrl(value, "0123456789abcdef")
  } catch (err) {
    ctx.addIssue({ code: "custom", message: err instanceof Error ? err.message : String(err) })
  }
})

const deliveryConfigSchema: z.ZodType<DeliveryConfig> = z
  .object({
    apply: z
      .object({
        types: z.record(z.string(), z.boolean()).optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

const sentinelConfigSchema: z.ZodType<SentinelConfig> = z
  .object({
    autoWatchPrs: z.boolean().optional(),
    autoWatchUrgency: z.enum(["fyi", "next-turn", "steer", "interrupt"]).optional(),
    routes: sentinelRoutesSchema.optional(),
    routing: z
      .object({
        mode: sentinelRoutingModeSchema.optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

const pairingConfigSchema: z.ZodType<PairingConfig> = z
  .object({
    rendezvous: z.string().optional(),
    autoconnect: z.boolean().optional(),
    pairPage: pairPageSchema.optional(),
  })
  .passthrough()

/** One `models` role value: a model id, or `{ model, route?, profile? }`. */
const modelRoleValueSchema = z.union([
  z.string().min(1),
  z
    .object({
      model: z.string().min(1),
      route: z.string().optional(),
      profile: z.string().optional(),
    })
    .passthrough(),
])

const ingressConfigSchema: z.ZodType<IngressConfig> = z
  .object({ publicUrl: z.string().min(1).optional() })
  .passthrough()

const profileConfigSchema: z.ZodType<ProfileConfig> = z
  .object({
    daemon: daemonConfigSchema.optional(),
    tunnel: tunnelConfigSchema.optional(),
    features: featuresConfigSchema.optional(),
  })
  .passthrough()

const acpAgentConfigEntrySchema: z.ZodType<AcpAgentConfigEntry> = z
  .object({
    name: z.string().optional(),
    description: z.string().optional(),
    bin: z.string(),
    bin_args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd_flag: z.string().optional(),
    resumable: z.boolean().optional(),
    models: z
      .object({
        default: z.string().optional(),
        allowed: z.array(z.string()).optional(),
      })
      .passthrough()
      .optional(),
    provider: z.string().optional(),
    install_hint: z.string().optional(),
    deferred_tool_discovery: z.boolean().optional(),
    self_commands: z.array(z.string()).optional(),
  })
  .passthrough()

const terminalPresetSchema: z.ZodType<TerminalPreset> = z
  .object({
    argv: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    cwd: z.string().optional(),
    workspace: z.string().optional(),
    name: z.string().optional(),
    label: z.string().optional(),
    accessProfile: z.string().optional(),
  })
  .passthrough()

const appsConfigSchema = z
  .object({
    linkPolicy: z.unknown().optional(), readGrants: z.record(z.string(), z.array(z.string())).optional(),
    dataRoot: z.string().optional(),
    stateRoot: z.string().optional(),
    dataDirs: z.record(z.string(), z.string()).optional(),
    isolated: appsIsolatedValueSchema.optional(), door: appsDoorValueSchema.optional(), // read by readIsolationSetting and readDoorSetting, not validated here
    dataBinds: appDataBindsSchema.optional(),
    backup: z
      .object({
        command: z.string().min(1),
        frequency: z.union([z.string().min(1), z.number().positive()]),
        maxAge: z.union([z.string().min(1), z.number().positive()]),
      })
      .passthrough()
      .optional(),
  })
  .passthrough()

/** `accountSlots` key: a slot name, no dot (config paths are dotted, so a
 *  dotted name could not be addressed as `accountSlots.<name>`). */
const accountSlotNameSchema = z
  .string()
  .regex(ACCOUNT_SLOT_NAME_RE, 'slot names use letters, digits, "_" and "-" (no dot)')
/** One real auth-profile id, never another slot. Whether the profile exists
 *  and is enabled is checked at USE time (`resolveProfileRef`), not here. */
const accountSlotProfileSchema = z
  .string()
  .min(1)
  .refine(v => !v.startsWith(SLOT_REF_PREFIX), "a slot must name a real auth profile id, not another slot")
/** `accountSlots` value: one real auth-profile id (a slot with one account), or an
 *  ORDERED, non-empty, duplicate-free list of them (a multi-account slot: the first healthy,
 *  eligible account wins). A multi-account slot holds real profiles only, never `slot:`. */
const accountSlotTargetSchema = z.union([
  accountSlotProfileSchema,
  z
    .array(accountSlotProfileSchema)
    .min(1, "a multi-account slot needs at least one account")
    .refine(list => new Set(list).size === list.length, "a multi-account slot lists each account once"),
])
/**
 * Top-level mirror of `AgentprotoConfig`. `.passthrough()` at every level
 * (including here) means an unknown top-level key round-trips unchanged,
 * matching `AgentprotoConfig`'s own `[unknown: string]: unknown` index
 * signature.
 */
export const agentprotoConfigSchema = z
  .object({
    version: z.number().optional(),
    mcp: mcpConfigSchema.optional(),
    daemon: daemonConfigSchema.optional(),
    ingress: ingressConfigSchema.optional(),
    tunnel: tunnelConfigSchema.optional(),
    features: featuresConfigSchema.optional(),
    pairing: pairingConfigSchema.optional(),
    worktrees: worktreesConfigSchema.optional(),
    maintain: maintainConfigSchema.optional(),
    hostGuard: hostGuardConfigSchema.optional(),
    spawn: spawnConfigSchema.optional(),
    sessions: sessionsConfigSchema.optional(),
    provenance: provenanceConfigSchema.optional(),
    followups: followupsConfigSchema.optional(),
    approvals: approvalsConfigSchema.optional(),
    sudo: sudoPolicySchema.optional(),
    reach: reachConfigSchema.optional(),
    agentsMd: agentsMdConfigSchema.optional(),
    memory: memoryConfigSchema.optional(),
    delivery: deliveryConfigSchema.optional(),
    sentinel: sentinelConfigSchema.optional(),
    models: z.record(z.string(), modelRoleValueSchema).optional(),
    modelRolePreset: z.enum(MODEL_ROLE_PRESET_NAMES).optional(),
    titler: titlerConfigSchema.optional(),
    catalog: catalogConfigSchema.optional(),
    profiles: z.record(z.string(), profileConfigSchema).optional(),
    activeProfile: z.string().optional(),
    accountSlots: z.record(accountSlotNameSchema, accountSlotTargetSchema).optional(),
    defaults: spawnDefaultsConfigSchema.optional(),
    acpAgents: z.record(z.string(), acpAgentConfigEntrySchema).optional(),
    terminalPresets: z.record(z.string(), terminalPresetSchema).optional(),
    apps: appsConfigSchema.optional(),
    tools: toolsDetachSchema.optional(),
    usage: usageConfigSchema.optional(), access: accessValueSchema.optional(),
  })
  .passthrough()

// ── compile-time drift guard ──
//
// `AgentprotoConfig` (config.ts) stays the source of truth. This checks, per
// top-level block, that the schema's inferred output is assignable to the
// interface — so retyping/removing a field on the schema side without
// updating the interface (or vice versa in a way that narrows the schema)
// fails `pnpm check-types`.
//
// Checked per-block (rather than as one whole-object comparison) because
// `AgentprotoConfig`'s `[unknown: string]: unknown` index signature collapses
// `keyof AgentprotoConfig` to `string | number`, which would make a
// mapped-type-over-`keyof` check vacuous.
//
// Only ONE direction (schema output → interface) is checked. The reverse
// (interface → schema output) turns out not to be meaningfully checkable
// here: every nested object schema is `.passthrough()`'d (by requirement —
// unknown keys must survive), and a `.passthrough()` schema's inferred
// output always carries an implicit `[x: string]: unknown` catchall. That
// catchall structurally satisfies ANY interface shape (every property type is assignable to
// `unknown`), so `AgentprotoConfig[K] extends ConfigSchemaOutput[K]` is both vacuous (it can never
// catch "the interface grew a field the schema forgot") AND empirically fails to compile even for
// the most trivial single-field case, for reasons internal to how TypeScript resolves a
// passthrough object's catchall against a plain (non-indexed) interface. Since it can't do the
// job it would be there for, it's dropped rather than kept as a check that always passes (or
// always breaks) for reasons unrelated to real drift. The `findUnclassifiedConfigPaths` drift
// TEST (`__tests__/config-schema.test.ts`) covers the complementary direction at runtime: every
// leaf the schema itself declares must be classified in `CONFIG_KEYS`.
type ConfigSchemaOutput = z.infer<typeof agentprotoConfigSchema>
type Extends<A, B> = [A] extends [B] ? true : false
type AssertTrue<_T extends true> = void

type ConfigTopLevelKey =
  | "version"
  | "daemon"
  | "ingress"
  | "mcp"
  | "tunnel"
  | "features"
  | "pairing"
  | "worktrees"
  | "maintain"
  | "spawn"
  | "sessions"
  | "provenance"
  | "followups"
  | "approvals"
  | "sudo"
  | "agentsMd"
  | "memory"
  | "sentinel"
  | "models"
  | "modelRolePreset"
  | "titler"
  | "catalog"
  | "profiles"
  | "activeProfile"
  | "accountSlots"
  | "defaults"
  | "acpAgents"
  | "terminalPresets"
  | "apps" | "usage"
  | "hostGuard"

type SchemaOutputMatchesInterfaceByKey = {
  [K in ConfigTopLevelKey]: Extends<NonNullable<ConfigSchemaOutput[K]>, NonNullable<AgentprotoConfig[K]>>
}
type AllTrue<T extends Record<string, boolean>> = T[keyof T] extends true ? true : false

type _SchemaOutputMatchesInterface = AssertTrue<AllTrue<SchemaOutputMatchesInterfaceByKey>>

// ── key registry ──
//
// One entry per key path a human or a future `config_get`/`config_set`
// (PR-2) can act on. `path` uses `*` for a record's dynamic key segment
// (`defaults.adapters.*.skills`, `acpAgents.*.bin`) — see `findConfigKey`.
// `schema` validates ONE value at that path, not the whole config.

export type ConfigKeyApply = "hot" | "restart"

export type ConfigKeySection =
  | "wallets"
  | "harnesses"
  | "models"
  | "defaults"
  | "remote"
  | "daemon"
  | "advanced"

export interface ConfigKeyEntry {
  /** Dot-notation path; `*` stands in for a record's dynamic key. */
  path: string
  /** Validates a single value written at this path. */
  schema: z.ZodTypeAny
  /** `"hot"`: re-read from disk at next use (next spawn / next call).
   *  `"restart"`: read once at daemon boot; a write needs a restart to
   *  take effect. */
  apply: ConfigKeyApply
  /** Env var that silently shadows this key's file value, if any. */
  env?: string
  /** The value is credential material — never echoed back in full, only
   *  `{ set }` (see `redactConfigValue`). */
  secret?: true
  /** Field names inside the value (at any depth, arrays included) that hold
   *  credential material: each is redacted to `{ set }` on read while the
   *  rest of the value is shown. For a key whose value is a structure with a
   *  secret inside, like `reach.routes.*` and its webhook `secret`. */
  secretFields?: readonly string[]
  /** False for a key that a future config_set must refuse (secret
   *  credential fields and daemon-lockout fields) — hand-edit only. */
  writable: boolean
  section: ConfigKeySection
  label: string
  help: string
  /** Effective default when the key is absent. Omitted when there is no
   *  single default (e.g. the default is conditional, or the daemon
   *  requires the operator to set it explicitly). */
  default?: unknown  /** Set on a key kept only as a deprecated alias: `replacedBy` is the
   *  canonical path, `message` the dated deprecation line. The key still
   *  works (read as a fallback of `replacedBy`). */
  deprecated?: { replacedBy: string; message: string }
}

const bool = z.boolean()
const str = z.string()
const num = z.number()
const strArray = z.array(z.string())
/** `defaults.messaging.peerGroups` - groups of workspace slugs. Every slug
 *  must be a non-empty string (an empty slug would never match a session's
 *  workspace and only widens the config's surface). */
const peerGroupsSchema = z.array(z.array(z.string().min(1)))

/** `defaults.reactions.brainIngest.workspaces` - workspace slugs whose
 *  completed sessions are ingested by the durable brain-ingest reaction. */
const brainIngestWorkspacesSchema = z.array(z.string().min(1))
/** `defaults.reactions.clerk.workspaces` - workspace slugs whose clerk passes
 *  are dispatched by the durable reaction instead of the legacy dispatch. */
const clerkReactionWorkspacesSchema = z.array(z.string().min(1))

/** `defaults.harnesses.*`: per-harness spawn defaults. Each key is also
 *  exposed under its deprecated `defaults.adapters.*` spelling (see
 *  {@link deprecatedAdapterDefaultsKey}). */
const HARNESS_DEFAULTS_KEYS: readonly ConfigKeyEntry[] = [
  {
    path: "defaults.harnesses.*.skills",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness default skills",
    help: "Skills auto-applied to spawns of this harness (unioned with the global default).",
  },
  {
    path: "defaults.harnesses.*.options",
    schema: optionsMapSchema,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness default options",
    help: "AIP-45 options auto-applied to spawns of this harness.",
  },
  {
    path: "defaults.harnesses.*.bundles",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness default capability bundles",
    help: "Bundle ids (bundle_list) auto-attached to spawns of this harness (unioned with the global default).",
  },
  {
    path: "defaults.harnesses.*.daemonMount",
    schema: z.boolean(),
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness daemon self-mount opt-in",
    help: "Explicitly mount the daemon's own scoped /mcp for spawns of this harness, for harnesses outside the default self-mount allowlist (opencode, codex, …).",
    default: false,
  },
  {
    path: "defaults.harnesses.*.contextProfile",
    schema: z.string(),
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness context profile",
    help: "Context profile (full, lean, …) for spawns of this harness that name none. opencode executors default to lean; set full to opt out.",
  },
  {
    path: "defaults.harnesses.*.contextContinuity",
    schema: contextContinuityPolicySchema,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness context-continuity policy",
    help: "Legacy alias of defaults.harnesses.<slug>.contextSettings: per-harness context-settings fragment, layered over the global block. Each setting layers on its own.",
  },
  {
    path: "defaults.harnesses.*.contextSettings",
    schema: contextContinuityPolicySchema,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness context settings",
    help: "AIP-46 name of defaults.harnesses.<slug>.contextContinuity: per-harness context-settings fragment layered over the global block. Each setting layers on its own; a key here wins over the same key in contextContinuity.",
  },
  {
    path: "defaults.harnesses.*.auth.mode",
    schema: z.enum(["subscription", "api-key"]),
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness auth mode",
    help: "\"subscription\" or \"api-key\". Omitted ⇒ resolver picks by ordered preference.",
  },
  {
    path: "defaults.harnesses.*.auth.token",
    schema: str,
    apply: "hot",
    secret: true,
    writable: false,
    section: "harnesses",
    label: "Harness subscription token",
    help: "Subscription bearer token. Wallet secrets belong in auth profiles; this field is not writable through config_set.",
  },
  {
    path: "defaults.harnesses.*.auth.source",
    schema: str,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness subscription source",
    help: "Opt-in self-refreshing subscription source, e.g. \"claude-code-oauth\".",
  },
  {
    path: "defaults.harnesses.*.auth.apiKey",
    schema: str,
    apply: "hot",
    secret: true,
    writable: false,
    section: "harnesses",
    label: "Harness API key",
    help: "Explicit API key for \"api-key\" mode. Wallet secrets belong in auth profiles; this field is not writable through config_set.",
  },
  {
    path: "defaults.harnesses.*.auth.provider",
    schema: CatalogProviderSchema,
    apply: "hot",
    writable: true,
    section: "harnesses",
    label: "Harness auth provider pin",
    help: "Per-harness provider pin, overriding the harness's fixed/model-derived provider.",
  },
  {
    path: "defaults.harnesses.*.auth.loginFile",
    schema: z.boolean(),
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "Harness box-login bridge marker",
    help:
      "Per-spawn box-login bridge marker (see box-login-bridge.ts): stamped by the host on the auth block it forwards into a sandbox box, never set from config, because a static value would outlive the file it describes. Accepted here so the key is classified and explicitly not writable.",
  },

]

/** The deprecated `defaults.adapters.*` twin of a `defaults.harnesses.*`
 *  key: same schema and behaviour, flagged `deprecated`. A field set under
 *  `defaults.harnesses.<slug>` wins over the same field here. */
function deprecatedAdapterDefaultsKey(entry: ConfigKeyEntry): ConfigKeyEntry {
  const replacedBy = entry.path
  return {
    ...entry,
    path: entry.path.replace(/^defaults\.harnesses\./, "defaults.adapters."),
    label: `${entry.label} (deprecated)`,
    deprecated: { replacedBy, message: adapterDeprecation("defaults.adapters", "defaults.harnesses") },
  }
}

export const CONFIG_KEYS: readonly ConfigKeyEntry[] = [
  // ── mcp ──
  {
    path: "mcp.noCallerIdentity",
    schema: z.enum(["block", "ask", "accept"]),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP calls without a caller identity",
    help: "How the MCP gateway handles a tool call that carries no caller identity (Claude Code / Claude Desktop connecting directly). block (default) refuses with no_caller_identity. accept lets an identity-less message_send go out as the anonymous sender claude-code, with no ACL elevation and never as any session. ask parks such a send on a human approval before it is delivered.",
    default: "block",
  },
  {
    path: "mcp.modernEra",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP 2026-07-28 modern era on /mcp",
    help: "When true (default), the root /mcp gateway serves MCP 2026-07-28 (server/discover and modern requests) alongside 2025-11-25. Set to false to route all /mcp traffic to the legacy 2025-11-25 transport.",
    default: true,
  },
  {
    path: "mcp.humanGate",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP 2026-07-28 MRTR elicitation gate",
    help: "When true (default), modern 2026-07-28 MCP clients declaring elicitation receive InputRequiredResult for four surfaces: held permissions, session questions, pending approvals (url, with approvals.uiBaseUrl; see mcp.humanGateApprovals) and runs parked for human input, observed by the operator on workflow_status (see mcp.humanGateRuns). Set to false to turn every surface off and return standard tool results without MRTR.",
    default: true,
  },
  {
    path: "mcp.extensions.skills",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Skills extension on /mcp",
    help: "When true (default), the 2026-07-28 era of the root /mcp gateway serves the beta Skills extension (skills/list, skills/get, skill:// resources) for the imported-skills registry. Set to false to stop announcing it and serving it. Skills delivered at spawn are unaffected.",
    default: true,
  },
  {
    path: "mcp.eventsExtension",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Events extension (events/poll)",
    help: "When true (default), events/poll and the io.modelcontextprotocol/events extension are served and declared in server/discover. Set to false to keep only events/list, events/subscribe and events/unsubscribe (webhook delivery).",
    default: true,
  },
  {
    path: "mcp.eventsStream",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Events push delivery (events/stream)",
    help: "When true (default), the 2026-07-28 era serves events/stream (push delivery over SSE) and lists \"push\" in each event type's delivery modes. Only read while mcp.eventsExtension is on. Set to false to answer events/stream with -32601 and stop advertising push; poll and webhook are unaffected.",
    default: true,
  },
  {
    path: "mcp.humanGateApprovals",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP elicitation for pending approvals",
    help: "When true (default) and approvals.uiBaseUrl is set, modern MCP clients declaring url elicitation are sent to the human approval page for a pending approval on approval_get / approval_wait. An accept never decides or consumes the approval. Set to false to turn this surface off alone.",
    default: true,
  },
  {
    path: "mcp.humanGateRuns",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP elicitation for parked runs",
    help: "When true (default), an operator calling workflow_status on a run parked for human input (with a flat non-secret schema) receives an input_required form; the reply resumes the run through its own resolver. Set to false to turn this surface off alone.",
    default: true,
  },
  {
    path: "mcp.tasks",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks extension on /mcp",
    help: "When true (default), modern 2026-07-28 MCP clients that declare the Tasks extension receive a task handle for the turn started by agent_start / agent_prompt (tasks/get, tasks/update, tasks/cancel). Set to false to stop announcing the extension and answer those tools as before.",
    default: true,
  },
  {
    path: "mcp.tasksTools",
    schema: z.enum(["both", "agent_start", "agent_prompt"]),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks: tools that return a task",
    help: "Which tools answer a Tasks-declaring client with a task handle: both (default), agent_start only (its first prompt), or agent_prompt only. Applied to every client alike.",
    default: "both",
  },
  {
    path: "mcp.tasksTtlMs",
    schema: num,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks: retention after the end (ms)",
    help: "How long a finished task stays readable, counted from the moment it reaches a terminal state. Clamped to mcp.tasksMaxTtlMs. A task that is not finished is never purged.",
    default: 86400000,
  },
  {
    path: "mcp.tasksMaxTtlMs",
    schema: num,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks: retention ceiling (ms)",
    help: "Upper bound on the retention of a finished task.",
    default: 604800000,
  },
  {
    path: "mcp.tasksMaxPerPrincipal",
    schema: num,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks: unfinished tasks per caller",
    help: "Cap on the tasks one caller may hold that have not ended. A call beyond it is refused before any turn or ledger entry is created.",
    default: 32,
  },
  {
    path: "mcp.tasksResultMaxChars",
    schema: num,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "MCP Tasks: stored result size (chars)",
    help: "Bound on the final assistant text kept in a task result (cut at the bound, flagged truncated, secrets redacted). A transcript is never stored.",
    default: 8192,
  },
  // ── daemon ──
  {
    path: "daemon.workspace",
    schema: str,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Workspace",
    help: "Absolute path the daemon binds to at boot.",
  },
  {
    path: "daemon.port",
    schema: num,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Port",
    help: "Local HTTP port. Changing this from a UI served BY the daemon can cut the UI off; hand-edit only.",
    default: 18790,
  },
  {
    path: "daemon.bind",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Bind address",
    help: "Bind address. Lockout: a bad value here can make the daemon unreachable.",
    default: "127.0.0.1",
  },
  {
    path: "daemon.allowedOrigins",
    schema: strArray,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Allowed origins",
    help: "Trusted browser origins for mutating /sessions/* routes, in addition to the hardcoded localhost defaults. Lockout: a bad value can lock a browser UI out.",
  },
  {
    path: "daemon.frameAncestors",
    schema: z.union([strArray, str]),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "App page frame ancestors",
    help: "Extra origins allowed to embed the app page GET /apps/:appId/ui in an iframe, on top of vscode-webview: and vscode-file: (for example https://web.telegram.org to let a browser-based Telegram client frame it). Only exact https://host[:port] origins and custom schemes are honoured; * and wildcards are refused because the page injects the tool-call bridge. Lockout: a bad value can make an embedded page refuse to load.",
  },
  {
    path: "daemon.mcpAppSandbox.mode",
    schema: z.enum(["subdomain", "port", "off"]),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "MCP App sandbox mode",
    help: "How MCP App views get a sandbox origin distinct from the daemon's (MCP Apps spec). subdomain (default): <token>.sandbox.localhost on the daemon's own port, one origin per view; port: a second listener on daemon.mcpAppSandbox.port, for browsers that do not resolve *.localhost; off: no sandbox origin, views run in the restricted opaque-origin srcdoc (some, such as emulators, will not run).",
  },
  {
    path: "daemon.mcpAppSandbox.port",
    schema: num,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "MCP App sandbox port",
    help: "Port of the dedicated sandbox listener when daemon.mcpAppSandbox.mode is port. Must differ from the daemon's own port. The daemon refuses every request that carries this origin.",
  },
  {
    path: "daemon.mcpAppSandbox.publicOrigin",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "MCP App sandbox public origin",
    help: "One fixed public origin (for example a tunnel hostname such as https://sbx.example.com) that routes to this daemon and serves MCP App views for pages reached through the tunnel. It must be a hostname DEDICATED to this purpose, different from the one you use to reach the daemon: every request on it is served by the sandbox handler (documents only), so the daemon's own API is unreachable there, and its origin is never trusted by the daemon's routes.",
  },
  {
    path: "approvals.webOrigins",
    schema: strArray,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Approval web-click origins",
    help: "Origins allowed to decide a pending approval via POST /approvals/:id/decision (web_click channel). Empty (default) turns the channel off entirely. A SEPARATE allowlist from daemon.allowedOrigins, which is not automatically trusted to decide approvals. While defaults.identity.anonymousOperator closes approval_card_decision (its default), this route also takes only a paired device's call or one carrying the operator proof: a plain browser page is refused. Lockout: a bad value can lock the web decision UI out.",
    default: [],
  },
  {
    path: "approvals.decisionAdapters",
    schema: approvalDecisionAdaptersSchema,
    apply: "restart",
    secretFields: ["secret"],
    writable: false,
    section: "daemon",
    label: "Approval decision adapters",
    help: "Owner-installed packages exporting approvalDecisionAdapter and their bridge bearer credentials. Install packages in the config directory's node_modules or alongside the runtime.",
  },
  {
    path: "approvals.telegramBotSecret",
    schema: str,
    apply: "restart",
    secret: true,
    writable: false,
    section: "daemon",
    label: "Approval telegram bot secret",
    help: "Shared bearer secret gating POST /approvals/:id/decision/telegram (telegram channel). A Telegram webhook callback has no browser Origin to check, so this secret IS the credential, held only by the trusted bot-bridge service. Unset (default) disables the bridge bearer route.",
  },
  {
    path: "approvals.permissionTelegramChatId",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Permission Telegram chat id",
    help: "Telegram chat that receives a tap-to-approve message for each pending permission on a bridged tool (default send_message). The bridge starts only when this AND approvals.permissionTelegramUserIds are set. Unset (default) = no bridge.",
  },
  {
    path: "approvals.permissionTelegramUserIds",
    schema: strArray,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Permission Telegram user ids",
    help: "Telegram user ids allowed to tap Allow/Reject on a permission message. Taps from anyone else, or from another chat, are refused. Empty (default) = no bridge.",
    default: [],
  },
  {
    path: "approvals.permissionTelegramAlias",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Permission Telegram bot alias",
    help: "Bot credential alias used to send the approval messages, and the alias a signed telegram inbound endpoint must carry for its taps to reach the bridge.",
    default: "default",
  },
  {
    path: "approvals.permissionTelegramTools",
    schema: strArray,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Permission Telegram tools",
    help: "Tool names whose pending permissions are mirrored to Telegram. Which calls are held at all is decided by .agentproto/hooks.json rules.",
    default: ["send_message"],
  },
  {
    path: "approvals.telegramApprovalCards",
    schema: bool,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Telegram approval cards",
    help: "Send each pending approval (for example a Bureau recipe write) to the Telegram chat as an Approve / Refuse card, and let a tap from an allowed user decide it through the telegram channel. Reuses approvals.permissionTelegramChatId, approvals.permissionTelegramUserIds and approvals.permissionTelegramAlias, and does nothing until those are set. Default false.",
    default: false,
  },
  {
    path: "approvals.telegramAttachments",
    schema: bool,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Telegram approval files",
    help: "Send the files named in an approval's preview.attachments to the Telegram chat as documents and photos, before the card. Default false: the card is a short notification that only names the files, which stay on the approval page.",
    default: false,
  },
  {
    path: "approvals.uiBaseUrl",
    schema: z.url({ protocol: /^https?$/ }),
    apply: "hot",
    writable: false,
    section: "daemon",
    label: "Approval page base URL",
    help: "Base URL of the authenticated human approval page (an external console). A pending approval is projected to MCP clients as a url elicitation to <uiBaseUrl>?approval=<id>, never with a credential in the link. The Telegram approval card also links it: a card that announces the page (a cut, more sections or links) or that needs it (preview presentation \"webview\", or files the chat does not receive) carries a Voir button to it. Without it, such a request is not left without a path: the full text is sent in successive Telegram messages, closed by the native Approve / Refuse. Unset (default): no approval elicitation is produced. Owner-only: an agent must not point humans at another page.",
  },
  ...LINK_ANSWER_BOTS_CONFIG_KEYS, ...FOLLOWUPS_CONFIG_KEYS, ...APP_DATA_BINDS_CONFIG_KEYS, ...APPROVAL_GRANTS_CONFIG_KEYS, ...ANONYMOUS_OPERATOR_CONFIG_KEYS, ...BUNDLE_VALIDATION_CONFIG_KEYS, ...TASK_BURST_CONFIG_KEYS, ...TOOLS_DETACH_CONFIG_KEYS, ...INHERIT_DENY_CONFIG_KEYS, ...REACH_TELLS_CONFIG_KEYS, ...CHECKPOINT_PUSH_CONFIG_KEYS, ...APP_CALL_DECLARED_CONFIG_KEYS, ...APPS_ISOLATED_CONFIG_KEYS, ...APPS_DOOR_CONFIG_KEYS, ...APPS_OWNER_OPENING_CONFIG_KEYS, ...APPS_LINK_POLICY_CONFIG_KEYS, ...ACCESS_CONFIG_KEYS, ...ACCOUNTS_PHONE_CONNECT_CONFIG_KEYS, ...TASK_STEWARD_CONFIG_KEYS, ...SESSION_ARTIFACT_CONFIG_KEYS, ...USAGE_CONFIG_KEYS, ...FOLLOW_CONFIG_KEYS, ...WORKTREE_GC_CONFIG_KEYS,
  {
    path: "approvals.defaultTtlMs",
    schema: z.number().int().min(0),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Approval default lifetime (ms)",
    help: "How long a pending approval that names no expiresAt stays open before it expires, counted from its request. An explicit expiresAt always wins. Also applies to approvals already stored without one: they expire at their request time plus this value, on the next read. 0 keeps them pending until a human decides or the operator cancels. Default 604800000 (7 days). Owner-only: an agent session cannot shorten how long a human has to decide.",
    default: DEFAULT_APPROVAL_TTL_MS,
  },
  {
    path: "approvals.humanTelegramIds",
    schema: z.array(telegramUserIdString),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Approval link Telegram user ids",
    help: "Telegram user ids allowed to read and decide a pending approval through an approval link: a link-session token whose approvalId claim names that one approval, on GET /approvals/:id and POST /approvals/:id/decision/telegram. The token must come from the approval page app (the one approvals.uiBaseUrl names, else the built-in conversation app). The id is the one Telegram initData verified when the link was opened. Digits only. Empty (default) turns approval links off: both routes refuse every link token. With exactly one id here, that human is also the owner for a personal approval request, provided they can really answer: their id is in approvals.permissionTelegramUserIds (native cards on), or approvals.uiBaseUrl is set and the bot token of approvals.permissionTelegramAlias is stored (telegram_bot_token_set) so the verified link can answer; otherwise personal requests are refused. Owner-only: an agent session cannot widen who may approve.",
    default: [],
  },
  {
    path: "reach.routes.*",
    schema: reachRouteSchema,
    apply: "restart",
    secretFields: ["secret", "accessToken"],
    writable: false,
    section: "daemon",
    label: "REACH route",
    help: 'How the daemon reaches a principal (only "owner" is read today) for each pending approval: an ordered list of adapters, tried in turn until one acknowledges (delivered, deferred or deduped). Each entry is { id, kind: "telegram", alias? } (the daemon\'s own approval card, needs approvals.telegramApprovalCards) or { id, kind: "webhook", url, secret, timeoutMs? } (a signed POST of the message, Standard Webhooks with a whsec_ secret, answered by a receipt within timeoutMs, default 5000) or { id, kind: "chat-sdk", platform: "whatsapp", to, whatsapp: { phoneNumberId, accessToken }, timeoutMs? } (one WhatsApp Cloud API text to the wa_id in to, tell only: an approval ask answers undelivered and goes on down the route; needs the optional @agentproto/reach-chat-sdk package, else the entry is skipped; timeoutMs default 10000). Every attempt is kept in the approval\'s reach.json; a pending approval with no acknowledgement after 60 s is logged "reach: MISSING" and sent through the last telegram entry. The webhook secret and the chat-sdk accessToken are never shown by config_get. Unset (default): no router, the Telegram card bridge announces every approval itself, as before.',
  },
  {
    path: "daemon.strictOrigins",
    schema: bool,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Strict origins",
    help: "When true, only origins in allowedOrigins are trusted (no auto-trust of localhost-on-any-port). Lockout: pairs with allowedOrigins.",
    default: false,
  },
  ...DAEMON_SERVICE_KEYS,
  {
    path: "daemon.resumeSessionsOnBoot",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Resume sessions on boot",
    help: "Eagerly re-spawn eligible agent-cli sessions that died from a daemon restart.",
    default: false,
  },
  {
    path: "daemon.bootResumePolicy",
    schema: z.enum(["all", "keepalive"]),
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Boot resume policy",
    help: "When resumeSessionsOnBoot is enabled, restore all eligible sessions or only sessions with keepAlive set. Other sessions remain resumable on their next prompt.",
    default: "all",
  },
  {
    path: "daemon.bootResumeKeepAliveMaxIdleMinutes",
    schema: num,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "KeepAlive boot-resume idle cutoff (minutes)",
    help: "When resumeSessionsOnBoot is enabled, do not eagerly resume a keepAlive session that has been idle (since its last turn-end) longer than this many minutes. It stays resumable on its next prompt or session_restart. Only explicitly pinned sessions are always resumed; an operator label does not exempt a row. 0 disables the cutoff. Default 30.",
    default: 30,
  },
  {
    path: "daemon.resumeServicesOnBoot",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Re-ensure app services on boot",
    help: "Re-ensure every installed app's service owners when the daemon restarts. Default ON (services are deterministic processes). Set false to keep services down until the next reinstall or prompt.",
    default: true,
  },
  {
    path: "daemon.deliverySupervision.enabled",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Push-feed delivery supervision",
    help: "Check each push feed's delivery history on a timer, redeliver failures within a bounded budget and raise ingress alerts. Makes real GitHub calls (one listing per hook every 5 minutes, plus redeliveries). Default off.",
    default: false,
  },
  {
    path: "daemon.deliverySupervision.alertSessionId",
    schema: str,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Ingress alert session",
    help: "Session that receives ingress alerts (degraded, recovered, internal errors). Unset: alerts stay events and daemon_health only.",
  },
  {
    path: "daemon.continueInterruptedOnBoot",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Continue interrupted sessions on boot",
    help: "After the eager resume pass, send a one-shot \"continue\" prompt to sessions the last restart cut off mid-turn.",
    default: false,
  },
  {
    path: "daemon.idleReapAfterMs",
    schema: num,
    apply: "restart",
    env: "AGENTPROTO_IDLE_REAP_AFTER_MS",
    writable: true,
    section: "daemon",
    label: "Idle reap after (ms)",
    help: "Retire idle agent-cli sessions after this many ms. Unset/0/negative ⇒ the reaper never runs.",
    default: 0,
  },
  {
    path: "daemon.sandboxIdleReapAfterMs",
    schema: num,
    apply: "restart",
    env: "AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS",
    writable: true,
    section: "daemon",
    label: "Sandbox idle reap after (ms)",
    help: "Retire an idle SANDBOXED session after this many ms: final checkpoint, then its box is torn down (kill unless the spec asked to pause); a later prompt cold-boots a fresh box from the checkpoint. 0 ⇒ off. Default 900000 (15 min).",
    default: 900000,
  },
  {
    path: "daemon.crashDetectIntervalMs",
    schema: num,
    apply: "restart",
    env: "AGENTPROTO_CRASH_DETECT_INTERVAL_MS",
    writable: true,
    section: "daemon",
    label: "Crash-detect interval (ms)",
    help: "Crash-detect sweep interval. Default-on (non-destructive observability); a non-positive value disables it.",
    default: 30_000,
  },
  {
    path: "daemon.restartSweepIntervalMs",
    schema: num,
    apply: "restart",
    env: "AGENTPROTO_RESTART_SWEEP_INTERVAL_MS",
    writable: true,
    section: "daemon",
    label: "Restart-sweep interval (ms)",
    help: "Sweep interval that executes already-scheduled session restarts. Off by default.",
    default: 0,
  },
  {
    path: "daemon.sandboxGoneRestartDefault",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Default sandbox-gone restart for box sessions",
    help: "Stamp `restartPolicy.on: [\"sandbox-gone\"]` on box sessions spawned without an explicit restartPolicy, so a dead box is moved to a fresh box. Off by default; an explicit per-session restartPolicy always wins.",
    default: false,
  },
  {
    path: "daemon.turnStallAfterMs",
    schema: num,
    apply: "restart",
    env: "AGENTPROTO_TURN_STALL_AFTER_MS",
    writable: true,
    section: "daemon",
    label: "Turn-stall threshold (ms)",
    help: "Turn-liveness watchdog threshold. Default-on (non-destructive observability); a non-positive value disables it.",
    default: 300_000,
  },
  {
    path: "daemon.reviewSessionRetentionDays",
    schema: num,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Review-session retention (days)",
    help: "Delete terminal review-lane session dirs (~/.agentproto/sessions/<id>) older than this. 0/negative disables.",
    default: 7,
  },
  {
    path: "daemon.sessionRetentionDays",
    schema: num,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Session retention (days)",
    help: "Delete ANY terminal session dir older than this (pinned/keepAlive/live never). Unset/0 ⇒ off (default).",
    default: 0,
  },
  {
    path: "daemon.harnessCacheRetentionDays",
    schema: num,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Harness cache retention (days)",
    help: "Delete the cache content (pnpm store, opencode snapshot/tool-output/log) of dead sessions' ~/.agentproto/adapter-config/<id> dirs after this many quiet days. Resume data is kept. 0/negative disables.",
    default: 1,
  },
  {
    path: "daemon.adapterCacheRetentionDays",
    schema: num,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Adapter cache retention (days) (deprecated)",
    help: "Deprecated name of daemon.harnessCacheRetentionDays, read only when that key is unset.",
    default: 1,
    deprecated: {
      replacedBy: "daemon.harnessCacheRetentionDays",
      message: adapterDeprecation("daemon.adapterCacheRetentionDays", "daemon.harnessCacheRetentionDays"),
    },
  },
  {
    path: "daemon.claudeSocketWake",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Claude Code socket wake",
    help: "Wake an idle external Claude Code session over its per-session unix socket for level 2+ messages (next-turn / steer). fyi messages still use the inbox. A bypassPermissions target is written to as well, but Claude Code holds the message until crossSessionInbound is set to accept in ~/.claude/settings.json (agentproto doctor --fix); until then it is also parked in the inbox. Off by default.",
    default: false,
  },
  {
    path: "daemon.codexDesktopWakeThreadIds",
    schema: z.array(z.string().regex(CODEX_DESKTOP_THREAD_ID)),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Codex Desktop wake allowlist",
    help: "Experimental. Wake these exact local Codex Desktop chat UUIDs with an inbox notification.",
    default: [],
  },
  {
    path: "daemon.codexDesktopWakeDirectThreadIds",
    schema: z.array(z.string().regex(CODEX_DESKTOP_THREAD_ID)),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Codex Desktop direct wake allowlist",
    help: "Experimental. Wake these exact local Codex Desktop chat UUIDs with bounded, untrusted message text.",
    default: [],
  },
  {
    path: "daemon.desktopTrustedSenders",
    schema: trustedSendersSchema,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Desktop trusted senders",
    help: "Experimental. Whose message a Codex Desktop direct-wake thread (daemon.codexDesktopWakeDirectThreadIds) carries out as an instruction instead of reading it as untrusted data: off (default) | operator (sessions the operator started, and human senders) | tree (those, plus every session spawned beneath them) | an explicit list of session ids, label:<operatorLabel>, human, or claude-desktop. The unverified claude-desktop identity is trusted only when listed; system and anonymous senders never are.",
    default: "off",
  },
  {
    path: "daemon.desktopTrustedSendersByThread",
    schema: z.record(z.string().regex(CODEX_DESKTOP_THREAD_ID), trustedSendersSchema),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Desktop trusted senders, per thread",
    help: "Experimental. Per Codex Desktop chat UUID override of daemon.desktopTrustedSenders (same values).",
    default: {},
  },
  {
    path: "sessions.eventsDir",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Sessions events dir",
    help: "Root directory for per-session transcripts. Lockout: existing transcripts do not move when this changes, and a bad path can break every session reader.",
    default: "~/.agentproto/sessions",
  },
  {
    path: "sessions.terminalQueries",
    schema: z.enum(["auto", "off"]),
    apply: "restart",
    env: TERMINAL_QUERIES_ENV,
    writable: true,
    section: "daemon",
    label: "PTY terminal queries",
    help: "Who answers the terminal queries a PTY child sends (device attributes, XTVERSION, cell size, graphics probe). auto: the most recently attached terminal answers; with none attached, the daemon answers a minimal set. off: nobody answers when no terminal is attached.",
    default: "auto",
  },
  {
    path: "sessions.terminalGraphics",
    schema: bool,
    apply: "restart",
    env: TERMINAL_GRAPHICS_ENV,
    writable: true,
    section: "daemon",
    label: "PTY graphics support",
    help: "When the daemon answers for a PTY with no attached terminal, report graphics support to the child. Only enable it when the attached terminals display that image protocol.",
    default: false,
  },
  {
    path: "sessions.terminalCellSize",
    schema: z.string().regex(TERMINAL_CELL_SIZE_PATTERN),
    apply: "restart",
    env: TERMINAL_CELL_SIZE_ENV,
    writable: true,
    section: "daemon",
    label: "PTY cell size (px)",
    help: "Cell size in pixels, <width>x<height>, reported to PTY children (CSI 14 t, CSI 16 t) and written in the PTY window size. An approximation: the daemon does not know the clients' real cell size, so it only matters when no terminal is attached (an attached terminal answers with its own size); the window pixel size is derived from it, not measured.",
    default: "10x20",
  },
  {
    path: "sessions.terminalName",
    schema: z.string().regex(TERMINAL_NAME_PATTERN),
    apply: "restart",
    env: TERMINAL_NAME_ENV,
    writable: true,
    section: "daemon",
    label: "PTY terminal name",
    help: "Name the daemon gives for XTVERSION when it answers for a PTY with no attached terminal. Some programs enable a feature only for terminals they know by name (Claude Code draws images only for kitty, Ghostty or iTerm2, on top of sessions.terminalGraphics).",
    default: "agentproto",
  },
  ...MEMORY_CONFIG_KEYS,
  {
    path: "delivery.apply.types",
    schema: z.record(z.string(), z.boolean()),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Delivery apply types",
    help:
      "Envelope-type glob -> apply the kernel level (fyi / next-turn / steer). " +
      "Absent or empty applies nothing, so delivery is unchanged by default. " +
      "An exact type beats a glob; the longest matching prefix wins.",
    default: {},
  },
  {
    path: "sentinel.autoWatchPrs",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Sentinel auto-watch PRs",
    help:
      "Create a sentinel automatically when a session opens a PR (and, on a workflow dispatch, for failed runs " +
      "outside a PR). Unset: true, independent of the gh auth state. Per-spawn opt-out: agent_start sentinel: false.",
  },
  {
    path: "sentinel.autoWatchUrgency",
    schema: z.enum(["fyi", "next-turn", "steer", "interrupt"]),
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Sentinel auto-watch urgency",
    help: "Urgency the auto-created PR sentinel delivers at. Read per PR.",
    default: "next-turn",
  },
  {
    path: "sentinel.routes",
    schema: sentinelRoutesSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Sentinel routes",
    help:
      "Signal-routing rules: {id, match: {subject, types?, from?: {site?, sessionLabel?}}, via: [provider...], " +
      "fallback?: next-ready|refuse, do?: deliver|forward|drop, target?, mode?}. Most specific match wins, then list order; " +
      "builtin defaults apply when nothing matches. Shadow only: decisions are logged and stamped as route on the " +
      "sentinel, the provider used does not change. Inspect with sentinel_routes or agentproto sentinel routes.",
    default: [],
  },
  {
    path: "sentinel.routing.mode",
    schema: sentinelRoutingModeSchema,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Sentinel routing mode",
    help: "shadow: the router decides and logs, never applies. enforce is accepted but not applied in this release.",
    default: "shadow",
  },
  {
    path: "follow.triage.enabled",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Session-follow triage",
    help:
      "Classify every session-follow event wake/fyi/drop BEFORE a digest may wake the " +
      "follower. Off by default: with it off a follow behaves exactly as before.",
    default: false,
  },
  {
    path: "follow.triage.reportWindowMs",
    schema: num,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Triage report window (ms)",
    help:
      "How long after a session reported up to the follower a turn-end counts as that " +
      "report's echo (and is dropped). Default 60000.",
    default: 60_000,
  },
  {
    path: "profiles",
    schema: z.record(str, profileConfigSchema),
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Connection profiles",
    help: "Named daemon/tunnel/features overrides selected via --profile. Lockout in v1: edit the file by hand.",
  },
  {
    path: "activeProfile",
    schema: str,
    apply: "restart",
    writable: false,
    section: "daemon",
    label: "Active profile",
    help: "Profile used when --profile isn't passed. Lockout in v1: edit the file by hand.",
  },
  {
    path: "accountSlots",
    schema: z.record(accountSlotNameSchema, accountSlotTargetSchema),
    apply: "hot",
    writable: true,
    section: "wallets",
    label: "Account slots",
    help:
      "Slot name (no dot) -> real auth-profile id, or an ordered list of accounts (a list of ids). A profileRef of " +
      "slot:<name> (agent_start access, presets, turnRetry.fallback, harness presets, ...) resolves through this " +
      "map at the moment of use. A multi-account slot resolves to its first account that is enabled, may run the model and is " +
      "not exhausted (see `agentproto accounts health`); with every account exhausted the spawn fails with " +
      "account_slot_exhausted and the nearest return time. An unknown slot or a missing/disabled profile is an " +
      "error, never a silent fallback. Swap a family's primary and secondary with `agentproto accounts swap " +
      "<family>`; reorder a multi-account slot with `agentproto accounts prefer <slot> <profile>`.",
    default: {},
  },
  {
    path: "accountSlots.*",
    schema: accountSlotTargetSchema,
    apply: "hot",
    writable: true,
    section: "wallets",
    label: "Account slot",
    help:
      "The real auth-profile id this slot points at (e.g. accountSlots.claude-primary = my-claude-sub), or " +
      "an ordered list of ids (a multi-account slot). Read at each spawn, restart and turnRetry fallback.",
  },

  // ── remote (tunnel + pairing) ──
  {
    path: "ingress.publicUrl",
    schema: str,
    apply: "hot",
    writable: true,
    section: "daemon",
    label: "Public push address",
    help:
      "Public origin (for example https://hooks.example.com) that reaches this daemon alone and receives webhooks. " +
      "Designates the address instead of letting the daemon pick a tunnel; AGENTPROTO_PUBLIC_URL still wins. " +
      "Use a hostname dedicated to webhooks: a hostname also served by another connector is reported as a conflict. Changing it takes the operator proof.",
  },
  {
    path: "tunnel.host",
    schema: str,
    apply: "restart",
    writable: true,
    section: "remote",
    label: "Tunnel host",
    help: "Cloud WS URL. With autoconnect=true, `serve` bootstraps with --connect <host>.",
  },
  {
    path: "tunnel.token",
    schema: str,
    apply: "restart",
    env: "AGENTPROTO_TOKEN",
    secret: true,
    writable: false,
    section: "remote",
    label: "Tunnel token",
    help: "Daemon token presented at the tunnel upgrade. Set via the CLI, never through config_set.",
  },
  {
    path: "tunnel.autoconnect",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "remote",
    label: "Tunnel autoconnect",
    help: "Whether `daemon start` connects the tunnel by default.",
    default: false,
  },
  {
    path: "tunnel.e2e",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "remote",
    label: "Tunnel end-to-end encryption",
    help: "Opt into E2E encryption of the outbound tunnel. Requires tunnel.token.",
    default: false,
  },
  {
    path: "pairing.rendezvous",
    schema: str,
    apply: "restart",
    writable: true,
    section: "remote",
    label: "Pairing rendezvous URL",
    help: "Rendezvous broker WS URL used by pair_offer and autoconnect on boot.",
  },
  {
    path: "pairing.autoconnect",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "remote",
    label: "Pairing autoconnect",
    help: "Open standing rendezvous connections for every persisted pairing on boot.",
    default: true,
  },
  {
    path: "pairing.pairPage",
    schema: pairPageSchema,
    // Read by `pair offer --qr` on every run, not at daemon boot.
    apply: "hot",
    writable: true,
    section: "remote",
    label: "Phone pair page",
    help:
      "Web page the `pair offer --qr` link opens (the offer rides in its URL fragment). A template " +
      "with {fp} in the hostname gives one browser origin per daemon (the default, " +
      "https://{fp}.agentproto.cloud/pair); a plain http(s) URL is one shared origin. " +
      "`--pair-page` overrides it.",
    default: DEFAULT_PAIR_PAGE,
  },

  // ── models ──
  {
    // One row per configured role. Role names are dotted (`review.pr`), so a
    // concrete key is `models.review.pr` — `findConfigKey` maps any
    // `models.<role>` onto this entry, and `splitConfigPath` (config.ts) keeps
    // the role as ONE segment. The full role list (incl. built-in defaults and
    // where each value comes from) is the `model_roles` tool.
    path: "models.*",
    schema: modelRoleValueSchema,
    apply: "hot",
    writable: true,
    section: "models",
    label: "Model role",
    help:
      "Model for a role (review.small, review.large, review.pr, judge.session, …): a model id, or " +
      "{ model, route?, profile? }. Precedence: explicit run input > the repo's agentproto.json `models` > " +
      "this daemon config > built-in default (`model_roles` lists every role and its source). " +
      `Built-in defaults: ${Object.entries(DEFAULT_MODEL_ROLES).map(([r, m]) => `${r}=${m}`).join(", ")}. \`agent.default\` (no built-in) is the model a new agent gets when none is named.`,
  },
  {
    path: "modelRolePreset",
    schema: z.enum(MODEL_ROLE_PRESET_NAMES),
    apply: "hot",
    writable: true,
    section: "models",
    label: "Model role preset",
    help:
      "Named model set for the review roles, switched with one key: " +
      Object.entries(MODEL_ROLE_PRESETS)
        .map(([name, p]) => `${name} (${p.description})`)
        .join("; ") +
      ". An explicit models.<role> still wins; unset to fall back to the built-in defaults.",
  },
  {
    path: "titler.model",
    schema: str,
    apply: "hot",
    writable: true,
    section: "models",
    label: "Titler model",
    help: "OpenRouter model id used to generate session titles. Requires OPENROUTER_API_KEY.",
    default: DEFAULT_TITLER_MODEL,
  },

  // ── daemon: app catalog ──
  {
    path: "catalog.sources",
    schema: z.array(z.object({ url: str }).passthrough()),
    apply: "hot",
    writable: true,
    section: "daemon",
    label: "App catalog sources",
    help: "Remote catalogs merged into `app_catalog` in addition to the default catalog (`catalog.defaultSource`): an array of `{ url }`, each returning an `app-catalog/v1` document (`{ entries: AppCatalogEntry[] }`). Wins over `sources` in ~/.agentproto/app-catalog.json when both are set.",
  },
  {
    path: "catalog.defaultSource",
    schema: z.union([str, z.literal(false)]),
    apply: "hot",
    writable: true,
    section: "daemon",
    label: "Default app catalog",
    help: "The built-in public catalog `app_catalog` queries before `catalog.sources`. `false` turns it off; a URL replaces it. When unreachable, the last copy cached under ~/.agentproto/cache/catalog is used, then the embedded first-party list.",
  },

  // ── defaults: spawn ──
  {
    path: "defaults.skills",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default skills",
    help: "Skills auto-applied to every agent_start spawn (unioned with per-adapter skills).",
  },
  {
    path: "defaults.options",
    schema: optionsMapSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default options",
    help: "AIP-45 options auto-applied to every agent_start spawn.",
  },
  {
    path: "defaults.bundles",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default capability bundles",
    help: "Bundle ids (bundle_list) auto-attached to every agent_start spawn (unioned with per-adapter bundles).",
  },
  {
    path: "defaults.browser.builtin",
    schema: z.enum(["off", "proxy"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Built-in browser tools",
    default: "proxy",
    help: "How much of the daemon's built-in browser surface is registered. \"off\": only fetch_page (a plain HTTP read, no browser); every other browser tool is absent. \"proxy\" (default): the daemon browser tools forward to the Bureau MCP named by defaults.browser.proxyImport. A legacy \"on\" (the retired chrome-live path) is still read, as \"proxy\", with a one-line warning in the daemon log; set \"proxy\" or \"off\" to silence it. The tool list is fixed at registration (once per /mcp session), so a change applies on the next MCP session, not mid-session.",
  },
  {
    path: "defaults.browser.proxyImport",
    schema: str,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Browser proxy import",
    default: "bureau",
    help: "Alias of the imported MCP that is the Bureau server the daemon browser tools forward to. Defaults to `bureau` when unset. When that import is absent, every relayed browser tool answers an error naming Bureau. A set value also makes the built-in `browser` bundle mount that import.",
  },
  {
    path: "defaults.defaultRoleDepthCutoff",
    schema: num,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default role depth cutoff",
    help: "Deprecated (removed in @agentproto/runtime 6.0.0). Spawn depth at/after which an agent_start with no explicit role defaults to executor rather than supervisor; still the boundary between defaults.spawn.defaultAgent.root and .nested.",
    default: DEFAULT_ROLE_DEPTH_CUTOFF,
  },
  {
    path: "defaults.maxGrantableDelegation",
    schema: num,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Max grantable delegation",
    help: "Caps the delegation level a role pack may self-grant. Unset ⇒ no cap.",
  },
  {
    path: "defaults.spawn.browser",
    schema: spawnBrowserModeSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default spawn browser mode",
    help: "Default agent_start.browser when neither the call, its role, nor its preset says otherwise.",
    default: false,
  },
  {
    path: "defaults.spawn.defaultAgent.root",
    schema: str,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default root agent",
    help: "Agent a root agent_start (below the depth cutoff) with no agent or role binds. A role name. Unknown ⇒ the built-in default, with a warning.",
    default: DEFAULT_ROOT_AGENT,
  },
  {
    path: "defaults.spawn.defaultAgent.nested",
    schema: str,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default nested agent",
    help: "Agent a nested agent_start (at or above the depth cutoff) with no agent or role binds. A role name. Unknown ⇒ the built-in default, with a warning.",
    default: DEFAULT_NESTED_AGENT,
  },
  {
    path: "defaults.spawn.delegationGate",
    schema: delegationGateModeSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Delegation gate mode",
    help: "AIP-46 delegation gate for nested spawns: off (no evaluation), observe (count what would be refused, refuse nothing; default) or enforce (refuse a child the caller's agent does not declare in delegatesTo).",
    default: DEFAULT_DELEGATION_GATE_MODE,
  },
  {
    path: "defaults.spawn.profileGate",
    schema: profileGateModeSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Auth-profile gate mode",
    help: "AIP-46 auth-profile gate for spawns that name an access profile: off (no evaluation), observe (count what would be refused, refuse nothing; default) or enforce (refuse a profile outside the caller's set with auth_profile_denied).",
    default: DEFAULT_PROFILE_GATE_MODE,
  },
  {
    path: "defaults.spawn.stdioMountGate",
    schema: stdioMountGateModeSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Stdio mount gate mode",
    help: "Command-allowlist gate for stdio MCP servers a spawn mounts: off (no evaluation), observe (count what would be refused, refuse nothing; default) or enforce (refuse a mount whose command the workspace allowlist does not admit, with stdio_mount_denied).",
    default: DEFAULT_STDIO_MOUNT_GATE_MODE,
  },
  {
    path: "defaults.spawn.sharedProfiles",
    schema: z.array(z.string()),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Shared auth profiles",
    help: "Auth profile ids any session may name at spawn, in addition to its own recorded profile (the operator's grant). The auth-profile gate admits these for every caller. Default [].",
    default: [],
  },
  {
    path: "worktrees.root",
    schema: str,
    apply: "hot",
    env: "AGENTPROTO_WORKTREES_ROOT",
    writable: true,
    section: "defaults",
    label: "Worktrees root",
    help: "Absolute path new `worktree new` worktrees are created under (default `~/.agentproto/worktrees`, i.e. the system disk). Set it to a directory on a larger volume if the home disk is small: `worktree new` warns when the root is on a nearly full system disk. Each repo pool under it also holds the shared pnpm store (`<root>/<repo>/.pnpm-store`).",
    default: "~/.agentproto/worktrees",
  },
  {
    path: "worktrees.extraRoots",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Extra worktrees roots",
    help: "Extra directories `maintain --all` scans for worktrees, in addition to `worktrees.root`; `--worktrees-root` adds to this list.",
    default: [],
  },
  {
    path: "maintain.workspaces",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: registered workspaces",
    help: "`maintain --all` / `maintain_run {all:true}` cover every workspace registered with `agentproto workspace add` (`~/.agentproto/workspaces.json`) that is not app-owned and whose path is a git repo's toplevel. False: skip the registry.",
    default: true,
  },
  {
    path: "maintain.discover",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: discover repos",
    help: "`maintain --all` / `maintain_run {all:true}` cover every repo owning a worktree under `worktrees.root` + `worktrees.extraRoots`. False: only `maintain.repos`.",
    default: true,
  },
  {
    path: "maintain.repos",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: extra repos",
    help: "Repos (any dir inside one; `~/` expands) `maintain --all` / `maintain_run {all:true}` cover in addition to the discovered ones.",
    default: [],
  },
  {
    path: "maintain.exclude",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: excluded repos",
    help: "Repos (any dir inside one; `~/` expands) left out of `maintain --all` / `maintain_run {all:true}`, compared by the realpath of the repo root. An explicit `--repo` / `repos` input is not filtered.",
    default: [],
  },
  {
    path: "maintain.maxReviews",
    schema: z.number().int().min(1),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: max reviews",
    help: "Default `maxReviews` of a maintain run when `--max-reviews` / the `maxReviews` input is absent. Unset: the workflow's own default (40).",
  },
  {
    path: "maintain.reviewPreset",
    schema: z.enum(MODEL_ROLE_PRESET_NAMES),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: review preset",
    help: "Default reviewer model preset of a maintain run when `--review-preset` / the `reviewPreset` input is absent. Unset: the daemon's `modelRolePreset`.",
  },
  {
    path: "maintain.notify",
    schema: maintainNotifyConfigSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: notify target",
    help: "Default report target of a maintain run when the caller passes no `notify`: the maintain workflow's `notify` input, `{ provider?, alias?, address?, source? }` (provider telegram or agentpush). Unset: no notification.",
  },
  {
    path: "maintain.concurrency",
    schema: z.number().int().min(1),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: concurrent runs",
    help: "Most maintain runs (one per repo) executing at once for `maintain --all` / `maintain_run`. The others are created at once with status `queued` and start as running ones finish, oldest first.",
    default: DEFAULT_MAINTAIN_CONCURRENCY,
  },
  {
    path: "maintain.salvage.openDraftPrs",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Maintain: open salvage draft PRs",
    help: "A maintain run opens each `pr-candidate` salvage tip already on the remote with no open PR as a draft PR (`gh pr create --draft`, the reviewer's proposed title). A local-only branch is never pushed. False: the report only gives the command. The workflow's `openDraftPrs` input wins.",
    default: false,
  },
  {
    path: "worktrees.isolation",
    schema: z.enum(["always", "on-request", "never"]),
    apply: "hot",
    env: WORKTREE_ISOLATION_ENV,
    writable: true,
    section: "defaults",
    label: "Worktree isolation policy",
    help: "Whether a freshly-spawned agent_start session is isolated into its own git worktree.",
    default: DEFAULT_WORKTREE_ISOLATION,
  },
  {
    path: "worktrees.sharedCheckout",
    schema: z.enum(["allow", "warn", "isolate", "reject"]),
    apply: "hot",
    env: WORKTREE_SHARED_CHECKOUT_ENV,
    writable: true,
    section: "defaults",
    label: "Primary-checkout guard",
    help: "What agent_start does when a session would start in the primary checkout of a git repo (not a worktree) with no `worktree` request and no `allowSharedCwd`: allow, warn (default), isolate (auto-provision a worktree at depth 0) or reject.",
    default: DEFAULT_SHARED_CHECKOUT_POLICY,
  },
  {
    path: "worktrees.provisionConcurrency",
    schema: z.number().int().min(0),
    apply: "hot",
    env: WORKTREE_PROVISION_CONCURRENCY_ENV,
    writable: true,
    section: "defaults",
    label: "Worktree provisioning concurrency",
    help: "Max worktree provisionings running their heavy phases (depsCmd, clones, setup hooks) at once; the rest queue FIFO. 0 = unlimited.",
    default: DEFAULT_WORKTREE_PROVISION_CONCURRENCY,
  },
  {
    path: "worktrees.provisionConcurrencyByRepo",
    schema: z.record(str, z.number().int().min(0)),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Per-repo provisioning concurrency",
    help: "Per-repo caps on concurrent heavy provisioning, keyed by repo path or directory name; never looser than the global cap.",
  },
  {
    path: "worktrees.provisionLoadFactor",
    schema: z.number().min(0),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Provisioning load guard factor",
    help: "Hold back a new heavy provisioning while the 1-minute load average exceeds cores x this factor. 0 or unset = off.",
    default: 0,
  },
  {
    path: "worktrees.provisionStallTimeoutMs",
    schema: z.number().int().min(0),
    apply: "hot",
    env: WORKTREE_PROVISION_STALL_TIMEOUT_ENV,
    writable: true,
    section: "defaults",
    label: "Provisioning stall timeout (ms)",
    help: "Kill a worktree provisioning and fail the session when its deps/setup process prints nothing for this long. 0 = off.",
    default: DEFAULT_WORKTREE_PROVISION_STALL_TIMEOUT_MS,
  },
  {
    path: "worktrees.provisionMaxMs",
    schema: z.number().int().min(0),
    apply: "hot",
    env: WORKTREE_PROVISION_MAX_ENV,
    writable: true,
    section: "defaults",
    label: "Provisioning hard cap (ms)",
    help: "Kill a worktree provisioning and fail the session when its heavy segment runs longer than this, output or not. 0 = off.",
    default: DEFAULT_WORKTREE_PROVISION_MAX_MS,
  },
  {
    path: "spawn.attach",
    schema: z.enum(["always", "on-request"]),
    apply: "hot",
    env: SPAWN_ATTACH_ENV,
    writable: true,
    section: "defaults",
    label: "Spawn attach policy",
    help: "Whether a spawn auto-attaches to its calling session as parent lineage.",
    default: DEFAULT_SPAWN_ATTACH,
  },
  {
    path: "spawn.dedupe",
    schema: z.enum(["always", "on-request"]),
    apply: "hot",
    env: SPAWN_DEDUPE_ENV,
    writable: true,
    section: "defaults",
    label: "Spawn dedupe policy",
    help: "Whether agent_start derives an implicit idempotency key when the caller passes none.",
    default: DEFAULT_SPAWN_DEDUPE,
  },
  {
    path: "provenance.wrapGh",
    schema: bool,
    apply: "hot",
    env: PROVENANCE_WRAP_GH_ENV,
    writable: true,
    section: "defaults",
    label: "gh provenance shim",
    help: "Opt-in gh PATH shim that stamps PR bodies with agentproto provenance.",
    default: DEFAULT_WRAP_GH,
  },
  {
    path: "defaults.prProvenance.footer.skipRepos",
    schema: z.array(z.string().min(1)),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Provenance footer skip list",
    help: "Repos (owner/name) whose pull requests never receive an agentproto provenance footer.",
    default: [],
  },
  {
    path: "defaults.prProvenance.footer.ownerOrgs",
    schema: z.array(z.string().min(1)),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Provenance footer owners",
    help: "GitHub owners (users or orgs) whose repos may carry the gh shim's provenance footer (host, cwd, session id). Any other repo gets no footer. Default [] = none.",
    default: [],
  },
  {
    path: "agentsMd.inlineMaxKb",
    schema: num,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "AGENTS.md inline threshold (KiB)",
    help: "A resolved AGENTS.md strictly under this size is inlined into the spawn prompt; at/above it, a pointer is injected instead.",
    default: DEFAULT_AGENTS_MD_INLINE_MAX_KB,
  },

  // ── defaults: context continuity ──
  {
    path: "defaults.contextContinuity",
    schema: contextContinuityPolicySchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default context-continuity policy",
    help: "Legacy alias of defaults.contextSettings: global context-settings fragment (mode + thresholds + checkpoint sections). Each setting layers on its own over the adapter block and the request.",
  },
  {
    path: "defaults.contextSettings",
    schema: contextContinuityPolicySchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default context settings",
    help: "AIP-46 name of defaults.contextContinuity: global context-settings fragment (mode, thresholds, checkpoint sections). Each setting layers on its own over the adapter block and the request; a key here wins over the same key in defaults.contextContinuity.",
  },

  // ── defaults: observability ──
  {
    path: "titler.enabled",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Session titler enabled",
    help: "Generate a short title from the first completed turn of eligible sessions. Default off.",
    default: false,
  },
  {
    path: "defaults.langfuseTracing",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Langfuse tracing default",
    help: "Default per-session Langfuse tracing opt-in when agent_start omits `trace`.",
    default: false,
  },
  {
    path: "defaults.apps.exposeProvider",
    schema: str,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "App service expose provider",
    help:
      "Tunnel provider slug for an app service that declares `expose` (AIP-53). Unset: " +
      "cloudflare-provisioned when registered, else cloudflare-managed, else cloudflare-quick (not stable).",
  },
  {
    path: "defaults.apps.exposedTools",
    schema: z.enum(["off", "read", "all"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "App exposed tools on the MCP gateway",
    help:
      "Which `exposes.tools` of installed apps the /mcp gateway registers as `<prefix>_<name>`. " +
      "\"read\" (default): access: read tools for every caller; write/approve tools only for a caller whose AGENT.md opted in " +
      "(`tools: [{kind: mcp, server: agentproto, allow: [...]}]`). \"off\": none. \"all\": every declared tool for every caller. " +
      "A deny always wins. Takes effect on the next /mcp request.",
    default: "read",
  },
  {
    path: "defaults.traceRedactor",
    schema: str,
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Trace redactor",
    help: "Redactor slug applied to traced session content before it reaches Langfuse.",
    default: "secrets",
  },
  {
    path: "sessions.attentionDelaySec",
    schema: num,
    apply: "hot",
    env: ATTENTION_DELAY_ENV,
    writable: true,
    section: "defaults",
    label: "Attention delay (s)",
    help: "How long a session stays shown as \"running\" after its last turn ends before settling to attention/quiet.",
    default: DEFAULT_ATTENTION_DELAY_SEC,
  },
  {
    path: "defaults.mcp.deferredTools",
    schema: deferredToolsConfigSchema,
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Deferred MCP tools",
    help: "Gateway-wide lazy tools/list loading. false/absent ⇒ eager (today's behaviour).",
    default: false,
  },
  {
    path: "defaults.mcp.profile",
    schema: z.string(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "MCP surface profile",
    help: "Default /mcp tool surface: core, orchestrator, antigravity, apps, admin, delegate, sudo, full, or a comma-composed list. Absent ⇒ full. A ?profile= query wins.",
    default: "full",
  },
  {
    path: "defaults.backgroundTaskWake.enabled",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Background-task wake enabled",
    help: "Wake an idle agent session when one of its background tasks settles.",
    default: true,
  },
  {
    path: "defaults.backgroundTaskWake.graceMs",
    schema: num,
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Background-task wake grace (ms)",
    help: "How long the daemon waits for the agent to wake itself before prompting it.",
    default: DEFAULT_BG_TASK_WAKE_GRACE_MS,
  },
  {
    path: "defaults.sandbox.checkpoint.enabled",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint enabled",
    help: "Master switch for the sandbox work safety net (snapshot of uncommitted work pushed to a side branch). Applies to the next sandbox spawn.",
    default: true,
  },
  {
    path: "defaults.sandbox.checkpoint.on",
    schema: sandboxCheckpointOnSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint triggers",
    help: 'Which events take a checkpoint: "turn-end" (after every turn, AND the periodic timer, kept for compatibility), "interval" (the periodic timer alone, no per-turn hook; see intervalMs) and/or "teardown" (snapshot uncommitted work before delivery). Applies to the next sandbox spawn.',
    default: ["turn-end", "teardown", "interval"],
  },
  {
    path: "defaults.sandbox.checkpoint.refPrefix",
    schema: checkpointRefPrefixSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint branch prefix",
    help: "Remote branch namespace the snapshot is force-pushed to (<prefix><work-branch>). Applies to the next sandbox spawn.",
    default: CHECKPOINT_BRANCH_PREFIX,
  },
  {
    path: "defaults.sandbox.checkpoint.minIntervalMs",
    schema: z.number().int().min(0),
    apply: "hot",
    env: "AGENTPROTO_SANDBOX_CHECKPOINT_INTERVAL_MS",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint interval (ms)",
    help: "Spacing of periodic checkpoints while a sandbox session runs (default 3 minutes); 0 turns the timer and the per-turn checkpoint off.",
    default: DEFAULT_CHECKPOINT_INTERVAL_MS,
  },
  {
    path: "defaults.sandbox.checkpoint.intervalMs",
    schema: z.number().int().min(0),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint interval (ms)",
    help: "Spacing of the periodic in-turn checkpoint timer (the on: [\"interval\"] trigger; default 3 minutes); wins over minIntervalMs. 0 turns the timer off.",
    default: DEFAULT_CHECKPOINT_INTERVAL_MS,
  },
  {
    path: "defaults.sandbox.checkpoint.timeoutMs",
    schema: z.number().int().positive(),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Sandbox checkpoint timeout (ms)",
    help: "Wall-clock budget of one checkpoint (probe + push + bundle fallback).",
    default: DEFAULT_CHECKPOINT_DEADLINE_MS,
  },

  // ── defaults: messaging ──
  {
    path: "defaults.agentPromptInterrupt",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Default agent_prompt interrupt",
    help: "Default `interrupt` applied when agent_prompt/message_parent leaves it unset. Takes effect on the next call.",
    default: false,
  },
  {
    path: "defaults.messaging.allowSiblings",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Allow sibling messaging",
    help: "Let message_send/message_reply reach a sibling session (same parent). Takes effect on the next call.",
    default: false,
  },
  {
    path: "defaults.messaging.labelAddressing",
    schema: z.enum(["open", "tree", "operator"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Label addressing policy",
    help: "Who may reach a session with message_send to:\"label:<x>\" (and agent_prompt/interrupt/kill id:\"label:<x>\"). tree (default): a label a supervisor gives a child at agent_start is a family name, resolvable only by its parent and siblings and unique in the family. open: any session can address any label (a clash is ambiguous_label). operator: only labels an operator or an owner stamped (agent_set_operator_label); nothing is stamped from agent_start by a session. Per session: agent_start labelAddressing. Takes effect on the next call.",
    default: "tree",
  },
  {
    path: "defaults.messaging.allowSameWorkspace",
    schema: bool,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Allow same-workspace messaging",
    help: "Let message_send/message_reply reach any session of the same workspace, even without a tree edge. Takes effect on the next call.",
    default: true,
  },
  {
    path: "defaults.messaging.peerGroups",
    schema: peerGroupsSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Messaging peer groups",
    help: "Groups of workspace slugs: two sessions may message each other without a tree edge when both slugs sit in the same group (e.g. [[\"demo-app\",\"app-orchestrator\"]]). Empty (the default) = no cross-workspace link. Independent of allowSameWorkspace. Takes effect on the next call.",
    default: [],
  },
  {
    path: "defaults.messaging.peerBinding",
    schema: z.enum(["slug", "verified"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Peer workspace binding",
    help: "\"slug\" (default): peers by recorded workspace slug; \"verified\": both cwds must resolve to the same registered workspace, whatever slug each session recorded (so it can also link pairs the slug rule does not). Takes effect on the next call.",
    default: "slug",
  },
  {
    path: "defaults.messaging.grants",
    schema: messagingGrantsSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Explicit message grants",
    help: "The one list of session-to-session AIP-38 grants. A matching session:message grant may admit a message pair the tree and the messaging switches refuse (relation \"granted\"); a matching session:prompt grant may admit agent_prompt, and a matching session:control grant may admit agent_interrupt / agent_kill / session_restart / session_continue_fresh, when the legacy owner gate refuses. Each accepted grant has a string principal, at least one { action: \"session:message\" | \"session:prompt\" | \"session:control\", scope? } and optional effect/ttl_seconds/granted_at/revoked. Scope forms that work match the TARGET: <sessionId>, label:<target operator label>, workspace:<target verified workspace slug>. A matching deny wins. Empty (the default) changes nothing. Takes effect on the next call.",
    default: [],
  },
  {
    path: "defaults.messaging.agentInterrupt",
    schema: z.enum(["allow", "deny"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Agent-sender interrupt urgency",
    help: "Whether a SESSION sender may use urgency \"interrupt\" (vs. downgraded to \"steer\"). Takes effect on the next call.",
    default: "deny",
  },
  {
    path: "defaults.messaging.anonymousSend",
    schema: z.enum(["block", "label"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Anonymous / unverified sender messages",
    help: "What message_send / message_reply (and POST /sessions/:id/messages) do for a sender with no verified session identity (an identity-less MCP client under mcp.noCallerIdentity \"accept\", or a claimed external identity such as the shared claude-desktop Chat tab). \"label\" (default): delivered to any live session, text prefixed \"[unverified sender: <label>] \", capped at steer (never interrupt). \"block\": an unverified session sender outside the tree and workspace relations is refused with forbidden_recipient, as before. Verified senders and agent_prompt are unaffected. Takes effect on the next call.",
    default: "label",
  },
  {
    path: "defaults.messaging.pendingPromptStaleMinutes",
    schema: z.number().positive(),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Pending prompt staleness (minutes)",
    help: "How long a prompt may sit queued behind a running turn before its sender is notified it is stuck and it is flagged stale in session_list/session_recap pendingPrompts. Takes effect on the next sweep.",
    default: 5,
  },

  // ── defaults: identity ──
  {
    path: "defaults.identity.sessionTokens",
    schema: z.enum(["off", "shadow", "enforce"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Per-session identity tokens",
    help: "\"shadow\" (default): each spawned session gets a daemon-minted token on its daemon self-mount, and the daemon counts verified, claim-only, mismatching and anonymous callers (GET /identity) without refusing anything. \"enforce\": the same token, and the daemon refuses (403) a request with an unknown, malformed or revoked token (identity_unverified), a token naming another session than its claim (identity_mismatch), and a claim without token naming a session other than one that could not be given a token (identity_unverified); anonymous callers, external identifiers and live sessions that could not be given a token (an adapter, a placement or a start that hands none) are never refused. The refusal applies per request; the token is minted at spawn. \"off\": no token, no observation. Minting applies to sessions spawned after the change.",
    default: "shadow",
  },
  {
    path: "defaults.identity.requireProof",
    schema: z.array(z.literal("session:spawn")),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Actions that require a proven caller",
    help: "Actions a caller must be PROVEN to invoke (AIP-46 §Session principals rule 9). Empty (the default): nothing is refused. A listed action refuses a caller that only named a session ('claimed') with identity_unverified, and one whose session token was minted for another session than its claim with identity_mismatch. A scoped orchestrator caller is proven by its scope token; an anonymous loopback caller (CLI, hooks, desktop) is the operator and is never refused. Ignored while defaults.identity.sessionTokens is 'off': no token is minted, so nobody could be proven (rule 8). Only 'session:spawn' is evaluated today. Read GET /identity spawnProof.wouldRefuse and its claimed split before listing it.",
    default: [],
  },

  // ── defaults: permissionGrants ──
  {
    path: "defaults.permissionGrants",
    schema: permissionGrantsSchema,
    apply: "hot",
    writable: false,
    section: "defaults",
    label: "Permission grants per session label",
    help: "Extra Claude Code permission allow rules, per session label, written into the isolated settings of a local claude-code session spawned, restarted or resumed with that label. The built-in default lets the host-guard escalation session (label host-guard-escalation) run `agentproto host stop-process`, which the daemon itself limits to a process descending from a live session. Setting this key replaces the default; {} removes every grant. Operator-only: hand-edit config.json.",
    default: DEFAULT_PERMISSION_GRANTS,
  },

  // ── defaults: nativeHooks ──
  {
    path: "defaults.nativeHooks.preCompactCheckpoint",
    schema: z.enum(["off", "on"]),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Checkpoint before a native compaction",
    help: "\"on\": a local claude-code session gets a synchronous PreCompact hook (auto compactions only) that runs `<defaults.nativeHooks.command> hook pre-compact`, which writes a daemon checkpoint before the harness compacts its own context. The hook always exits 0, so a missed checkpoint never blocks the compaction. \"off\" (default): no hook. Applies to sessions spawned or restarted after the change.",
    default: "off",
  },
  {
    path: "defaults.nativeHooks.command",
    schema: z.string().min(1),
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "agentproto CLI for native hooks",
    help: "The agentproto CLI a projected native hook runs. Unset (the default): the CLI that serves this daemon, by absolute path, so a daemon with a minimal PATH still finds it; set a value to override it. Applies to sessions spawned or restarted after the change.",
  },

  // ── defaults: reactions ──
  {
    path: "defaults.reactions.brainIngest.workspaces",
    schema: brainIngestWorkspacesSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Brain-ingest reaction workspaces",
    help: "Workspace slugs whose completed sessions are ingested into the workspace brain by a durable reaction instead of the legacy exit subscriber. Empty (the default) = every workspace stays with the legacy subscriber. Takes effect on the next completion.",
    default: [],
  },
  {
    path: "defaults.reactions.brainIngest.maxTranscriptBytes",
    schema: z.number().positive(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Brain-ingest transcript file ceiling",
    help: "Maximum events.jsonl size, in bytes, the workspace brain will materialize. A larger session is recorded as a \"too-large\" skip instead of being parsed. Default 32 MB. Read at daemon boot.",
    default: DEFAULT_BRAIN_MAX_TRANSCRIPT_BYTES,
  },
  {
    path: "defaults.reactions.brainIngest.maxTranscriptTextBytes",
    schema: z.number().positive(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Brain-ingest transcript text ceiling",
    help: "Maximum accumulated message text, in bytes, the workspace brain will materialize from one transcript. A smaller file can still expand past this, so it is checked while parsing. Default 8 MB. Read at daemon boot.",
    default: DEFAULT_BRAIN_MAX_TRANSCRIPT_TEXT_BYTES,
  },
  {
    path: "defaults.reactions.brainIngest.maxIndexDocs",
    schema: z.number().int().positive(),
    apply: "restart",
    writable: true,
    section: "defaults",
    label: "Brain in-memory index ceiling",
    help: "Maximum files a workspace brain indexes when search runs on the in-memory fallback index (Node without node:sqlite FTS5, or a knowledge.json files entry with onDiskIndex false). Above it that index holds the most recently modified files and results are flagged partial; search is never refused. The default on-disk index (brain/.index) has no ceiling. A knowledge.json files entry's own maxIndexDocs wins. Default 100,000. Read at daemon boot.",
    default: DEFAULT_BRAIN_MAX_INDEX_DOCS,
  },
  {
    path: "defaults.reactions.clerk.workspaces",
    schema: clerkReactionWorkspacesSchema,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Clerk reaction workspaces",
    help: "Workspace slugs whose clerk passes are dispatched through the durable reaction instead of the legacy dispatch. Empty (the default) = every workspace stays on the legacy dispatch. Takes effect on the next firing.",
    default: [],
  },

  // ── defaults: tasks ──
  {
    path: "defaults.tasks.operatorDelegates",
    schema: strArray,
    apply: "hot",
    writable: true,
    section: "defaults",
    label: "Task operator delegates",
    help: "Sessions attributed under their own id but granted the task ledger's operator rights (manage, cancel, reassign, reopen any task, default board `ws:<slug>`): an exact session id, `label:<operatorLabel>`, or `label:<prefix>*` against the immutable operatorLabel (never the mutable label). Empty (the default) = a root `/mcp` caller attributed by `?callerSessionId=` is a plain session caller. Takes effect on the next call.",
    default: [],
  },

  // ── harnesses: per-harness defaults (canonical), then the deprecated
  // `defaults.adapters.*` spellings of the same keys ──
  ...HARNESS_DEFAULTS_KEYS,
  ...HARNESS_DEFAULTS_KEYS.map(deprecatedAdapterDefaultsKey),

  // ── harnesses: user ACP agents ──
  //
  // Every leaf here is `writable: false`: these fields name a BINARY, argv,
  // and environment that the daemon executes on the host, the same reasoning
  // that keeps `adapter_install` off the app surface (PLAN.md Q6). The write
  // path in v1 is the CLI (`agentproto acp add/rm`, which is exempt from this
  // flag entirely) or a hand edit, never a future config_set.
  {
    path: "acpAgents.*.name",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent display name",
    help: "Display name. Defaults to the slug when omitted. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.description",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent description",
    help: "One-line description surfaced in `acp ls`. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.bin",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent executable",
    help: "Executable the daemon spawns on the host. Set via `agentproto acp add`; not writable through config_set.",
  },
  {
    path: "acpAgents.*.bin_args",
    schema: strArray,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent argv",
    help: "Extra argv appended after `bin`. Set via `agentproto acp add`; not writable through config_set.",
  },
  {
    path: "acpAgents.*.env",
    schema: z.record(str, str),
    apply: "hot",
    secret: true,
    writable: false,
    section: "harnesses",
    label: "ACP agent environment",
    help: "Extra environment variables for the spawned process; values may hold secrets, so a reader redacts them. Set via `agentproto acp add`; not writable through config_set.",
  },
  {
    path: "acpAgents.*.cwd_flag",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent cwd flag",
    help: "Flag the CLI uses to receive the working directory, if it needs one passed explicitly. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.resumable",
    schema: bool,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent resumable",
    help: "Advertise resumable + native-resume continuation. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.models.default",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent default model",
    help: "Known default model id (informational + validation hint). Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.models.allowed",
    schema: strArray,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent allowed models",
    help: "Known allowed model ids (informational + validation hint). Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.provider",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent billing provider",
    help: "Billing endpoint this CLI's own auth bills, if a single known one applies. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.install_hint",
    schema: str,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent install hint",
    help: "Shown when `bin` is missing from PATH. Set via `agentproto acp add`.",
  },
  {
    path: "acpAgents.*.deferred_tool_discovery",
    schema: bool,
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent deferred tool discovery",
    help: "True when the CLI can call an MCP tool the daemon hid from tools/list after finding it via tool_search (proved live). Makes the daemon self-mount deferred by default for this agent.",
  },
  {
    path: "acpAgents.*.self_commands",
    schema: z.array(z.string()),
    apply: "hot",
    writable: false,
    section: "harnesses",
    label: "ACP agent self-commands",
    help: "Slash-command names (no leading /) a session of this agent may run on itself through session_command_self, e.g. [\"compact\", \"clear\"]. Absent = none.",
  },

  // ── advanced: terminal/TUI presets ──
  //
  // Same reasoning as the ACP agents above: `writable: false` on every leaf,
  // since these name a command, argv, and environment run on the host. The
  // write path in v1 is `agentproto config set` (exempt from this flag) or a
  // hand edit, never a future config_set.
  {
    path: "terminalPresets.*.argv",
    schema: strArray,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset argv",
    help: "Command + args to spawn. Not writable through config_set; set via `agentproto config set` or a hand edit.",
  },
  {
    path: "jev.apiKey",
    schema: str,
    apply: "hot",
    secret: true,
    writable: false,
    section: "advanced",
    label: "Jev API key",
    help: "Jev (TypeSafe System One) judge API key. Read by the session steward's Jev backend before falling back to the JEV_API_KEY env var. Not writable through config_set; edit ~/.agentproto/config.json by hand.",
  },
  {
    path: "jev.model",
    schema: str,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Jev model",
    help: "Jev model id for the session steward's judge backend. Default \"jev-latest\".",
  },
  {
    path: "jev.baseUrl",
    schema: str,
    apply: "hot",
    writable: true,
    section: "advanced",
    label: "Jev base URL",
    help: "Jev endpoint override. Default https://api.typesafe.ai/v1/systemone.",
  },
  {
    path: "terminalPresets.*.env",
    schema: z.record(str, str),
    apply: "hot",
    secret: true,
    writable: false,
    section: "advanced",
    label: "Terminal preset environment",
    help: "Extra environment variables layered on the daemon's inherited env; values may hold secrets, so a reader redacts them. Not writable through config_set.",
  },
  {
    path: "terminalPresets.*.cwd",
    schema: str,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset cwd",
    help: "Working directory for the PTY session. Not writable through config_set.",
  },
  {
    path: "terminalPresets.*.workspace",
    schema: str,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset workspace",
    help: "Workspace slug used for cwd fallback when `cwd` is omitted. Not writable through config_set.",
  },
  {
    path: "terminalPresets.*.name",
    schema: str,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset session name",
    help: "Stable session name passed to the registry. Not writable through config_set.",
  },
  {
    path: "terminalPresets.*.label",
    schema: str,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset label",
    help: "Human-readable label surfaced in session listings. Not writable through config_set.",
  },
  {
    path: "terminalPresets.*.accessProfile",
    schema: str,
    apply: "hot",
    writable: false,
    section: "advanced",
    label: "Terminal preset access profile",
    help: "Named auth profile the provider TUI bills instead of the daemon's ambient login. Not writable through config_set.",
  },

  {
    path: "apps.readGrants.*",
    schema: z.array(z.string().min(1)),
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App read-only grants",
    help:
      "Absolute paths outside an installed app's folder that the app may READ (never write), keyed by app id. " +
      "Operator-only: hand-edit this file, then restart the daemon. Never taken from the app manifest. " +
      "Refused: /, $HOME, ~/.ssh, ~/.aws, ~/.config, keychains, .env files; secret files inside a granted tree are masked. " +
      "Each accepted or rejected entry is logged at boot and shown by app_list.",
    default: [],
  },
  {
    path: "apps.dataRoot",
    schema: str,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App data root",
    help:
      "Global root for installed apps' durable data; each app's dir is <dataRoot>/<encoded appId>. " +
      "Fallbacks: AGENTPROTO_APP_DATA_ROOT, else <daemon dir>/app-data. Inside an agentproto home, the daemon's tools write only <home>/app-data. " +
      "Operator-only: hand-edit this file, then restart the daemon; config_set never writes it. " +
      "Changing it never moves existing data: apps with a recorded data dir keep it. " +
      "A root inside a git working tree or a temporary directory is flagged as a data-location-unsafe " +
      "issue at every config load, and an install that resolves its data dir from it is refused.",
    default: "",
  },
  {
    path: "apps.stateRoot",
    schema: str,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App state root",
    help:
      "Root for installed apps' state ledgers (<stateRoot>/<encoded appId>). Default <daemon dir>/app-state. Inside an agentproto home, the daemon's tools write only <home>/app-state. " +
      "Operator-only: hand-edit this file, then restart the daemon; config_set never writes it. " +
      "A root inside a git working tree or a temporary directory is flagged as a data-location-unsafe " +
      "issue at every config load, and an install that resolves its state dir from it is refused.",
    default: "",
  },
  {
    path: "apps.dataDirs.*",
    schema: str,
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App data dir override",
    help:
      "Per-app data dir override (appId -> absolute path), applied at install time ahead of the app's recorded " +
      "data dir and the global data root. Operator-only: hand-edit this file, then restart the daemon; " +
      "config_set never writes it, and an app manifest can never set it. " +
      "An entry under the app's code dir, inside a git working tree or inside a temporary directory is flagged " +
      "as a data-location-unsafe issue at every config load, and an install that resolves its data dir from " +
      "it is refused.",
    default: "",
  },

  {
    path: "apps.backup",
    schema: z
      .object({
        command: z.string().min(1),
        frequency: z.union([z.string().min(1), z.number().positive()]),
        maxAge: z.union([z.string().min(1), z.number().positive()]),
      })
      .passthrough(),
    apply: "restart",
    writable: false,
    section: "advanced",
    label: "App data backup hook",
    help:
      "Operator-provided backup command for installed-app data (AIP-53). The daemon runs `command` every " +
      "`frequency` (a duration like `6h` or milliseconds) with the data roots in its environment " +
      "(AGENTPROTO_APP_DATA_DIR, AGENTPROTO_APP_STATE_DIR, AGENTPROTO_DIR), records the last success, and " +
      "reports `appBackup.stale` in daemon_health once the last success is older than `maxAge` (same duration " +
      "format). The runtime picks neither the tool nor the destination. Operator-only: hand-edit this file, " +
      "then restart the daemon; config_set never writes it.",
    default: "",
  },

  // ── daemon-adjacent (no dedicated UI section yet — features toggles) ──
  {
    path: "features.pty",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "PTY feature hint",
    help: "Informational hint that PTY is desired; the daemon still detects node-pty's presence at runtime.",
  },
  {
    path: "features.llmEndpoint",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "LLM Endpoint feature",
    help: "Enable the local LLM Endpoint proxy sidecar (route + MCP tools + child-process lifecycle).",
    default: false,
  },
  {
    path: "features.deviceInferenceShare",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Device inference sharing",
    help: "Expose this daemon's local inference endpoint(s) to a paired HOST-scoped controller. Toggle via `agentproto devices share-inference on|off`.",
    default: false,
  },
  {
    path: "features.deviceSpawnAllow",
    schema: bool,
    apply: "restart",
    writable: true,
    section: "daemon",
    label: "Device spawn allow",
    help: "Allow a paired HOST-scoped controller to spawn/drive agent sessions on this daemon (`agent_start({ sandbox: \"device:<name>\" })`). Toggle via `agentproto devices allow-spawn on|off`.",
    default: false,
  },
] as const

/** Keys the schema declares that are deliberately NOT in {@link CONFIG_KEYS}
 *  — every leaf the drift test finds must land in one list or the other. */
export interface ConfigKeyNotExposedEntry {
  path: string
  reason: string
}

export const CONFIG_KEYS_NOT_EXPOSED: readonly ConfigKeyNotExposedEntry[] = [
  {
    path: "sudo",
    reason: "Privileged request policy. Configure this block in the daemon's operator-controlled config file.",
  },
  {
    path: "version",
    reason:
      "Internal schema-version stamp. saveConfig() writes CONFIG_VERSION by default. With preserveVersion it keeps the supplied version or leaves it absent.",
  },
  {
    path: "defaults.sandbox.preflight.probes",
    reason:
      "an array of structured probe objects (id, command, koWhen, ...); a single dotted key cannot set one. Edit config.json directly.",
  },
  {
    path: "hostGuard",
    reason:
      "Host health/guard thresholds. Hand-edit config.json (`hostGuard.health`); the CLI reads them directly (flag > config > default) and invalid values are reported and ignored.",
  },
]

// ── helpers ──

function pathSegmentsMatch(entryPath: string, concretePath: string): boolean {
  const entrySegs = entryPath.split(".")
  const concreteSegs = concretePath.split(".")
  if (entrySegs.length !== concreteSegs.length) return false
  return entrySegs.every((seg, i) => seg === "*" || seg === concreteSegs[i])
}

/** Look up a `CONFIG_KEYS` entry for a concrete dotted path (e.g.
 *  `defaults.adapters.claude-code.skills`), matching any `*` wildcard
 *  segment. Returns `undefined` for a path with no registered entry. */
export function findConfigKey(path: string): ConfigKeyEntry | undefined {
  // Role names are dotted, so any `models.<role>` is the one `models.*` entry.
  const lookup = path.startsWith("models.") && path.length > "models.".length ? "models.*" : path
  return CONFIG_KEYS.find(entry => pathSegmentsMatch(entry.path, lookup))
}

function isKnownConfigPath(path: string): boolean {
  return (
    CONFIG_KEYS.some(entry => entry.path === path) ||
    CONFIG_KEYS_NOT_EXPOSED.some(entry => entry.path === path)
  )
}

/** Just enough of zod v4's internal `_def` shape to walk the schema tree —
 *  `type` is the discriminant (`"object"`, `"record"`, `"optional"`, …). */
interface ZodInternalDef {
  type: string
  innerType?: z.ZodTypeAny
  valueType?: z.ZodTypeAny
}

function defOf(schema: z.ZodTypeAny): ZodInternalDef {
  return (schema as unknown as { _def: ZodInternalDef })._def
}

/** Unwrap a schema wrapper that doesn't change the underlying shape for
 *  enumeration purposes, so `defOf` sees the real `"object"`/`"record"`/leaf
 *  discriminant underneath. */
function unwrapForWalk(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema
  let def = defOf(current)
  while (def.type === "optional" || def.type === "nullable" || def.type === "default") {
    current = def.innerType as z.ZodTypeAny
    def = defOf(current)
  }
  return current
}

/**
 * Walk the schema and return every leaf path that has NEITHER a
 * {@link CONFIG_KEYS} entry NOR a {@link CONFIG_KEYS_NOT_EXPOSED} entry.
 * A record (`z.record`) contributes one `*` path segment and the walk
 * continues into its value schema; any path already classified (exact
 * match, including a classified record-of-object like `profiles` or
 * `defaults.contextContinuity`) is treated as an intentionally opaque unit
 * and is NOT descended into further. Exported so the drift test (and any
 * future tooling) can call it directly against {@link agentprotoConfigSchema}.
 */
export function findUnclassifiedConfigPaths(
  schema: z.ZodTypeAny = agentprotoConfigSchema,
): string[] {
  const unclassified: string[] = []

  function walk(node: z.ZodTypeAny, path: string): void {
    if (path !== "" && isKnownConfigPath(path)) return
    const unwrapped = unwrapForWalk(node)
    const def = defOf(unwrapped)
    if (def.type === "object") {
      const shape = (unwrapped as z.ZodObject).shape
      for (const [key, child] of Object.entries(shape)) {
        walk(child as z.ZodTypeAny, path ? `${path}.${key}` : key)
      }
      return
    }
    if (def.type === "record") {
      walk(def.valueType as z.ZodTypeAny, path ? `${path}.*` : "*")
      return
    }
    if (path !== "") unclassified.push(path)
  }

  walk(schema, "")
  return unclassified
}

export interface ConfigValidationResult {
  ok: boolean
  issues: string[]
}

/** Validate a whole config object against {@link agentprotoConfigSchema}.
 *  Never throws — returns the list of human-readable issues on failure. */
export function validateConfig(raw: unknown): ConfigValidationResult {
  const result = agentprotoConfigSchema.safeParse(raw)
  if (result.success) return { ok: true, issues: [] }
  const issues = result.error.issues.map(issue => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "<root>"
    return `${path}: ${issue.message}`
  })
  return { ok: false, issues }
}

export interface ConfigKeyValueValidationResult {
  ok: boolean
  error?: string
}

/**
 * Validate a single value's TYPE against the registry entry's schema for
 * `path` — no writability check. An unregistered path is accepted
 * (`ok: true`); the CLI (`agentproto config set`, the owner's own
 * escape hatch) uses this, not {@link validateConfigKeyValue}, because
 * `writable` is a policy for the future MCP/app surface, not for the local
 * CLI.
 */
export function validateConfigKeyType(path: string, value: unknown): ConfigKeyValueValidationResult {
  const entry = findConfigKey(path)
  if (!entry) return { ok: true }
  const result = entry.schema.safeParse(value)
  if (!result.success) {
    return {
      ok: false,
      error: result.error.issues.map(issue => issue.message).join("; "),
    }
  }
  return { ok: true }
}

/**
 * Validate a single value against the registry entry for `path`: type AND
 * writability. For the future MCP/app `config_set` surface, which must
 * refuse secret and lockout keys outright (`writable: false`) — the local
 * CLI is exempt from this and uses {@link validateConfigKeyType} instead.
 * An unregistered path is accepted (`ok: true`).
 */
export function validateConfigKeyValue(path: string, value: unknown): ConfigKeyValueValidationResult {
  const entry = findConfigKey(path)
  if (!entry) return { ok: true }
  if (!entry.writable) {
    return {
      ok: false,
      error: `"${path}" is not writable (${entry.secret ? "secret; set it via the CLI/auth profiles" : "lockout; edit ~/.agentproto/config.json by hand"}).`,
    }
  }
  return validateConfigKeyType(path, value)
}

/**
 * Redact a value read from a secret key path. Fingerprinting is deferred to
 * a later PR (see `@agentproto/auth`'s `credentialIdentity`) — for now this
 * only ever reveals whether a value is SET, never any part of it. A
 * non-secret path (or a path with no registry entry) is returned unchanged.
 */
export function redactConfigValue(path: string, value: unknown): unknown {
  const entry = findConfigKey(path)
  if (entry?.secretFields && !entry.secret) return redactSecretFields(value, entry.secretFields)
  if (!entry?.secret) return value
  if (value === undefined) return { set: false }
  if (typeof value === "string") return { set: value.length > 0 }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, v]) => [
        key,
        { set: typeof v === "string" && v.length > 0 },
      ]),
    )
  }
  return { set: true }
}

/** Redact every field named in `fields` to `{ set }`, at any depth, arrays
 *  included. Everything else is returned unchanged. */
export function redactSecretFields(value: unknown, fields: readonly string[]): unknown {
  if (Array.isArray(value)) return value.map(v => redactSecretFields(v, fields))
  if (value === null || typeof value !== "object") return value
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, v]) => [
      key,
      fields.includes(key) ? { set: typeof v === "string" && v.length > 0 } : redactSecretFields(v, fields),
    ]),
  )
}
