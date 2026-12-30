/**
 * Pluggable adapter contracts of the HTTP server: the adapter resolver,
 * lister, capabilities lister, installer and catalog lister types the host
 * hands to `startHttpServer`.
 * Moved verbatim out of `http-server.ts`, which re-exports them.
 */
import type { AcpMcpServer } from "@agentproto/acp"
import type { SandboxMode, SandboxWriteScope } from "@agentproto/command-sandbox"
import type { AgentCliHandle } from "@agentproto/harness"
import type { HarnessCapabilities, HookCapabilityView } from "@agentproto/provider-kit"
import type { CatalogModelsQuery, CatalogModelsResponse } from "../catalog-models.js"
import type { ContextProfile, Posture } from "../config/session-config.js"
import type { AgentSessionLike } from "../sessions/types.js"
import type { ResolvedSessionSkill } from "../skill-imports.js"
import type { AdapterAuthDescriptor, DeclaredAdapterOption, ResolvedAuthSpec } from "../config/spawn-defaults.js"

/**
 * Pluggable adapter resolver — keeps the runtime package free of any
 * @agentproto/cli dep. The host (cli `serve`, playground, embedding
 * apps) builds the resolver and hands it in. Returning null means
 * "adapter not found" → 404.
 */
export type AgentAdapterResolver = (slug: string) => Promise<{
  /** Build a fresh AgentSessionLike for the given cwd. The driver
   *  spawns the adapter binary, opens the protocol, and the
   *  registry holds the result.
   *
   *  When `resumeSessionId` is set, the driver reattaches to that
   *  pre-existing adapter session (claude-code's conversation id,
   *  hermes' chat handle, …) rather than starting blank. Same
   *  mechanism as `agentproto run --resume <id>` — exposed over
   *  HTTP so `agentproto sessions restart` works on agent-cli
   *  sessions, not just PTY ones. */
  startSession(opts: {
    cwd: string
    resumeSessionId?: string
    /** Persistent isolated-config location for the adapter (claude-code's
     *  `CLAUDE_CONFIG_DIR`) — forwarded to the driver's
     *  `start({ configDir })`. The daemon keys it per session lineage
     *  (`SessionDescriptor.adapterConfigDir`) so the provider's own
     *  conversation store survives adapter respawns and `resumeSessionId`
     *  can restore full context instead of falling back to a digest.
     *  Adapters that don't isolate a config dir ignore it. */
    configDir?: string
    /**
     * Manifest-declared mode id forwarded from `agent_start` (AIP-45
     * `AgentCliHandle.modes` — e.g. claude-code's `plan` /
     * `accept-edits` / `bypass-permissions`, codex's `read-only`,
     * mastracode/opencode's `plan`). Applied at spawn time via
     * `composeSpawn`'s mode patch (`bin_args_append` / `env`) — BEFORE
     * the child process is exec'd, unlike `model`/`effort` below.
     * Adapters with no declared `modes` (e.g. hermes) ignore it; an
     * unknown id for an adapter that DOES declare modes throws
     * `RuntimeConfigError` (composeSpawn validates against the
     * manifest, so a typo fails the spawn rather than silently no-op).
     */
    mode?: string
    /**
     * Manifest-declared option id → value map forwarded from
     * `agent_start` (AIP-45 `AgentCliHandle.options` — e.g. hermes'
     * `skills`). Applied at spawn time via `composeSpawn`'s option
     * patches (`bin_args_prepend` / `bin_args_template` /
     * `bin_args_append_when_true` / `env`), validated against each
     * option's declared `type`/`enum`/`min`/`max`. An id the adapter
     * doesn't declare throws `RuntimeConfigError` (composeSpawn
     * validates against the manifest, same as an unknown `mode`).
     */
    options?: Record<string, boolean | number | string>
    /** Model identifier forwarded from `agent_start`. For ACP
     *  adapters this is applied via session/set_config_option after
     *  newSession (the ACP wrapper does not forward CLI args to claude).
     *  Adapters that don't support model selection ignore it. */
    model?: string
    /** `model` is the manifest's default, not a request: the driver may keep
     *  the CLI's own default when the id is not served on this machine. */
    modelIsDefault?: boolean
    /** Effort level forwarded from `agent_start`. Effort is
     *  model-dependent — same label ≠ same budget across models; defaults
     *  differ by model. Omit to keep the model's own default. Applied
     *  via session/set_config_option on ACP adapters; others ignore it. */
    effort?: string
    /** Decomposed permission posture. The host maps canonical string values
     * to the adapter's native spawn mechanism; raw harness ids may instead be
     * applied through the live ACP mode surface after connect. */
    posture?: Posture
    /** Decomposed context profile. A matching manifest `kind:"context"` mode
     * is projected independently of the legacy `mode` field. */
    contextProfile?: ContextProfile
    /** MCP servers to mount into the spawned agent's session at spawn
     *  time. Forwarded verbatim to the driver's `start({ mcpServers })`
     *  → the ACP arm's `session/new.mcpServers`, giving the child agent
     *  a host-chosen scoped toolset (e.g. the daemon's own orchestration
     *  gateway). Adapters that don't model MCP mounting ignore it. */
    mcpServers?: AcpMcpServer[]
    /** Called on any adapter-process activity (ACP JSON-RPC traffic in
     *  either direction) — forwarded to the driver's
     *  `runtime.start({ onActivity })`. The caller (agent_start's MCP
     *  handler, POST /sessions/agent) wires this to pulse
     *  `SessionDescriptor.lastActivityAt` via `registry.pulseActivity(id)`. */
    onActivity?: () => void
    /** Start the session in permission-hold mode — forwarded to the driver's
     *  `runtime.start({ permissionHold })` so each ACP permission request is
     *  surfaced + parked in the daemon's inbox instead of auto-answered.
     *  Adapters/arms with no permission surface ignore it. Default false. */
    permissionHold?: boolean
    /** Who the session is for the rules, when its descriptor does not exist yet (a launch, a restart): read by the wrapper that computes the native lines and never passed on to an adapter. */
    launchIdentity?: import("../approvals/native-lines/launch-identity.js").LaunchIdentity
    /** `"none"`: the harness runs without any of its built-in tools, only `mcpServers`; `"web-search"`: with only its
     *  web search among them. Passed only to an adapter that reports the capability (`tools/native-tools/enforce.ts`);
     *  the driver refuses the start when it cannot hold it. */
    nativeTools?: "none" | "web-search"
    /** Native permission lines for the session (Claude Code's `permissions` block), computed by the daemon from its rules and sent in `_meta.claudeCode.options.settings`. Absent: nothing is sent. */
    nativeSettings?: { permissions: { ask?: string[]; deny?: string[]; allow?: string[] } }
    /** Hold by rules, for a session that does not hold its permission requests: `true` holds the request (a written rule speaks about it), `false` leaves the answer it always had. Never a verdict. */
    rulesLook?: (request: { toolName?: string | undefined; toolCallId?: string | undefined; rawInput?: unknown }) => Promise<boolean>
    /** Under `permissionHold` only: `true` releases the request to the handler the mode would have used (a question only a native line raised, no rule speaking); `false` keeps it held. Never a verdict. */
    holdRelease?: (request: { toolName?: string | undefined; declaredToolName?: string | undefined; toolCallId?: string | undefined; rawInput?: unknown }) => Promise<boolean>
    /** FULLY-RESOLVED billing-auth spec forwarded from `agent_start` to the
     *  driver's `runtime.start({ auth })`, computed by the runtime's
     *  `resolveAuthSpec` (provider, ordered mode, setEnv/scrub, credential
     *  source all pre-decided). The driver applies it mechanically. Absent
     *  when the resolver produced no spec (ambient). */
    auth?: ResolvedAuthSpec
    /** OS-level confinement for the adapter's OWN spawned process
     *  (`@agentproto/command-sandbox` — macOS Seatbelt / Linux bubblewrap),
     *  forwarded from `agent_start`'s `commandSandbox` field to the driver's
     *  `runtime.start({ commandSandbox })`. NOT the AIP-36 `sandbox` field
     *  (a remote-box session provider) — this wraps THIS host's spawn argv.
     *  Undefined ⇒ falls back to the workspace's `.agentproto/
     *  command-sandbox.json` `adapterSpawn` key (see `@agentproto/
     *  command-sandbox`'s `loadAdapterSpawnSandboxConfig`), or stays
     *  unconfined if that's unset too. */
    commandSandbox?: SandboxMode
    /** Write scope of that confinement (`agent_start.commandSandboxWrites`),
     *  forwarded to `runtime.start({ commandSandboxWrites })`. */
    commandSandboxWrites?: SandboxWriteScope
    /** Paths closed for read and write (`agent_start.commandSandboxUnreadable`),
     *  forwarded to `runtime.start({ commandSandboxUnreadable })`. */
    commandSandboxUnreadable?: string[]
    /** Extra env for the spawned adapter process — forwarded verbatim to the
     *  driver's `runtime.start({ env })`, which the AIP-45 driver already
     *  applies LAST (after manifest/mode/option env and billing-auth), so
     *  these keys always win. `spawnAgentSession` (session-spawn.ts) uses
     *  this to inject the daemon's own session-identity vars
     *  (`SESSION_ID_ENV`/`WORKSPACE_SLUG_ENV`, see sessions.ts) — there is
     *  no caller-facing `env` passthrough on `agent_start` today, so this is
     *  daemon-authored only, not a general escape hatch. */
    env?: Record<string, string>
    /** Absolute paths OUTSIDE the session cwd the adapter's workspace
     *  toolset may READ (never write). Daemon-authored only — used for the
     *  exact AGENTS.md file an inherited (pointer-mode) prompt names, so a
     *  cwd below the repo root can actually read the contract file its
     *  prompt points at instead of erroring
     *  (`path … escapes the workspace`). NOT a general escape hatch: the
     *  driver forwards these to its confinement layer as extra READ paths
     *  and (for the mastra-agent adapter) to `makeWorkspaceTools` as a
     *  read-only grant; writes and sibling reads stay denied. Adapters
     *  that can't model the grant ignore it. */
    additionalReadPaths?: string[]
    /** App-boundary filesystem zones (app source read-only, run workspace +
     *  data dir writable, `hidden` denied) for the adapter's OWN process
     *  tree — forwarded to the driver's `runtime.start({ fsZones })`, which
     *  confines it through the OS sandbox (always engaged; refuses
     *  `commandSandbox: "off"`) and, on claude-code, registers the writable
     *  zones as `additionalDirectories`. Only passed to adapters whose
     *  resolver entry sets `supportsFsZones`. */
    fsZones?: { readOnly: string[]; writable: string[]; hidden?: string[]; unreadable?: string[]; localPorts?: number[] }
    /** The session belongs to an app: the driver gives it a closed list of the
     *  daemon's variables, whether or not `fsZones` could be enforced. */
    appSession?: boolean
    /** Don't load the host repo's CLAUDE.md/AGENTS.md above the session cwd
     *  (claude-code: `claudeMdExcludes`). Only passed to adapters whose
     *  resolver entry sets `supportsHostContextIsolation`. */
    isolateHostContext?: boolean
    /** Command line of the projected Claude Code PreCompact hook
     *  (`defaults.nativeHooks`), forwarded to the driver's
     *  `start({ preCompactCommand })`. Set only for local claude-code spawns. */
    preCompactCommand?: string
    /** Claude Code `permissions.allow` rules from `defaults.permissionGrants`
     *  for this session's label, forwarded to the driver's
     *  `start({ permissionAllow })`. Set only for local claude-code spawns. */
    permissionAllow?: string[]
    /** Resolved imported skills to deliver into this session's isolated
     *  config dir — forwarded verbatim to the driver's
     *  `start({ sessionSkills })` (see `AgentCliStartOptions.sessionSkills`).
     *  Populated by `session-spawn.ts` from the skill-imports registry and
     *  replayed on restart/lazy-resume so a revived session keeps its skills.
     *  Adapters that declare no `metadata.sessionSkills` ignore it. */
    sessionSkills?: ResolvedSessionSkill[]
    /** Extra system-prompt text for this session — forwarded verbatim to the
     *  driver's `start({ appendSystemPrompt })` (see
     *  `AgentCliStartOptions.appendSystemPrompt`), which applies it per the
     *  adapter manifest's declared `systemPrompt.via` channel (`acp-meta`
     *  `_meta.systemPrompt.append` on new+load, `inline-config` the
     *  inline-config env, `argv` the CLI flag, `env-file` the env var naming
     *  the written text file). ONLY meaningful when this
     *  adapter's resolver entry sets `supportsSystemPrompt` — the runtime
     *  (`session-spawn.ts`) falls back to a first-prompt prefix + harness
     *  warning when that flag is absent/false, so the text is never
     *  silently dropped. */
    appendSystemPrompt?: string
    /** AIP-72 native-dir inject: the session's in-force items plus their
     *  system-prompt digest as the driver's fallback, forwarded verbatim to
     *  `start({ memoryProjection })` (see
     *  `AgentCliStartOptions.memoryProjection`). Set only for an adapter
     *  whose `memoryInject` is `native-dir`. */
    memoryProjection?: {
      items: readonly import("@agentproto/memory").MemoryDocument[]
      digest?: string
    }
  }): Promise<AgentSessionLike>
  /** True when `startSession` honours `fsZones` (native tools confined by the
   *  OS sandbox). Omitted/false ⇒ an app-boundary spawn on this adapter gets
   *  an explicit `session:harness-warning` (or is refused when the app
   *  declares `boundaries.enforce: "required"`). */
  supportsFsZones?: boolean
  /** True when `startSession` honours `fsZones.localPorts` (this machine's own
   *  addresses closed to the adapter's process). Omitted/false: an app's
   *  session does not start on this adapter while `apps.door` is on. */
  closesLocalPorts?: boolean
  /** True when `startSession` honours `commandSandboxWrites` and
   *  `commandSandboxUnreadable` (the adapter's
   *  own spawn goes through the OS sandbox write scope). Omitted/false ⇒ a
   *  spawn asking for the scope is refused, never run without it. */
  supportsCommandSandboxWrites?: boolean
  /** True when `startSession` honours `isolateHostContext`. */
  supportsHostContextIsolation?: boolean
  /** True when `startSession` honours `nativeTools: "none"` with the version this
   *  adapter pins. Omitted/false ⇒ a session that needs it is refused. */
  nativeToolsOff?: true
  /** True when `startSession` honours `nativeTools: "web-search"` with the version
   *  this adapter pins. Omitted/false ⇒ a session that needs it is refused. */
  nativeToolsWebSearch?: true
  /** True when this adapter declares a real system-prompt channel for
   *  `startSession({ appendSystemPrompt })` — i.e. its AIP-45 manifest has
   *  `systemPrompt` (`acp-meta` / `inline-config` / `argv` / `env-file`),
   *  and (for a conditional channel like hermes') the conditions for it
   *  hold on this host. Absent/false ⇒ `session-spawn.ts` falls back to
   *  prefixing the text onto the first prompt and raising an `agent_start`
   *  harness warning (never-silent, matching `allowTools`); when true the
   *  text rides the channel instead and NO warning is raised. */
  supportsSystemPrompt?: boolean
  /** Character budget of this adapter's declared system-prompt channel (the
   *  manifest `systemPrompt.maxChars`, e.g. hermes' plugin 7500). Set ⇒ a
   *  longer text does NOT ride the channel: `session-spawn.ts` falls back to
   *  the first-prompt prefix + a warning naming the limit, and
   *  `agent-projection.ts` projects the text as `instructions` instead of
   *  `systemPrompt`. */
  systemPromptMaxChars?: number
  /** Why `supportsSystemPrompt` is false even though the manifest declares a
   *  channel (hermes: the agentproto hermes plugin is not installed/enabled
   *  on this host). Appended to the spawn fallback warning so the fix is
   *  named, not guessed. Evaluated per resolve, never cached at boot. */
  systemPromptUnavailable?: string
  /** True when this adapter takes part in per-session imported-skill delivery
   *  — i.e. its manifest declares `metadata.sessionSkills` telling the driver
   *  where to materialize `start({ sessionSkills })`. Adapters without it
   *  (hermes, whose `skills` is an opaque comma-joined option) are skipped
   *  entirely by `session-spawn.ts`: their option ids are forwarded
   *  untouched and no "unknown skill id" warning is raised. */
  deliversSessionSkills?: boolean
  /** The id of the manifest option that takes an AIP-42 AGENT.md PATH and
   *  makes this adapter honour the whole manifest itself — declared by the
   *  adapter as `metadata.agentManifestOption` (mastra-agent: `"agent"`).
   *  Absent ⇒ `app_run` / workflow agent refs project the manifest onto
   *  ordinary spawn fields instead (`agent-projection.ts`). An option merely
   *  NAMED `agent` (antigravity's `agy` agent name) is not this. */
  agentManifestOption?: string
  /** Manifest-declared AIP-72 `capabilities.memory.inject` (AIP-45). Read
   *  by the spawn digest (`memory-digest.ts`): `native-dir` gets the native
   *  projection (`startSession({ memoryProjection })`, the driver falls back
   *  to the system prompt); `system-prompt` gets the digest through the
   *  system-prompt channel when there is one; absent and `none` get no
   *  digest (AIP-72 section 9, step 3). */
  memoryInject?: "native-dir" | "system-prompt" | "none"
  /** Manifest-declared AIP-72 `capabilities.memory.capture`. `native-dir-diff`
   *  makes the daemon diff the session's projected native memory dir at
   *  turn end and exit and write what changed as proposals
   *  (`memory-capture.ts`). */
  memoryCapture?: "native-dir-diff" | "none"
  /** Display label for the descriptor's `command` field. */
  commandPreview?: string
  /** Best-effort per-session usage reader (adapter-specific, e.g. hermes
   *  state.db, the claude-code transcript JSONL). `ctx` carries the spawn's
   *  cwd + isolated config dir for readers that locate their store by them. */
  readUsage?: (
    adapterSessionId: string,
    ctx?: import("../accounts/usage.js").UsageReadContext,
  ) => Promise<import("../accounts/usage.js").UsageReadResult | null>
  /** AIP-45 `options[]` this adapter's manifest declares (id + type only —
   *  no spawn internals). Lets `session-spawn.ts` fold a config-level
   *  `defaults.skills` list into `options.skills` using the shape the
   *  manifest actually declared (e.g. hermes' comma-joined string),
   *  instead of guessing. Omitted/empty ⇒ the skills normalization is a
   *  documented no-op for that adapter (e.g. claude-code, which
   *  auto-discovers skills and declares no such option). */
  declaredOptions?: readonly DeclaredAdapterOption[]
  /** Billing-auth descriptor projected from the adapter manifest
   *  (`provider` / `authEnforce` / `authSubscription`) — the sole input the
   *  runtime's `resolveAuthSpec` reads about the adapter's auth capability
   *  (keeping the catalog coupling in the runtime, the driver mechanical).
   *  Omitted ⇒ ambient (no credential injection). */
  authDescriptor?: AdapterAuthDescriptor
  /** Manifest-declared `AgentCliDefinition.routeSelection` (AIP-45 launch-menu
   *  drill-down, WP1) — `"derived-from-model"` when the adapter's billing
   *  ROUTE falls out of the requested model id's own vendor prefix (hermes,
   *  pi, opencode, …), `"free"`/omitted otherwise (the route is an
   *  independent choice, e.g. claude-code/claude-sdk gateway modes). Read by
   *  `session-spawn.ts` to decide whether an unusable resolved `base_url` can
   *  be silently skipped (the adapter derives its own gateway) or must fail
   *  loud (it can neither accept `base_url` nor derive its route) — and to
   *  gate the wire-model vendor-prefix strip the same way `stripAnthropicNativeVendor`
   *  always has, generalized to any fixed-provider adapter. */
  routeSelection?: "free" | "derived-from-model"
  /** Adapter's default model id (`models.default`) — lets the resolver derive
   *  a provider for a by-model spawn that omitted `model`. */
  defaultModel?: string
  /** Manifest-declared `capabilities.resumable` (AIP-45) — whether THIS
   *  adapter can actually rehydrate a prior conversation from a captured
   *  session id, as opposed to merely having one recorded. Threaded onto
   *  {@link SessionDescriptor.resumable} at spawn/restart time so the resume
   *  path (`resume-strategies.ts`'s `describeResumePath`/`decideRestartStrategy`)
   *  can gate its "resumed via ACP" label on real capability instead of
   *  hardcoding a slug list. `false` ⇒ a captured `adapterSessionId` is a
   *  dead end (e.g. hermes, mastra-agent) — never pass it as
   *  `resumeSessionId`. Omitted/`true` ⇒ unchanged (assumed resumable),
   *  preserving today's behaviour for every adapter that doesn't set this. */
  resumable?: boolean
  /**
   * Manifest-declared `capabilities.nativeTerminalResume` (AIP-45) — whether
   * THIS adapter has a verified native CLI resume into a real terminal/TUI
   * (e.g. `claude --resume <id>` or `hermes --resume <id> --tui`). Governs
   * the `pty-native` restart strategy: only adapters with this flag set may
   * be restarted via their native resume argv as a PTY session. ACP
   * resumability (`resumable`) does NOT imply terminal compatibility.
   * Omitted/`false` ⇒ the adapter falls back to ACP-level or fresh-spawn
   * restart even when a native resume id is available.
   */
  nativeTerminalResume?: boolean
  /**
   * Manifest-declared `capabilities.hooks` (AIP-71): native hook
   * callbacks. Threaded onto {@link SessionDescriptor.nativeHooks} at spawn
   * and restart time so `session_capabilities` can echo them. Metadata only.
   * Omitted when the harness declares none. Not the AIP-68 clerk `hooks`
   * option (`agent_start.hooks.clerk`).
   */
  nativeHooks?: readonly HookCapabilityView[]
  /**
   * Manifest-declared `capabilities.nativeToolSearch` (AIP-45) — the
   * harness defers mounted MCP tools behind its own search tool, so the
   * daemon's self-mount defaults to EAGER for it rather than double-deferring
   * (see `resolveSpawnDeferredTools`). Omitted/`false` ⇒ role/daemon default.
   */
  nativeToolSearch?: boolean
  /**
   * Manifest-declared `capabilities.deferredToolDiscovery` (AIP-45) — the
   * harness can call an MCP tool omitted from its last `tools/list` after
   * discovering it through the daemon's `tool_search`. Absent/false ⇒ the
   * daemon defaults the self-mount to eager (see
   * `resolveSpawnDeferredTools`), because such a harness rejects the call
   * client-side before it reaches the gateway.
   */
  deferredToolDiscovery?: boolean
  /** Manifest-declared `deprecated`: a spawn still works but warns. */
  deprecated?: AgentCliHandle["deprecated"]
  /**
   * Manifest-declared `capabilities.selfCommands` — the allow-list of slash
   * commands a session may run on itself via `session_command_self`.
   */
  selfCommands?: readonly string[]
  /**
   * Manifest-declared `capabilities.mcpTransports` — MCP server transports
   * this harness accepts. Omitted when the harness declares no restriction.
   */
  mcpTransports?: readonly ("stdio" | "http" | "sse")[]
} | null>

/**
 * UI-safe projection of an AIP-45 `modes[]` entry as surfaced by
 * `adapter_list`. Mirrors `@agentproto/cli`'s `AdapterMode` without
 * importing it (the runtime deliberately carries no cli dep — see the
 * `AgentAdapterLister` note above). Spawn internals (`bin_args_*`, `env`)
 * are intentionally omitted; `status` is normalised to `"active"` by the
 * lister when the manifest omits it, so a declared mode is never
 * silently statusless.
 */
export interface AdapterListMode {
  id: string
  description?: string
  status: "active" | "noop" | "planned"
  status_note?: string
}

/** One row of `adapter_models`' paged projection — the per-model metadata a
 *  manifest's `models.allowed` entry carries (`provider`/`mode` are present
 *  only when the manifest states them). Mirrors `@agentproto/cli`'s
 *  `AdapterInfo.modelDetails[]` without importing it. */
export interface AdapterModelRow {
  id: string
  provider?: string
  mode?: string
}

/**
 * Compact adapter metadata for the discovery endpoints. Independent
 * of the resolver function above — hosts that can list installed
 * adapters wire this; hosts that can only resolve by-slug skip it
 * (the routes 501).
 */
export interface AdapterListEntry {
  slug: string
  name: string
  version: string
  description: string
  protocol: string
  streaming: boolean
  packageName: string
  /** Manifest-declared deprecation and its replacement harness. */
  deprecated?: AgentCliHandle["deprecated"]
  /** Declared operation modes with their honest support status, so a
   *  client can see e.g. hermes' `lean` mode is a measured no-op instead
   *  of being silently accepted. Empty when the adapter declares none. */
  modes: AdapterListMode[]
  /** Short human hint shown in pickers (setup/auth remediation, rebuild
   *  notice — the lister computes it from the adapter's status). Absent
   *  when the adapter has nothing special to say. */
  hint?: string
  /** Machine-readable reason behind `hint` for the two computed hints, so a
   *  client can show its own wording; `hint` stays the English fallback.
   *  Absent for every other hint. */
  hintCode?: "billing-credential-missing" | "import-failed"
  /** The pieces of a static catalog `hint` (e.g. `["multi-provider", "ACP",
   *  "resumable"]`). Absent when the row shows another hint. */
  traits?: string[]
  /** With `hintCode: "billing-credential-missing"` only: the two exact
   *  commands already inside `hint`, without backticks. */
  hintCommands?: { apiKey: string; subscription: string }
  /**
   * How this adapter's spawn ROUTE relates to the chosen model (AIP-45
   * launch-menu drill-down): `"free"` = the route is an independent choice;
   * `"derived-from-model"` = the endpoint falls out of the model id's vendor
   * prefix (a read-only badge, not a choice). Absent ⇒ `"free"` (back-compat).
   * A capability-derived spawn/config drill-down reads this so no UI surface
   * has to re-infer it from the model list and drift. Mirrors `@agentproto/
   * cli`'s `AdapterInfo.routeSelection` without importing it.
   */
  routeSelection?: "free" | "derived-from-model"
  /** Known-valid model identifiers for this adapter (`@agentproto/cli`'s
   *  `AdapterInfo.models`, forwarded verbatim). Undefined when the lister
   *  behind `AgentAdapterLister` doesn't populate it. Can run to hundreds
   *  of ids per adapter — `adapter_list`'s COMPACT projection only surfaces
   *  its COUNT; the array itself is `full: true` material. */
  models?: string[]
  /**
   * Same models as `models`, each carrying the `provider`/`mode` a
   * structured `models.allowed` entry states (`@agentproto/cli`'s
   * `AdapterInfo.modelDetails`, forwarded verbatim). Undefined when the
   * lister doesn't populate it — `adapter_models` serves these rows paged,
   * and `adapter_list`'s COMPACT projection only surfaces their COUNT. */
  modelDetails?: AdapterModelRow[]
  /**
   * Live readiness status as the daemon's merged listing reports it
   * (`"supported"` = known but not installed). Optional: older listers
   * (and tests) omit it — an absent status means the entry IS installed
   * (`adapter_list`'s compact `installed` flag defaults to true).
   */
  status?: "supported" | "available" | "ready" | "unresolvable"
}

/** The `hint` field and its structured twins of one row, for projections. */
export const adapterHintFields = (
  a: Pick<AdapterListEntry, "hint" | "hintCode" | "hintCommands" | "traits">,
) => ({
  ...(a.hint !== undefined ? { hint: a.hint } : {}),
  ...(a.hintCode !== undefined ? { hintCode: a.hintCode } : {}),
  ...(a.hintCommands !== undefined ? { hintCommands: a.hintCommands } : {}),
  ...(a.traits !== undefined ? { traits: a.traits } : {}),
})

export type AgentAdapterLister = () => Promise<AdapterListEntry[]>

/**
 * Loads harness capability-discovery records (`@agentproto/provider-kit`'s
 * `HarnessCapabilities`) for `harness_capabilities` — what each installed
 * adapter can actually DO on this host (creds present, reachable billing
 * providers, model-discovery mechanism, endpoint compat, model/posture
 * application). `adapter` optionally narrows to one slug; omitted → every
 * installed adapter. Mirrors `AgentAdapterLister`'s injection shape. Hosts
 * ship the cli's lister (built over `resolveAdapter`'s optional
 * `capabilitiesStrategy` + `discoverCapabilities`). Omitted ⇒ the tool
 * reports "not enabled" (same convention as `listAgentAdapters`).
 */
export type AdapterCapabilitiesLister = (opts?: {
  adapter?: string
}) => Promise<HarnessCapabilities[]>

/**
 * Outcome of an `adapter_install` / `POST /adapters/:slug/install` request.
 * Independent of the lister/resolver above — a host that can drive an
 * install path wires an `AgentAdapterInstaller`; a host that can't skips it
 * (the tool/route report "not enabled", same convention as the lister).
 *
 * `method` names WHICH install path ran so a client can explain it:
 *   - `"npm-global"`      — `npm i -g <packageName>` for an acp-catalog CLI
 *   - `"agentproto-install"` — drove `agentproto install <slug>` (the
 *                            manifest `install[]` pipeline for a first-party
 *                            adapter)
 *   - `"already-installed"` — nothing to do; the slug was already `ready`
 *   - `"unsupported"`     — no known install path for this slug
 *
 * `ok` reflects only whether the install COMMAND succeeded. `status` carries
 * the adapter's readiness re-read after the attempt (via the same lister the
 * discovery endpoints use), so a client can refresh a row without a second
 * round-trip; it's absent when the re-read itself failed.
 */
export interface AdapterInstallResult {
  slug: string
  ok: boolean
  method:
    | "npm-global"
    | "shell-hint"
    | "agentproto-install"
    | "already-installed"
    | "unsupported"
  /** Human-readable one-liner: what ran, and how it ended. */
  message: string
  /** The shell command that was run, for surfacing in logs / errors.
   *  Absent for the `already-installed` / `unsupported` methods. */
  command?: string
  /** Exit code of `command` when one ran. */
  exitCode?: number
  /** The adapter's readiness re-read after the attempt. Absent if the
   *  post-install re-list failed (the install itself may still have
   *  succeeded — read `ok`). */
  status?: "supported" | "available" | "ready" | "unresolvable"
  /** True when the install failed ONLY because a manifest setup step
   *  declares `interactive: true` and this process has no TTY to run it
   *  in (e.g. openclaw's `onboard --install-daemon` TUI). The remedy is a
   *  real terminal — `agentproto setup <slug>` — which a UI can offer
   *  directly as a PTY terminal session. */
  needsInteractiveSetup?: boolean
}

/**
 * Installs an agent CLI adapter by slug and reports the outcome. Wired by
 * the daemon from `@agentproto/cli`'s `installAdapter` (which knows the
 * catalog + the two install classes); the runtime stays cli-free and only
 * exposes the verb. Must never throw for an ordinary install failure —
 * report it via `ok:false` + `message` — so the MCP tool / HTTP route can
 * return a clean result instead of a 500.
 */
export type AgentAdapterInstaller = (
  slug: string,
) => Promise<AdapterInstallResult>

/** Loads the read-only vendor/product/route catalog (SPEC §5) for
 *  `GET /catalog/models` + the `catalog_models` MCP tool. A host wires this
 *  from `buildCatalogModels` (`catalog-models.ts`) fed by its installed
 *  adapters + `@agentproto/auth`'s `listAuthProfiles()` — the query params
 *  are forwarded verbatim from the request. Omitted ⇒ the route/tool
 *  report "not enabled" (same convention as `listAgentAdapters`). */
export type CatalogModelsLister = (
  query: CatalogModelsQuery,
) => Promise<CatalogModelsResponse>
