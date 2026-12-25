/**
 * Pure resolver for `~/.agentproto/config.json`'s `defaults` block —
 * computes the effective `skills` + `options` + `auth` for an `agent_start`
 * spawn before adapter-specific normalization. No fs, no adapter I/O, so
 * it's unit-testable in isolation from `session-spawn.ts` (which owns the
 * fs read + the adapter-manifest lookup).
 *
 * Precedence (lowest → highest): global `defaults` < `defaults.adapters.
 * <slug>` < the explicit `agent_start` call.
 *   - `options`: shallow-merged maps, later (higher-precedence) keys win.
 *   - `skills`: global ∪ per-adapter when the caller didn't pass `skills`
 *     at all; an explicit `skills` (even `[]`) REPLACES the union rather
 *     than merging into it — a deliberate exact set, mirroring how an
 *     explicit `mcpServers: []` opts out of the hermes default in
 *     `session-spawn.ts`.
 *   - `auth`: surfaces the RAW billing-auth material (requested mode, both
 *     candidate credentials, per-spawn provider pin, and the `explicit`
 *     signal) so the descriptor-aware resolver ({@link resolveAuthSpec},
 *     which also needs the adapter's provider/subscription descriptor +
 *     providers.json) can decide the final mode, env var, scrub set, and
 *     credential source. Credentials are named in config or the provider
 *     store — never read from the ambient shell env.
 */

import type { SpawnBrowserMode } from "../browser/mount.js"
import type { Grant } from "@agentproto/policy"
import type { DelegationGateMode } from "../permissions/delegation-gate.js"
import type { ProfileGateMode } from "../accounts/profile-gate.js"
import type { StdioMountGateMode } from "../permissions/stdio-mount-gate.js"
import type { CommandProbeSpec } from "../sandbox/preflight.js"
import { getModelProvider } from "@agentproto/model-catalog/llm"
import type { CatalogProvider } from "@agentproto/model-catalog"
import { resolveCustomRoute } from "@agentproto/model-catalog/route-identity"
import { findAnthropicGatewayPreset } from "@agentproto/provider-presets"
import { reauthCommand, type ReauthHint } from "@agentproto/auth"
import { providerEnvVar } from "../accounts/providers-store.js"
import {
  layerContextSettings,
  type ContextContinuityPolicy,
  type ContextSettings,
} from "../lifecycle/context-continuity.js"
import type { DeferredToolsConfig } from "../tools/deferred-tools.js"
import type { SandboxCheckpointConfig } from "../sandbox/delivery.js"
import type { BoxLoginDecl } from "../accounts/box-login-bridge.js"
import type { TaskStewardDefaults } from "./task-steward-config.js"

/**
 * `defaults.mcp` block — daemon-wide MCP gateway policy, distinct from the
 * per-adapter spawn defaults above (it's read once at daemon boot, not
 * per-spawn — see `serve.ts`'s `createGateway({ deferredTools })` call).
 */
export interface McpDefaultsConfig {
  /** Gateway-wide deferred/lazy `tools/list` loading (harness-parity item
   *  3 — see `deferred-tools.ts`). Default false/absent: every daemon boot
   *  stays eager, byte-identical to pre-existing behaviour — turning this
   *  on is a deliberate operator opt-in. Independent of the per-role
   *  default (`RoleProfile.deferredTools`, on for `executor`), the
   *  harness defaults (`nativeToolSearch` ⇒ eager;
   *  `deferredToolDiscovery` absent/false ⇒ eager) and the per-spawn
   *  `agent_start.deferredTools` override, and independent of the
   *  per-mount `?deferred=1|0` query override on `/mcp` — this is only
   *  the BOOT-TIME default for connections that specify neither. */
  deferredTools?: DeferredToolsConfig
  /** Gateway-wide MCP surface profile (see `tool-profiles.ts`), e.g.
   *  `"core"`, `"core,apps"`, `"admin"`. Absent ⇒ `full` (every tool, the
   *  pre-profile behaviour). A per-mount `?profile=` query wins over this
   *  boot-time default. */
  profile?: string
}

/**
 * Deterministic billing-auth config for one adapter slug (today, only
 * claude-code interprets it — see `AgentCliStartOptions.auth` in
 * `@agentproto/driver-agent-cli`). EXPLICIT credential selection, not
 * scrub-by-absence: `token`/`apiKey` are the actual secret values, named
 * here (or supplied per-spawn) rather than inherited from the launching
 * shell. Never logged; only a fingerprint (see {@link credentialFingerprint})
 * is ever surfaced back to a caller.
 */
export interface DefaultsAdapterAuthConfig {
  /** `"subscription"` or `"api-key"`. Omitted ⇒ the resolver picks by
   *  ordered preference (subscription first for adapters that support it —
   *  see {@link resolveAuthSpec}), never a hardcoded default. */
  mode?: "subscription" | "api-key"
  /** The subscription bearer token for `"subscription"` mode — minted via
   *  `claude setup-token` (bills the Max/Pro subscription, not API credits),
   *  SET to the adapter's `authSubscription.setEnv`. */
  token?: string
  /** Opt-in SELF-REFRESHING subscription source (Mode 3). When set to
   *  `"claude-code-oauth"` and no static `token` is supplied per-spawn, the
   *  subscription bearer is read FRESH on every spawn from the local Claude
   *  Code login (macOS Keychain `Claude Code-credentials` → jsonPath
   *  `claudeAiOauth.accessToken`, falling back to `~/.claude/.credentials.json`)
   *  via the `claude-code-oauth` provision recipe — because Claude Code keeps
   *  that item refreshed, agentproto gets a fresh token each spawn. Absent ⇒
   *  today's static-bearer behavior (Mode 2). Only `"claude-code-oauth"` is
   *  understood; any other value fails LOUD (never a silent fallthrough). See
   *  {@link resolveSubscriptionCredential} for the precedence with `token`. */
  source?: string
  /** Explicit API key for `"api-key"` mode, SET to `providerEnvVar(provider)`.
   *  Wins over the `providers.json` store key for the same provider. */
  apiKey?: string
  /** Per-spawn provider PIN — overrides the adapter's fixed provider and the
   *  model-derived provider (the sharp edge for by-model routers whose config
   *  routes a catalog-"anthropic" model elsewhere). A `CatalogProvider` id. */
  provider?: CatalogProvider
  /** Sub-account scoping a host resolved for a pinned profile and forwards
   *  to a sandbox box (which has neither the profile nor its provider): the
   *  env var the `apiKey` is set into instead of the provider's conventional
   *  one. Per-spawn only; never read from config defaults. */
  credentialEnv?: string
  /** Extra env set beside the credential (the provider's scoping config).
   *  Layered over — not clobbering — a JSON config the adapter's own mode
   *  already carries under the same key. Per-spawn only. */
  extraEnv?: Record<string, string>
  /** `false` opts out of the adapter's login-less credential data home. */
  isolateDataHome?: boolean
  /** BOX-LOGIN BRIDGE marker: the host already uploaded a redacted copy of
   *  this file-based login INTO the box (`box-login-bridge.ts`), so the box
   *  must not fail-fast on a missing credential — the file beside the spawn
   *  IS the credential. Per-spawn only, stamped by the host just before
   *  `host.start()`; never read from config defaults. Absent ⇒ today's
   *  fail-loud behavior, unchanged. */
  loginFile?: boolean
}

export interface DefaultsAdapterConfig {
  skills?: string[]
  options?: Record<string, boolean | number | string>
  auth?: DefaultsAdapterAuthConfig
  contextContinuity?: ContextContinuityPolicy
  /** AIP-46 name of the block; same keys as contextContinuity, which stays an
   *  alias. Within one layer, a key set here wins over the same key in
   *  contextContinuity. */
  contextSettings?: ContextSettings
  /** Capability bundle ids (`bundle_list`) auto-attached to spawns of this
   *  adapter — unioned with the global `defaults.bundles`. See
   *  {@link resolveBundleDefaults}. */
  bundles?: string[]
  /** Explicitly mount the daemon's own scoped `/mcp` for spawns of this
   *  adapter -- mainly useful for sandbox spawns or after an `mcpServers: []`
   *  opt-out, since the universal on-host default now covers all adapters.
   *  Overridden per-spawn by `agent_start.daemonMount`. */
  daemonMount?: boolean
  /** Context profile (`full` | `lean` | an adapter-declared id) applied to
   *  spawns of this adapter that name none themselves. `"full"` opts an
   *  adapter out of a built-in default (see {@link BUILTIN_EXECUTOR_CONTEXT_PROFILE}).
   *  Overridden per-spawn by `agent_start.contextProfile`. */
  contextProfile?: string
}

/** Shape of `config.json`'s top-level `defaults` block. */
export interface SpawnDefaultsConfig {
  skills?: string[]
  options?: Record<string, boolean | number | string>
  /** Per-harness defaults, keyed by harness slug (canonical). Read through
   *  {@link harnessDefaultsFor} / {@link harnessDefaultsMap}, never directly:
   *  they merge in the deprecated `adapters` block. */
  harnesses?: Record<string, DefaultsAdapterConfig>
  /** @deprecated Old name of {@link SpawnDefaultsConfig.harnesses}, still
   *  read (a field set under `harnesses` wins) with a deprecation warning;
   *  removed in the next major of @agentproto/runtime. */
  adapters?: Record<string, DefaultsAdapterConfig>
  /** Capability bundle ids auto-attached to every spawn — see
   *  {@link DefaultsAdapterConfig.bundles} for the per-adapter union partner. */
  bundles?: string[]
  /** Browser integration (TARGET-STATE: Bureau owns the browser). */
  browser?: {
    /** How much of the built-in browser surface the daemon registers:
     *  `"off"` keeps only `fetch_page` (a plain HTTP read); `"proxy"` (the
     *  default) forwards the daemon browser tools to the `proxyImport`
     *  Bureau server. `"on"` is the retired chrome-live mode, still accepted
     *  and read as `"proxy"` with a warning. Read in the per-`/mcp`-session
     *  registration pass, so a change applies on the next MCP session. */
    builtin?: "off" | "proxy" | "on"
    /** Alias of the imported MCP that is a Bureau server; the daemon browser
     *  tools forward to it, `"bureau"` when unset. A set value also makes the
     *  built-in `browser` bundle mount that import. */
    proxyImport?: string
  }
  contextContinuity?: ContextContinuityPolicy
  /** AIP-46 name of the block; same keys as contextContinuity, which stays an
   *  alias. Within one layer, a key set here wins over the same key in
   *  contextContinuity. */
  contextSettings?: ContextSettings
  /** Depth cutoff for the role-derived default (see `resolveRole` in
   *  `role.ts`) applied when an `agent_start` call omits `role`:
   *  `depth < cutoff` → supervisor, `depth >= cutoff` → executor.
   *  Default 1 (root spawns keep today's unrestricted behaviour; any
   *  spawn made THROUGH an orchestrator defaults to executor). Tune
   *  this up (e.g. to a large number) to restore the old permissive
   *  behaviour for existing deep spawns wholesale.
   *  @deprecated removed in `@agentproto/runtime` 6.0.0 (with `role`);
   *  still honoured as the depth boundary between `defaults.spawn.
   *  defaultAgent.root` and `.nested`. */
  defaultRoleDepthCutoff?: number
  /** Trust-boundary cap on pack-carried roles (see `role-registry.ts`'s
   *  `loadRoleRegistry`): a role pack whose `toolPolicy.delegation` is
   *  `"allow"` at a level ABOVE this cap has it forced to `"deny"` —
   *  the pack can still declare the intent, the daemon just refuses to
   *  grant it. Lets an operator install third-party role packs without
   *  trusting every one of them to self-grant delegation. Undefined
   *  (default) ⇒ no cap, any pack-declared level may carry
   *  `delegation: "allow"` (back-compat: #214 had no such knob). */
  maxGrantableDelegation?: number
  /** Default per-session Langfuse tracing opt-in when an `agent_start` call
   *  omits `trace`. Default false — sessions trace only when they opt in or
   *  this is on. See `filterSessionObserver` / `SpawnAgentInput.trace`. */
  langfuseTracing?: boolean
  /** Wake an idle agent session when one of its background tasks settles
   *  (see `SessionsRegistryOptions.backgroundTaskWake`). On by default;
   *  `{ enabled: false }` opts out. `graceMs` is how long the daemon waits
   *  for the agent to wake ITSELF (Claude Code does) before prompting it. */
  backgroundTaskWake?: { enabled?: boolean; graceMs?: number }
  /** Redactor slug applied to traced session content before it's sent to
   *  Langfuse (see `@agentproto/processor`'s registry). Default "secrets"
   *  (deny-list by key + value-scan for secret shapes). */
  traceRedactor?: string
  /** Default `interrupt` applied when an `agent_prompt` / `message_parent`
   *  call leaves `interrupt` UNSET. `false` (the default) preserves today's
   *  behaviour — a mid-turn target queues the prompt behind its in-flight
   *  turn. `true` flips the unset default to cut: a mid-turn target has its
   *  turn cancelled and is redirected onto the new prompt immediately. An
   *  EXPLICIT `interrupt` on the call (true OR false) always wins over this
   *  default. */
  agentPromptInterrupt?: boolean
  /** Installed-app hosting defaults (AIP-53). */
  apps?: {
    /** Tunnel provider slug used for a `services[].expose` (AIP-53
     *  Exposure). Host config, never the app's. Unset: `cloudflare-provisioned`
     *  when its creds are registered, else `cloudflare-managed` when
     *  registered, else `cloudflare-quick` (reported as not stable). */
    exposeProvider?: string
    /** Which installed-app `exposes.tools` the /mcp gateway registers. Default "read". */
    exposedTools?: "off" | "read" | "all"
  }
  /** Inter-session messaging policy (AIP-46 §Session messages). */
  messaging?: {
    /** Let `message_send` / `message_reply` reach a sibling session (same
     *  parent). Default false - only child↔parent. */
    allowSiblings?: boolean
    /** Let `message_send` / `message_reply` reach any session of the SAME
     *  workspace, even without a tree edge. Default true. */
    allowSameWorkspace?: boolean
    /** Groups of workspace slugs. Two sessions may message each other
     *  without a tree edge when both workspace slugs sit in the SAME group
     *  (e.g. `[["demo-app", "app-orchestrator"]]`). Default []:
     *  no cross-workspace link. Independent of `allowSameWorkspace`. */
    peerGroups?: string[][]
    /** Explicit AIP-38 `session:message`, `session:prompt` and
     *  `session:control` grants. A matching allow admits a message pair or a
     *  drive call the legacy gate refuses; a matching deny wins. Default []:
     *  nothing changes. */
    grants?: Grant[]
    /** `defaults.messaging.peerBinding` - "slug" (default): peers by recorded
     *  workspace slug (existing behaviour). "verified": peers only when both
     *  cwds resolve to the same registered workspace (`findWorkspaceByPath`).
     *  The tree is never affected; decisions report `peerVerified`. */
    peerBinding?: "slug" | "verified"
    /** Whether a SESSION sender may use urgency `interrupt` (cancel the
     *  recipient's in-flight turn). Default "deny": downgraded to `steer`
     *  and reported as such. Human (HTTP/CLI) senders always may. */
    agentInterrupt?: "allow" | "deny"
    /** Minutes a prompt may sit queued behind a running turn before the
     *  sender is told it is stuck (typed notice) and it is flagged `stale`
     *  in `pendingPrompts`. Default 5. */
    pendingPromptStaleMinutes?: number
    /** `defaults.messaging.anonymousSend` - "label" (default): anonymous and
     *  unverified senders reach any live session, labelled and capped at
     *  steer. "block": unverified session senders keep the refusal. */
    anonymousSend?: "block" | "label"
    /** `defaults.messaging.labelAddressing` - "tree" (default): a label a
     *  supervisor gives a child is a family name (parent + siblings only);
     *  "open": any session may address any label; "operator": only
     *  operator-stamped labels. */
    labelAddressing?: "open" | "tree" | "operator"
  }
  /** Caller identity (ts#2165 step 5). */
  identity?: {
    /** `defaults.identity.sessionTokens` - "shadow" (default): a per-session
     *  token is minted at spawn and callers are classified (`GET /identity`)
     *  without refusing anything. "enforce": minted the same way, and an
     *  invalid token, a mismatching claim or a claim without token naming a
     *  token-delivered session is refused. "off": no token, no observation. */
    sessionTokens?: "off" | "shadow" | "enforce"
    /** `defaults.identity.requireProof` - actions a caller must be proven to
     *  invoke. Empty (default): nothing is refused. Only `"session:spawn"` is
     *  evaluated. Ignored while `sessionTokens` is `"off"` (rule 8). */
    requireProof?: Array<"session:spawn">; anonymousOperator?: "allow" | { refuse: string[] }; originAsToken?: "allow" | "refuse" // `defaults.identity.anonymousOperator` and `originAsToken`, see operator-proof/policy.ts
  }
  /** `defaults.permissionGrants` - extra Claude Code `permissions.allow`
   *  rules per session label, written into the isolated settings of a
   *  local claude-code session spawned with that label
   *  (`permission-grants.ts`). Absent: the built-in default, which lets
   *  `host-guard-escalation` run `agentproto host stop-process`. Set it to
   *  replace that default (`{}` = no grant). Operator-only. */
  permissionGrants?: Record<string, string[]>
  /** Hooks projected into a harness's own settings (`native-hooks-defaults.ts`). */
  nativeHooks?: {
    /** `defaults.nativeHooks.preCompactCheckpoint` - "on": a local claude-code
     *  spawn gets a synchronous PreCompact (auto) hook that writes a daemon
     *  checkpoint before the harness compacts. "off" (default): no hook. */
    preCompactCheckpoint?: "off" | "on"
    /** `defaults.nativeHooks.command` - the agentproto CLI the hook runs.
     *  Unset means the serving CLI by absolute path. */
    command?: string
  }
  /** Action hook reactions (AIP-71). */
  reactions?: {
    /** Completed sessions of these workspace slugs are ingested into the
     *  workspace brain by the durable brain-ingest reaction instead of the
     *  legacy exit subscriber. Default []: every workspace stays with the
     *  legacy subscriber. */
    brainIngest?: {
      workspaces?: string[]
      /** File-size ceiling for a session's `events.jsonl` before the brain
       *  refuses to materialize it. Default 32 MB. Applies to both the
       *  legacy exit subscriber and the brain-ingest reaction (they share
       *  the reader). */
      maxTranscriptBytes?: number
      /** Running ceiling on accumulated message text while the brain reader
       *  parses a transcript. Default 8 MB. */
      maxTranscriptTextBytes?: number
      /** Ceiling on the files one brain's in-memory fallback search index
       *  holds (the on-disk index has none); above it results are flagged
       *  partial. Default 100,000. */
      maxIndexDocs?: number
    }
    /** Debounced clerk passes for these workspace slugs are dispatched by the
     *  durable clerk reaction instead of the legacy dispatch. Default []:
     *  every workspace stays on the legacy dispatch. */
    clerk?: {
      workspaces?: string[]
    }
  }
  /** PR provenance footer policy (the daemon reconciler and the
   *  `command_execute` stamper). */
  prProvenance?: {
    footer?: {
      /** `owner/name` repos whose pull requests never receive or refresh an
       *  agentproto provenance footer. Read per stamp, so a change takes
       *  effect without a daemon restart. Default []: stamp every repo. */
      skipRepos?: string[]
      /** GitHub owners whose repos may carry the `gh` shim's footer (host,
       *  cwd, session id). Any other owner's repo gets none. Default []. */
      ownerOrgs?: string[]
    }
  }
  /** Task-ledger policy. */
  tasks?: {
    /** Sessions that keep operator rights on the task ledger while attributed under their own id: an exact
     *  session id, `label:<operatorLabel>` or `label:<prefix>*` (`allowPromptFrom`'s rules). Default []. */
    operatorDelegates?: string[]
    /** The task steward (`orchestration/task-steward.ts`). */
    steward?: TaskStewardDefaults
    /** Task-creation burst alert thresholds (`orchestration/task-burst.ts`). */
    burst?: { enabled?: boolean; windowMs?: number; boardRate?: number; globalRate?: number; creatorRate?: number }
  }
  /** Daemon-wide MCP gateway policy. See {@link McpDefaultsConfig}. */
  mcp?: McpDefaultsConfig
  /** Spawn-shape defaults applied when neither the `agent_start` call, its
   *  role nor its user preset says otherwise. */
  spawn?: {
    /** Default `agent_start.browser` (`"headless"` | `false`). Default off. */
    browser?: SpawnBrowserMode
    /** Which agent a spawn that names none binds: `root` below the depth
     *  cutoff (default `supervisor`), `nested` at or above it (default
     *  `executor`). A role name, built-in or pack-carried. */
    defaultAgent?: { root?: string; nested?: string }
    /** AIP-46 delegation gate for nested spawns: `off` skips evaluation,
     *  `observe` (default) counts what it would refuse without changing a
     *  decision, `enforce` refuses a child the caller's agent does not
     *  declare in `delegatesTo`. */
    delegationGate?: DelegationGateMode
    /** AIP-46 auth-profile gate for spawns that name an access profile:
     *  `off` skips evaluation, `observe` (default) counts what it would
     *  refuse without changing a decision, `enforce` refuses a profile
     *  outside the caller's set. */
    profileGate?: ProfileGateMode
    /** Command-allowlist gate for stdio MCP servers a spawn mounts: `off`
     *  skips evaluation, `observe` (default) counts what it would refuse
     *  without changing a decision, `enforce` refuses a mount whose command
     *  the workspace allowlist does not admit. */
    stdioMountGate?: StdioMountGateMode
    /** Profile ids any session may name at spawn, in addition to its own recorded profile. Default []. */
    sharedProfiles?: string[]
    /** Unknown bundle id mode: `warn` (default) skips, `strict` refuses with `unknown_bundle`. */ bundleValidation?: "warn" | "strict"
  }
  /** Daemon-wide sandbox safety-net policy. */
  sandbox?: {
    /** Checkpoint-per-turn safety net for a sandbox session with a
     *  workspace-remote delivery target — see
     *  `sandbox-delivery.ts`'s `SandboxCheckpointConfig`/
     *  `resolveSandboxCheckpointConfig`. Overridden per-spawn by
     *  `agent_start.sandboxCheckpoint`. */
    checkpoint?: SandboxCheckpointConfig
    /** Config-declared preflight probes (one shell command in the box, read as
     *  yes/no), referenced by id from `agent_start.preflight` or a placement
     *  rung. See `sandbox-preflight.ts`'s `CommandProbeSpec`. */
    preflight?: { probes?: CommandProbeSpec[] }
  }
}

export interface ResolveSpawnDefaultsInput {
  /** Explicit-call `skills`. Undefined ⇒ caller expressed no preference,
   *  fall through to the config union. Provided ⇒ replaces it outright. */
  skills?: string[]
  /** Explicit-call AIP-45 `options` map — wins per-key over both the
   *  global and per-adapter config defaults. */
  options?: Record<string, boolean | number | string>
  /** Explicit-call `agent_start.auth` override. `mode` wins over
   *  `defaults.adapters.<slug>.auth.mode`; the credential field matching the
   *  RESOLVED mode wins over the matching config field. Undefined ⇒ falls
   *  through entirely to the per-adapter config default. */
  auth?: DefaultsAdapterAuthConfig
  /** Explicit-call context-continuity policy — wins over global and
   *  per-adapter config defaults, key by key. */
  contextContinuity?: ContextContinuityPolicy
  /** Explicit-call AIP-46 name of the same block: layers per setting over
   *  the adapter and daemon blocks, and wins over contextContinuity key by
   *  key. */
  contextSettings?: ContextSettings
}

export interface ResolvedSpawnDefaults {
  skills: string[]
  options: Record<string, boolean | number | string>
  /** RAW billing-auth material (config precedence applied) — fed to the
   *  descriptor-aware {@link resolveAuthSpec}, which owns the final mode /
   *  env / scrub / credential-source decision. Both candidate credentials
   *  are surfaced (NOT collapsed to one), since the ordered-mode selection
   *  needs to know which are available before it picks the mode. */
  auth: ResolvedSpawnAuthMaterial
  contextContinuity?: ContextContinuityPolicy
}

export interface ResolvedSpawnAuthMaterial {
  /** Operator-requested mode (per-spawn > per-adapter config), or undefined
   *  ⇒ let the resolver pick by ordered preference. */
  requestedMode?: "subscription" | "api-key"
  /** True when the operator explicitly configured `auth` (per-spawn OR in
   *  `defaults.adapters.<slug>.auth`). The ONLY way to tell "set mode, no
   *  key" (fail-fast) from "set nothing" (ambient) — both give no credential.
   *  DECISION 5. */
  explicit: boolean
  /** True when the `auth` block came from CONFIG (`defaults.adapters.<slug>.auth`)
   *  rather than the per-spawn `agent_start.auth` request. A sandboxed spawn
   *  bills on the BOX daemon, which has neither the host's config nor its
   *  keychain — the host uses this to know it must resolve the configured
   *  wallet credential itself and forward it (see `session-spawn.ts`'s
   *  `resolveHostAuth`). A per-spawn `auth` keeps its own raw-forward path
   *  and never forces host adapter resolution. */
  explicitConfig: boolean
  /** Subscription bearer token (per-spawn > config), if configured. STATIC
   *  material only — the self-refreshing {@link subscriptionSource} is resolved
   *  separately (and impurely) by the caller. */
  subscriptionCredential?: string
  /** Opt-in self-refreshing subscription source (per-spawn > config), if
   *  configured — e.g. `"claude-code-oauth"`. Surfaced RAW; the impure caller
   *  resolves it to a fresh token via {@link resolveSubscriptionCredential}. */
  subscriptionSource?: string
  /** Explicit API key (per-spawn > config), if configured — distinct from the
   *  providers.json store key the resolver fetches separately. */
  apiKeyCredential?: string
  /** Per-spawn provider pin, if given. */
  provider?: CatalogProvider
  /** Forwarded sub-account scoping — see {@link DefaultsAdapterAuthConfig.credentialEnv}. */
  credentialEnvOverride?: string
  extraEnv?: Record<string, string>
  isolateDataHome?: boolean
  /** Per-spawn BOX-LOGIN BRIDGE marker — see
   *  {@link DefaultsAdapterAuthConfig.loginFile}. Never from config: a static
   *  `loginFile` in `~/.agentproto/config.json` would outlive the copy it
   *  describes. */
  loginFile?: boolean
}

const AUTH_ENV_NAME_RE = /^[A-Z][A-Z0-9_]*$/
/** Env a forwarded sub-account scope may never set: process-control vars that
 *  would turn a billing-scope field into code execution. */
const RESERVED_AUTH_ENV_RE = /^(PATH|HOME|SHELL|USER|ENV|BASH_ENV|NODE_OPTIONS|NODE_PATH|LD_[A-Z0-9_]*|DYLD_[A-Z0-9_]*)$/

/** Keep only well-formed, non-reserved entries of a forwarded `extraEnv`. */
export function sanitizeAuthExtraEnv(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env || typeof env !== "object") return undefined
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== "string") continue
    if (!AUTH_ENV_NAME_RE.test(name) || RESERVED_AUTH_ENV_RE.test(name)) continue
    out[name] = value
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Spread into `resolveAuthSpec`'s input: the forwarded sub-account scoping. */
export function forwardedSubaccountAuthInputs(auth: ResolvedSpawnAuthMaterial): {
  credentialEnvOverride?: string
  extraEnv?: Record<string, string>
  isolateDataHome?: boolean
} {
  return {
    ...(auth.credentialEnvOverride !== undefined ? { credentialEnvOverride: auth.credentialEnvOverride } : {}),
    ...(auth.extraEnv !== undefined ? { extraEnv: auth.extraEnv } : {}),
    ...(auth.isolateDataHome === false ? { isolateDataHome: false } : {}),
  }
}

/**
 * One harness's defaults: `defaults.harnesses.<slug>` layered over the
 * deprecated `defaults.adapters.<slug>`, field by field (a field set under
 * `harnesses` wins; `auth` and the other blocks are replaced whole, not
 * deep-merged). `undefined` when neither key names the slug.
 */
export function harnessDefaultsFor(
  defaults: Pick<SpawnDefaultsConfig, "harnesses" | "adapters"> | undefined,
  slug: string,
): DefaultsAdapterConfig | undefined {
  const legacy = defaults?.adapters?.[slug]
  const canonical = defaults?.harnesses?.[slug]
  if (legacy === undefined) return canonical
  if (canonical === undefined) return legacy
  return { ...legacy, ...canonical }
}

/** Every harness's merged defaults (see {@link harnessDefaultsFor}). */
export function harnessDefaultsMap(
  defaults: Pick<SpawnDefaultsConfig, "harnesses" | "adapters"> | undefined,
): Record<string, DefaultsAdapterConfig> {
  const slugs = new Set([...Object.keys(defaults?.adapters ?? {}), ...Object.keys(defaults?.harnesses ?? {})])
  const out: Record<string, DefaultsAdapterConfig> = {}
  for (const slug of slugs) {
    const merged = harnessDefaultsFor(defaults, slug)
    if (merged !== undefined) out[slug] = merged
  }
  return out
}

export function resolveSpawnDefaults(
  defaults: SpawnDefaultsConfig | undefined,
  adapterSlug: string,
  input: ResolveSpawnDefaultsInput,
): ResolvedSpawnDefaults {
  const adapterDefaults = harnessDefaultsFor(defaults, adapterSlug)

  const options: Record<string, boolean | number | string> = {
    ...defaults?.options,
    ...adapterDefaults?.options,
    ...input.options,
  }

  const skills =
    input.skills !== undefined
      ? input.skills
      : Array.from(
          new Set([...(defaults?.skills ?? []), ...(adapterDefaults?.skills ?? [])]),
        )

  const requestedMode = input.auth?.mode ?? adapterDefaults?.auth?.mode
  const explicit = input.auth !== undefined || adapterDefaults?.auth !== undefined
  const subscriptionCredential = input.auth?.token ?? adapterDefaults?.auth?.token
  const subscriptionSource = input.auth?.source ?? adapterDefaults?.auth?.source
  const apiKeyCredential = input.auth?.apiKey ?? adapterDefaults?.auth?.apiKey
  const authProvider = input.auth?.provider ?? adapterDefaults?.auth?.provider
  const credentialEnvOverride =
    typeof input.auth?.credentialEnv === "string" &&
    AUTH_ENV_NAME_RE.test(input.auth.credentialEnv) &&
    !RESERVED_AUTH_ENV_RE.test(input.auth.credentialEnv)
      ? input.auth.credentialEnv
      : undefined
  const forwardedExtraEnv = sanitizeAuthExtraEnv(input.auth?.extraEnv)

  const contextContinuity = layerContextSettings(
    defaults?.contextContinuity,
    defaults?.contextSettings,
    adapterDefaults?.contextContinuity,
    adapterDefaults?.contextSettings,
    input.contextContinuity,
    input.contextSettings,
  )

  return {
    skills,
    options,
    auth: {
      explicit,
      explicitConfig: adapterDefaults?.auth !== undefined,
      ...(requestedMode ? { requestedMode } : {}),
      ...(subscriptionCredential !== undefined ? { subscriptionCredential } : {}),
      ...(subscriptionSource !== undefined ? { subscriptionSource } : {}),
      ...(apiKeyCredential !== undefined ? { apiKeyCredential } : {}),
      ...(authProvider ? { provider: authProvider } : {}),
      ...(credentialEnvOverride !== undefined ? { credentialEnvOverride } : {}),
      ...(forwardedExtraEnv !== undefined ? { extraEnv: forwardedExtraEnv } : {}),
      ...(input.auth?.isolateDataHome === false ? { isolateDataHome: false } : {}),
      ...(input.auth?.loginFile === true ? { loginFile: true } : {}),
    },
    ...(contextContinuity !== undefined ? { contextContinuity } : {}),
  }
}

export interface ResolvedBundleDefaults {
  /** Effective bundle ids for this spawn — see the precedence rule below. */
  bundleIds: string[]
  /** Explicit-call `daemonMount` ?? `defaults.adapters.<slug>.daemonMount`.
   *  Undefined ⇒ neither said anything (no global `defaults.daemonMount` —
   *  this is an adapter-scoped opt-in, unlike `bundles`/`skills`). */
  daemonMount?: boolean
}

/**
 * Resolve the effective capability-bundle ids + daemon-mount opt-in for a
 * spawn — same precedence shape as `skills` in {@link resolveSpawnDefaults}
 * (global ∪ per-adapter when the caller passed no `bundles` at all; an
 * explicit `bundles` — even `[]` — REPLACES the union). Kept separate from
 * `resolveSpawnDefaults` because bundle EXPANSION (turning ids into
 * `mcpServers` entries) needs `~/.agentproto/bundles.json` + the imported-MCP
 * set — filesystem reads this module deliberately stays free of — while this
 * resolver itself stays pure and unit-testable in isolation.
 */
export function resolveBundleDefaults(
  defaults: SpawnDefaultsConfig | undefined,
  adapterSlug: string,
  input: { bundles?: string[]; daemonMount?: boolean },
): ResolvedBundleDefaults {
  const adapterDefaults = harnessDefaultsFor(defaults, adapterSlug)
  const bundleIds =
    input.bundles !== undefined
      ? input.bundles
      : Array.from(new Set([...(defaults?.bundles ?? []), ...(adapterDefaults?.bundles ?? [])]))
  const daemonMount = input.daemonMount ?? adapterDefaults?.daemonMount
  return { bundleIds, ...(daemonMount !== undefined ? { daemonMount } : {}) }
}

/**
 * Adapters whose `executor`-role spawns default to a context profile. opencode's
 * first request balloons from ~8k tokens to 140k on a developer machine —
 * auto-discovered skills, parent-tree AGENTS.md, and the user's global
 * `agentproto` MCP bridge's 280+ tool schemas — and it bills every executor
 * and bench run; `lean` (declared in `@agentproto/adapter-opencode`) removes
 * those. Executors only: a supervisor/interactive session keeps full context.
 */
export const BUILTIN_EXECUTOR_CONTEXT_PROFILE: Readonly<Record<string, string>> = { opencode: "lean" }

/**
 * Context profile a spawn runs with: the caller's explicit `contextProfile`,
 * else `defaults.harnesses.<slug>.contextProfile` (or the deprecated
 * `defaults.adapters.<slug>`), else the built-in executor
 * default. Pure — `undefined` means "no profile" (the adapter's full intake).
 */
export function resolveDefaultContextProfile(input: {
  defaults: SpawnDefaultsConfig | undefined
  adapterSlug: string
  roleName: string
  explicit?: string
}): string | undefined {
  if (input.explicit !== undefined && input.explicit !== "") return input.explicit
  const configured = harnessDefaultsFor(input.defaults, input.adapterSlug)?.contextProfile
  if (configured !== undefined) return configured === "" || configured === "full" ? undefined : configured
  return input.roleName === "executor" ? BUILTIN_EXECUTOR_CONTEXT_PROFILE[input.adapterSlug] : undefined
}

/**
 * Public credential key-shape prefixes, longest / most-specific first (the
 * match is first-hit, so `sk-ant-oat` must precede `sk-ant-api`/`sk-ant-`,
 * `sk-or-v1-` precede `sk-or-`, and both precede the bare `sk-`). These are
 * PUBLIC key-shape knowledge — the visible leading bytes of each provider's
 * credential format — never secret; only these + the last 4 chars are ever
 * revealed. DECISION 6: the fingerprint is derived from the credential's own
 * shape, NOT from `mode`, so it stays honest across providers (a gateway
 * `sk-or-…` key run in api-key mode reads as `api-key · sk-or-…`).
 */
const CREDENTIAL_FINGERPRINT_PREFIXES: readonly string[] = [
  "sk-ant-oat",
  "sk-ant-api",
  "sk-ant-",
  "sk-or-v1-",
  "sk-or-",
  "sk-proj-",
  "sk-",
  "gsk_",
  "AIza",
]

/**
 * Derive a SAFE, non-secret fingerprint for a resolved auth credential —
 * NEVER the raw value — for recording on the session descriptor / surfacing
 * in `agentproto sessions --watch` and `agent_sessions_list` (the
 * "verifiability" requirement: answer "what was used" without exposing the
 * secret). Format: `<mode> · <shape-prefix>…<last4>` when the shape is known
 * (e.g. `subscription · sk-ant-oat…3f9c`), else `<mode> · …<last4>`.
 *
 * The shape marker is matched from a PUBLIC key-prefix table (longest-match),
 * not derived from `mode` — see {@link CREDENTIAL_FINGERPRINT_PREFIXES}. Only
 * the matched prefix + the last 4 characters are ever surfaced, never the
 * middle (mirrors GitHub's `ghp_…abcd` style).
 */
export function credentialFingerprint(
  mode: "subscription" | "api-key",
  credential: string,
): string {
  const prefix = CREDENTIAL_FINGERPRINT_PREFIXES.find(p => credential.startsWith(p))
  const last4 = credential.slice(-4)
  return prefix ? `${mode} · ${prefix}…${last4}` : `${mode} · …${last4}`
}

/**
 * One subscription (OAuth/bearer) surface — mirrors the driver's
 * `AgentCliAuthSubscription`. `external: true` (codex/mastracode/
 * opencode) ⇒ file-based: the CLI reads its own local-login file, so
 * `setEnv` is absent and the runtime injects NO bearer — it only scrubs the
 * conflicting api-key vars.
 */
export interface AuthSubscriptionSurface {
  /** Env var SET to the resolved subscription credential — absent for an
   *  {@link external} surface. */
  setEnv?: string
  external?: boolean
  conflictEnv?: string[]
  unsetEnvAdd?: string[]
  /** Provider scope for a multi-provider adapter's surface — pi's
   *  `ANTHROPIC_OAUTH_TOKEN` is an anthropic-only door; mastracode/opencode's
   *  file-based ChatGPT login is an openai-only door alongside their
   *  anthropic one. When set, this surface only MATCHES a spawn whose
   *  resolved provider equals this id (see {@link subscriptionSurfaceFor}).
   *  Omitted for a fixed-provider adapter (claude-code, codex) — their
   *  descriptor-level `provider` already pins it. */
  provider?: string
  /** BOX-LOGIN BRIDGE declaration — see `box-login-bridge.ts`. Only valid on
   *  an {@link external} surface (the schema enforces that): how the host
   *  re-creates a REDACTED copy of this file-based login inside a sandbox
   *  box, which boots with neither the host's login file nor its keychain.
   *  `keep` is the allowlist; refresh-like keys are dropped unconditionally
   *  even when keep-listed. */
  boxLogin?: BoxLoginDecl
}

/**
 * The adapter's billing-auth capability, projected from its AIP-45 manifest
 * (`provider` / `authEnforce` / `authSubscription`) by the host resolver. The
 * runtime reads THIS, never the manifest directly — keeping the LLM-catalog
 * coupling in the runtime and the driver mechanical.
 */
export interface AdapterAuthDescriptor {
  /** FIXED provider for a single-provider adapter; omitted for by-model
   *  routers (provider then derives from the requested model). */
  provider?: CatalogProvider
  /** Enforcement policy — `"always"` engages every spawn (claude-code's
   *  #312 fail-fast); `"when-configured"` (default) only when `explicit`. */
  authEnforce?: "always" | "when-configured"
  /** Subscription (OAuth/bearer) support. Presence ⇒ the adapter supports
   *  `"subscription"` mode. A SINGLE surface for a fixed/single-provider
   *  subscription, or an ARRAY of surfaces for an adapter with more than one
   *  native OAuth login (mastracode/opencode: both an anthropic- and an
   *  openai-scoped file-based login) — see {@link subscriptionSurfaceFor},
   *  which resolves the matching surface for a spawn's resolved provider. */
  authSubscription?: AuthSubscriptionSurface | AuthSubscriptionSurface[]
  /** True when the adapter's api-key auth is derived from the requested
   *  model rather than a fixed provider (e.g. `pi`, `opencode`). When set,
   *  the adapter supports `"api-key"` on the model-derived direct endpoint,
   *  and `spawnEligibilityManifest` includes it for direct routes. */
  modelDerivedApiKey?: boolean
  /** How THIS adapter receives a GATEWAY-routed bearer credential — see
   *  `AgentCliDefinition.gatewayAuth` (the manifest field this is projected
   *  from). Distinct from a gateway preset's `keyEnv` (the providers-store
   *  lookup key) and from `authSubscription.setEnv` (this adapter's own
   *  native bearer). When a gateway route resolves, `resolveAuthSpec` injects
   *  the credential into `gatewayAuth.setEnv` instead of the preset's
   *  `keyEnv` — e.g. claude-code/claude-sdk read `ANTHROPIC_AUTH_TOKEN`.
   *  Omit when the adapter reads the preset's own `keyEnv` directly (hermes). */
  gatewayAuth?: { setEnv: string }
  /** Model id → the BILLING provider THIS adapter itself declares for it
   *  (`AgentCliModelEntry.provider`, projected from `models.allowed`) —
   *  authoritative for a model-derived-api-key adapter (`pi`, `opencode`),
   *  whose `provider` above is absent so the eligibility projection would
   *  otherwise fall through to the GLOBAL catalog's own (possibly different)
   *  routing for the same model id. Consulted by `spawnEligibilityManifest`
   *  BEFORE the catalog fallback; absent/no-match ⇒ catalog derivation,
   *  unchanged. */
  modelProviders?: Readonly<Record<string, CatalogProvider>>
}

/** The fully-resolved spec the driver applies mechanically. Structurally
 *  matches `@agentproto/driver-agent-cli`'s `ResolvedAuthSpec` (each package
 *  owns its own copy; the object flows across the boundary by shape). */
export interface ResolvedAuthSpec {
  mode: "subscription" | "api-key"
  credential?: string
  setEnv: string
  unsetEnv: string[]
  explicit: boolean
  enforce: "always" | "when-configured"
  /** True when NEITHER subscription nor api-key had any credential
   *  available and `mode` above is therefore an arbitrary fallback pick —
   *  never true when `mode` came from an explicit request or an actually-
   *  available credential. Optional (undefined ⇒ false) so existing
   *  callers/fixtures that predate this field keep working unchanged.
   *  Exists so a fail-fast message can enumerate BOTH auth paths instead of
   *  presenting the fallback mode as though the user configured it — the
   *  root cause of a zero-credential user being told to buy a subscription
   *  they never asked for. */
  neitherConfigured?: boolean
  /** File-based subscription (see `AdapterAuthDescriptor.authSubscription.
   *  external`): the CLI reads its OWN local-login file, so the driver injects
   *  NO credential — it only applies {@link unsetEnv} and does NOT fail-fast on
   *  a missing `credential`. Money-safe: no bearer ever reaches an env var. */
  externalCredential?: boolean
  /** Non-authenticating hint: true when `providers.json` HAS a key for the
   *  resolved provider that is currently being ignored because auth isn't
   *  explicitly configured (no `defaults.adapters.<slug>.auth` block — the
   *  `explicit` gate above, PR #321). NEVER used to authenticate — set by
   *  the caller (session-spawn.ts) as a read-only peek, purely so the
   *  fail-fast message can say "you already have a key, it's just not
   *  wired in" instead of staying silent about it. `resolveAuthSpec` itself
   *  never sets this (it does no I/O). */
  ignoredApiKeyInStore?: boolean
  /** When a gateway preset or custom route was matched, the `base_url` to
   *  inject into adapter options so the client hits the gateway endpoint. */
  baseUrl?: string
  /** Extra env the driver sets when it injects the credential (a pinned
   *  sub-account: the provider's scoping config next to its token). */
  extraEnv?: Record<string, string>
  /** `false` opts out of the adapter's isolated, login-less credential data
   *  home for this spawn (a sub-account provider that needs the adapter's own
   *  login). Omitted ⇒ the adapter's declaration applies. */
  isolateDataHome?: boolean
  /** Login home of an {@link externalCredential} subscription whose profile
   *  carries its own (a Codex home): the driver points the adapter's
   *  `stateHome` env var at it. A path, never a secret; set by the caller from
   *  the profile, never forwarded to a box. */
  loginHome?: string
  /** BOX-LOGIN BRIDGE marker forwarded from the box's `agent_start.auth`:
   *  the host uploaded the login file this external subscription reads, so
   *  the driver's missing-credential fail-fast is satisfied by that FILE
   *  rather than by an injected bearer (which an external surface never has).
   *  Carries no token — the file already sits on the box's filesystem. */
  loginFile?: boolean
}

/** Where the resolved credential came from — the observable billing axis
 *  (DECISION 10②), never inferred. `"claude-code-oauth"` is the Mode-3
 *  self-refreshing source: the subscription bearer was read fresh from the
 *  local Claude Code login via the `claude-code-oauth` provision recipe.
 *  `"cli-local-login"` is the file-based (external) subscription: the CLI
 *  (codex) reads its OWN local-login file — the runtime injected no
 *  bearer, it only verified the login is present and scrubbed api-key vars. */
export type CredentialSource =
  | "explicit-config"
  | "providers-store"
  | "claude-code-oauth"
  | "subaccount"
  | "cli-local-login"
  | "none"

/**
 * The OBSERVABLE echo (DECISION 9③ / 10②) — recorded on the session
 * descriptor so a verifier checks the RESOLUTION, never the model's
 * self-report. Never carries the raw credential (only its fingerprint).
 */
export interface AuthEcho {
  /** Billing endpoint / provider recorded for observability. Kept as `string`
   *  (not the catalog enum) so gateway preset ids (e.g. "moonshot",
   *  "openai-direct") that are not `CatalogProvider` values can still be
   *  echoed on the session descriptor. */
  provider: string
  authMode: "subscription" | "api-key"
  credentialSource: CredentialSource
  setEnv: string
  fingerprint?: string
}

/**
 * Thrown when the operator requested a billing mode the adapter can't serve —
 * today only `"subscription"` on an adapter with no `authSubscription`. A
 * LOUD, distinct failure (DECISION 4②), never a silent downgrade to api-key.
 */
export class AuthResolutionError extends Error {
  readonly code = "unsupported_auth_mode"
  constructor(message: string) {
    super(message)
    this.name = "AuthResolutionError"
  }
}

export interface ResolveAuthSpecInput {
  descriptor: AdapterAuthDescriptor
  /** `input.model ?? adapter default model` — for model-derived provider. */
  model?: string
  /** Per-spawn provider pin (`input.auth.provider`). */
  requestedProvider?: CatalogProvider
  /** Operator-requested mode; undefined ⇒ ordered preference. */
  requestedMode?: "subscription" | "api-key"
  /** Operator explicitly configured `auth` (DECISION 5). */
  explicit: boolean
  /** Subscription bearer credential, if configured (or resolved fresh by the
   *  caller from a self-refreshing source). */
  subscriptionCredential?: string
  /** Observable ORIGIN label for `subscriptionCredential`, when it did not come
   *  from a plain static config token — today only `"claude-code-oauth"` (the
   *  caller resolved it fresh from the local Claude Code login). Purely a label
   *  for the echo; NEVER affects mode/credential selection. Omitted ⇒ the
   *  subscription credential (if any) is treated as `"explicit-config"`. */
  subscriptionCredentialSource?: CredentialSource
  /** File-based subscription only: the caller (impure) verified the CLI's OWN
   *  local-login file is present (e.g. `~/.codex/auth.json` has a subscription
   *  token) and fails LOUD before reaching here if not. Makes an `external`
   *  `authSubscription` count as an available subscription for ordered-mode
   *  selection — the login file IS the credential, even though the runtime
   *  injects no bearer. Ignored for a non-external (bearer) authSubscription. */
  externalSubscriptionVerified?: boolean
  /** Explicit api-key credential from config, if configured. */
  apiKeyConfigCredential?: string
  /** api-key credential from `providers.json` (fetched by the caller). */
  apiKeyStoreCredential?: string
  /** Origin label for `apiKeyConfigCredential` when a source-backed profile
   *  resolved it (a sub-account provider's scoped token); omitted ⇒ `"explicit-config"`. */
  apiKeyCredentialSource?: CredentialSource
  /** Env var the api-key credential is set into INSTEAD of the provider's
   *  conventional key env (the provider's own var is then scrubbed). */
  credentialEnvOverride?: string
  /** Passed through to {@link ResolvedAuthSpec.extraEnv}. */
  extraEnv?: Record<string, string>
  /** Passed through to {@link ResolvedAuthSpec.isolateDataHome}. */
  isolateDataHome?: boolean
  /** Passed through to {@link ResolvedAuthSpec.loginHome} (external
   *  subscriptions only). */
  loginHome?: string
  /** Passed through to {@link ResolvedAuthSpec.loginFile} — the box-login
   *  bridge marker the box's own `agent_start.auth` carried (per-spawn only;
   *  never derived here). */
  loginFile?: boolean
  /** Explicit gateway route from `SessionConfig.route.gateway`. When this
   *  matches a `ProviderPreset` or a registered custom route, the route's
   *  `baseUrl`/`keyEnv`/`scrubEnv` drive resolution instead of the model-
   *  derived or fixed provider. */
  routeGateway?: string
}

/**
 * THE billing-auth resolver (DECISIONS 4, 6, 9, 10). Pure: given the adapter
 * descriptor + raw config material + (caller-fetched) store key, it decides
 * the provider, the mode (ordered — subscription over api-key when a
 * subscription credential is present; a requested-but-unsupported mode throws
 * `unsupported_auth_mode`), the env var to SET, the derived SCRUB set, and the
 * credential + its source. Returns the driver `spec` + the observable `echo`,
 * or `undefined` when no provider resolves (⇒ ambient, no injection — never
 * guess). NEVER falls back to a default provider/model. Fail-loud on a
 * configured-but-missing credential is deferred to the driver's mechanical
 * apply (it engages then throws `missing_auth_credential`), so the `explicit`
 * / `enforce` signals are carried through on the spec.
 */
export function modelIdPrefixProvider(modelId: string): string | undefined {
  const slash = modelId.indexOf("/")
  return slash > 0 ? modelId.slice(0, slash) : undefined
}

/**
 * Infer an Anthropic-compatible gateway id (preset) for a fixed-provider
 * Anthropic adapter when the model bills through a gateway provider (e.g.
 * kimi-k2.7-code -> moonshot). Shared by resolveAuthSpec and spawn wiring
 * (credential lookup, guards, descriptor.route) with the same precedence as
 * auth resolution: requestedProvider > modelProviders[model] >
 * modelDerivedApiKey prefix > catalog. Only `provider === "anthropic"`
 * adapters are eligible; router adapters keep their own routing. A requested
 * SUBSCRIPTION mode never infers a gateway: its bearer only works on the
 * adapter's own provider, and the wallet guard reports the mismatch. */
export function inferAnthropicCompatibleGatewayProvider(input: {
  routeGateway?: string
  model?: string
  descriptor: Pick<AdapterAuthDescriptor, "provider" | "modelProviders" | "modelDerivedApiKey">
  requestedProvider?: string
  requestedMode?: "subscription" | "api-key"
}): string | undefined {
  if (input.routeGateway) return input.routeGateway
  if (input.requestedMode === "subscription") return undefined
  if (!input.model || input.descriptor.provider !== "anthropic") return undefined
  const inferred =
    input.requestedProvider ??
    input.descriptor.modelProviders?.[input.model] ??
    (input.descriptor.modelDerivedApiKey ? modelIdPrefixProvider(input.model) : undefined) ??
    getModelProvider(input.model)
  const preset = inferred ? findAnthropicGatewayPreset(inferred) : undefined
  if (!preset || !inferred || inferred === input.descriptor.provider) return undefined
  return preset.id // the preset table's own lookup key (findAnthropicGatewayPreset round-trips)
}

/**
 * Resolve WHICH of an adapter's declared subscription surface(s) applies on
 * `endpoint` — THE one lookup every subscription-eligibility site shares
 * (`resolveAuthSpec` below, plus the three mirrored direct-methods
 * projections in `session-spawn.ts` / `session-restart-core.ts` /
 * `catalog-models.ts`), so they can never drift. Returns the matching
 * surface, or `undefined` when none applies — callers that only need the
 * old boolean predicate check `!== undefined`.
 *
 * `authSubscription` is a single surface OR an array of surfaces (one
 * per provider, for an adapter with more than one native OAuth login —
 * mastracode/opencode: anthropic AND openai). For a SINGLE surface, this
 * preserves the original predicate exactly: a provider-scoped surface (pi's
 * `ANTHROPIC_OAUTH_TOKEN`) applies only on its own provider; an unscoped one
 * (fixed-provider adapters — claude-code, codex) applies wherever the
 * adapter itself does; an unknown endpoint is treated as applying — the
 * fixed-provider case, where the caller had no per-model derivation to
 * offer. For an ARRAY of surfaces, an explicit provider match wins;
 * otherwise the one unscoped surface (if any) applies. An unknown endpoint
 * against MULTIPLE provider-scoped surfaces cannot be disambiguated — unlike
 * the single-surface case, guessing here would pick a specific but WRONG
 * provider's bearer door, not just skip a scrub — so nothing matches.
 *
 * This lookup REPLACED the old `modelDerivedApiKey ⇒ subscription works`
 * assumption ("Anthropic OATs work as API keys"): an OAT presented on the
 * x-api-key header is rejected by Anthropic's edge regardless of account
 * validity — observed live as opencode's opaque "Internal error: API key is
 * invalid" when the runtime injected a subscription token into
 * `ANTHROPIC_API_KEY`. Subscription support now requires an EXPLICIT
 * `authSubscription` declaration naming the env var the CLI actually reads
 * a bearer from.
 */
export function subscriptionSurfaceFor(
  sub: AdapterAuthDescriptor["authSubscription"],
  endpoint: string | undefined,
): AuthSubscriptionSurface | undefined {
  if (sub === undefined) return undefined
  if (!Array.isArray(sub)) {
    return sub.provider === undefined || endpoint === undefined || sub.provider === endpoint
      ? sub
      : undefined
  }
  return (
    sub.find(s => s.provider !== undefined && s.provider === endpoint) ??
    sub.find(s => s.provider === undefined)
  )
}

/**
 * The box-login bridge declaration for THIS spawn — the matching
 * `authSubscription` surface's `boxLogin`, consulted only when the resolved
 * auth is a FILE-BASED (external) subscription (the one shape a box cannot
 * satisfy on its own: it boots with neither the host's login file nor its
 * keychain). Returns undefined for every bearer/api-key spawn, for an adapter
 * that declares no `boxLogin`, and for a provider whose surface can't be
 * matched — each of which leaves the spawn exactly as it is today. Shared by
 * `session-spawn.ts` (fresh boot) and `session-restart-core.ts` (box
 * re-attach) so both sides of a restart bridge the SAME declaration.
 */
export function boxLoginDeclFor(
  descriptor: AdapterAuthDescriptor | undefined,
  authSpec: ResolvedAuthSpec | undefined,
  provider: string | undefined,
): BoxLoginDecl | undefined {
  if (!descriptor || authSpec?.externalCredential !== true || !provider) return undefined
  return subscriptionSurfaceFor(descriptor.authSubscription, provider)?.boxLogin
}

export function resolveAuthSpec(
  input: ResolveAuthSpecInput,
): { spec: ResolvedAuthSpec; echo: AuthEcho } | undefined {
  // 0. Gateway route: a preset or custom route wins over model-derived/fixed
  //    provider because the operator explicitly chose a billing rail. It drives
  //    base_url, the API-key env var, and the scrub set.
  const gatewayPreset = input.routeGateway
    ? findAnthropicGatewayPreset(input.routeGateway)
    : undefined
  const customRoute =
    input.routeGateway && !gatewayPreset
      ? resolveCustomRoute(input.routeGateway)
      : undefined
  let gatewayRoute = gatewayPreset ?? customRoute
  // Issue #326: a model-derived provider (e.g. moonshot for kimi-k2.7-code)
  // can name an Anthropic-compatible gateway preset even when the caller did
  // not pass route.gateway explicitly. Resolve that preset durably from config
  // (providers-store / explicit auth config) so a fresh daemon process does not
  // depend on inherited ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN env.
  let inferredGatewayPreset: typeof gatewayPreset
  if (!gatewayRoute && !input.routeGateway) {
    const inferredProvider = inferAnthropicCompatibleGatewayProvider({
      model: input.model,
      descriptor: input.descriptor,
      ...(input.requestedProvider ? { requestedProvider: input.requestedProvider } : {}),
      ...(input.requestedMode ? { requestedMode: input.requestedMode } : {}),
    })
    const candidate = inferredProvider ? findAnthropicGatewayPreset(inferredProvider) : undefined
    if (candidate) {
      inferredGatewayPreset = candidate
      gatewayRoute = candidate
    }
  }

  // A gateway preset whose id is the adapter's own fixed native provider is a
  // native match (e.g. codex with `provider: "openai"` and `route.gateway:
  // "openai"`). The route still selects the auth profile / API-key env var, but
  // the resolved base_url would point at a proxy/alternate endpoint the adapter
  // never asked for — codex has no `base_url` option and already talks to the
  // OpenAI endpoint natively. Skip the preset base_url so session-spawn routing
  // does not try to inject it (and so restart/resume paths don't re-inject it),
  // and keep subscription mode eligible because the route is direct, not a
  // third-party gateway.
  const isNativeGatewayPreset =
    gatewayPreset !== undefined && input.routeGateway === input.descriptor.provider

  // 1. Provider: per-spawn pin → adapter-fixed → model-derived. None ⇒
  //    ambient (no injection); an unknown/free-form model id lands here too.
  //    A matched gateway route overrides all three — the route IS the provider.
  //    The only exception is a native-provider gateway preset, which is treated
  //    as a direct route (same provider the adapter already bills through).
  let provider: string | undefined
  let baseUrl: string | undefined
  let apiKeyEnv: string
  let gatewayScrub: string[] = []
  if (gatewayRoute) {
    const preset = gatewayPreset ?? inferredGatewayPreset
    provider = input.routeGateway ?? (preset ? preset.id : undefined)
    baseUrl = isNativeGatewayPreset
      ? undefined
      : preset?.baseUrl ?? customRoute?.baseUrl
    apiKeyEnv =
      preset?.keyEnv ??
      customRoute?.authEnv ??
      (provider ? providerEnvVar(provider) : "")
    gatewayScrub = preset ? [...preset.scrubEnv] : []
  } else {
    // Same precedence as `spawnEligibilityManifest` (session-spawn.ts) —
    // deliberately kept in lockstep. A model-derived-api-key adapter has no
    // fixed `provider`, so without the `modelProviders` tier the catalog
    // fallback is the only signal here, and the catalog's route for an id can
    // legitimately differ from what THIS adapter bills it through (D3: pi
    // bills `moonshotai/kimi-k2.7-code` via `moonshot`; the catalog routes
    // that same id to `openrouter`). Consulting it in the eligibility
    // projection but NOT here would let the two disagree: the access-profile
    // check would clear a moonshot wallet while this resolver injected an
    // OPENROUTER_API_KEY — billing the wrong wallet on a spawn that passed
    // its own gate.
    provider =
      input.requestedProvider ??
      input.descriptor.provider ??
      (input.model ? input.descriptor.modelProviders?.[input.model] : undefined) ??
      (input.model && input.descriptor.modelDerivedApiKey
        ? modelIdPrefixProvider(input.model)
        : undefined) ??
      (input.model ? getModelProvider(input.model) : undefined)
    if (!provider) return undefined
    apiKeyEnv = providerEnvVar(provider)
  }
  if (!provider) return undefined

  // Subscription support requires an EXPLICIT, provider-matching
  // authSubscription declaration ({@link subscriptionSurfaceFor}) — the old
  // `|| modelDerivedApiKey` clause assumed "Anthropic OATs work as API
  // keys", which is false on the x-api-key header: it silently injected the
  // subscription token into ANTHROPIC_API_KEY for opencode/mastracode/jcode
  // and the upstream rejected it as an invalid key. A multi-provider
  // adapter that DOES have a bearer door declares it (pi:
  // `authSubscription: {setEnv: "ANTHROPIC_OAUTH_TOKEN", provider:
  // "anthropic"}`); a multi-SURFACE adapter declares one entry per provider
  // (mastracode/opencode: an anthropic AND an openai external surface) and
  // this resolves the one matching the spawn's resolved provider; the rest
  // fail fast below instead of failing upstream. Gateway routes stay
  // API-key only; a native fixed-provider gateway preset (e.g. codex +
  // route.gateway "openai") is a direct route, so subscription stays
  // eligible there.
  const sub = subscriptionSurfaceFor(input.descriptor.authSubscription, provider)
  const supportsSub =
    sub !== undefined && (gatewayRoute === undefined || isNativeGatewayPreset)
  const enforce = input.descriptor.authEnforce ?? "when-configured"

  // File-based (external) subscription (codex): the CLI reads its OWN
  // local-login file, so there is no bearer to inject. The login file IS the
  // credential — availability comes from the caller's fail-loud presence check
  // (`externalSubscriptionVerified`), NOT from an injected token.
  const external = supportsSub && sub?.external === true
  const subCredAvailable =
    input.subscriptionCredential !== undefined ||
    (external && input.externalSubscriptionVerified === true)
  const apiCredAvailable =
    input.apiKeyConfigCredential !== undefined || input.apiKeyStoreCredential !== undefined

  // 2/3. Mode: explicit request (validated) OR ordered preference (DECISION
  //      10 — subscription first when supported; never silently pick api-key
  //      while a subscription credential is present and preferred). When
  //      NEITHER credential is available, `mode` still needs a value (it
  //      drives `setEnv`/scrub below) but is an ARBITRARY pick, not a real
  //      signal — this used to silently fall back to `preference[0]`
  //      ("subscription" for any adapter that supports it), which is exactly
  //      how a zero-credential, api-key-only user got told to buy a
  //      subscription. `neitherConfigured` flags that case so callers never
  //      present the fallback mode as though it meant something.
  let mode: "subscription" | "api-key"
  let neitherConfigured = false
  if (input.requestedMode) {
    if (input.requestedMode === "subscription" && !supportsSub) {
      throw new AuthResolutionError(
        `auth mode "subscription" is not supported for provider "${provider}" on this ` +
          `adapter (no matching authSubscription surface): it presents credentials on ` +
          `the api-key header, where a subscription OAuth token is rejected upstream as ` +
          `an invalid key. Use an api-key profile (a console key) or route the model ` +
          `via a gateway profile (e.g. openrouter) instead.`,
      )
    }
    mode = input.requestedMode
  } else {
    const preference: Array<"subscription" | "api-key"> = supportsSub
      ? ["subscription", "api-key"]
      : ["api-key"]
    const available = preference.find(m =>
      m === "subscription" ? subCredAvailable : apiCredAvailable,
    )
    mode = available ?? preference[0]!
    neitherConfigured = available === undefined
  }

  // 4/5. setEnv + credential + source for the resolved mode.
  let setEnv: string
  let credential: string | undefined
  let credentialSource: CredentialSource
  let externalCredential = false
  if (mode === "subscription" && external) {
    // File-based: inject NOTHING (setEnv empty). The credential lives in the
    // CLI's own login file; the source label records that for the echo. The
    // scrub below still removes the api-key vars so a leftover key can't flip
    // billing. Money-safe by construction — no bearer is ever set. When the
    // login was NOT verified (the unconfigured ordered-preference fallback,
    // which the driver never engages because it isn't explicit), the echo
    // stays honest as "none" rather than claiming a local login was used.
    setEnv = ""
    credential = undefined
    credentialSource = subCredAvailable ? "cli-local-login" : "none"
    externalCredential = true
  } else if (mode === "subscription") {
    // Bearer authSubscription declares setEnv (schema-enforced) — for pi
    // that's ANTHROPIC_OAUTH_TOKEN, its documented bearer door. The
    // `?? apiKeyEnv` fallback is defensive only: subscription mode can no
    // longer resolve without a matching authSubscription (see supportsSub).
    setEnv = sub?.setEnv ?? apiKeyEnv
    credential = input.subscriptionCredential
    credentialSource =
      credential !== undefined
        ? (input.subscriptionCredentialSource ?? "explicit-config")
        : "none"
  } else {
    // `apiKeyEnv` is the preset's/provider's conventional key-env — the
    // OPERATOR's providers-store lookup key (unaffected below; the store
    // read is keyed by PROVIDER id, never by this env name). The var
    // actually INJECTED into the child is a separate fact: for a gateway
    // route, an adapter that declares `gatewayAuth` (claude-code/claude-sdk
    // → ANTHROPIC_AUTH_TOKEN) receives the credential there instead, because
    // that's the var its OWN wire protocol reads a bearer from — injecting
    // the preset's `keyEnv` would land the credential in a var nothing reads
    // (the D4 bug: OPENROUTER_API_KEY set, but the Anthropic SDK only ever
    // looks at ANTHROPIC_AUTH_TOKEN). An adapter with no `gatewayAuth`
    // (hermes) keeps `apiKeyEnv` verbatim — it genuinely reads that var.
    setEnv =
      gatewayRoute && input.descriptor.gatewayAuth?.setEnv
        ? input.descriptor.gatewayAuth.setEnv
        : apiKeyEnv
    if (input.credentialEnvOverride) setEnv = input.credentialEnvOverride
    if (input.apiKeyConfigCredential !== undefined) {
      credential = input.apiKeyConfigCredential
      credentialSource = input.apiKeyCredentialSource ?? "explicit-config"
    } else if (input.apiKeyStoreCredential !== undefined) {
      credential = input.apiKeyStoreCredential
      credentialSource = "providers-store"
    } else {
      credential = undefined
      credentialSource = "none"
    }
  }

  // 4. Derived scrub: every conflicting billing-credential var EXCEPT the one
  //    being set, plus (native/subscription mode only) the adapter's gateway
  //    hygiene. Single-credential provider (no authSubscription) → empty scrub
  //    (the setEnv overwrite already prevents a leak). Gateway routes also
  //    apply the preset's scrubEnv (e.g. ANTHROPIC_API_KEY when fronting
  //    Moonshot) so native credentials don't leak to third-party hosts.
  const unsetEnvSet = new Set<string>()
  if (mode === "subscription" && sub?.unsetEnvAdd) {
    for (const e of sub.unsetEnvAdd) unsetEnvSet.add(e)
  }
  for (const e of gatewayScrub) unsetEnvSet.add(e)

  const credVars = new Set<string>([apiKeyEnv])
  if (sub) {
    if (sub.setEnv) credVars.add(sub.setEnv)
    for (const c of sub.conflictEnv ?? []) credVars.add(c)
  }
  credVars.delete(setEnv)
  for (const c of credVars) unsetEnvSet.add(c)
  const unsetEnv = [...unsetEnvSet]

  const spec: ResolvedAuthSpec = {
    mode,
    ...(credential !== undefined ? { credential } : {}),
    setEnv,
    unsetEnv,
    explicit: input.explicit,
    enforce,
    ...(externalCredential ? { externalCredential: true } : {}),
    // The bridge marker rides ONLY with a credential-less external login —
    // an injected bearer (or an api-key) needs no file to point at.
    ...(input.loginFile === true && externalCredential ? { loginFile: true } : {}),
    ...(input.loginHome !== undefined && externalCredential ? { loginHome: input.loginHome } : {}),
    ...(neitherConfigured ? { neitherConfigured } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(input.extraEnv && credential !== undefined ? { extraEnv: input.extraEnv } : {}),
    ...(input.isolateDataHome === false ? { isolateDataHome: false } : {}),
  }
  const echo: AuthEcho = {
    provider,
    authMode: mode,
    credentialSource,
    setEnv,
    // A verified file-based login has no injected credential to fingerprint, so
    // carry a NON-SECRET marker (`subscription · local-login`) instead — it lets
    // the descriptor echo record the spawn for verifiability (same guard as a
    // real fingerprint) without inventing a fake secret shape.
    ...(credential !== undefined
      ? { fingerprint: credentialFingerprint(mode, credential) }
      : credentialSource === "cli-local-login"
        ? { fingerprint: `${mode} · local-login` }
        : {}),
  }
  return { spec, echo }
}

/** The only `auth.source` value understood today (Mode 3): read the
 *  subscription bearer fresh from the local Claude Code login via the
 *  `claude-code-oauth` provision recipe. */
export const CLAUDE_CODE_OAUTH_SOURCE = "claude-code-oauth"

/**
 * `auth.source`/profile-`source` values that are RECOGNIZED elsewhere in the
 * system (the codex adapter's own `authSubscription: { external: true
 * }` file-based login, and the "Use my existing Codex/Gemini login" profile
 * flow — see `verifyLocalLoginPresent`) but can never be satisfied by {@link
 * resolveSubscriptionCredential}: they name a FILE the target CLI reads
 * itself, not an extractable bearer, so there is nothing this Mode-3 resolver
 * could ever fetch for them. Used only to sharpen the `unsupported_auth_source`
 * error for THESE specific values (e.g. spawning `pi` — which has no
 * `authSubscription.external` — with `auth.source: "codex"`, likely inherited
 * from a codex-flavored parent session or auth profile) instead of the
 * generic "only claude-code-oauth is supported" message, which doesn't
 * explain why a seemingly-valid value (codex IS a real source elsewhere)
 * failed here. Does NOT change behavior — still fails loud either way. */
export const FILE_BASED_AUTH_SOURCES: ReadonlySet<string> = new Set(["codex", "gemini"]) // gemini: harness removed, stored profiles may still name it

/**
 * Raised when `auth.source` is configured but cannot yield a credential — an
 * unknown source value (`unsupported_auth_source`) or the recipe resolving to
 * nothing / not-logged-in (`auth_source_unresolved`). A LOUD, actionable
 * failure surfaced as a spawn error, NEVER a silent fallthrough to a static or
 * ambient credential (mirrors {@link AuthResolutionError}'s discipline).
 */
export class SubscriptionSourceError extends Error {
  readonly code: "unsupported_auth_source" | "auth_source_unresolved"
  /** Set when logging in again fixes it: the exact `agentproto auth reauth ...`
   *  command, mirrored in the message and surfaced as `details.reauth`. */
  readonly reauth?: ReauthHint
  constructor(
    code: "unsupported_auth_source" | "auth_source_unresolved",
    message: string,
    reauth?: ReauthHint,
  ) {
    super(message)
    this.name = "SubscriptionSourceError"
    this.code = code
    if (reauth !== undefined) this.reauth = reauth
  }
}

export interface ResolveSubscriptionCredentialInput {
  /** Per-spawn explicit static token (`input.auth.token`) — wins over source. */
  explicitToken?: string
  /** Effective opt-in source (`input.auth.source ?? config auth.source`). */
  source?: string
  /** Config static token (`defaults.adapters.<slug>.auth.token`) — the
   *  lowest-precedence fallback, used only when NEITHER an explicit per-spawn
   *  token nor a source applies. */
  fallbackStaticToken?: string
}

export interface SubscriptionCredentialResolution {
  /** Resolved subscription bearer, or undefined ⇒ nothing configured (the
   *  driver's fail-fast `missing_auth_credential` still owns that case). */
  credential?: string
  /** Observable origin of {@link credential} for the echo. */
  source?: CredentialSource
}

/**
 * Resolve the subscription (oauth-bearer) credential + its observable origin,
 * placing the self-refreshing `source` (Mode 3) BETWEEN the two static tokens
 * (SPEC §2):
 *   a. explicit per-spawn `input.auth.token` (static) — wins over everything.
 *   b. else `source: "claude-code-oauth"` → resolve FRESH via the injected
 *      recipe resolver (Keychain / credentials file) ⇒ origin
 *      `"claude-code-oauth"`.
 *   c. else config.json static `auth.token` ⇒ origin `"explicit-config"`.
 *   d. else nothing (⇒ driver fail-fast `missing_auth_credential`, unchanged).
 *
 * The recipe I/O is INJECTED (`resolveSourceToken`) so this stays pure and
 * unit-testable without touching the real Keychain — the impure resolver lives
 * in `claude-code-oauth-source.ts`. Fails LOUD ({@link SubscriptionSourceError})
 * on an unknown source or an empty recipe; never a silent fallthrough. Only
 * touches the subscription path — api-key mode never reaches here.
 */
export async function resolveSubscriptionCredential(
  input: ResolveSubscriptionCredentialInput,
  resolveSourceToken: (source: string) => Promise<string>,
): Promise<SubscriptionCredentialResolution> {
  // (a) An explicit per-spawn token is a deliberate one-off override — it wins
  //     even over a persisted `source`.
  if (input.explicitToken !== undefined) {
    return { credential: input.explicitToken, source: "explicit-config" }
  }
  // (b) Opt-in self-refreshing source.
  if (input.source !== undefined) {
    if (input.source !== CLAUDE_CODE_OAUTH_SOURCE) {
      // A file-based source (codex) is a real value elsewhere in the
      // system — just not one this bearer-fetch resolver can ever satisfy.
      // Name that explicitly so the caller understands WHY a seemingly-valid
      // source failed here, instead of implying "claude-code-oauth" is the
      // only auth concept that exists.
      const message = FILE_BASED_AUTH_SOURCES.has(input.source)
        ? `auth.source: "${input.source}" is a file-based (external) login — only ` +
          `adapters that declare "authSubscription.external" (e.g. codex ` +
          `itself) can use it, and this adapter isn't one of them, so there is ` +
          `no bearer to inject. Use auth.source: "${CLAUDE_CODE_OAUTH_SOURCE}" for ` +
          `a Claude subscription, or configure a real API key for this adapter's ` +
          `target provider instead.`
        : `auth.source: "${input.source}" is not supported — the only supported ` +
          `value is "${CLAUDE_CODE_OAUTH_SOURCE}".`
      throw new SubscriptionSourceError("unsupported_auth_source", message)
    }
    const claudeReauth: ReauthHint = {
      command: reauthCommand(CLAUDE_CODE_OAUTH_SOURCE),
      source: CLAUDE_CODE_OAUTH_SOURCE,
      reason: "missing",
    }
    let token: string
    try {
      token = await resolveSourceToken(input.source)
    } catch (err) {
      throw new SubscriptionSourceError(
        "auth_source_unresolved",
        `auth.source: "${CLAUDE_CODE_OAUTH_SOURCE}" but no Claude Code login ` +
          `found — run \`${claudeReauth.command}\` (or \`claude\` and /login, or \`claude setup-token\`) ` +
          `to log in again (${err instanceof Error ? err.message : String(err)}).`,
        claudeReauth,
      )
    }
    if (!token) {
      throw new SubscriptionSourceError(
        "auth_source_unresolved",
        `auth.source: "${CLAUDE_CODE_OAUTH_SOURCE}" but no Claude Code login ` +
          `found — run \`${claudeReauth.command}\` (or \`claude\` and /login, or \`claude setup-token\`) ` +
          `to log in again.`,
        claudeReauth,
      )
    }
    return { credential: token, source: CLAUDE_CODE_OAUTH_SOURCE }
  }
  // (c) Config-level static token.
  if (input.fallbackStaticToken !== undefined) {
    return { credential: input.fallbackStaticToken, source: "explicit-config" }
  }
  // (d) Nothing configured.
  return {}
}

/** Manifest-declared AIP-45 option id + type, the minimum an adapter
 *  resolver needs to expose for `normalizeSkillsOption` below. Mirrors
 *  `AgentCliOption`'s `id`/`type` fields without importing
 *  `@agentproto/driver-agent-cli` into the runtime package. */
export interface DeclaredAdapterOption {
  id: string
  type: "boolean" | "integer" | "string" | "enum"
}

/**
 * Fold the resolved `skills` list into `options.skills` using whatever
 * shape the adapter's manifest declares for that option id (today, only
 * `type: "string"` exists for a skills-shaped option — e.g. hermes'
 * comma-joined `--skills a,b`). Adapters with no declared `skills` option
 * (e.g. claude-code, which auto-discovers from `~/.claude/skills`) are a
 * documented no-op — the effective skills list has nowhere to go, so it's
 * dropped rather than guessing a flag the manifest didn't declare.
 *
 * An `options.skills` already present (from config defaults or the
 * explicit call) is respected as-is and never overwritten here.
 */
export function normalizeSkillsOption(
  skills: string[],
  options: Record<string, boolean | number | string>,
  declaredOptions: readonly DeclaredAdapterOption[] | undefined,
): Record<string, boolean | number | string> {
  if (skills.length === 0 || "skills" in options) return options
  const skillsOption = declaredOptions?.find(o => o.id === "skills")
  if (!skillsOption || skillsOption.type !== "string") return options
  return { ...options, skills: skills.join(",") }
}
