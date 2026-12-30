/**
 * @agentproto/adapter-claude-code — AIP-45 adapter for Anthropic's
 * Claude Code via the @agentclientprotocol/claude-agent-acp wrapper.
 */

import {
  createAgentCliRuntime,
  defineHarness,
  type AgentCliHandle,
  type AgentCliRuntime,
} from "@agentproto/harness"
import { ANTHROPIC_CORE_SCRUB_ENV } from "@agentproto/provider-presets"
import {
  listNativeModelIds,
  listOpencodeAnthropicModelRefs,
  DEFAULT_ANTHROPIC_MODEL,
} from "@agentproto/model-catalog/llm"
import { claudeCodeNativeHooks } from "./native-hooks.js"

// Cloud-provider redirect toggles that must be scrubbed alongside the core
// ANTHROPIC_API_KEY whenever the claude binary is pointed at a non-Anthropic
// gateway — a leftover toggle would override ANTHROPIC_BASE_URL and silently
// route back to Bedrock/Vertex/etc. The core ANTHROPIC_API_KEY scrub itself
// is sourced from @agentproto/provider-presets (the single source of truth for
// gateway facts), so a new native-Anthropic credential env var added there is
// picked up here automatically. Shared by the moonshot/openrouter modes and
// the base_url option.
const CLAUDE_CODE_CLOUD_TOGGLES: string[] = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_MANTLE",
  "CLAUDE_CODE_USE_GATEWAY",
]
const CLAUDE_CODE_GATEWAY_ENV_UNSET: string[] = [
  ...ANTHROPIC_CORE_SCRUB_ENV,
  ...CLAUDE_CODE_CLOUD_TOGGLES,
]

// Native-Anthropic model menu, derived from the catalog's own synced
// `/v1/models` listing (see `listNativeModelIds` — never a hand-typed id
// list, see agentproto#186 / the removal note below for why that used to
// be one). An id landing here the moment Anthropic publishes it is the
// whole point: no PR needed for the next model. Nothing is known to need
// hiding today, so the denylist starts empty — it exists purely as the
// one sanctioned manual override (a specific id we've vetted and want
// OFF this adapter), never as a stand-in for a hand-typed allowlist.
const NATIVE_ANTHROPIC_DENYLIST = new Set<string>([])
const NATIVE_ANTHROPIC_MODELS = listNativeModelIds("anthropic")
  .filter(id => !NATIVE_ANTHROPIC_DENYLIST.has(id))
  .map(id => ({ id, provider: "anthropic" as const }))

// OpenCode Go / OpenCode Zen, both fronted through their Anthropic-compatible
// gateway presets (`opencode-go` / `opencode` in @agentproto/provider-presets).
// Derived, not hand-typed, and deliberately NOT the endpoints' full lineups:
// each endpoint serves three wire surfaces behind one base URL and only the
// `/v1/messages` subset is reachable from the claude binary, so the menu comes
// from the catalog's generated per-model surface discriminator
// (`listOpencodeAnthropicModelRefs`). Zen's subset is the entire Claude family
// — the valuable path here, since it drives this very harness on real Claude
// models against a Zen balance. Go's is four ids (minimax-m2.5/m2.7/m3,
// qwen3.8-flash). The refs carry NO `@route` suffix: for these endpoints the
// route IS the id's leading segment (`opencode/claude-sonnet-4-6`), which is
// what the catalog keys and what `modelIdPrefixProvider` reads.
const OPENCODE_ANTHROPIC_MODELS = [
  ...listOpencodeAnthropicModelRefs("opencode-go").map(id => ({
    id,
    provider: "opencode-go" as const,
  })),
  ...listOpencodeAnthropicModelRefs("opencode").map(id => ({
    id,
    provider: "opencode" as const,
  })),
]

export const claudeCode: AgentCliHandle = defineHarness({
  name: "claude-code",
  id: "claude-code",
  description:
    "Anthropic's Claude Code wrapped as an ACP agent via @agentclientprotocol/claude-agent-acp. Spawned via `npx -y @agentclientprotocol/claude-agent-acp` and driven over stdio JSON-RPC.",
  version: "0.1.0",
  bin: "npx",
  // Pinned for reproducibility. 0.106.0 bundles @anthropic-ai/claude-agent-sdk
  // 0.3.322 = Claude Code 2.1.322, the FLOOR for claude-fable-5-2 (the 0.81.2
  // pin shipped CC 2.1.280, which rejects it outright: "API Error: 400 …
  // does not support this model; version 2.1.290 or newer is required" — a
  // spawn-time failure, not a silent fallback). The one ⚠ BREAKING entry
  // between 0.81.2 and 0.106.0 (0.103.0, "serve ACP v2 … remove the v1
  // bridge") sounds like it should break us — we drive this wrapper as a
  // spawned ACP server over stdio at protocolVersion 1 (`PROTOCOL_VERSION_DEFAULT`
  // in `@agentproto/acp`'s client) — but it only removed the wrapper's
  // in-process v1 *library* bridge for embedders; the spawned ACP server
  // still negotiates `initialize` down to v1 for a v1 client. Verified with
  // `agentproto harness check claude-code` (initialize + session/new, no
  // tokens spent) before relying on a real spawn.
  bin_args: ["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"],
  install: [
    {
      method: "npm",
      package: "@agentclientprotocol/claude-agent-acp@0.120.1",
      global: true,
    },
  ],
  version_check: {
    // PRESENCE probe — must be local, not a registry query. `npm view` would
    // succeed on every networked machine, installed or not, making `install`
    // report "already installed" forever on a virgin box. This probes exactly
    // what install[] creates (the global npm package): exit 1 when absent.
    // npx wrinkle: the adapter also runs via `npx -y …` without any global
    // install, but that path doesn't need this verb — and this probe can
    // never report "installed" when nothing is on the machine.
    // Also probe the system npm prefix used by root/sudo installs (the
    // image may give the unprivileged user a different, writable prefix).
    cmd:
      "npm ls -g @agentclientprotocol/claude-agent-acp --depth=0 " +
      "|| npm ls -g --prefix /usr @agentclientprotocol/claude-agent-acp --depth=0",
    parse: "@agentclientprotocol/claude-agent-acp@(\\d+\\.\\d+\\.\\d+)",
    // Exact guard on the spawn pin (like codex), so the weekly pin bump moves
    // it with the pin and a stale global install reads as out of range.
    range: "=0.120.1",
    timeout_ms: 15_000,
  },
  // A session on the user's own login (see `authSubscription.nativeLogin`
  // below) runs the `claude` they installed, not the copy the Agent SDK ships.
  // `minVersion` is `minimumClaudeCodeVersion` in the pinned wrapper's
  // package.json: read it again when the pin above moves.
  userProgram: {
    bin: "claude",
    label: "Claude Code",
    env: "CLAUDE_CODE_EXECUTABLE",
    minVersion: "2.1.327",
    homeDirs: [".local/bin", ".claude/local"],
    install: {
      posix: "curl -fsSL https://claude.ai/install.sh | bash",
      win32: "irm https://claude.ai/install.ps1 | iex",
    },
    update: "claude update",
  },
  auth: {
    ref: "./SECRETS.md",
    state: { env: ["ANTHROPIC_API_KEY"] },
  },
  // Deterministic billing-auth (subscription vs api-key), resolved by the
  // runtime (@agentproto/runtime's resolveAuthSpec) and applied MECHANICALLY
  // by the driver. EXPLICIT credential selection, not scrub-by-absence: the
  // resolver SETS exactly one credential env var (from a named config/store
  // ref, never the ambient shell) and SCRUBS the conflicting one(s), so which
  // credential — and thus which billing — a spawn uses is *stated*, never
  // inferred from whatever the daemon's launching shell exported (the outage
  // this surface exists to prevent).
  //
  // provider "anthropic" ⇒ api-key mode SETS providerEnvVar("anthropic") =
  // ANTHROPIC_API_KEY (derived from the catalog, not re-listed here) and
  // scrubs the subscription-family creds (CLAUDE_CODE_OAUTH_TOKEN +
  // ANTHROPIC_AUTH_TOKEN). authEnforce "always" preserves #312: claude-code
  // engages on EVERY spawn and fails fast with no credential.
  //
  // authSubscription: with the local Claude Code login (`claude-code-oauth`),
  // Claude Code uses and renews that login itself (`nativeLogin`). Given a
  // token instead, "subscription" SETS CLAUDE_CODE_OAUTH_TOKEN to a bearer
  // token minted via `claude setup-token` (bills Max/Pro, not API credits) —
  // the var Claude Code documents for that token and the ONLY one that yields
  // the clean native claude.ai-login path. (The same token as
  // ANTHROPIC_AUTH_TOKEN authenticates but is treated as a generic override
  // that disables connectors — the degraded path, so it's a `conflictEnv` to
  // scrub, never the setEnv.) `conflictEnv` (ANTHROPIC_AUTH_TOKEN) is scrubbed
  // in BOTH modes; `unsetEnvAdd` (cloud toggles + ANTHROPIC_BASE_URL) only in
  // subscription (native) mode — matching #312's exact byte-for-byte scrub set
  // in each mode (asserted by the regression snapshot test). ANTHROPIC_API_KEY
  // is NOT listed in unsetEnvAdd because it derives from providerEnvVar and is
  // scrubbed as the non-set credential automatically.
  provider: "anthropic",
  // A model's route is an independent choice here: the gateway modes
  // (moonshot/openrouter/…) re-point ANTHROPIC_BASE_URL, so the same model
  // can go direct-Anthropic or via any gateway → free route selection.
  routeSelection: "free",
  authEnforce: "always",
  authSubscription: {
    setEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    conflictEnv: ["ANTHROPIC_AUTH_TOKEN"],
    unsetEnvAdd: [...CLAUDE_CODE_CLOUD_TOGGLES, "ANTHROPIC_BASE_URL"],
    // Every session runs in its own CLAUDE_CONFIG_DIR, where Claude Code would
    // look for a login of that dir and find none. An EMPTY value sends it back
    // to the default login (macOS Keychain, else ~/.claude/.credentials.json)
    // while everything else stays isolated. Checked on Claude Code 2.1.355
    // with `claude auth status`; re-check it when the pin above moves.
    nativeLogin: { env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: "" } },
  },
  // How this adapter receives a GATEWAY-routed bearer credential (D4) —
  // ANTHROPIC_AUTH_TOKEN, the SAME var as the `auth_token` option below
  // (env: { ANTHROPIC_AUTH_TOKEN: "{value}" }) and the one the claude binary
  // actually sends as `Authorization: Bearer`. Distinct from a gateway
  // preset's own `keyEnv` (OPENROUTER_API_KEY, MOONSHOT_API_KEY, …) — that's
  // merely where the operator's providers.json stores the key; the runtime's
  // resolveAuthSpec now injects the resolved credential HERE for a gateway
  // route instead, so it lands in a var the claude binary actually reads.
  gatewayAuth: { setEnv: "ANTHROPIC_AUTH_TOKEN" },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./claude-code-acp.ACP.md",
  session: {
    mode: "persistent",
    idle_timeout_ms: 1_800_000,
    context_carryover: true,
  },
  // Every id below is validated against the wrapper's live
  // `session/new` → configOptions[model] selector: the wrapper resolves
  // these (via its own `resolveModelPreference`) and rejects anything it
  // can't. That USED to be fatal — a rejected `session/set_config_option`
  // killed the whole spawn (agentproto#186) — which is why the native
  // Anthropic ids used to be a small hand-picked subset with stale entries
  // pruned by hand whenever the wrapper's own menu drifted. The apply is
  // now best-effort (see @agentproto/acp's `newSession`: a rejected model
  // is caught, logged, and recorded as `modelApplyRejection` — the session
  // continues on the agent's default rather than dying), so that risk is
  // gone and the native Anthropic ids below are derived from the catalog's
  // synced model list instead (`NATIVE_ANTHROPIC_MODELS`) — a model the
  // wrapper doesn't yet recognize just no-ops back to its default, it
  // doesn't take the spawn down with it.
  //
  // The gateway (Moonshot/OpenRouter/Requesty) models keep their `provider`
  // annotation but NO LONGER carry a `mode:` binding: the route to a gateway
  // is derived from the model catalog's `@route` route-identity, not an
  // adapter mode (SPEC §3.4a) — the gateway `modes[]` entries were deleted.
  // The claude binary still reaches those endpoints via the per-spawn
  // `base_url` / `auth_token` options (below) until the catalog route
  // apply-path lands.
  models: {
    default: DEFAULT_ANTHROPIC_MODEL,
    allowed: [
      // Native Anthropic — every id the catalog's own `/v1/models` sync
      // currently carries for this provider (see NATIVE_ANTHROPIC_MODELS
      // above), not a hand-typed subset.
      ...NATIVE_ANTHROPIC_MODELS,
      // Moonshot (Kimi) — route resolved from the catalog `@route`
      { id: "kimi-k3", provider: "moonshot" },
      { id: "kimi-k2.7-code", provider: "moonshot" },
      // OpenRouter — route resolved from the catalog `@route` route-identity
      // suffix (a bare 2-segment id resolves to the direct vendor route, which
      // is dead here; `@openrouter` pins the catalog join to the OpenRouter
      // gateway, reachable via ANTHROPIC_BASE_URL like moonshot).
      { id: "z-ai/glm-5.2@openrouter", provider: "openrouter" },
      { id: "deepseek/deepseek-v4-pro@openrouter", provider: "openrouter" },
      { id: "moonshotai/kimi-k2@openrouter", provider: "openrouter" },
      { id: "x-ai/grok-4.5@openrouter", provider: "openrouter" },
      { id: "x-ai/grok-4.20@openrouter", provider: "openrouter" },
      { id: "x-ai/grok-4.3@openrouter", provider: "openrouter" },
      { id: "google/gemini-3.1-pro-preview@openrouter", provider: "openrouter" },
      { id: "google/gemini-3.5-flash@openrouter", provider: "openrouter" },
      { id: "google/gemini-2.5-flash@openrouter", provider: "openrouter" },
      { id: "google/gemini-2.5-pro@openrouter", provider: "openrouter" },
      { id: "moonshotai/kimi-k2.7-code@openrouter", provider: "openrouter" },
      // OpenAI gpt-5.6 series via OpenRouter — reachable via ANTHROPIC_BASE_URL
      // + ANTHROPIC_AUTH_TOKEN (the gatewayAuth setEnv above) like the other
      // gateway rows. The `@openrouter` suffix pins the catalog join to the
      // OpenRouter gateway (the bare id would resolve to the direct-OpenAI
      // route, which this Anthropic client can't speak). These are real,
      // already-priced OpenRouter chat models, not invented specialist ids.
      { id: "openai/gpt-5.6-luna@openrouter", provider: "openrouter" },
      { id: "openai/gpt-5.6-sol@openrouter", provider: "openrouter" },
      // Requesty — route resolved from the catalog `@route`
      { id: "sference/thinkingcap-qwen3.6-27b@requesty", provider: "requesty" },
      { id: "sference/glm-5.2@requesty", provider: "requesty" },
      // OpenCode Go + OpenCode Zen — see OPENCODE_ANTHROPIC_MODELS above.
      ...OPENCODE_ANTHROPIC_MODELS,
      // Local llm-endpoint proxy — route resolved from the catalog `@route`
      // (registerBuiltinRoutes registers `llm-endpoint` → Anthropic surface at
      // localhost:18090). A SMALL curated set from the proxy's own `default`
      // pack (packages/llm-endpoint/src/packs.ts) — vendor prefix is the proxy's
      // transparent-provider name so the boundary-stripped `vendor/product`
      // upstream id (e.g. `moonshot/kimi-k2.7-code`) transparently routes.
      { id: "moonshot/kimi-k3@llm-endpoint", provider: "llm-endpoint" },
      { id: "moonshot/kimi-k2.7-code@llm-endpoint", provider: "llm-endpoint" },
      { id: "moonshot/kimi-k2.6@llm-endpoint", provider: "llm-endpoint" },
      { id: "zai/glm-5.2@llm-endpoint", provider: "llm-endpoint" },
      { id: "openai/gpt-4.1@llm-endpoint", provider: "llm-endpoint" },
      { id: "openai/gpt-4o-mini@llm-endpoint", provider: "llm-endpoint" },
    ],
    env: { anthropic: "ANTHROPIC_API_KEY" },
  },
  capabilities: {
    // `session_command_self` allow-list (see harness types). The daemon also
    // requires the command to be in the session's live `availableCommands`.
    selfCommands: ["compact"],
    streaming: true,
    tool_calls: true,
    sub_agents: false,
    file_io: true,
    // ACP wrapper forwards `image` content blocks in user prompts
    // straight to Anthropic Messages API. Hosts SHOULD send images
    // inline (see CLAUDE-CODE.md) instead of passing paths and
    // hoping the model uses Read.
    multimodal: true,
    // The wrapper (@agentclientprotocol/claude-agent-acp >= 0.30)
    // advertises `loadSession: true` and exposes the full session
    // lifecycle (newSession / loadSession / resumeSession / forkSession)
    // over JSON-RPC. Pairs with `continuation.default: native-resume`
    // below — the host persists the sessionId and reattaches to the
    // existing session across cold starts (api restart, sandbox reap,
    // multi-machine).
    resumable: true,
    bidirectional: true,
    hooks: claudeCodeNativeHooks,
    // Claude Code's Read tool can ingest any absolute path the host
    // surfaces via the prompt. Pair with the daemon's POST /files/upload
    // route + a host UI drag-drop handler: drop a file → daemon writes
    // to `cwd/.agentproto-attachments/<name>` → host pastes the path
    // into the terminal → Claude reads it natively. No protocol-level
    // multimodal round-trip needed; pure file-path injection.
    file_attach: true,
    // Claude Code has a verified native TUI resume path:
    // `claude --resume <conversation-id>`. Governs provider-native
    // terminal restart, distinct from ACP-level `resumable`.
    nativeTerminalResume: true,
    // Claude Code defers MCP tool schemas behind its own `ToolSearch`
    // tool (docs: code.claude.com/docs/en/mcp "MCP Tool Search"; modes
    // standard/tst/tst-auto in the pinned binary, see the `lean` mode below).
    // The daemon therefore mounts itself eager here — see
    // `resolveSpawnDeferredTools` (packages/runtime/src/tools/deferred-tools.ts).
    nativeToolSearch: true,
    // It can run without built-in tools. Proven on this exact version (the wrapper pins its Claude Code):
    // changing the pin above means proving it again before changing it here.
    nativeToolsOff: {
      via: "claude-options",
      provenOn: { "@agentclientprotocol/claude-agent-acp": "0.120.1" },
      binaryEnv: ["CLAUDE_CODE_EXECUTABLE"],
      webSearch: true,
    },
    // AIP-72 section 9: the driver projects in-force memory into the
    // session's auto-memory dir (`<configDir>/memory`, pinned through
    // `autoMemoryDirectory`) and the daemon diffs it back as proposals.
    // Falls back to the system-prompt digest when auto memory is off.
    memory: { inject: "native-dir", capture: "native-dir-diff" },
  },
  // Only the `lean` context mode remains a manifest `modes[]` entry (SPEC
  // §3.4a). Posture (plan / accept-edits / bypass-permissions) and the gateway
  // routes (moonshot / openrouter / requesty / deepseek) were BOTH removed from
  // here:
  //   - posture now comes from the harness's own ACP mode registry
  //     (`SessionModeState.availableModes`) plus the daemon's canonical-posture
  //     layer (step 2c). The `CLAUDE_CONFIG_DIR` ENFORCEMENT MECHANISM in the
  //     driver (`resolveClaudeCodePermissionMode` in define-agent-cli.ts) is
  //     unchanged — it still points a per-session `CLAUDE_CONFIG_DIR` at a
  //     throwaway `settings.json` with `{"permissions":{"defaultMode":
  //     "<value>"}}` (the ACP wrapper ignores `--permission-mode` on argv). But
  //     its INPUT changed: it looks the value up in `modes[]` by `config.mode`,
  //     and with the posture modes removed here that lookup no longer matches
  //     for `plan`/`accept-edits`/`bypass-permissions` — so the `config.mode`-
  //     driven path is now DORMANT (returns undefined) until step 2c re-sources
  //     the requested posture from the canonical layer and feeds it in. The
  //     known limitation still holds once it does: a target repo that commits
  //     its own escalated `.claude/settings.json` `permissions.defaultMode`
  //     defeats OUR requested mode in the same merge pass and the session falls
  //     back to "default" (never the original silent-write bug).
  //   - route now comes from the model catalog's `@route` route-identity; the
  //     gateway endpoint is still reachable per-spawn via the `base_url` /
  //     `auth_token` options (below), which carry the same ANTHROPIC_API_KEY +
  //     cloud-toggle scrub via `env_unset`.
  modes: [
    {
      id: "lean",
      description:
        "Drop Claude Code's bundled skills and workflows from context (built-in slash " +
        "commands stay typable but are hidden from the model), AND turn on Claude " +
        "Code's own native MCP tool-search (deferred tool-schema loading) so its " +
        "turn-0 tools/list payload — including whatever this session's own " +
        "`mcpServers` mount (e.g. the daemon self-mount) advertises — shrinks the " +
        "same way `tool_search` does on the daemon's gateway. Plugins, project " +
        "`.claude/skills/`, and `.claude/commands/` are unaffected. Both knobs are " +
        "env-only — the ACP wrapper exposes no CLI flag for either, and the " +
        "underlying claude binary reads them directly.",
      // CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: unchanged from before this mode existed.
      //
      // ENABLE_TOOL_SEARCH: UNDOCUMENTED — there is no public Anthropic reference
      // for it. Confirmed present and wired (not a guess) by extracting readable
      // strings from the EXACT pinned binary this adapter spawns
      // (`~/.local/share/claude/versions/2.1.280`, the build
      // `@agentclientprotocol/claude-agent-acp@0.81.2` bundles — see the pin
      // comment on `bin_args` above): `ENABLE_TOOL_SEARCH` appears in the CLI's
      // own recognized-env-var table (alongside `MCP_TIMEOUT`,
      // `MAX_MCP_OUTPUT_TOKENS`, etc.) and drives a real decision function
      // (minified as `Het()` in that build) that resolves to one of three modes:
      // `"standard"` (today's eager behaviour, the default when unset in most
      // cohorts), `"tst"` (tool-search-tool: MCP/tool schemas deferred behind a
      // native search tool — the ACTUAL feature this mirrors), or `"tst-auto"`
      // (auto-threshold via `auto:<N>`, `0 <= N <= 100`). The value parser
      // (minified `Co`/`De` in that build) accepts the literal strings
      // `"1"`/`"true"`/`"yes"`/`"on"` for on and `"0"`/`"false"`/`"no"`/`"off"`
      // for off — `"1"` here is a valid, intentional value, not a placeholder.
      // NOT independently verified against a live model turn in this
      // environment (no authenticated Claude Code login available when this
      // was investigated) — only that `claude -p` accepts the env var and
      // proceeds past argument parsing to the auth check without erroring on
      // it. If Anthropic ever removes or renames this (it is explicitly
      // unstable — the binary also guards it behind
      // `CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS`), the worst case is a no-op:
      // an unrecognized env var the claude binary already ignores today.
      env: { CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1", ENABLE_TOOL_SEARCH: "1" },
      kind: "context",
    },
  ],
  options: [
    {
      id: "model",
      // string (not enum) so any valid Anthropic model ID is accepted
      // without requiring a code change to expand the list. Applied via
      // ANTHROPIC_MODEL env var so the claude binary picks it up directly
      // — the claude-agent-acp wrapper only forwards CLI args when --cli
      // is passed, otherwise it runs in ACP mode and ignores argv.
      type: "string" as const,
      description:
        "Anthropic model ID or wrapper alias (e.g. 'claude-opus-4-8', " +
        "'claude-sonnet-5-5', 'sonnet', 'opus'). Set via ANTHROPIC_MODEL env " +
        "var so the claude binary uses it directly. Omit to use the claude-code default.",
      env: { ANTHROPIC_MODEL: "{value}" },
    },
    {
      id: "effort",
      type: "enum" as const,
      // Effort is model-dependent: the same label maps to different
      // underlying compute budgets across models, and the model's own
      // default differs (Sonnet 4.6 / Opus 4.8 default to "high";
      // Opus 4.7 defaults to "xhigh"). "max" and "ultracode" are
      // session-only — not valid in persisted settings. Omit to keep
      // the model's own default rather than hardcoding one here.
      enum: ["low", "medium", "high", "xhigh", "max", "ultracode"],
      description:
        "Reasoning effort level. Model-dependent: the same label ≠ the same " +
        "compute budget across models, and defaults differ by model " +
        "(e.g. Sonnet 4.6 / Opus 4.8 default to 'high'; Opus 4.7 to 'xhigh'). " +
        "'max' and 'ultracode' are session-only. Omit to keep the model's own default.",
    },
    {
      id: "mcp_timeout",
      // MCP_TIMEOUT is the claude binary's startup connection timeout for MCP
      // servers (default 30000 ms). A stdio server launched via tsx can cold
      // start past that under load, and claude then drops it for the whole
      // session, so callers can raise it per spawn.
      type: "integer" as const,
      min: 1,
      description:
        "MCP server startup connection timeout in milliseconds, via MCP_TIMEOUT " +
        "in the claude process env. Raise it when a stdio MCP server cold starts " +
        "slowly (claude drops a server that misses it for the whole session). " +
        "Omit to keep Claude Code's default (30000).",
      env: { MCP_TIMEOUT: "{value}" },
    },
    {
      id: "max_turns",
      type: "integer" as const,
      min: 1,
      max: 200,
      description:
        "Hard cap on tool-use turns within a single send. Claude Code stops after this many cycles.",
      bin_args_template: ["--max-turns", "{value}"],
    },
    {
      id: "tool_search",
      // Same `ENABLE_TOOL_SEARCH` env var the `lean` mode sets (see the long
      // note there for where it's read and which values the binary accepts).
      // "false" is the one a workflow agent step with a declared `tools`
      // allowlist gets (sessions-registry-agent-host.ts): its gateway mount
      // is already scoped to a handful of tools, so deferring them behind
      // Claude Code's own search only costs the model ToolSearch round-trips
      // before it can call the tool it was told to call.
      type: "enum" as const,
      enum: ["true", "false", "auto"],
      description:
        "Claude Code's own MCP tool search (deferred tool-schema loading), via " +
        "ENABLE_TOOL_SEARCH. 'false' loads every mounted MCP tool eagerly; 'true' " +
        "always defers; 'auto' defers past a size threshold. Omit to keep Claude " +
        "Code's default.",
      env: { ENABLE_TOOL_SEARCH: "{value}" },
    },
    {
      id: "base_url",
      // Injected into the child env as ANTHROPIC_BASE_URL — the claude binary
      // honors it, so this fronts real Anthropic, Bedrock/Vertex/Azure, or an
      // Anthropic-compatible gateway (LiteLLM / claude-code-router / Moonshot
      // / OpenRouter). Auto-scrubs the ambient ANTHROPIC_API_KEY + cloud
      // redirect toggles the moment it's set (symmetric with the moonshot/
      // openrouter modes and with claude-sdk's buildQueryOptions scrub) so the
      // real Anthropic credential can never leak to a third-party host — pair
      // with `auth_token` to supply the gateway key. A base_url pointed at a
      // real-Anthropic mirror that still wants the ambient key is the one
      // shape this breaks; that's an acceptable trade for the default being
      // leak-safe (matches claude-sdk).
      type: "string" as const,
      description:
        "Custom Anthropic base URL. Injected as ANTHROPIC_BASE_URL in the " +
        "child env — front real Anthropic, Bedrock/Vertex/Azure, or an " +
        "Anthropic-compatible gateway. Auto-scrubs the ambient " +
        "ANTHROPIC_API_KEY + cloud redirect toggles when set (so the real " +
        "key can't leak to a third-party host) — pair with `auth_token` to " +
        "supply the gateway credential. For Moonshot/OpenRouter the dedicated " +
        "modes pre-wire the URL too. Omit to use the default endpoint.",
      env: { ANTHROPIC_BASE_URL: "{value}" },
      env_unset: CLAUDE_CODE_GATEWAY_ENV_UNSET,
    },
    {
      id: "auth_token",
      // Injected into the child env as ANTHROPIC_AUTH_TOKEN — the claude
      // binary sends it as `Authorization: Bearer <token>`, which
      // Anthropic-compatible gateways (Moonshot, OpenRouter) accept. Pair
      // with base_url (or a gateway mode) for a per-spawn key instead of the
      // ambient ANTHROPIC_API_KEY.
      type: "string" as const,
      description:
        "Bearer token for the Anthropic API or a compatible gateway. Injected " +
        "as ANTHROPIC_AUTH_TOKEN in the child env (sent as `Authorization: " +
        "Bearer`). Pair with `base_url` (or a `moonshot`/`openrouter` mode) " +
        "to target a gateway with a per-spawn key instead of the ambient " +
        "ANTHROPIC_API_KEY. Omit to use ANTHROPIC_API_KEY from the environment.",
      env: { ANTHROPIC_AUTH_TOKEN: "{value}" },
    },
  ],
  continuation: {
    // native-resume: each turn cold-spawns claude, then ACP `loadSession`
    // reattaches to the saved sessionId. Survives api restarts, sandbox
    // reaps, multi-machine — claude reads its own JSONL session store.
    // Requires the host to register `configureNativeResume({load, save})`
    // hooks; without them the strategy degrades to per-spawn behaviour
    // (no continuity).
    //
    // pinned-session is still supported as a fallback for hosts that
    // haven't wired the resume hooks yet — same warm-process semantics
    // as pre-AIP-45-extension behaviour.
    default: "native-resume",
    supported: ["native-resume", "pinned-session", "transcript", "none"],
    pinned_session: {
      idle_timeout_ms: 1_800_000,
      key_scope: ["conversation", "operator"],
    },
  },
  // claude-agent-acp takes extra system-prompt text as ACP `_meta.
  // systemPrompt = { append }` on session/new AND session/load (the wrapper
  // re-reads it on both — native-resume cold-spawns call loadSession every
  // turn). The driver's acp arm forwards it; the runtime projects this
  // declaration onto the AGENT.md system-prompt channel (no first-prompt
  // prefix, no harness warning).
  systemPrompt: { via: "acp-meta" },
  tags: ["claude-code", "anthropic", "acp", "agent-runtime", "coding"],
  metadata: {
    // Opts claude-code into `agentproto install skill/<slug>` fan-out (no
    // --target given). Claude Code skills install as a whole plugin
    // bundle, not per-skill drops — `unit: "whole-pack"` tells the
    // fan-out dispatcher to emit the pack once, not once per requested
    // skill slug. See
    // packages/cli/src/commands/skill-install/types.ts `AdapterSkillsTarget`.
    skills: {
      format: "claude-plugin",
      unit: "whole-pack",
      outDir: "~/.claude/plugins/agentproto",
    },
    // Per-session delivery (skill imports): the daemon copies each resolved
    // imported skill to `<session configDir>/skills/<alias>/`. No `env` — the
    // driver already points CLAUDE_CONFIG_DIR at that same session dir (see
    // `define-agent-cli.ts`), and Claude Code discovers `$CLAUDE_CONFIG_DIR/
    // skills/<name>/SKILL.md` natively.
    sessionSkills: { dir: "skills" },
  },
})

export function claudeCodeRuntime(): AgentCliRuntime {
  return createAgentCliRuntime(claudeCode)
}

export {
  claudeCodeProjectSlug,
  parseClaudeCodeTranscriptUsage,
  readClaudeCodeUsage,
  resetClaudeCodeUsageCache,
  type ClaudeCodeUsage,
} from "./usage.js"

export type { AgentCliHandle, AgentCliRuntime }
