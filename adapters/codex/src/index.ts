/**
 * @agentproto/adapter-codex — AIP-45 adapter for OpenAI Codex via the
 * maintained ACP wrapper @agentclientprotocol/codex-acp.
 *
 * The wrapper bundles its own Codex runtime (Rust binary delivered via
 * npm dependency) so a single
 * `npx -y @agentclientprotocol/codex-acp@2.17.0`
 * invocation is enough — no separate @openai/codex install needed.
 *
 *   import { codex, codexRuntime } from "@agentproto/adapter-codex"
 *   const session = await codexRuntime().start({
 *     env: { OPENAI_API_KEY: "sk-..." },
 *   })
 *   for await (const evt of session.send({ role: "user", content: "..." })) {
 *     console.log(evt)
 *   }
 *   await session.close()
 */

import {
  createAgentCliRuntime,
  defineHarness,
  type AgentCliHandle,
  type AgentCliRuntime,
} from "@agentproto/harness"
import { codexNativeHooks } from "./native-hooks.js"

export const codex: AgentCliHandle = defineHarness({
  name: "codex",
  id: "codex",
  description:
    "OpenAI's Codex coding agent wrapped as an ACP server by @agentclientprotocol/codex-acp. Spawned via a version-pinned npx package and driven over stdio JSON-RPC. The wrapper bundles a compatible Codex runtime — no separate @openai/codex install required.",
  version: "0.1.0",
  bin: "npx",
  // Keep spawn deterministic. An unversioned npx target performs registry
  // resolution at session startup and can silently replace both the bridge
  // and its bundled Codex runtime exactly when either publishes an update.
  // 2.5.0 depends on @openai/codex ^0.165.0 (1.13.1 bundled 0.156.1). The
  // 2.x wrapper still serves ACP protocolVersion 1 to a v1 client — its
  // initialize router picks v1 whenever that is what the client requests —
  // so `session/new` and `session/set_config_option` keep the shapes this
  // adapter already speaks. The v2 session surface, native subagent sessions,
  // steering, and background tasks are opt-in via protocol/capability
  // negotiation, so they stay inert for this adapter.
  bin_args: ["-y", "@agentclientprotocol/codex-acp@2.17.0"],
  install: [
    {
      method: "npm",
      package: "@agentclientprotocol/codex-acp@2.17.0",
      global: true,
    },
  ],
  version_check: {
    // PRESENCE probe — local (global npm tree), not a registry query. See
    // claude-code's version_check note for the npm-view trap this replaces.
    // Also probe the system npm prefix used by root/sudo installs (the
    // image may give the unprivileged user a different, writable prefix).
    cmd:
      "npm ls -g @agentclientprotocol/codex-acp --depth=0 " +
      "|| npm ls -g --prefix /usr @agentclientprotocol/codex-acp --depth=0",
    parse: "@agentclientprotocol/codex-acp@(\\d+\\.\\d+\\.\\d+)",
    range: "=2.17.0",
    timeout_ms: 15_000,
  },
  auth: {
    ref: "./SECRETS.md",
    state: { env: ["OPENAI_API_KEY", "CODEX_API_KEY"] },
  },
  // Billing-auth (opt-in — no authEnforce, so unconfigured spawns stay
  // ambient). Single-provider adapter: api-key mode SETS providerEnvVar
  // ("openai") = OPENAI_API_KEY, derived from the catalog.
  provider: "openai",
  // "Use my existing Codex login" — a FILE-BASED (external) subscription. The
  // Codex CLI's ChatGPT/subscription login lives in `~/.codex/auth.json`
  // (`tokens.access_token`), which the bundled codex runtime reads ITSELF; it
  // has no env-bearer channel like claude-code's CLAUDE_CODE_OAUTH_TOKEN. So
  // `external: true`: subscription mode injects NOTHING (no setEnv) — the host
  // verifies the login is present (fail-loud, via the `codex` provision recipe)
  // and the driver only SCRUBS the api-key vars so a leftover OPENAI_API_KEY /
  // CODEX_API_KEY can't silently flip the spawn to per-token API billing under
  // a "subscription" label. OPENAI_API_KEY is scrubbed automatically (it's the
  // provider's api-key var); CODEX_API_KEY is the sibling the codex runtime
  // also honors, so it's listed as a conflictEnv. Money-safe by construction:
  // no OAuth bearer is ever written into an api-key env var, because no bearer
  // is injected at all. An unconfigured codex spawn stays ambient — codex uses
  // its own auth.json precedence (a ChatGPT login already outranks an ambient
  // OPENAI_API_KEY), so this only ADDS an explicit, verified, billing-guaranteed
  // opt-in on top of that.
  authSubscription: {
    external: true,
    conflictEnv: ["CODEX_API_KEY"],
    // BOX-LOGIN BRIDGE — a fresh box has no `~/.codex/auth.json`, so the box's
    // own fail-loud login verify would refuse every codex subscription spawn.
    // The host re-creates a REDACTED copy there before `host.start()`:
    //   - `tokens.access_token` / `tokens.id_token`: what codex authenticates
    //     with. `id_token` must be a parseable JWT — codex 0.162.1 aborts on
    //     `missing field id_token` (verified against the real CLI).
    //   - `tokens.account_id`, `last_refresh`: the host's own values, kept so
    //     the box's codex reads a coherent file. `last_refresh` is explicitly
    //     kept despite containing "refresh" — it's a non-secret timestamp, and
    //     the bridge's deny rule exempts it by name.
    //   - `tokens.refresh_token`: NEVER the host's value. codex's parser
    //     REQUIRES the field to exist as a string (`missing field` and
    //     `invalid type: null` both abort the CLI before it starts — verified
    //     against codex 0.162.1), so it is keep-listed EXACTLY to be emptied:
    //     the bridge writes `""`, and the box's codex then fails loud at the
    //     network instead of silently running unauthenticated.
    // No `expiresPath`: codex's expiry lives inside the `id_token` JWT claim,
    // not at a pluckable path, so there is nothing here to gate on.
    boxLogin: {
      recipe: "codex",
      keep: [
        "tokens.access_token",
        "tokens.id_token",
        "tokens.account_id",
        "tokens.refresh_token",
        "last_refresh",
      ],
    },
  },
  sandbox: "./SANDBOX.md",
  // codex runs its commands under its own Seatbelt profile (macOS): no WindowServer, so no Chrome app.
  ownSandbox: true,
  // Codex keeps a sqlite state db, PATH aliases and rollouts under CODEX_HOME
  // and fails to start when it can't write there. An OS-confined spawn (app
  // boundary) gets a per-session CODEX_HOME with only the login linked back.
  stateHome: {
    env: "CODEX_HOME",
    defaultDir: ".codex",
    share: ["auth.json"],
    // Cwd = project root: codex never reads `.codex/` layers above it, which
    // an app boundary hides (the host git root) and codex aborts on.
    seed: { "config.toml": "project_root_markers = []\n" },
  },
  // AGENT.md-system-prompt channel: codex-acp 2.5.0 still parses the
  // `CODEX_CONFIG` JSON env at startup and merges its `developer_instructions`
  // key into the config used for both `thread/start` and `thread/resume`;
  // codex 0.165 keeps that config key.
  systemPrompt: {
    via: "inline-config",
    env: "CODEX_CONFIG",
    key: "developer_instructions",
    shape: "text",
  },
  // A permission-hold session is the only place codex-acp advertises form
  // elicitation, so enable codex's native `request_user_input` tool only
  // there. The harness deep-merges this into `CODEX_CONFIG`, preserving the
  // `developer_instructions` set by the system-prompt channel above.
  permissionHoldConfig: {
    env: "CODEX_CONFIG",
    entries: { features: { default_mode_request_user_input: true } },
  },
  protocol: "acp",
  acp: "./codex-acp.ACP.md",
  session: {
    mode: "persistent",
    idle_timeout_ms: 1_800_000,
    context_carryover: true,
  },
  models: {
    // Do not declare a fixed default: a ChatGPT subscription exposes valid
    // models dynamically, and forcing a historic ID can make a session fail.
    // Keep this curated menu for catalog consumers and compatibility with the
    // existing CLI discovery contract. It is not a default or an allow-list:
    // explicit model IDs are still validated dynamically by Codex.
    allowed: [
      // Codex-specialized (coding) models.
      "gpt-5-codex",
      "gpt-5.1-codex",
      "gpt-5.1-codex-mini",
      "gpt-5.1-codex-max",
      "gpt-5.2-codex",
      // GPT-5 generalist family.
      "gpt-5",
      "gpt-5-mini",
      "gpt-5-nano",
      "gpt-5-pro",
      "gpt-5.1",
      "gpt-5.2",
      "gpt-5.4",
      "gpt-5.4-mini",
      "gpt-5.4-nano",
      "gpt-5.4-pro",
      "gpt-5.5",
      "gpt-5.5-pro",
      // GPT-5.6 family.
      "gpt-5.6-luna",
      "gpt-5.6-luna-pro",
      "gpt-5.6-sol",
      "gpt-5.6-sol-pro",
      "gpt-5.6-terra",
      "gpt-5.6-terra-pro",
      // GPT-6 family. Only ids present in the catalog's synced OpenAI list
      // (`openai-pricing.generated.ts`) and in the codex CLI model cache.
      // There is no `gpt-6-terra` (terra starts at 6.1) and no `gpt-6-codex`:
      // listing either would put an id in the menu that the bridge would
      // reject on selection. The `:batch` variants the catalog also carries
      // are omitted on purpose; batch is an offline job surface, not
      // something an interactive ACP session selects.
      "gpt-6-luna",
      "gpt-6-luna-pro",
      "gpt-6-sol",
      "gpt-6-sol-pro",
      "gpt-6-astra",
      "gpt-6-astra-pro",
      "gpt-6.1-sol",
      "gpt-6.1-sol-pro",
      "gpt-6.1-terra",
      "gpt-6.1-terra-pro",
      "gpt-6.2-sol",
      "gpt-6.2-sol-pro",
      "gpt-6.2-astra",
      "gpt-6.2-astra-pro",
      "gpt-6.3-astra",
      // GPT-4.1 / 4o generation.
      "gpt-4.1",
      "gpt-4.1-mini",
      "gpt-4.1-nano",
      "gpt-4o",
      "gpt-4o-mini",
      // o-series reasoning models.
      "o3",
      "o3-pro",
      "o3-mini",
      "o3-deep-research",
      "o4-mini",
      "o4-mini-high",
      "o4-mini-deep-research",
      "o1",
      "o1-mini",
      "o1-pro",
    ],
    env: { openai: "OPENAI_API_KEY", codex: "CODEX_API_KEY" },
    // The maintained ACP bridge exposes `session/set_config_option`, so the
    // model is selected after session creation rather than through argv.
    apply: "config",
  },
  capabilities: {
    // `session_command_self` allow-list (see harness types). The daemon also
    // requires the command to be in the session's live `availableCommands`.
    selfCommands: ["compact"],
    // Codex does not support MCP SSE transport; only stdio and streamable HTTP.
    mcpTransports: ["stdio", "http"],
    // It can run without built-in tools. Proven on these exact versions (the wrapper takes any 0.179.x of Codex, so
    // both are named): changing the pin above means proving it again before changing them here.
    nativeToolsOff: {
      via: "codex-config",
      provenOn: { "@agentclientprotocol/codex-acp": "2.17.0", "@openai/codex": "0.179.0" },
      binaryEnv: ["CODEX_PATH"],
      // The installed version of the second package is not looked up on Windows.
      notOn: ["win32"],
    },
    streaming: true,
    tool_calls: true,
    sub_agents: false,
    file_io: true,
    // The maintained wrapper forwards ACP image content blocks to Codex which
    // runs them through the underlying GPT-5 vision pipeline.
    multimodal: true,
    // codex-acp implements full ACP session lifecycle (newSession /
    // loadSession / resumeSession). Pair with the `native-resume`
    // continuation strategy for cold-start reattach.
    resumable: true,
    bidirectional: true,
    hooks: codexNativeHooks,
    // AIP-72 section 9: no native memory projection here, the in-force
    // memory digest rides the declared system-prompt channel at spawn.
    memory: { inject: "system-prompt", capture: "none" },
  },
  // No manifest `modes[]`: codex's operation profiles (default / read-only /
  // full-access) are POSTURE, which no longer lives in the manifest (SPEC
  // §3.4a) — it is sourced from the harness's own ACP mode registry
  // (`SessionModeState.availableModes`) plus the daemon's canonical-posture
  // layer. codex has no context (`kind:"context"`) mode to declare, and route
  // comes from the model catalog, so the array would be empty — omit it.
  options: [
    {
      id: "model",
      type: "string",
      description:
        "Optional Codex model ID. Omit it to use the model selected by the current ChatGPT or API-key account; the ACP bridge validates explicit IDs against that account.",
    },
    // Both ride the wrapper's `CODEX_CONFIG` JSON (merged into codex's session
    // config, like `developer_instructions`); the keys are codex's own
    // `service_tier` and `model_reasoning_effort` config keys. Absent option
    // ⇒ nothing is set and the account/model defaults apply. The wrapper
    // passes the JSON through, so a wrong literal would silently no-op: the
    // enums mirror codex-rs `ServiceTier` (fast | flex, protocol/config_types.rs)
    // and `ReasoningEffort` (none | minimal | low | medium | high | xhigh | …,
    // protocol/openai_models.rs), read 2026-11-28; `max`/`ultra`/`persistent`
    // are left out because the pinned codex may not know them.
    {
      id: "service_tier",
      type: "enum",
      enum: ["fast", "flex"],
      description:
        "Codex service tier. `fast` routes to the priority tier (lower latency, faster decisions; billed at the account's fast-mode rate); `flex` the cheaper, slower one. Omit it for the account default.",
      env: { CODEX_CONFIG: '{"service_tier":"{value}"}' },
    },
    {
      id: "reasoning_effort",
      type: "enum",
      enum: ["none", "minimal", "low", "medium", "high", "xhigh"],
      description:
        "Codex reasoning effort for the session (`model_reasoning_effort`). Lower is faster and cheaper. Omit it for the model's default.",
      env: { CODEX_CONFIG: '{"model_reasoning_effort":"{value}"}' },
    },
  ],
  continuation: {
    default: "native-resume",
    supported: ["native-resume", "pinned-session", "transcript", "none"],
    pinned_session: {
      idle_timeout_ms: 1_800_000,
      key_scope: ["conversation", "operator"],
    },
  },
  tags: ["codex", "openai", "acp", "agent-runtime", "coding"],
})

export function codexRuntime(): AgentCliRuntime {
  return createAgentCliRuntime(codex)
}

export type { AgentCliHandle, AgentCliRuntime }
