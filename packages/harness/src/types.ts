/**
 * AIP-45 AgentCliDefinition + AgentCliHandle.
 *
 * Mirrors `resources/aip-45/draft/HARNESS.schema.json`. Top-level
 * fields cover the binary's install / version / auth / sandbox /
 * protocol surface; `protocol` discriminates between ACP, MCP, and
 * proprietary adapter arms.
 */

import type { NativeSettings } from "./protocol/native-settings.js"
import type { RulesLook } from "./protocol/acp-client.js"
import type {
  AcpMcpServer,
  AcpPermissionResolution,
  AgentPromptPlanApproval,
  AgentPromptQuestion,
  AgentPromptRequestKind,
  StreamEvent,
} from "@agentproto/acp"
import type { SessionConfigOption, SessionMode } from "@agentproto/acp/client"

/** Outcome of a steer attempt — mirrors `@agentproto/acp/client`'s
 *  `SteerOutcome`: `"steered"` (injected into the running turn),
 *  `"promptRequired"` (no host turn in flight — deliver as a prompt),
 *  `"unsupported"` (the agent can't / refused to steer). */
export type SteerOutcome = "steered" | "promptRequired" | "unsupported"
import type { SandboxMode, SandboxWriteScope } from "@agentproto/command-sandbox"
import type { MemoryDocument } from "@agentproto/memory"

export type {
  AcpMcpServer,
  AcpPermissionResolution,
  AgentPromptPlanApproval,
  AgentPromptQuestion,
  AgentPromptRequestKind,
  StreamEvent,
  SessionConfigOption,
  SessionMode,
}

export type AgentCliProtocol = "acp" | "mcp" | "proprietary" | "print"
export type AgentCliSessionMode = "ephemeral" | "persistent" | "resumable"

export interface AgentCliInstallMethod {
  method:
    | "brew"
    | "apt"
    | "dnf"
    | "pacman"
    | "choco"
    | "scoop"
    | "npm"
    | "pip"
    | "cargo"
    | "go"
    | "curl"
    | "download"
    | "vendored"
  package?: string
  url?: string
  path?: string
  extract_bin?: string
  verify_sha256?: string
  global?: boolean
  user?: boolean
  experimental?: boolean
}

export interface AgentCliVersionCheck {
  cmd: string
  parse: string
  range: string
  timeout_ms?: number
}

/**
 * AIP-45 § Harness upgrade — how `agentproto harness upgrade` finds the
 * latest published version of the harness binary and installs it in place.
 *
 * Optional: absent for harnesses agentproto must NOT touch locally —
 * an adapter that runs through a PINNED `npx -y <pkg>@<x.y.z>` in
 * `bin_args` (claude-code, codex) carries the pin in the adapter itself,
 * so `harness outdated` reports that pin against the registry and the
 * fix is bumping `bin_args`, not running an installer on this machine.
 *
 * Consumed by the CLI (`agentproto harness outdated|upgrade`), never by
 * the driver — spawning behavior is unchanged whether this is present.
 */
export interface AgentCliUpgrade {
  /** Where the latest published version is read. */
  latest:
    | { npm: string } // `npm view <pkg> version`
    | { githubRelease: string } // "owner/repo" → GET api.github.com/repos/<r>/releases/latest, tag_name, strip leading "v"
  /** Command that upgrades the installed harness in place (argv, no shell). */
  cmd: string[]
  /** Optional rollback: argv with "{version}" replaced by the previously
   *  installed version (npm installs only). Run when the post-upgrade ACP
   *  smoke probe fails, so a bad upgrade never strands the harness. */
  rollback?: string[]
}

/** See {@link AgentCliDefinition.userProgram}. */
export interface AgentCliUserProgram {
  /** Command name searched on PATH and in the install directories. */
  bin: string
  /** Name shown to the user in messages. */
  label: string
  /** Env var through which the wrapper takes another program. An operator who set it is respected. */
  env: string
  /** The oldest version (`x.y.z`) the pinned wrapper can drive. */
  minVersion: string
  /** Install directories of this CLI, relative to `$HOME`. */
  homeDirs?: readonly string[]
  /** The command that installs it. */
  install: { posix: string; win32: string }
  /** The command that updates it. */
  update: string
}

/**
 * Which program a session of a {@link AgentCliDefinition.userProgram} adapter
 * runs. `user`: the one found installed. `operator`: the one named by the env
 * var. `bundled`: the copy the wrapper ships, and `reason` says why.
 */
export type AgentCliProgram =
  | { source: "user" | "operator"; path: string; version: string }
  | { source: "bundled"; reason: "no-native-tools" | "confined" | "api-key" | "gateway" | "not-own-login" }

export interface AgentCliAuth {
  ref?: string
  state?: { paths?: string[]; env?: string[] }
  login?: { cmd: string; interactive?: boolean; requires_callback_url?: boolean }
  refresh?: { cmd: string; interval_s?: number }
  expiry?: { parse?: string; grace_s?: number }
}

/**
 * The `subscription` (OAuth / bearer) billing mode declaration — the ONE
 * axis of the billing-auth resolver that isn't a shared provider fact, so it
 * lives on the adapter manifest rather than in the model catalog. Its env var
 * is consumer-specific (claude CLI wrapper → `CLAUDE_CODE_OAUTH_TOKEN`;
 * claude-sdk → `ANTHROPIC_AUTH_TOKEN`). Presence of this field is what tells
 * the runtime "this adapter supports `subscription` mode"; an adapter without
 * it that's asked for `subscription` fails with `unsupported_auth_mode`.
 *
 * The api-key axis needs NO such declaration — its env var derives from the
 * catalog's `PROVIDER_KEY_ENV` via `providerEnvVar(provider)`; only the
 * runtime resolver reads it, never this manifest.
 */
export interface AgentCliAuthSubscription {
  /** Env var SET to the resolved subscription credential (the OAuth/bearer
   *  token). Omitted for an {@link external} (file-based) subscription — that
   *  form injects NOTHING, so there is no var to set. */
  setEnv?: string
  /**
   * File-based subscription: the CLI reads its OWN local-login file
   * (`~/.codex/auth.json`, …) rather than a
   * bearer the runtime injects. When true, the runtime SETS no credential env
   * var (there is none) — it only SCRUBS the conflicting api-key vars
   * ({@link conflictEnv} + the provider's api-key var) so a leftover key can't
   * silently flip the CLI to api-key billing, and the host verifies the login
   * is present (fail-loud) before the spawn. Money-safe by construction: an
   * OAuth bearer is NEVER injected into an api-key channel because no bearer is
   * injected at all. Mutually exclusive with {@link setEnv}.
   */
  external?: boolean
  /**
   * Sibling billing-credential env vars the SAME consumer also honors and
   * that must therefore be scrubbed in EVERY resolved mode except when the
   * var IS the one being set — a leftover of one of these would silently
   * override the credential this spawn stated (the org-credit-leak class).
   * For anthropic: the generic bearer `ANTHROPIC_AUTH_TOKEN`, which the
   * claude binary honors above `ANTHROPIC_API_KEY`. Distinct from
   * {@link unsetEnvAdd} (which is native-mode-only gateway hygiene, not a
   * credential).
   */
  conflictEnv?: string[]
  /**
   * Extra env vars scrubbed ONLY in `subscription` (native) mode — gateway
   * hygiene, not credentials: cloud-provider redirect toggles
   * (`CLAUDE_CODE_USE_BEDROCK`/`_VERTEX`/…) + `ANTHROPIC_BASE_URL`, any of
   * which would reroute or 401 a natively-billed spawn. Left present in
   * api-key mode (a deliberate api-key + Bedrock combination is valid there),
   * which is why this is separate from {@link conflictEnv}.
   */
  unsetEnvAdd?: string[]
  /**
   * Scope this subscription surface to ONE billing provider — for a
   * multi-provider (`modelDerivedApiKey`) adapter whose bearer door is
   * provider-specific: pi reads `ANTHROPIC_OAUTH_TOKEN` as its documented
   * alternative to `ANTHROPIC_API_KEY`, an anthropic-only path that means
   * nothing for its openai/google/moonshot models. When set, the runtime
   * only treats subscription mode as supported (and only advertises
   * oauth-bearer eligibility) when the spawn's RESOLVED provider equals
   * this id — so an anthropic subscription profile lights up pi's
   * anthropic models without making, say, a codex OAuth profile look
   * eligible for pi's openai models. Omit for a fixed-provider adapter
   * (claude-code, codex): the descriptor-level `provider` already pins it.
   */
  provider?: string
  /**
   * The CLI can use its OWN stored login from a session whose config dir is
   * isolated, given these env vars (paths or empty values, never a secret).
   * When the resolved credential was read out of that very login
   * ({@link ResolvedAuthSpec.nativeLogin}), an unconfined spawn gets these
   * instead of the bearer: the CLI then renews its login by itself, which it
   * cannot do for a token handed to it. A confined spawn, which cannot reach
   * the stored login, and a sandbox box keep the injected bearer.
   */
  nativeLogin?: { env: Record<string, string> }
  /**
   * BOX-LOGIN BRIDGE declaration — how a host re-creates a REDACTED copy of
   * this file-based login inside a sandbox box (a fresh box has neither the
   * host's `~/.codex/auth.json` nor its keychain, so the box's own fail-loud
   * login verify would refuse every spawn). Accepted only together with
   * {@link external}.
   *
   * `keep` is the allowlist of dotted JSON paths that survive into the copy;
   * refresh-like keys (`refresh_token`, …) are dropped UNCONDITIONALLY even
   * when keep-listed, so the box never holds a long-lived bearer it could
   * replay. `recipe` names the provision recipe holding the login file (its
   * `~/…` path is also the box destination unless `file` overrides it
   * home-relative); `methodId` selects a multi-surface recipe's flavor;
   * `expiresPath` lets an already-expired login be refused instead of copied.
   * Mirror of `@agentproto/runtime`'s `BoxLoginDecl` — same shape, each
   * package owns its copy (the object crosses the boundary structurally).
   */
  boxLogin?: {
    recipe: string
    methodId?: string
    keep: string[]
    expiresPath?: string
    file?: string
  }
}

/**
 * Re-runnable health check that, when matching, skips the enclosing
 * setup step. Lets `agentproto setup <slug>` re-runs be idempotent
 * without storing extra completion-ledger state — when the cmd's
 * exit code matches `exit_code` (default 0), the step is treated as
 * already satisfied and the host moves on.
 */
export interface AgentCliSetupSkipIf {
  cmd: string
  exit_code?: number
  timeout_ms?: number
}

/**
 * Where a setup step's captured value lands so the runner can reuse
 * it on every spawn. Exactly one of the three forms — env / secret /
 * cmd — applies.
 */
export type AgentCliSetupPersist =
  | {
      /** Env var the runner injects on every spawn (lifted from the
       *  workspace secrets store, never logged). */
      env: string
      secret_slug?: never
      cmd?: never
    }
  | {
      env?: never
      /** AIP-19 secret slug to write the value into. */
      secret_slug: string
      cmd?: never
    }
  | {
      env?: never
      secret_slug?: never
      /** Run this command with `${value}` substituted by the captured
       *  value. Use for CLIs that expect their own config command
       *  (e.g. `openclaw config set gateway.remote.token ${value}`). */
      cmd: string
    }

/**
 * AIP-29 § Setup — one step in the post-install configuration
 * pipeline. Discriminated by `kind`; the host runs steps in declared
 * order and persists completion per (bundle.id, workspace.id, user.id).
 */
export type AgentCliSetupStep =
  | {
      id: string
      kind: "cmd"
      cmd: string
      description?: string
      skip_if?: AgentCliSetupSkipIf
      timeout_ms?: number
      interactive?: boolean
      persist?: AgentCliSetupPersist
    }
  | {
      id: string
      kind: "prompt"
      prompt: string
      description?: string
      type?: "text" | "select" | "boolean" | "secret"
      default?: string
      options?: string[] | { cmd: string; timeout_ms?: number }
      skip_if?: AgentCliSetupSkipIf
      persist?: AgentCliSetupPersist
    }
  | {
      id: string
      kind: "oauth"
      secret_slug: string
      description?: string
      skip_if?: AgentCliSetupSkipIf
    }
  | {
      id: string
      kind: "external"
      url: string
      description?: string
      callback?: { param?: string; timeout_ms?: number }
      skip_if?: AgentCliSetupSkipIf
      persist?: AgentCliSetupPersist
    }

export interface AgentCliSession {
  /** What the daemon's ask lines became in this OpenCode session's inline config (written, kept out by a `deny`, or not written and why). Absent when none were sent. */
  readonly nativeLinesReport?: import("./opencode-permission.js").OpencodeAskReport
  mode?: AgentCliSessionMode
  idle_timeout_ms?: number
  /**
   * Per-turn silence watchdog (ms) — distinct from `idle_timeout_ms`,
   * which bounds time BETWEEN turns. This bounds true silence DURING a
   * single turn: if the adapter goes this long with no activity signal
   * and its `prompt` call still hasn't resolved, the ACP client
   * synthesizes a `turn-end` with `reason: "watchdog-timeout"` instead
   * of hanging forever (see `@agentproto/acp/client`'s
   * `AcpClientOptions.turnIdleTimeoutMs`). Undefined (the default)
   * disables the watchdog — set this only for adapters known to
   * sometimes drop the final `prompt` response (e.g. hermes).
   */
  turn_idle_timeout_ms?: number
  /**
   * How long a start may take (ms), from the spawned process to a session
   * ready for its first prompt: the protocol handshake plus, for
   * `models.apply: "command"`, the `/model` control turn. Past it the whole
   * process tree is stopped and the start fails. Undefined uses
   * `DEFAULT_START_TIMEOUT_MS` (5 minutes); the limit cannot be turned off.
   */
  start_timeout_ms?: number
  max_turns?: number
  context_carryover?: boolean
}

/**
 * A `models.allowed` entry that states who serves/bills a model and how
 * this adapter reaches it — the structured alternative to a bare id
 * string. `provider` is *who* (a `ProviderPreset` id, or a direct
 * provider like "anthropic"); `mode` is *how this adapter* gets there
 * (its own `modes[].id`), which is NOT redundant with `provider`: an
 * adapter that routes by id prefix (opencode) needs no mode at all,
 * while one that needs `ANTHROPIC_BASE_URL` pre-wired (claude-sdk,
 * claude-code) does. Omit `mode` when the adapter routes on its own.
 */
export interface AgentCliModelEntry {
  /** Model id, unchanged on the wire — this annotates, never renames. */
  id: string
  /** Who serves/bills this model. Omit when unstated — an unstated
   *  provider must never be guessed downstream (a wrong-but-confident
   *  guess would bill the wrong account). */
  provider?: string
  /** This adapter's mode id that routes to `provider`. Omit when the
   *  adapter routes on its own or the model needs no mode switch. */
  mode?: string
}

export interface AgentCliModels {
  default?: string
  /**
   * Model ids the host MAY route to. A bare string keeps meaning exactly
   * what it means today (provider unstated, adapter default) — additive,
   * so no existing manifest breaks. A structured entry additionally
   * states `provider`/`mode` (see {@link AgentCliModelEntry}).
   */
  allowed?: Array<string | AgentCliModelEntry>
  /**
   * Model-id patterns this adapter must NEVER route to, even when a caller
   * passes the id explicitly (the `model` option is free-form, so `allowed`
   * is only a curated menu and can't *prevent* an off-menu id). Each pattern
   * matches case-insensitively against the requested model id and supports a
   * single trailing `*` wildcard (prefix match); otherwise exact. A match is
   * refused at compose time (`RuntimeConfigError`, code `model_denied`).
   * Use to reserve a premium provider for a dedicated adapter — e.g. hermes
   * denies `["anthropic/*", "claude-*"]` so Anthropic models stay exclusive
   * to the claude-code adapter.
   */
  deny?: string[]
  env?: Record<string, string>
  /**
   * How the host selects a model at session start:
   *   - "config"  (default) — apply via ACP `session/set_config_option`
   *     with `configId:"model"` right after `newSession`. Works for ACP
   *     wrappers that expose model as a session config (e.g. claude-code).
   *   - "command" — `set_config_option` is a no-op / silently rejected on
   *     this agent (e.g. hermes), so instead send a `/model <id>` control
   *     turn after `newSession` and drain it. The agent's reply is checked
   *     for a "switched" acknowledgement; a failure is warned, not fatal —
   *     EXCEPT for a `routeSelection:"derived-from-model"` adapter, where
   *     an unacknowledged switch refuses the spawn (the model id is the
   *     route and the bill; see the derived-from-model guard in
   *     `define-agent-cli.ts`, same contract as the "config" path).
   *   - "arg" — this CLI takes its model as a CLI argument, not an ACP
   *     session config or control turn.
   *     The requested model is composed into `bin_args` at spawn time via
   *     `bin_args_template` (below) — no post-`newSession` ACP call is
   *     made at all.
   * Omit → "config".
   */
  apply?: "config" | "command" | "arg"
  /**
   * Argv template composed into `bin_args` at spawn time when
   * `apply === "arg"` and a model was requested. The literal token
   * `{model}` is replaced with the requested model id, one-for-one per
   * array element (mirrors `AgentCliOption.bin_args_template`'s
   * `{value}` token). Appended after the manifest's default `bin_args`,
   * same position as an option's own `bin_args_template`. Required when
   * `apply === "arg"`; ignored otherwise.
   */
  bin_args_template?: string[]
}

/**
 * Which side of the AIP-71 native hook seam a harness callback belongs to.
 * `"admission"` runs before an operation and may be able to block it;
 * `"lifecycle"` observes after a transition and never blocks.
 */
export type NativeHookPath = "admission" | "lifecycle"

/** A handler kind the harness can invoke for a native hook callback. */
export type NativeHookHandler = "command" | "mcp" | "http" | "prompt" | "agent"

/** What context the harness appends to a native hook callback. */
export type NativeHookContext = "none" | "append"

/**
 * One native hook capability (AIP-71), declared under
 * `capabilities.hooks`. Metadata only: declaring an entry never installs a
 * handler.
 */
export interface NativeHookCapability {
  /** Portable AIP-37 event name. */
  event: string
  /** Harness callback id (descriptive, harness-owned). */
  native_event: string
  path: NativeHookPath
  can_block: boolean
  handlers: readonly NativeHookHandler[]
  async?: boolean
  context?: NativeHookContext
}

/** {@link AgentCliStartOptions.memoryProjection}. */
export interface AgentCliMemoryProjection {
  items: readonly MemoryDocument[]
  /** The system-prompt digest of the same items, the fallback channel. */
  digest?: string
}

/** AIP-72 section 9 `capabilities.memory` declaration. */
export interface MemoryProjectionCapability {
  inject?: "native-dir" | "system-prompt" | "none"
  capture?: "native-dir-diff" | "none"
}

export interface AgentCliCapabilities {
  streaming?: boolean
  tool_calls?: boolean
  sub_agents?: boolean
  file_io?: boolean
  multimodal?: boolean
  resumable?: boolean
  bidirectional?: boolean
  /**
   * Adapter can ingest a filesystem path that the host UI just placed
   * on disk (host-side drag-drop into a terminal pastes the path
   * here). Implies the adapter has a Read-file tool wired. Hosts gate
   * drag-drop UI on this flag — defaults to false (conservative).
   * Paired with the daemon's POST /files/upload route.
   */
  file_attach?: boolean
  /**
   * The adapter has a verified native CLI resume path into a real
   * terminal / TUI session (e.g. `claude --resume <id>` or
   * `hermes --resume <id> --tui`). When true, the daemon MAY offer
   * provider-native terminal restart for this adapter. ACP-level
   * resumability (`resumable`) alone does NOT imply this — a JSON-RPC
   * session id is not a native TUI resume. Default false.
   */
  nativeTerminalResume?: boolean
  /**
   * The harness itself defers mounted MCP tool schemas behind its own
   * on-demand search tool (e.g. Claude Code's `ToolSearch`), so it never
   * pays the full turn-0 `tools/list` payload of a large MCP server. The
   * daemon uses this to default its own `/mcp` self-mount to EAGER for the
   * session instead of stacking a second deferral layer (`tool_search`) on
   * top, where a tool hidden by the daemon is invisible to the harness's
   * native search. Declare it only when verified for the harness's default
   * configuration; absent/false ⇒ the role / daemon default applies.
   */
  nativeToolSearch?: boolean
  /**
   * The harness can run with none of its own built-in tools, see
   * {@link AgentCliStartOptions.nativeTools}. Absent ⇒ such a start is refused.
   */
  nativeToolsOff?: AgentCliNativeToolsOff
  /**
   * The harness can call an MCP tool that was never present in its last
   * `tools/list`, once it has learned the tool's name/schema through the
   * daemon's `tool_search` (or its own equivalent search-then-call loop).
   * The daemon's deferred `/mcp` mount hides most tools from `tools/list`
   * and relies on exactly this. Declare it only when verified for the
   * harness; absent/false ⇒ the daemon defaults that mount to EAGER.
   *
   * This is NOT the same as `nativeToolSearch`: that harness hides tools
   * from itself and has its own discovery loop, so the daemon must stay
   * eager. This flag says the harness can consume the DAEMON's discovery
   * loop. A harness that validates tool calls against the last
   * `tools/list` (opencode does, rejecting the request client-side) cannot.
   */
  deferredToolDiscovery?: boolean
  /**
   * Slash-commands (bare names, no leading `/`) a session of this harness may
   * run ON ITSELF through the daemon's `session_command_self` tool — e.g.
   * `["compact", "clear", "model"]`. It is an ALLOW-LIST: the daemon refuses
   * any other command, and additionally requires the command to be in the
   * session's live `availableCommands` when the harness advertised any.
   * Declare only commands that are safe for an agent to trigger on itself;
   * absent/empty ⇒ the harness lets sessions run none.
   */
  selfCommands?: readonly string[]
  /**
   * MCP server transports this harness can accept when the host mounts
   * MCP servers (e.g. on handoff / agent_start). Absent ⇒ no transport
   * restriction is declared (the host does not filter). Declare this to
   * prevent the host from mounting a transport the harness rejects.
   */
  mcpTransports?: readonly ("stdio" | "http" | "sse")[]
  /**
   * AIP-72 memory projection (section 9): how a digest of in-force memory
   * items reaches a session, and whether native-memory changes can be
   * captured back as proposals. Metadata only, like `hooks`: declaring it
   * enables nothing. Absent reads as `{ inject: "none", capture: "none" }`.
   */
  memory?: MemoryProjectionCapability
  /**
   * AIP-45: the harness exposes session modes and emits the `mode-changed`
   * stream event for every change of the current mode the caller did not
   * make itself (and, SHOULD, for the caller's own `setSessionMode`).
   * Absent reads as false.
   */
  mode_events?: boolean
  /**
   * AIP-45: the harness sets `request` on `agent-prompt` events and carries
   * the `question` or `planApproval` payload for those kinds. Absent reads
   * as false: every `agent-prompt` is a tool permission.
   */
  typed_prompts?: boolean
  /**
   * ACP-only: the harness does not advertise the `_session/steering`
   * extension but DOES fold a user message that arrives during a running
   * turn into that turn at its next step, so a concurrent `session/prompt`
   * is a valid mid-turn steer. Declaring this makes the ACP arm pass
   * `concurrentPromptSteering` to `@agentproto/acp/client`; the daemon's
   * steer path (`agent_prompt` with the steer option) then injects instead of
   * queueing. Verified for opencode's ACP server. Absent ⇒ false (the arm
   * keeps reporting `"unsupported"` for a non-advertising agent).
   */
  steeringViaConcurrentPrompt?: boolean
  /**
   * Native hook callbacks this harness exposes (AIP-71). Metadata
   * only: declaring an entry never installs a handler. Define-agent-cli and
   * the markdown manifest both validate each entry, including the rule that
   * `path: "lifecycle"` cannot block.
   */
  hooks?: readonly NativeHookCapability[]
}

/**
 * Support status for a declared mode. Absent ⇒ treated as `"active"`.
 *   active  — the mode does what its description claims.
 *   noop    — declared and accepted, but measured to have no effect
 *             (argv/env compose fine, but the observable outcome is
 *             identical to not passing it). Kept declared for honesty
 *             and so a future fix can flip it back to `active`.
 *   planned — declared as an intended surface but not wired yet.
 */
export type AgentCliModeStatus = "active" | "noop" | "planned"

/**
 * AIP-45 mode declaration — a mutually-exclusive operation profile
 * the CLI exposes. The host picks at most ONE mode per turn via
 * `OPERATOR.runtime.config.mode`. Mode patches apply AFTER the
 * manifest's default `bin_args` and BEFORE option patches.
 */
export interface AgentCliMode {
  id: string
  description?: string
  /**
   * Which orthogonal session-config axis (SPEC-tracked in
   * `@agentproto/runtime`'s `session-config.ts`) this mode expresses. Narrowed
   * to the single value `"context"` (what enters context — e.g. claude-code's
   * `lean` env toggle), the only concern with no ACP-protocol home (SPEC §3.4a).
   *
   * Route and posture are NO LONGER manifest modes: `"route"` (endpoint/billing
   * rail) is derived from the model catalog (`@route` route-identity), and
   * `"posture"` (what the agent may DO — plan/accept-edits/bypass/read-only)
   * comes from the harness's own ACP mode registry
   * (`SessionModeState.availableModes`). The legacy `"posture"`/`"route"`
   * classification survives only inside the daemon's back-compat `decomposeMode`
   * shim (`@agentproto/runtime`'s `DeclaredAdapterMode`), which still maps the
   * old ids during migration — it is not a value the manifest may declare.
   * Omitted ⇒ inferred from the id.
   */
  kind?: "context"
  /**
   * Extra argv prepended BEFORE the manifest's default `bin_args` when
   * this mode is active. Needed for CLIs whose global flags must
   * precede a subcommand baked into `bin_args` (e.g. hermes'
   * `--ignore-user-config` must come before `acp`, where
   * `bin_args_append` would land it too late).
   */
  bin_args_prepend?: string[]
  bin_args_append?: string[]
  env?: Record<string, string>
  /**
   * Env keys to DELETE from the spawn env when this mode is active.
   * Applied at the runtime's env-merge point (after the ambient
   * process.env + mode/option env are combined), so a mode can scrub a
   * credential that must never reach a non-native endpoint — e.g. a
   * gateway mode scrubbing `ANTHROPIC_API_KEY` so it can't leak to a
   * third-party Anthropic-compatible host (it would both 401 and expose
   * the real key). Unlike `env`, this can't be expressed as a static
   * set (a key set to "" is still present); deletion is the only safe
   * semantics. Mirrors the in-code scrub `claude-sdk` does in
   * `buildQueryOptions`; surfaced here so CLI-adapter gateway modes
   * get the same auth hygiene without per-adapter code.
   */
  env_unset?: string[]
  /**
   * Honest support status surfaced to clients (e.g. via `adapter_list`).
   * Lets an adapter admit that a declared mode is a measured no-op or
   * not-yet-wired instead of silently accepting it. Absent ⇒ `"active"`.
   */
  status?: AgentCliModeStatus
  /** Human-readable reason backing `status` (e.g. what was measured). */
  status_note?: string
  /**
   * How the host activates this mode at session start:
   *   - "bin_args" (default) — apply via this mode's `bin_args_prepend` /
   *     `bin_args_append` / `env`, composed into argv/env at spawn time.
   *     Preserves every existing adapter's behavior unchanged.
   *   - "config" — this CLI has no argv/env surface for mode selection;
   *     instead the mode id is forwarded to the ACP arm's `connect({mode})`
   *     and applied via `session/set_config_option` with `configId:"mode"`
   *     after `newSession` (e.g. opencode). `bin_args_prepend` /
   *     `bin_args_append` / `env` are ignored for a mode declaring this.
   * Omit → "bin_args".
   */
  apply?: "bin_args" | "config"
}

export type AgentCliOptionType = "boolean" | "integer" | "string" | "enum"

/**
 * AIP-45 option declaration — an independent typed knob. Multiple
 * options may be active per turn; each option's patch is independent
 * and applied in declaration order, AFTER mode patches.
 */
export interface AgentCliOption {
  id: string
  type: AgentCliOptionType
  description?: string
  /** Required when type === "enum". */
  enum?: string[]
  default?: boolean | number | string
  /** Inclusive lower bound when type === "integer". */
  min?: number
  /** Inclusive upper bound when type === "integer". */
  max?: number
  /**
   * Argv template prepended BEFORE the manifest's default `bin_args`
   * when the option has a non-default value. The literal token
   * `{value}` is replaced with the option's value (stringified). Use
   * for value-bearing global flags that must precede a subcommand
   * (e.g. hermes' `--skills {value}`).
   */
  bin_args_prepend?: string[]
  /**
   * Argv template appended when the option has a non-default value.
   * The literal token `{value}` is replaced with the option's value
   * (stringified). Use for value-bearing flags like `--model {value}`.
   */
  bin_args_template?: string[]
  /**
   * Argv appended when type === "boolean" AND value === true. Use for
   * bare flags like `--auto`.
   */
  bin_args_append_when_true?: string[]
  /**
   * Env vars to merge when the option has a non-default value. Values
   * may contain `{value}` for templating.
   */
  env?: Record<string, string>
  /**
   * Env keys to DELETE from the spawn env when the option has a
   * non-default value. Symmetric with `AgentCliMode.env_unset` and
   * applied at the same runtime env-merge point. Lets a single option
   * carry both the value it sets AND the credential it must displace —
   * e.g. a `base_url` option pointing at a third-party Anthropic-
   * compatible gateway should scrub the ambient `ANTHROPIC_API_KEY`
   * so it can't leak, without forcing the operator to also pick a
   * preset mode. The deletion runs before operator-supplied `opts.env`
   * is merged, so a caller can still re-inject a specific key if they
   * truly intend to.
   */
  env_unset?: string[]
}

/**
 * AIP-45 gateway-preset declaration — a backend an Anthropic/OpenAI-
 * compatible client can front, declared by the adapter that knows how to
 * drive it. The manifest authoring shape; the runtime normalizes it to a
 * `ProviderPreset` (via the catalog's merge seam) so adapter-declared
 * presets appear in `agentproto presets list` / `list_provider_presets`
 * alongside the built-in registry. Data-only — no adapter projection
 * (`env`/`env_unset`/`bin_args`) here; that stays in the adapter's modes
 * and options, same as the built-in presets are projected today.
 */
export interface AgentCliPresetDeclaration {
  /**
   * Stable preset id. SHOULD equal the mode id if the adapter projects
   * this preset as a mode (e.g. `moonshot`, `openrouter`). Catalog
   * dedupes built-in vs adapter-declared by id; an adapter-declared id
   * that collides with a built-in is ignored in favor of the built-in
   * (the registry is the source of truth for canonical providers).
   */
  id: string
  /** Human label for the catalog UI ("Moonshot (Kimi)"). */
  label: string
  /** Short description; surfaced in the catalog. */
  description?: string
  /** API schema flavor — selects which adapter family can consume it. */
  schemaFlavor: "anthropic" | "openai"
  /** Base URL the client hits. */
  baseUrl: string
  /**
   * Conventional env var holding this provider's API key
   * (e.g. MOONSHOT_API_KEY). Catalog status is derived from its presence
   * in the daemon's environment ("ready" vs "available").
   */
  keyEnv: string
  /**
   * Env vars to scrub when this preset is active. Optional at the
   * manifest level — an adapter that scrubs in code (like claude-sdk)
   * may omit it. The catalog does not surface `scrubEnv` to clients.
   */
  scrubEnv?: string[]
  /** Conventional default model id for this provider, if any. */
  defaultModel?: string
  /** Optional homepage/docs URL for the catalog UI. */
  homepage?: string
}

/**
 * Built-in continuation strategy ids. Future custom strategies require
 * a follow-up AIP that opens this enum. Keep this in lockstep with
 * `continuationStrategyId` in `HARNESS.schema.json`.
 */
export type ContinuationStrategyId =
  | "none"
  | "pinned-session"
  | "transcript"
  | "native-resume"

/**
 * AIP-45 continuation declaration — declares HOW prior turns reach the
 * CLI on subsequent invocations. Hosts MUST refuse to dispatch with a
 * strategy outside `supported`; the operator MAY override `default` via
 * `OPERATOR.runtime.config.continuation` provided the chosen id is in
 * `supported`.
 */
export interface AgentCliContinuation {
  default: ContinuationStrategyId
  supported: ContinuationStrategyId[]
  pinned_session?: AgentCliPinnedSessionTuning
}

/** Tuning for the `pinned-session` strategy. Ignored by other strategies. */
export interface AgentCliPinnedSessionTuning {
  /** How long an idle pinned session is kept alive before the driver
   *  closes it. Applies in addition to the CLI's own
   *  `session.idle_timeout_ms`. Default 1_800_000 (30 min). */
  idle_timeout_ms?: number
  /**
   * Composite key that uniquely identifies a pinned session. Default
   * `["conversation", "operator"]` — different conversations get
   * different child processes; one operator per conversation reuses
   * one process across turns.
   */
  key_scope?: ContinuationKeyScope[]
}

export type ContinuationKeyScope =
  | "conversation"
  | "operator"
  | "user"
  | "guild"
  | "workspace"

export interface AgentCliMcpBlock {
  command?: string
  args?: string[]
  transport: "stdio" | "http" | "sse"
  url?: string
}

export interface AgentCliRequires {
  os?: ("darwin" | "linux" | "windows")[]
  arch?: ("x64" | "arm64" | "x86" | "arm")[]
  min_disk_mb?: number
  min_memory_mb?: number
}

export interface AgentCliExample {
  goal: string
  prompt: string
  note?: string
}

/**
 * AIP-45 § Print protocol configuration.
 *
 * When `protocol: "print"`, this block declares the CLI's one-shot
 * headless surface so the print arm can construct the correct argv and
 * map the CLI's wire events to {@link StreamEvent}. Omit to use
 * Claude Code defaults (backward-compatible).
 */
export interface AgentCliPrintConfig {
  /**
   * How the prompt text is passed to the binary.
   * - absent / `"positional"` — appended as the last positional arg
   *   (Claude: `claude --print ... <prompt>`).
   * - a string — passed as `--<prompt_flag> <text>` before any trailing
   *   positional args (Mastra Code: `--prompt`).
   */
  prompt_flag?: string
  /**
   * Output format flags appended before the prompt. Defaults to
   * `["--output-format", "stream-json"]` (Claude Code).
   *
   * Mastra Code uses `["--output", "jsonl"]`.
   */
  output_format?: string[]
  /**
   * Extra flags inserted between `output_format` and the prompt.
   * Claude Code uses `["--no-interactive"]`; Mastra Code omits this.
   */
  pre_prompt?: string[]
  /**
   * Resume / continue flag for reattaching to a prior session.
   *
   * Claude:  `{ flag: "--resume", kind: "value" }`
   * Mastra:  `{ flag: "--continue", kind: "boolean" }` — OR
   *          `{ flag: "--thread", kind: "value" }` for explicit thread id
   */
  resume?: {
    flag: string
    /** "value" = `--flag <sessionId>`, "boolean" = `--flag` (bare). */
    kind: "value" | "boolean"
  }
  /**
   * Which event taxonomy the CLI emits on stdout (JSONL / stream-json).
   * The print arm picks the matching event mapper.
   *
   * - `"claude-stream-json"` (default) — Claude Code's
   *   `--output-format stream-json` taxonomy.
   * - `"mastra-jsonl"` — Mastra Code's `--output jsonl` taxonomy
   *   (`AgentControllerEvent` shapes).
   * - `"antigravity-stream-json"` — Google Antigravity's (`agy`)
   *   `--output-format stream-json` taxonomy. Superficially it mirrors
   *   Claude Code's headless flag surface (`-p`, `--output-format
   *   stream-json`, `--continue`), but the WIRE events do NOT: each line
   *   is discriminated by an `event` field ("init" | "step_update" |
   *   "result"), the payload is nested under a matching key, and the
   *   session id is a nested `conversation_id` — so it needs its own
   *   mapper, not the Claude one.
   * - `"jcode-ndjson"` — jcode's `run --ndjson` taxonomy. Lines are
   *   discriminated by a `type` field ("start" | "text_delta" |
   *   "tool_start" | "tool_input" | "tool_exec" | "tool_done" |
   *   "tokens" | "done" | connection noise), with tool arguments
   *   streamed as JSON-string `tool_input` deltas between `tool_start`
   *   and `tool_exec`.
   */
  event_schema?: "claude-stream-json" | "mastra-jsonl" | "antigravity-stream-json" | "jcode-ndjson"
}

/**
 * How a spawn's ROUTE (billing endpoint / gateway) relates to the chosen
 * model — the UI-facing route-choice axis a capability-derived spawn
 * drill-down dispatches off (AIP-45 launch-menu drill-down, WP1). See
 * {@link AgentCliDefinition.routeSelection}.
 */
export type AgentCliRouteSelection = "free" | "derived-from-model"

export interface AgentCliDefinition {
  name: string
  id: string
  description: string
  version: string
  bin: string
  bin_args?: string[]
  /**
   * Static environment variables always merged into the spawn env,
   * before any mode/option env patch (so those can still override).
   * The always-on counterpart to `modes[].env` / `options[].env`, which
   * only apply when the corresponding mode/option is selected. Primary
   * user is a generic ACP agent (`acpHandleFromSpec`) whose whole config
   * surface is bin + args + env; a native adapter can use it too for env
   * that should apply on every spawn regardless of mode.
   */
  env?: Record<string, string>
  install: AgentCliInstallMethod[]
  version_check: AgentCliVersionCheck
  /**
   * For a wrapper that ships its own copy of a CLI: how to find the one the
   * user installed. A spawn on the CLI's own stored login
   * ({@link AgentCliAuthSubscription.nativeLogin}) runs that one instead; see
   * `user-program.ts`.
   */
  userProgram?: AgentCliUserProgram
  /**
   * How `agentproto harness upgrade <slug>` updates the INSTALLED harness
   * binary on this machine — latest-version source + in-place upgrade argv
   * (+ optional rollback). Absent when there is nothing safe for agentproto
   * to run locally (no global npm install, or a npx pin that lives in
   * `bin_args` instead). Read-only surfaces (`harness outdated`) fall back to
   * the pin rule, then to "unknown" — never a guess. See
   * {@link AgentCliUpgrade}.
   */
  upgrade?: AgentCliUpgrade
  /** AIP-29 § Setup — post-install configuration pipeline. Optional. */
  setup?: AgentCliSetupStep[]
  auth?: AgentCliAuth
  /**
   * FIXED billing provider for a single-provider adapter (`claude-code` /
   * `claude-sdk` → `"anthropic"`, `codex` → `"openai"`, `hermes` →
   * `"openrouter"`). A `CatalogProvider` id (typed as `string` here to keep
   * this generic AIP-45 doctype decoupled from `@agentproto/model-catalog` —
   * the runtime resolver validates it against the catalog and derives the
   * api-key env via `providerEnvVar`). Omitted for by-model routers, whose
   * provider the resolver derives from the requested model
   * (`getModelProvider`). Consumed by the runtime billing-auth resolver, NOT
   * by this driver (which stays mechanical).
   */
  provider?: string
  /**
   * Declares that this adapter supports `subscription` billing mode and how
   * (which env var to set + what to scrub). Presence = supported; absence
   * means a `subscription` request is rejected with `unsupported_auth_mode`.
   * A SINGLE surface for a fixed/single-provider subscription (claude-code),
   * or an ARRAY of surfaces for an adapter with more than one native OAuth
   * login (mastracode: both an anthropic and an openai `provider`-scoped
   * entry) — the runtime matches the spawn's resolved provider against each
   * entry's `provider` scope (see `subscriptionSurfaceFor` in
   * `@agentproto/runtime`'s `spawn-defaults.ts`). See
   * {@link AgentCliAuthSubscription}.
   */
  authSubscription?: AgentCliAuthSubscription | AgentCliAuthSubscription[]
  /**
   * Declares how THIS adapter receives a GATEWAY-routed bearer credential —
   * distinct from a gateway preset's own `keyEnv`
   * (`@agentproto/provider-presets` — the var the OPERATOR's `providers.json`
   * store is keyed under) and from {@link authSubscription}'s `setEnv` (this
   * adapter's OWN native/subscription bearer, unrelated to a third-party
   * gateway). When a `route.gateway` preset/custom route resolves AND this is
   * declared, the runtime's `resolveAuthSpec` injects the resolved gateway
   * credential into `setEnv` here INSTEAD of the preset's `keyEnv` — e.g.
   * claude-code/claude-sdk read a gateway bearer via `ANTHROPIC_AUTH_TOKEN`
   * (the Anthropic SDK's `Authorization: Bearer` var), never a preset's own
   * conventional key-env name (`OPENROUTER_API_KEY`, `MOONSHOT_API_KEY`, …).
   * Omit when the adapter reads a gateway credential directly off the
   * preset's own `keyEnv` (e.g. hermes, which genuinely reads
   * `OPENROUTER_API_KEY`) — the fix is adapter-driven, never a blanket
   * rename of every adapter's gateway var.
   */
  gatewayAuth?: { setEnv: string }
  /**
   * True when the adapter's api-key auth is derived from the requested model
   * rather than a fixed `provider` (e.g. `pi`, `opencode`). When set, the
   * runtime resolver allows `"api-key"` mode on the model-derived direct
   * endpoint and includes it in eligibility manifests for by-model routers.
   */
  modelDerivedApiKey?: boolean
  /**
   * How this adapter's spawn ROUTE (billing endpoint / gateway) relates to
   * the chosen model — the UI-facing route-choice axis a capability-derived
   * spawn drill-down dispatches off (AIP-45 launch-menu drill-down, WP1):
   *
   *   - `"free"` (default) — the same model can take different routes; the
   *     route is an independent user choice. The Claude adapters route to a
   *     gateway by pre-wiring `ANTHROPIC_BASE_URL` through a mode, so e.g.
   *     `claude-opus-4-8` can go direct-Anthropic OR via any gateway.
   *   - `"derived-from-model"` — the endpoint falls out of the model id's
   *     own vendor prefix, so there is nothing independent to choose. A
   *     by-model router (`hermes`, `mastracode`, `pi`, `opencode`) reads the
   *     provider straight off the `<provider>/<id>` prefix; picking the model
   *     already fixes the route, so the connection step is a read-only badge
   *     rather than a choice.
   *
   * Absent ⇒ `"free"` (back-compat: an adapter that never declared this axis
   * keeps presenting a route choice). This is the ROUTE-CHOICE axis and is
   * DISTINCT from {@link modelDerivedApiKey} (the AUTH-derivation axis, #553):
   * an adapter can derive its route from the model without deriving its
   * api-key from it, and vice versa. Where both apply they agree — a
   * model-derived-auth by-model router is also route-derived.
   */
  routeSelection?: AgentCliRouteSelection
  /**
   * When the runtime billing-auth resolver ENGAGES credential injection:
   *   - `"when-configured"` (default) — only when an operator explicitly set
   *     `auth` (per-spawn or in `defaults.adapters.<slug>.auth`). Non-breaking:
   *     an adapter with no auth config runs ambient, unchanged.
   *   - `"always"` — every spawn, even with nothing configured (then it
   *     fails fast with `missing_auth_credential`). Only `claude-code` sets
   *     this, preserving its #312 fail-fast contract.
   */
  authEnforce?: "always" | "when-configured"
  sandbox: string | Record<string, unknown>
  /**
   * The CLI's own mutable state home (codex: `CODEX_HOME`, default
   * `~/.codex`). When the spawn is OS-confined (`fsZones` / `commandSandbox`),
   * `$HOME` is denied, so the driver points `env` at an isolated per-session
   * home (the host's `configDir` when given) and links only `share` back to
   * the real one. Unconfined spawns are untouched unless the declaration says
   * `isolate: "always"`. See `state-home.ts`.
   */
  stateHome?: AgentCliStateHome
  /**
   * Settings this CLI reads from the host's environment and keeps in an app's
   * session, which otherwise gets a closed list of system and network names, the
   * chosen credential and what the launch sets (see `app-session-env.ts`). Never
   * a secret.
   */
  appSessionEnv?: string[]
  /**
   * READ-only paths the CLI needs when its spawn is OS-confined
   * (`fsZones` / `commandSandbox`). The confinement denies `$HOME`, so a CLI
   * that reads its own GLOBAL config at startup dies before the protocol
   * handshake (opencode: `~/.config/opencode`, even when
   * `OPENCODE_CONFIG_CONTENT` is set). `~/…` anchors at the operator's home;
   * merged into `wrapAgentCliSpawn`'s `extraReadPaths`, never writes;
   * mutable state belongs in {@link stateHome}.
   */
  confinedReadPaths?: string[]
  /**
   * The CLI confines its own commands with an OS sandbox the daemon neither
   * builds nor sees (codex's Seatbelt profile), so the daemon's own
   * confinement (`commandSandbox`) is usually off for it. On macOS those
   * commands cannot reach the WindowServer, so the system Chrome app aborts
   * there. Declare it so the spawn still gets the headless-Chrome env and a
   * short instruction to use it (see `sandbox-chrome.ts`). The instruction
   * rides the {@link systemPrompt} channel: without one it is dropped (and a
   * warning says so at spawn).
   */
  ownSandbox?: boolean
  /**
   * The CLI talks to a server it starts itself on this machine (opencode: `serve --port 0`), so it cannot start when this
   * machine's own addresses are closed to it (`fsZones.localPorts`). The host then refuses the launch, with the reason.
   */
  needsLocalServer?: boolean
  /**
   * READ+WRITE paths the CLI needs when its spawn is OS-confined. A CLI whose
   * state lives in a fixed per-user directory it must both read and create
   * files in at startup (antigravity: `~/.gemini`, e.g. its installation id)
   * dies before the protocol handshake when `$HOME` is denied. Same token
   * syntax as {@link confinedReadPaths}; merged into `extraWritePaths`.
   * Grant the narrowest directory; per-session state belongs in
   * {@link stateHome}.
   */
  confinedWritePaths?: string[]
  /**
   * For a CLI whose own stored login beats an injected env credential
   * (opencode: the console account in `$XDG_DATA_HOME/opencode/opencode.db`
   * re-points its providers at the ACTIVE ORG on every start, ignoring
   * `OPENCODE_API_KEY`). On a spawn that injects a billing credential, `env`
   * is pointed at an empty per-session data home (`<configDir>/auth-data`) so
   * the stored login cannot override the credential the spawn was handed.
   * Never applied to ambient spawns or file-based (external) subscriptions.
   *
   * Tool caches known to derive from `env` (pnpm's store under
   * `$XDG_DATA_HOME`) are linked back to the operator's own location on an
   * unconfined spawn (see `shared-tool-caches.ts`). `disposable` lists the
   * CLI's own cache paths under that home (relative to it) that session GC may
   * delete once the session is dead; never list what a resume reads.
   */
  credentialDataHome?: { env: string; disposable?: string[] }
  /**
   * For a CLI that creates its own cache, settings and data directories at
   * startup (opencode). In an app's session the user's home is closed, so each
   * variable of `dirs` is pointed at that subdirectory of the session's own
   * directory, created before the spawn. The user's settings and login are then
   * neither read nor copied: {@link confinedReadPaths} is not granted, the
   * variables in `unset` are dropped from the daemon's environment, and a
   * session with no key of its own is refused before it starts. `disposable`
   * lists what session GC may delete, relative to the session's directory.
   * Sessions the user starts are unchanged. See `app-session-home.ts`.
   */
  appSessionHome?: { dirs: Record<string, string>; unset?: string[]; disposable?: string[] }
  /**
   * For a CLI that runs an auxiliary "small model" for background chores
   * (opencode: session titles / summaries) and otherwise picks one itself —
   * on OpenCode Zen a PAID one, even for a `-free` session. The driver pins it
   * to the session's model (or the `option`, when the spawn passes it) through
   * the CLI's inline JSON config env var, unless that inline config or the
   * user's own config files already set it. See `small-model.ts`.
   */
  smallModel?: AgentCliSmallModel
  /**
   * How this CLI takes extra system-prompt text for a session. Absent ⇒ no
   * channel (the runtime falls back to a first-prompt prefix + harness
   * warning). Consumed by the driver at spawn time; the runtime resolver
   * projects presence of this field onto `ResolvedAgentAdapter.
   * supportsSystemPrompt`.
   */
  systemPrompt?: AgentCliSystemPrompt
  /**
   * Inline JSON config this CLI needs only when the session runs with
   * `permissionHold` (a harness that exposes an interactive question tool
   * through the held-permission channel). The driver deep-merges `entries`
   * into the JSON object in `env` at spawn time, preserving keys already
   * present (for codex, its `developer_instructions` system prompt). Ignored
   * when `permissionHold` is off. A value that is not a JSON object is left
   * untouched and warned about.
   */
  permissionHoldConfig?: { env: string; entries: Record<string, unknown> }
  runner?: string | Record<string, unknown>
  protocol: AgentCliProtocol
  /** REQUIRED when protocol=acp. Workspace-relative ref to AIP-44 ACP.md. */
  acp?: string
  /** REQUIRED when protocol=mcp. */
  mcp?: AgentCliMcpBlock
  /** REQUIRED when protocol=proprietary. NPM package implementing AgentCliClient. */
  harness?: string
  /** OPTIONAL when protocol=print. Declares the one-shot CLI surface. */
  print?: AgentCliPrintConfig
  session?: AgentCliSession
  models?: AgentCliModels
  capabilities?: AgentCliCapabilities
  /** AIP-45 modes (mutually-exclusive operation profiles). */
  modes?: AgentCliMode[]
  /** AIP-45 options (independent typed knobs). */
  options?: AgentCliOption[]
  /**
   * AIP-45 gateway presets this adapter can drive. Adapter-declared
   * presets are merged into the provider-preset catalog
   * (`agentproto presets list` / `list_provider_presets`) alongside the
   * built-in registry, deduped by id (built-in wins on collision). Lets
   * an external adapter surface a gateway the built-in registry doesn't
   * know about without patching `@agentproto/provider-presets`.
   */
  presets?: AgentCliPresetDeclaration[]
  /** AIP-45 continuation policy (how prior turns reach the CLI). */
  continuation?: AgentCliContinuation
  requires?: AgentCliRequires
  examples?: AgentCliExample[]
  tags?: string[]
  /**
   * Marks this harness as deprecated. A launch still works; the spawn
   * surfaces a warning naming `replacedBy` (a harness id) and `message`.
   */
  deprecated?: { replacedBy: string; message?: string }
  metadata?: Record<string, unknown>
}

export type AgentCliHandle = Readonly<AgentCliDefinition>

/**
 * Connection options handed to a protocol arm by the runner. Sandbox
 * resolution + secrets injection happen *before* this point — the arm
 * receives a flat env map and a working dir.
 */
export interface AgentCliConnectOptions {
  cwd: string
  env: Record<string, string>
  abortSignal: AbortSignal
  /**
   * When set, the protocol arm reattaches to the agent's existing
   * session with this id (ACP `loadSession`, MCP equivalent, or argv
   * `--resume`) instead of starting a fresh one. The agent decides
   * the wire mechanics; the host is responsible for having stored the
   * id from a prior `connect → newSession`.
   *
   * Drives the `native-resume` continuation strategy. Arms that don't
   * support resume MAY ignore this field; the runner won't reject it
   * because per-protocol semantics aren't visible at this layer.
   */
  resumeSessionId?: string
  /**
   * MCP servers to mount into the agent's session at spawn time. For
   * the ACP arm these are forwarded verbatim into
   * `session/new.mcpServers` (and `session/load.mcpServers` on resume),
   * giving the child agent a scoped toolset the host chose — e.g. the
   * daemon's own orchestration gateway so a spawned agent can itself
   * spawn + supervise sub-agents. Arms that don't model MCP mounting
   * ignore this field.
   */
  mcpServers?: AcpMcpServer[]
  /**
   * Model to activate at session start. For the ACP arm this is
   * applied via `session/set_config_option` with `configId:"model"`
   * immediately after `newSession` — the ACP wrapper (claude-agent-acp)
   * does not forward CLI flags to the underlying claude process so
   * bin_args_template alone cannot change the model.
   */
  model?: string
  /**
   * Effort level to apply at session start. Effort is model-dependent:
   * the same label ("high", "xhigh", …) maps to different underlying
   * computation budgets per model, and the default differs by model
   * (e.g. Sonnet 4.6 / Opus 4.8 default to "high"; Opus 4.7 to
   * "xhigh"). Omit to keep the model's own default. Applied via
   * `session/set_config_option` with `configId:"effort"` on ACP arms.
   */
  effort?: string
  /**
   * Mode to activate at session start, for ACP arms whose CLI models
   * mode selection as a session config option rather than an argv/env
   * surface (`AgentCliMode.apply === "config"`, e.g. opencode). Applied
   * via `session/set_config_option` with `configId:"mode"` immediately
   * after `newSession`, best-effort like `model`/`effort`. Adapters that
   * apply mode via `bin_args`/`env` instead (claude-code) leave this
   * unset and are unaffected.
   */
  mode?: string
  /**
   * Extra system-prompt text for this session. Set for two channels:
   * `systemPrompt.via: "acp-meta"` (the ACP arm forwards it as
   * `_meta.systemPrompt = { append: text }` on BOTH `session/new` and
   * `session/load` — native-resume re-reads it on every cold spawn) and
   * `via: "argv"` on a `proprietary` arm, which composes its own argv and
   * pushes the manifest's flag here (pi's client). See
   * {@link AgentCliStartOptions.appendSystemPrompt} for the full contract;
   * the runtime only sets this for an adapter that declared a channel.
   */
  appendSystemPrompt?: string
  /**
   * Called on ANY adapter-process activity observed by the protocol
   * arm — incoming ACP `session/update` notifications (even ones that
   * don't translate into a `StreamEvent`) and outbound RPC calls
   * (`newSession`/`loadSession`/`prompt`/`cancel`/`setSessionConfigOption`).
   * Distinct from ring-buffer output: fires during long internal
   * tool-call chains where no `StreamEvent` reaches the host, so a
   * supervisor can tell "still working" apart from "gone quiet."
   * Arms that don't model a stdio JSON-RPC channel (proprietary
   * one-shots) MAY ignore this field.
   */
  onActivity?: () => void
  /**
   * When true, the ACP arm surfaces each `session/request_permission` as an
   * `agent-prompt` StreamEvent and HOLDS the RPC until the host calls
   * `respondPermission` — forwarded to the arm's
   * `createAcpProtocolArm({ permissionHold })`. Arms with no permission
   * surface (non-ACP) ignore it. Default false (auto-answer, unchanged).
   */
  permissionHold?: boolean
  /**
   * Native permission lines for this session (Claude Code's `permissions` block), computed by the daemon from its
   * rules. Sent in `_meta.claudeCode.options.settings` of `session/new` and `session/load`. Absent: the `_meta` is
   * unchanged. Arms that have no such channel ignore it.
   */
  nativeSettings?: NativeSettings
  /** Last word on the `_meta` of `session/new` and `session/load`; `undefined` sends none. ACP only; other arms ignore it. */
  sessionMeta?: (meta: Record<string, unknown> | undefined) => Record<string, unknown> | undefined
  /**
   * Turn-idle watchdog, forwarded verbatim to the ACP arm's
   * `createAcpClient({ turnIdleTimeoutMs })` (see
   * `@agentproto/acp/client`'s `AcpClientOptions.turnIdleTimeoutMs` for
   * the full contract). If a turn goes this many ms with no activity
   * signal and the underlying adapter call still hasn't resolved, the
   * arm synthesizes a `turn-end` event with `reason: "watchdog-timeout"`
   * instead of hanging forever. Undefined disables the watchdog. Arms
   * that don't model a stdio JSON-RPC channel MAY ignore this field.
   */
  turnIdleTimeoutMs?: number
}

/**
 * Result of a mid-session model-switch attempt — see
 * {@link AgentCliRuntimeSession.setModel}. Mirrors
 * `@agentproto/acp/client`'s `SetConfigOptionResult` (this package stays
 * decoupled from `@agentproto/acp`'s client subpath by not importing its
 * type, hence the structural duplicate) plus the applied model id, so a
 * caller can echo back exactly what took effect.
 */
export interface SetModelResult {
  applied: boolean
  /** The model id that took effect. Present only when `applied` is true. */
  model?: string
  /**
   * Present only when `applied` is false. Canonical values:
   *   - `"requires-restart"` — this adapter's `models.apply` is `"arg"`;
   *     the model is baked into argv at spawn time and cannot change on a
   *     live session.
   *   - `"not-supported"` — the protocol arm has no mid-session config
   *     surface (e.g. the print arm, or an ACP arm with no connected
   *     session yet).
   *   - anything else — the agent's own rejection detail, verbatim from
   *     `configOptionErrorDetail` (ACP `config` strategy) or the `/model`
   *     control-turn failure (`command` strategy).
   */
  reason?: string
}

/**
 * Result of a mid-session `setSessionMode` attempt — see
 * {@link AgentCliRuntimeSession.setSessionMode}. Same shape convention as
 * {@link SetModelResult}: `applied` + the value that took effect on
 * success, or a `reason` on failure. Never thrown — a mode switch the
 * wrapper rejects (unknown/stale mode id, no native mode registry) always
 * resolves structurally.
 */
export interface SetSessionModeResult {
  applied: boolean
  /** The mode id that took effect. Present only when `applied` is true. */
  modeId?: string
  /**
   * Present only when `applied` is false. Canonical values:
   *   - `"not-supported"` — the protocol arm has no `setSessionMode`
   *     surface at all (e.g. the print/proprietary arms, or a non-ACP
   *     wrapper with no native mode registry).
   *   - `"not-connected"` — the ACP arm has no live session yet.
   *   - anything else — the wrapper's own rejection detail (a mode id not
   *     in `availableModes`, or a stale/version-mismatched offer).
   */
  reason?: string
}

/**
 * Result of a mid-session `setEffort` attempt — see
 * {@link AgentCliRuntimeSession.setEffort}. Same shape convention as
 * {@link SetModelResult}/{@link SetSessionModeResult}: `applied` + the value
 * that took effect on success, or a `reason` on failure. Effort is a per-model
 * capability (SPEC §3.9) — a label the current model doesn't accept resolves
 * `{applied:false, reason}` best-effort, never thrown (SPEC risk R7).
 */
export interface SetEffortResult {
  applied: boolean
  /** The effort label that took effect. Present only when `applied` is true. */
  effort?: string
  /**
   * Present only when `applied` is false. Canonical values:
   *   - `"not-supported"` — the protocol arm has no `setConfigOption` surface
   *     at all (e.g. the print/proprietary arms, or an ACP arm with no
   *     connected session yet).
   *   - anything else — the wrapper's own rejection detail (an effort label
   *     the current model doesn't accept, or a stale/version-mismatched
   *     offer), verbatim from `configOptionErrorDetail`.
   */
  reason?: string
}

/**
 * Per-turn dispatch shape. Implemented by every protocol arm
 * (ACP, MCP, proprietary). The runner is the only call site for
 * these methods; consumers see {@link AgentCliSession} instead.
 */
export interface AgentCliClient {
  connect(opts: AgentCliConnectOptions): Promise<void>
  send(turnId: string, message: unknown): Promise<void>
  events(): AsyncIterable<StreamEvent>
  cancel(turnId: string): Promise<void>
  /**
   * Apply a session config option (e.g. `configId:"model"`) on the LIVE,
   * already-connected session — only the ACP arm implements this (its
   * connection exposes `session/set_config_option` mid-session); other
   * arms (print, proprietary) omit it, and `define-agent-cli.ts`'s
   * `setModel` treats its absence as `{applied:false,
   * reason:"not-supported"}`. Non-fatal: a server rejection resolves
   * `{applied:false, reason}` rather than throwing.
   */
  setConfigOption?(
    configId: string,
    value: string,
  ): Promise<{ applied: boolean; reason?: string }>
  /**
   * Switch this session's mode on the LIVE, already-connected session via
   * ACP `session/set_mode` — only the ACP arm implements this (its
   * connection exposes `setSessionMode` mid-session); other arms (print,
   * proprietary) omit it, and `define-agent-cli.ts`'s `setSessionMode`
   * treats its absence as `{applied:false, reason:"not-supported"}`.
   * Non-fatal: a rejection resolves `{applied:false, reason}` rather than
   * throwing — mirrors `setConfigOption`'s contract exactly.
   */
  setSessionMode?(
    modeId: string,
  ): Promise<{ applied: boolean; reason?: string }>
  /**
   * The wrapper's advertised session configuration options, captured at
   * connect time (`newSession`/`loadSession` response `configOptions`) —
   * see `@agentproto/acp/client`'s `AcpClientSession.availableConfigOptions`
   * for the full contract. Only the ACP arm populates this; other arms
   * leave it undefined (treated as empty by `define-agent-cli.ts`).
   */
  readonly availableConfigOptions?: SessionConfigOption[]
  /**
   * Set when the connect-time `model` apply was rejected by the ACP server
   * — the session is live but on the agent's own DEFAULT model, not the
   * requested one (see `@agentproto/acp/client`'s
   * `AcpClientSession.modelApplyRejection` for the full contract). Only the
   * ACP arm populates this; other arms leave it undefined. Read by
   * `define-agent-cli.ts` right after `connect()`: for a
   * `routeSelection:"derived-from-model"` adapter (opencode & co. — the
   * model id IS the route and the bill) a rejected explicit model is a
   * spawn-fatal misroute, not a cosmetic default.
   */
  readonly modelApplyRejection?: { requested: string; reason: string }
  /**
   * The wrapper's advertised session modes, captured at connect time
   * (`SessionModeState.availableModes`) — see `@agentproto/acp/client`'s
   * `AcpClientSession.availableModes`. Only the ACP arm populates this;
   * other arms leave it undefined.
   */
  readonly availableModes?: SessionMode[]
  /**
   * The mode id the wrapper reported as active at connect time
   * (`SessionModeState.currentModeId`). Only the ACP arm populates this.
   */
  readonly currentModeId?: string
  /**
   * Resolve a permission request parked by permission-hold mode — `requestId`
   * is the `toolCallId` carried on the `agent-prompt` StreamEvent that
   * surfaced it. Returns true when a matching parked request was found and
   * resolved. Implemented by the ACP arm and by proprietary arms that
   * raise `agent-prompt` themselves (e.g. `mastra-controller`); arms that
   * never park a request omit it.
   */
  respondPermission?(
    requestId: string,
    resolution: AcpPermissionResolution,
  ): boolean
  /**
   * Subscribe to events the agent emits while no turn is in flight (an
   * autonomous background-task wake, a late task lifecycle edge) — see
   * `@agentproto/acp`'s `AcpClientSession.onOutOfTurnEvent`. Returns an
   * unsubscribe function. Only the ACP arm implements this.
   */
  onOutOfTurnEvent?(listener: (event: StreamEvent) => void): () => void
  /**
   * Whether the agent accepts ACP steering (`_session/steering`,
   * advertised as `InitializeResponse._meta.steering.supported`). Read
   * after `connect()`. Only the ACP arm populates this.
   */
  readonly steeringSupported?: boolean
  /**
   * Inject `content` into the turn in flight — see `@agentproto/acp/client`'s
   * `AcpClientSession.steer` for the full contract (host-turn gate,
   * `idleBehavior:"promptRequired"`, never throws). Only the ACP arm
   * implements this.
   */
  steer?(content: unknown): Promise<SteerOutcome>
  close(): Promise<void>
  /**
   * The session id the protocol arm holds. Populated after `connect()`
   * resolves — for `newSession` calls it's whatever the agent assigned;
   * for `loadSession` (resume) calls it's the same id the host passed
   * in. Hosts persist this so a future cold start can resume.
   *
   * Empty string before connect or for protocols that don't have a
   * session concept (proprietary one-shots).
   */
  readonly sessionId?: string
  /**
   * Whether this arm's transport to the agent is still usable — a FRESH
   * read, never a cached flag (the ACP arm asks the SDK connection's own
   * abort signal). `true` before `connect()` resolves: nothing has died
   * yet, so "not connected" would be a lie.
   *
   * Only the ACP arm implements this; arms with no long-lived connection
   * (print — a fresh subprocess per turn; proprietary in-process) omit it,
   * and every caller treats absence as "no transport to lose."
   */
  isConnected?(): boolean
  /**
   * Subscribe to transport death — the push half of the liveness surface
   * whose pull half is {@link isConnected}. Fires at most once, and fires
   * synchronously if the transport is ALREADY gone when you subscribe, so a
   * host that only gets the handle after `connect()` can never miss it.
   *
   * Only the ACP arm implements this; arms with no long-lived connection
   * omit it (there is no transport to lose). Also fires on an orderly
   * `close()` — the "was this death expected?" judgement belongs to the
   * host, which knows whether it asked for the teardown.
   */
  onDisconnect?(listener: (err: Error) => void): void
  /**
   * Diagnostic hook — returns the last N lines of the child's stderr,
   * joined with newlines. Set by the runner after spawn; read by
   * `promptTurn` to enrich error events with process-level context.
   * Not part of the protocol; internal to the runner.
   */
  _stderrTail?: () => string
  /**
   * Live stderr subscription — the push half of {@link _stderrTail}. Set by
   * the runner after spawn; `promptTurn` subscribes for the duration of a
   * turn to surface provider errors that exist ONLY on stderr. Some ACP
   * servers (opencode) treat a provider 429/usage-cap as retryable and loop
   * internally, logging the reason to stderr while `session/prompt` never
   * resolves — the stderr line is the only evidence. Returns an unsubscribe
   * function. Not part of the protocol; internal to the runner.
   */
  _onStderrLine?: (listener: (line: string) => void) => () => void
}

/**
 * The runtime handle returned by `defineHarness` — call `.start()`
 * to spawn the binary and obtain a {@link AgentCliRuntimeSession}.
 */
export interface AgentCliRuntime {
  readonly definition: AgentCliHandle
  start(opts?: AgentCliStartOptions): Promise<AgentCliRuntimeSession>
}

export interface AgentCliStartOptions {
  cwd?: string
  env?: Record<string, string>
  signal?: AbortSignal
  /**
   * Per-turn runtime configuration — selects a manifest mode, sets
   * options, and picks the continuation strategy. Validated against
   * the manifest's declarations before spawn; unknown ids reject.
   */
  config?: RuntimeConfig
  /**
   * `config.options.model` is the manifest's `models.default`, filled in by
   * the host: nobody asked for it. When the CLI does not serve that id on this
   * machine (no key for its provider), the session starts on the CLI's own
   * default instead of being refused, and `modelApplyRejection` says so. Leave
   * unset for a requested model, which must apply or refuse the start.
   * Only for `models.apply: "config"`: a `/model` turn (`"command"`) answers in
   * free text, which cannot tell "not served" from any other failure, nor say
   * which model runs, so that path still refuses.
   */
  modelIsDefault?: boolean
  /**
   * Identity context the host hands to the continuation strategy.
   * The pinned-session strategy uses this to derive its session-pin
   * key (per `manifest.continuation.pinned_session.key_scope`); other
   * strategies may ignore. Hosts SHOULD always pass this when in a
   * conversation context — without it, pinning can't be keyed and
   * the strategy falls back to per-spawn behaviour.
   */
  turnCtx?: TurnContext
  /**
   * Reattach to an existing protocol session (ACP `loadSession`, MCP
   * equivalent, argv `--resume`) instead of spawning fresh. The
   * `native-resume` strategy populates this from the host's persisted
   * (turnCtx → sessionId) lookup. Other strategies leave undefined.
   * Forwarded verbatim to `protocolArm.connect({ resumeSessionId })`.
   */
  resumeSessionId?: string
  /**
   * Persistent location for the adapter's ISOLATED config dir (claude-code's
   * `CLAUDE_CONFIG_DIR`), replacing the default throwaway `mkdtemp` under
   * `os.tmpdir()`. The driver creates it (recursive) and seeds/re-asserts the
   * same isolation content either way — explicit empty `mcpServers` in
   * `.claude.json`, attribution suppression + permission mode in
   * `settings.json` — so this changes WHERE the isolation lives, never
   * WHETHER it applies. The point: the SDK's conversation store
   * (`projects/<cwd-slug>/<uuid>.jsonl`) lands somewhere a later respawn can
   * point back at, making `resumeSessionId` actually able to restore full
   * context after the adapter process was reaped (a temp dir dies with the
   * process's run; the transcript inside it is what native resume needs).
   * The daemon keys this per session lineage — see the runtime's
   * `SessionDescriptor.adapterConfigDir`. Adapters that don't isolate a
   * config dir ignore it.
   */
  configDir?: string
  /**
   * MCP servers to mount into the spawned agent's session. Threaded
   * through to `protocolArm.connect({ mcpServers })` → the ACP arm's
   * `session/new.mcpServers`. Lets the host inject a scoped toolset
   * (e.g. the daemon's orchestration gateway) at spawn time.
   */
  mcpServers?: AcpMcpServer[]
  /**
   * Called on any adapter-process activity (ACP JSON-RPC traffic in
   * either direction). Forwarded verbatim to
   * `protocolArm.connect({ onActivity })` — see
   * {@link AgentCliConnectOptions.onActivity} for the full contract.
   * Lets a host track session liveness independent of ring-buffer
   * output, e.g. during a long internal tool-call chain.
   */
  onActivity?: () => void
  /**
   * Turn-idle watchdog timeout in ms, forwarded to
   * `protocolArm.connect({ turnIdleTimeoutMs })` — see
   * {@link AgentCliConnectOptions.turnIdleTimeoutMs}. When omitted here,
   * `createAgentCliRuntime(...).start()` falls back to the manifest's
   * `session.turn_idle_timeout_ms` (if the adapter declares one), so a
   * host doesn't have to opt in per-call for an adapter that always
   * wants this protection.
   */
  turnIdleTimeoutMs?: number
  /**
   * How long this start may take (ms) before the process tree is stopped and
   * `start()` rejects. When omitted, falls back to the manifest's
   * `session.start_timeout_ms`, then to `DEFAULT_START_TIMEOUT_MS`. Must be
   * a positive integer; anything else rejects before the harness is spawned.
   */
  startTimeoutMs?: number
  /**
   * When true, the spawned session runs in permission-hold mode: the ACP arm
   * surfaces each permission request as an `agent-prompt` StreamEvent and
   * HOLDS the RPC until the host calls `respondPermission`. Forwarded to
   * `protocolArm.connect({ permissionHold })`. Default false (unchanged
   * auto-answer behaviour for every existing caller).
   */
  permissionHold?: boolean
  /**
   * Hold by rules, for a session that does not hold its permission requests (`permissionHold` keeps priority: when it
   * is true, everything is held as before and this look changes nothing). Each permission request first goes to this
   * look, which only says whether a rule speaks about it: `true` holds it (the daemon's rules judge it), `false`
   * leaves it to the answer the client always gave. A look that throws holds the request. Never a verdict.
   */
  rulesLook?: RulesLook
  /**
   * Under `permissionHold` only: a request this look says `true` for is released to the handler the mode would have used, not held. The daemon
   * says `true` for a question that only its own native line raised and that no rule speaks about. A look that throws keeps the request held.
   */
  holdRelease?: RulesLook
  /**
   * `"none"`: the harness runs without any of its own built-in tools (shell,
   * files, web, sub-agents) and keeps only `mcpServers`. `"web-search"`: it
   * keeps only its web search built-in tool. Applied on a new and on a resumed
   * session. A harness that cannot do it for sure rejects with
   * `NativeToolsUnenforceableError` before anything is started.
   */
  nativeTools?: "none" | "web-search"
  /** Native permission lines for this session, see `AgentCliConnectOptions.nativeSettings`. */
  nativeSettings?: NativeSettings
  /**
   * FULLY-RESOLVED billing-auth spec, computed by the runtime resolver
   * (`@agentproto/runtime`'s `spawn-defaults`/`session-spawn`) and applied
   * MECHANICALLY here — this driver does no provider lookup, mode selection,
   * or catalog import of its own. EXPLICIT credential selection, not
   * scrub-by-absence: the resolver already decided the mode (ordered
   * preference — subscription over api-key when a subscription credential is
   * present), the env var to SET (`setEnv`), the conflicting vars to SCRUB
   * (`unsetEnv`), and resolved the `credential` from a NAMED config/store
   * ref (never the ambient shell env).
   *
   * `createAgentCliRuntime(...).start()` ENGAGES this spec when
   * `enforce === "always"` OR `explicit === true`; on engage it deletes every
   * `unsetEnv` key (unless this spawn's own mode/option patch explicitly set
   * it) then SETS `setEnv = credential`. When engaged with no `credential`, it
   * FAILS FAST with `RuntimeConfigError` (`missing_auth_credential`) — never a
   * fallback to another or ambient credential. When absent (the resolver
   * produced no spec — e.g. a by-model adapter whose provider didn't resolve),
   * this driver injects nothing and runs ambient.
   */
  auth?: ResolvedAuthSpec
  /**
   * Decomposed posture axis (SPEC §3.4a) — what the agent may DO, in the
   * agentproto-canonical vocabulary (`"plan"`, `"accept-edits"`, `"bypass"`,
   * `"read-only"`, `"default"`). Applied at spawn-time via the adapter's
   * existing mechanism (e.g. claude-code's CLAUDE_CONFIG_DIR permission
   * settings, opencode's per-session OPENCODE_CONFIG_CONTENT `permission`
   * block — `opencode-permission.ts`), independently of a legacy
   * `config.mode`. When undefined, the
   * adapter spawns in its own default posture.
   */
  posture?: string
  /**
   * Decomposed contextProfile axis (SPEC §3.1) — what enters context. When it
   * matches a manifest-declared mode with `kind: "context"` (e.g. claude-code's
   * `"lean"`), that mode's env/argv patches are applied at spawn. Distinct from
   * both `posture` and legacy `config.mode` — each axis is independent.
   */
  contextProfile?: string
  /**
   * Absolute paths OUTSIDE `cwd` the adapter's workspace toolset may READ
   * (never write). Daemon-authored only (`spawnAgentSession` hands it down
   * for the exact AGENTS.md an inherited pointer prompt names). Threaded two
   * ways: onto the child env (`AGENTPROTO_ADDITIONAL_READ_PATHS`, for
   * adapters that build their own toolset from it) and onto the
   * `commandSandbox` confinement as extra READ paths — writes and sibling
   * reads stay denied either way. Adapters that can't model the grant
   * ignore it.
   */
  additionalReadPaths?: string[]
  /**
   * OS-level confinement for the spawned child itself (macOS Seatbelt /
   * Linux bubblewrap, `@agentproto/command-sandbox`) — confines the
   * adapter's own process tree, unlike `posture`/`contextProfile` which
   * only shape what the adapter is TOLD to do. This is a SEPARATE axis
   * from AIP-36 `sandbox` (the remote-box session provider,
   * `resolveSandboxProvider`/`SandboxProviderHandle` in
   * `@agentproto/runtime`): that boots a whole nested daemon on a
   * different machine/box; this wraps THIS host's spawn argv so even an
   * in-process Bash tool the ACP permission seam can't see is denied
   * out-of-workspace reads/writes (and, under `"strict"`, network).
   * Undefined ⇒ falls back to the workspace's `.agentproto/
   * command-sandbox.json` `adapterSpawn` key (see `wrapAgentCliSpawn`'s
   * doc), or stays unconfined if that's unset too — unchanged behaviour
   * for every caller that never engages this axis at all. `"workspace"`/
   * `"strict"` with no backend available for this platform is a
   * FAIL-CLOSED refusal to spawn, mirroring `command_execute`'s own
   * fail-closed contract in `@agentproto/runtime`'s `command-tools.ts` —
   * see `define-agent-cli.ts` / `print-arm.ts` for where this is applied.
   */
  commandSandbox?: SandboxMode
  /**
   * `"workspace"` limits what the confined process may WRITE to the cwd, the
   * granted extra write paths and the OS scratch dirs (Seatbelt otherwise only
   * closes `$HOME`); reads are unchanged. Only meaningful with an effective
   * `commandSandbox` of `"workspace"` / `"strict"`: with `"off"`, or with no
   * mode at all, the spawn is refused rather than the field ignored. Launch
   * request only: no config file can set or clear it.
   */
  commandSandboxWrites?: SandboxWriteScope
  /**
   * Absolute paths (or `~/…`) the confined process may neither read nor write,
   * whatever else opens them: the built-in toolchain reads (`~/Library/
   * Keychains`, `~/.config/gh`, …), the adapter's own grants and the extra read
   * paths. Last rule of the profile. Needs an effective `commandSandbox` of
   * `"workspace"` / `"strict"`; with `"off"` or no mode the spawn is refused.
   * Launch request only: no config file can set or clear it.
   */
  commandSandboxUnreadable?: string[]
  /**
   * Host-declared filesystem zones for an app boundary (`app_run` / app
   * workflow sessions). Engages the OS sandbox unconditionally (Seatbelt /
   * bwrap; fail-closed when no backend exists, and incompatible with
   * `commandSandbox: "off"`) and switches it to: cwd + `readOnly` readable,
   * only `writable` (plus toolchain/config scratch) writable, `hidden`
   * unreadable. See `SandboxZones` in `@agentproto/command-sandbox`.
   * For claude-code the writable zones are also registered as
   * `permissions.additionalDirectories` so the harness doesn't prompt for
   * writes the sandbox already allows.
   */
  fsZones?: AgentCliFsZones
  /**
   * The session belongs to an app: it gets a closed list of the host's
   * variables (see `app-session-env.ts`). Set on every machine, also where no OS
   * sandbox exists and `fsZones` is therefore absent; `fsZones` implies it.
   */
  appSession?: boolean
  /**
   * Keep the host repo's instruction files out of the session's context.
   * claude-code: every ANCESTOR directory of `cwd` gets its CLAUDE.md /
   * CLAUDE.local.md / .claude/CLAUDE.md / .claude/rules/** added to the
   * isolated `settings.json`'s `claudeMdExcludes` (the app's own CLAUDE.md,
   * in `cwd`, still loads), and the project's `.claude/settings.local.json`
   * is not read. Adapters with no such switch ignore this; the
   * caller is expected to warn (see `agentCliSupportsHostContextIsolation`).
   */
  isolateHostContext?: boolean
  /**
   * The exact command line the host wants run as a synchronous Claude Code
   * `PreCompact` hook (matcher `auto` only, timeout 30 s), e.g.
   * `agentproto hook pre-compact`. Written only for claude-code, into the
   * isolated `settings.json` rewritten at every spawn, so it never outlives
   * the spawn that asked for it. Never marked approved. Other adapters
   * ignore it.
   */
  preCompactCommand?: string
  /**
   * Claude Code permission ALLOW rules (`Bash(agentproto host stop-process:*)`)
   * written into the isolated `settings.json` as `permissions.allow`,
   * rewritten at every spawn so a grant never outlives the spawn that asked
   * for it. Host-authored only (`defaults.permissionGrants`). Other adapters
   * ignore it.
   */
  permissionAllow?: string[]
  /**
   * Extra system-prompt text for this session (an AIP-42 AGENT.md projection
   * that resolved a real channel — see {@link AgentCliDefinition.systemPrompt}).
   * Applied per the manifest's declared `systemPrompt.via`: `acp-meta` rides
   * the connect below (forwarded as ACP `_meta.systemPrompt.append` on both
   * `newSession` and `loadSession`); `inline-config` layers the text into its
   * env var BEFORE the child spawns; `argv` is appended to the child's own
   * args (or, for a `proprietary` arm that composes its own argv, handed to
   * the connect below); `env-file` writes the text to a file and points the
   * declared env var at it (before the child spawns). An adapter that
   * declares no `systemPrompt` ignores
   * this; the runtime is expected to have already fallen back to a
   * first-prompt prefix + harness warning in that case (never-silent).
   */
  appendSystemPrompt?: string
  /**
   * AIP-72 section 9 inject for an adapter declaring
   * `capabilities.memory.inject: "native-dir"`: the in-force items scoped
   * to this session, in digest order, and the same digest rendered for the
   * system prompt. The driver projects `items` into the harness's native
   * memory dir (claude-code: `<configDir>/memory`, see `native-memory.ts`)
   * when the session can read it; otherwise (auto memory off, a repo that
   * pins its own `autoMemoryDirectory`, a driver without the projection)
   * `digest` is appended to the system-prompt text instead. Never both.
   */
  memoryProjection?: AgentCliMemoryProjection
  /**
   * Switch the harness's own auto memory off for this session (claude-code:
   * `autoMemoryEnabled: false` in the isolated settings). The runtime sets it
   * only for a session that binds no AIP-72 memory, when the operator's
   * `memory.harnessAutoMemory` is `"off"`. Ignored when `memoryProjection` is
   * set (that session already has a captured native dir) and by drivers
   * without an auto memory.
   */
  disableNativeMemory?: boolean
  /**
   * Skill folders to deliver into this session's isolated config dir before
   * the child starts. Each `path` folder is copied to
   * `<adapterConfigDir>/<dir>/<alias>/`, where `dir` (and optional `env` naming
   * the dir for the child) come from the adapter manifest's
   * `metadata.sessionSkills` — the adapter OWNS the location so its harness
   * discovers the skills natively under the isolated home. Adapters that
   * declare no `metadata.sessionSkills` get NO delivery (the field is
   * ignored). Populated by the daemon from the skill-imports registry
   * (`@agentproto/runtime`'s `resolveSessionSkills`); `path` is the durable
   * imported copy, not the user's original folder. See
   * {@link AgentCliSessionSkill}.
   */
  sessionSkills?: AgentCliSessionSkill[]
}

/** One skill folder handed to a session — see
 *  {@link AgentCliStartOptions.sessionSkills}. */
export interface AgentCliSessionSkill {
  /** Directory name the skill is delivered under (`<dir>/<alias>/`). */
  alias: string
  /** Absolute path to the skill folder (must contain `SKILL.md`). */
  path: string
}

/** See `AgentCliCapabilities.nativeToolsOff`. */
export interface AgentCliNativeToolsOff {
  /** How it is done for this harness (`native-tools-off.ts`). */
  via: "claude-options" | "codex-config" | "opencode-config"
  /**
   * npm package → the exact version it was proven on. Holds the package
   * `bin_args` pins, and any dependency whose version npm chooses. A start on
   * another version is refused, so a version bump has to prove it again before
   * it changes this record: never edit it together with a pin alone.
   */
  provenOn: Readonly<Record<string, string>>
  /** Env vars that substitute the harness's program. One that is set ⇒ refused. */
  binaryEnv?: readonly string[]
  /**
   * Platforms where it is refused. An adapter whose `provenOn` names a
   * dependency lists `win32`: the installed version is not looked up there.
   */
  notOn?: readonly "win32"[]
  /**
   * Also proven to run with only its web search built-in tool, on the same
   * pinned versions. Absent ⇒ `web-search` is refused for this harness.
   */
  webSearch?: true
}

/** See {@link AgentCliDefinition.stateHome}. */
/** See {@link AgentCliDefinition.smallModel}. */
export interface AgentCliSmallModel {
  /** Env var carrying the CLI's inline JSON config (`OPENCODE_CONFIG_CONTENT`). */
  env: string
  /** Key in that config naming the small model (`small_model`). */
  key: string
  /** AIP-45 option id that pins it explicitly for one spawn; beats the user's config files. */
  option?: string
  /** Where the user may already set `key` — any hit leaves their choice alone. */
  userConfig?: {
    /** Files under the XDG config home (`$XDG_CONFIG_HOME`, else `~/.config`). */
    globalFiles?: string[]
    /** Env vars naming a config FILE (`OPENCODE_CONFIG`). */
    fileEnv?: string[]
    /** Env vars naming a config DIR, searched for `dirFiles` (`OPENCODE_CONFIG_DIR`). */
    dirEnv?: string[]
    /** Files looked up in every dir from the cwd to `/`, skipped when `projectDisableEnv` is set. */
    projectFiles?: string[]
    /** Files looked up in every dir from the cwd to `/` and in `$HOME`, always read. */
    dirFiles?: string[]
    /** Env var that makes the CLI skip `projectFiles` (`OPENCODE_DISABLE_PROJECT_CONFIG`). */
    projectDisableEnv?: string
  }
}

/**
 * How a CLI takes extra system-prompt text for a session — see
 * {@link AgentCliDefinition.systemPrompt}.
 */
export type AgentCliSystemPrompt =
  /** ACP `session/new` + `session/load` `_meta.systemPrompt = { append: text }`
   *  (claude-agent-acp). Sent on BOTH calls: claude-code's native-resume
   *  cold-spawns and calls `loadSession` every turn, and the wrapper re-reads
   *  `_meta.systemPrompt` there. */
  | { via: "acp-meta" }
  /** Layer into the CLI's inline JSON config env var. `shape: "file-list"` writes the text to
   *  `<session config dir>/agentproto-system-prompt.md` and appends its absolute path to the `key`
   *  array (opencode `instructions`); `shape: "text"` sets `key` to the text itself, joined with
   *  "\n\n" after any existing string value (codex `developer_instructions`). Other keys kept. */
  | { via: "inline-config"; env: string; key: string; shape: "file-list" | "text" }
  /** A CLI flag taking the text, passed on EVERY spawn incl. resume (pi `--append-system-prompt`). */
  | { via: "argv"; flag: string }
  /** Write the text to `<session config dir>/agentproto-system-prompt.md` (a private temp dir
   *  when no config dir, removed on close) and set `env` to the file's absolute path — for a
   *  harness that reads the text through its own env var (hermes' agentproto plugin reads
   *  `AGENTPROTO_SYSTEM_PROMPT_FILE`). `maxChars` documents the channel's budget (hermes:
   *  7500); the runtime checks it and falls back to a prefix + warning rather than the driver
   *  truncating. */
  | { via: "env-file"; env: string; maxChars?: number }

export interface AgentCliStateHome {
  /** Env var the CLI reads its home from (codex: `CODEX_HOME`). */
  env: string
  /** Default home relative to `$HOME` when `env` is unset (codex: `.codex`). */
  defaultDir: string
  /**
   * Which spawns get their own home. `"confined"` (default): only OS-confined
   * ones, see {@link AgentCliDefinition.stateHome}. `"always"`: every spawn,
   * for a CLI whose home is also its PROCESS boundary (hermes 1.x: one
   * background gateway per `HERMES_HOME` serves every client of that home with
   * the first client's env, so two sessions sharing a home share a system
   * prompt and credentials).
   */
  isolate?: "confined" | "always"
  /**
   * Entries (files or directories) of the real home symlinked into the
   * isolated one and granted read+write through the sandbox: the login file
   * (codex: `auth.json`), so auth works and a token refresh lands in the
   * operator's real login. An entry the real home lacks is skipped, and a real
   * directory the CLI created in its place is kept.
   */
  share?: string[]
  /** Same links, but granted READ only when the spawn is OS-confined: installed
   *  code and assets a confined agent must not be able to rewrite. */
  shareReadOnly?: string[]
  /**
   * Files written into the isolated home on every confined spawn, keyed by
   * name relative to it, overwriting what is there. Codex: a `config.toml`
   * with `project_root_markers = []`, so it treats the cwd as the project root
   * instead of walking up to the git root, which an app boundary hides (codex
   * aborts on the EPERM: "failed to load workspace requirements").
   */
  seed?: Record<string, string>
  /**
   * Cache paths of the isolated home, relative to it, that session GC may
   * delete once the session is dead: what the CLI rebuilds, never what a
   * resume needs. Recorded in the session cache manifest of every isolated
   * spawn the host gave a directory.
   */
  disposable?: string[]
  /**
   * Code-only (no manifest form): finish the isolated home before the CLI
   * starts, for what a link or a constant file cannot express, such as a
   * config derived from the operator's. Runs on every isolated spawn, after
   * `share` / `seed`. A rejection fails the spawn. Never log what it reads:
   * the real home holds credentials.
   */
  prepare?: (ctx: AgentCliStateHomeContext) => Promise<AgentCliStateHomePrepared | void>
  /**
   * Code-only: stop whatever the CLI left running in an isolated home once the
   * session's own process tree is gone (hermes 1.x: the background gateway).
   * Called when the session closes, when its start fails, and before a respawn
   * reuses the directory, so a leftover process never serves the new spawn with
   * the old env. Not called for a spawn whose directory a newer one took over.
   * Must act on that directory only, must be bounded in time, and is a no-op
   * when nothing runs there.
   */
  release?: (dir: string) => Promise<void>
}

/** What {@link AgentCliStateHome.prepare} works from. */
export interface AgentCliStateHomeContext {
  /** The isolated home (exists, mode 0700). */
  dir: string
  /** The operator's real home. May not exist. */
  realHome: string
  /** The env the CLI is about to be spawned with. */
  env: Readonly<Record<string, string>>
  /**
   * Env var names this spawn decided itself (resolved billing credential and
   * the vars scrubbed with it, mode/option env, the host's `env`), as opposed
   * to what it inherited. A dotenv file in the real home must not override
   * them in the CLI.
   */
  pinnedEnv: ReadonlySet<string>
}

export interface AgentCliStateHomePrepared {
  /** Extra env for the CLI. */
  env?: Record<string, string>
  /** Extra read-only sandbox grants (resolved paths). */
  readPaths?: string[]
}

/** Filesystem zones handed to the driver — see {@link AgentCliStartOptions.fsZones}. */
export interface AgentCliFsZones {
  readOnly: string[]
  writable: string[]
  hidden?: string[]
  unreadable?: string[]
  /** This machine's own addresses are closed except these ports (`SandboxZones.localPorts`). */
  localPorts?: number[]
}

/**
 * The resolved billing-auth spec the runtime hands the driver — see
 * {@link AgentCliStartOptions.auth}. Every field is pre-decided; the driver
 * only applies it.
 */
export interface ResolvedAuthSpec {
  /** The resolved billing mode (already ordered/validated by the runtime). */
  mode: "subscription" | "api-key"
  /** The resolved secret value for `mode`, or absent when nothing resolved
   *  (⇒ fail-fast on engage). Never read ambiently. */
  credential?: string
  /** Env var SET to `credential` on engage. Empty string for an
   *  {@link externalCredential} subscription (nothing is set). */
  setEnv: string
  /** File-based subscription (see `AgentCliAuthSubscription.external`): the CLI
   *  reads its OWN local-login file, so the driver injects NO credential — it
   *  only applies {@link unsetEnv} (the api-key scrub) and does NOT fail-fast on
   *  a missing `credential` (there deliberately is none). Money-safe: no bearer
   *  ever reaches an env var. Absent/false ⇒ today's inject-a-credential path. */
  externalCredential?: boolean
  /** `credential` was read out of the CLI's own stored login, which the CLI
   *  can use itself with this env (the adapter's
   *  `authSubscription.nativeLogin`): an unconfined spawn gets the env and
   *  not the credential. */
  nativeLogin?: { env: Record<string, string> }
  /** The directory holding the login an {@link externalCredential}
   *  subscription reads, when it is not the CLI's default home (a profile with
   *  its own Codex home). The driver points the adapter's `stateHome.env` at it,
   *  so an unconfined spawn runs in it and a confined spawn links its
   *  `share`d login file from it. Ignored when the adapter declares no
   *  `stateHome`. Not a credential: a path. Never forwarded to a box. */
  loginHome?: string
  /** BOX-LOGIN BRIDGE marker (see `AgentCliAuthSubscription.boxLogin`): the
   *  host already uploaded a REDACTED copy of this login's file into the box
   *  before the spawn, so the missing-credential fail-fast is satisfied by
   *  that FILE rather than by an injected bearer (an external surface never
   *  has one). Carries no token — the file is already on the box's own
   *  filesystem. Absent/false ⇒ today's fail-loud behavior, unchanged. */
  loginFile?: boolean
  /** Conflicting billing-credential (and, in native mode, gateway-hygiene)
   *  env vars DELETED on engage — unless this spawn's own mode/option patch
   *  explicitly set the key. */
  unsetEnv: string[]
  /** True when an operator explicitly configured `auth` (per-spawn or in
   *  `defaults.adapters.<slug>.auth`) — half the engage condition. */
  explicit: boolean
  /** The adapter's enforcement policy — the other half of engage. */
  enforce: "always" | "when-configured"
  /** True when NEITHER subscription nor api-key had any credential
   *  available and `mode` above is an arbitrary fallback pick, not a real
   *  signal. The fail-fast message reads this to enumerate BOTH auth paths
   *  instead of presenting the fallback mode as though it were chosen. */
  neitherConfigured?: boolean
  /** Non-authenticating hint: true when `providers.json` has a key for the
   *  resolved provider that's currently being ignored for want of a
   *  `defaults.adapters.<slug>.auth` block. Never used to authenticate —
   *  only read by the fail-fast message. */
  ignoredApiKeyInStore?: boolean
  /** Present ONLY when the runtime resolved an explicit gateway route (a
   *  preset/custom route) — the `base_url` it also routes into the adapter's
   *  base_url option. Its PRESENCE is the driver's signal that this api-key
   *  credential is COUPLED to that gateway base_url (they were resolved
   *  together), so billing-auth must engage even though ANTHROPIC_BASE_URL is
   *  already in the spawn env — distinguishing it from a base_url set MANUALLY
   *  via option with a native credential (no baseUrl), where engaging would
   *  leak a native credential to a foreign host. Never set for native/
   *  subscription specs. The driver reads only its presence, not its value
   *  (the value reaches the child via the base_url option). */
  baseUrl?: string
  /** Extra env set verbatim (after {@link setEnv}) when a credential is
   *  injected — a source-backed profile that needs more than one variable
   *  (a pinned sub-account: the token AND the provider's scoping config). */
  extraEnv?: Record<string, string>
  /** `false` opts out of the adapter's `credentialDataHome` isolation for this
   *  spawn. Omitted ⇒ the adapter's declaration applies. */
  isolateDataHome?: boolean
}

/**
 * Operator-side runtime configuration. Mirrors the `runtime.config`
 * block in AIP-9 OPERATOR.md. Every field is optional; omitted fields
 * fall back to the manifest's declared defaults.
 */
export interface RuntimeConfig {
  /** Manifest-declared mode id. Unknown ids reject at validation time. */
  mode?: string
  /** Manifest-declared option ids → values. Type / enum / bound checked. */
  options?: Record<string, boolean | number | string>
  /** Continuation strategy id. Must be in `manifest.continuation.supported`. */
  continuation?: ContinuationStrategyId
}

/**
 * Identity scope for continuation key derivation. The host populates
 * the fields it knows; the pinned-session strategy's `key_scope` array
 * picks which to actually combine. Missing fields the scope asked for
 * downgrade the strategy to per-spawn behaviour with a console warning
 * (rather than silently colliding pins across operators / conversations).
 */
export interface TurnContext {
  conversation?: string
  operator?: string
  user?: string
  guild?: string
  workspace?: string
}

export interface AgentCliRuntimeSession {
  readonly sessionId: string
  /** See {@link AgentCliProgram}. Absent for an adapter without `userProgram`. */
  readonly program?: AgentCliProgram
  /**
   * OS-level process id of the spawned child, when the runtime owns a
   * real subprocess (every current arm — ACP, print — does). Lets a
   * host compute a cheap `processAlive` liveness check
   * (`process.kill(pid, 0)`) without adapter-specific forensics.
   * Undefined for a future arm with no owned process (e.g. a
   * WebSocket transport).
   */
  readonly pid?: number
  /**
   * Set when the connect-time model apply was rejected by the ACP server, and
   * the adapter is NOT a `derived-from-model` one (those refuse the spawn
   * outright). The session is live on the adapter's own default model. Hosts
   * record this on the session descriptor so it stops claiming the requested
   * model. See `@agentproto/acp/client`'s `AcpClientSession.modelApplyRejection`.
   */
  readonly modelApplyRejection?: { requested: string; reason: string }
  /**
   * Whether the adapter's transport is still usable, read FRESH at call
   * time. The pull half of the transport-liveness surface (the push half is
   * {@link AgentCliStartOptions.onDisconnect}) and the answer to a question
   * `pid` cannot: the wrapper process can be alive and reported by
   * `process.kill(pid, 0)` while its stdio JSON-RPC stream is closed, at
   * which point every RPC rejects with "ACP connection closed" and the
   * session is dead in every way that matters.
   *
   * `true` before anything has died, and for arms that hold no long-lived
   * connection at all (the print arm re-spawns per turn — there is no
   * transport to lose between turns). A host must therefore treat only an
   * explicit `false` as evidence of death, never the absence of `true`.
   */
  isConnected?(): boolean
  /**
   * Subscribe to transport death — the push half of the surface whose pull
   * half is {@link isConnected}. Fires at most once, and SYNCHRONOUSLY if
   * the transport already died before you subscribed, so a host that wires
   * this up after `start()` resolves cannot miss a connection that failed in
   * between.
   *
   * Fires for an orderly `close()` too: only the host knows whether it asked
   * for the teardown, so the "was this expected?" judgement stays there (the
   * daemon makes it by refusing to crash-mark a row that isn't `running`).
   * Absent for arms with no long-lived connection.
   */
  onDisconnect?(listener: (err: Error) => void): void
  send(message: unknown): AsyncIterable<StreamEvent>
  cancel(): Promise<void>
  /**
   * Resolve a permission request parked by permission-hold mode (see
   * `AgentCliStartOptions.permissionHold`). Delegates to the protocol arm's
   * `respondPermission`; returns true when a matching parked request was
   * resolved. Absent for arms that don't model held permissions.
   */
  respondPermission?(
    requestId: string,
    resolution: AcpPermissionResolution,
  ): boolean
  /**
   * Subscribe to events the agent emits while no turn is in flight —
   * Claude Code's autonomous wake when a background task settles, and the
   * AIR `asyncTasks` lifecycle (`background-task` events) that precedes it.
   * Delegates to the protocol arm; absent for arms that can't produce them.
   * Returns an unsubscribe function.
   */
  onOutOfTurnEvent?(listener: (event: StreamEvent) => void): () => void
  /** Whether this session's agent accepts steering — delegates to the
   *  protocol arm; absent for arms that can't steer. */
  readonly steeringSupported?: boolean
  /** Steer the turn in flight — delegates to the protocol arm's `steer`
   *  (see {@link SteerOutcome}); absent for arms that can't steer. */
  steer?(content: unknown): Promise<SteerOutcome>
  /**
   * Switch the active model on this LIVE, already-running session,
   * honoring the manifest's `models.apply` strategy:
   *   - `"config"`  — `session/set_config_option(configId:"model")` on the
   *     retained ACP connection (via the arm's `setConfigOption`).
   *   - `"command"` — the same `/model <id>` control turn `models.apply:
   *     "command"` uses at spawn time (`applyModelCommand`), drained and
   *     checked for a switch acknowledgement.
   *   - `"arg"`     — always `{applied:false, reason:"requires-restart"}`:
   *     this CLI takes its model as a spawn-time argv token, so a live
   *     switch is impossible without restarting the session.
   * Always resolves — never throws and never kills the session, even when
   * the underlying agent rejects the request. See {@link SetModelResult}
   * for the full reason vocabulary.
   */
  setModel(modelId: string): Promise<SetModelResult>
  /**
   * Switch the active mode on this LIVE, already-running session via ACP
   * `session/set_mode` (SDK `setSessionMode`) — the native-posture
   * counterpart to `setModel`, a distinct axis (SPEC §3.4a: posture comes
   * from the harness's own mode registry, not a manifest mode list).
   * Always resolves — never throws and never kills the session, even when
   * the wrapper rejects the request (unknown mode id, no native mode
   * registry). Resolves `{applied:false, reason:"not-supported"}` for any
   * arm that doesn't implement `AgentCliClient.setSessionMode` (print,
   * proprietary, or a non-ACP wrapper with no mode surface). See
   * {@link SetSessionModeResult} for the full reason vocabulary.
   */
  setSessionMode(modeId: string): Promise<SetSessionModeResult>
  /**
   * Switch the reasoning/compute budget on this LIVE, already-running session
   * via ACP `session/set_config_option(configId:"effort")` — the effort-axis
   * counterpart to `setModel`'s `"config"` strategy (SPEC §4.2, build step 5).
   * Effort is model-dependent (SPEC §3.9): the same label maps to a different
   * budget across models and some labels are model-gated (opus offers
   * `ultracode`, haiku doesn't), so a value the current model rejects resolves
   * `{applied:false, reason}` best-effort (SPEC risk R7) rather than throwing.
   * Resolves `{applied:false, reason:"not-supported"}` for any arm with no
   * `setConfigOption` surface (print, proprietary, non-ACP). Always resolves —
   * never throws and never tears down the session. See {@link SetEffortResult}
   * for the full reason vocabulary.
   */
  setEffort(effort: string): Promise<SetEffortResult>
  /**
   * The wrapper's advertised session configuration options, captured once
   * at connect time (SPEC §3.9 capability read-surface) — the per-model
   * value lists a caller can resolve BEFORE attempting to apply a
   * model/effort value, instead of discovering the accepted vocabulary
   * only by catching a `setModel`/`setConfigOption` rejection. Empty
   * (`[]`) for arms that don't populate `AgentCliClient.
   * availableConfigOptions` (print, proprietary). Snapshot at connect
   * time; not live-updated by a later `setModel`/`setSessionMode` call.
   */
  readonly availableConfigOptions: SessionConfigOption[]
  /**
   * The wrapper's advertised session modes (SDK `SessionModeState.
   * availableModes`), captured at connect time. Empty (`[]`) when the
   * wrapper has no native mode registry, or for arms that don't populate
   * `AgentCliClient.availableModes` — the read-surface signal a caller
   * uses to fall back to a portable/prompt-injected posture instead of a
   * native `setSessionMode` switch.
   */
  readonly availableModes: SessionMode[]
  /**
   * Canonical postures this adapter enforces as a real boundary at
   * spawn/restart through its own isolated config, even when no advertised
   * mode matches (claude-code: `permissions.defaultMode`; opencode: a
   * per-session `permission` block) — see `spawnEnforcedPostures` in
   * `define-agent-cli.ts`. Absent when the adapter has none.
   */
  readonly spawnEnforcedPostures?: readonly string[]
  /**
   * The mode id the wrapper reported as active at connect time. Undefined
   * when the wrapper advertised no mode state.
   */
  readonly currentModeId: string | undefined
  close(): Promise<void>
}
