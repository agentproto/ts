/**
 * @agentproto/adapter-opencode — AIP-45 adapter for anomalyco/opencode.
 *
 * OpenCode ships first-party ACP support (`opencode acp`) so no
 * third-party wrapper is needed. We spawn it via `npx -y @opencode/cli
 * acp` and drive it over stdio JSON-RPC the same way the claude-code
 * adapter drives @agentclientprotocol/claude-agent-acp.
 *
 *   import { opencode, opencodeRuntime } from "@agentproto/adapter-opencode"
 *   const session = await opencodeRuntime().start({
 *     env: { ANTHROPIC_API_KEY: "sk-..." },
 *   })
 *   for await (const evt of session.send({ role: "user", content: "..." })) {
 *     console.log(evt)
 *   }
 *   await session.close()
 */

import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { openSqlite } from "@agentproto/provider-kit"
import {
  CREDENTIAL_DATA_SUBDIR,
  createAgentCliRuntime,
  defineHarness,
  type AgentCliHandle,
  type AgentCliRuntime,
} from "@agentproto/harness"
import {
  DEFAULT_ANTHROPIC_MODEL,
  getModelsByProvider,
  listModels,
} from "@agentproto/model-catalog"

/**
 * Build OpenCode's model menu from the shared provider catalog instead of a
 * hand-maintained allowlist. OpenCode routes by the model id's own
 * `<provider>/<id>` prefix, so every entry carries the billing provider the
 * runtime's eligibility projection needs.
 *
 * Only providers OpenCode genuinely supports today are included:
 *   - Anthropic and OpenAI (direct vendor prefixes)
 *   - OpenRouter (`openrouter/<vendor>/<id>` router prefix)
 *   - OpenCode's own two hosted endpoints — `opencode-go/<id>` (the flat Go
 *     subscription) and `opencode/<id>` (Zen, pay-as-you-go), both matching
 *     opencode's own config spelling
 *
 * Groq is still omitted: it is not a billing/auth `CatalogProvider` (no
 * pricing generator), so there is nothing in the shared catalog to enumerate.
 * The `models.env` map carries its key env var, so a free-form `model`
 * override and a manually-curated profile continue to work. (The two OpenCode
 * endpoints USED to be omitted for the same reason — they are now first-class
 * catalog providers with their own generated route tables, which is what makes
 * them enumerable here.)
 *
 * `router: true` marks a provider whose surface lives ONLY in its generated
 * route table and is deliberately not spread into `LLM_PRICING_CATALOG` (a
 * bare `claude-sonnet-5` must keep meaning direct Anthropic, not a Zen-priced
 * route). `listModels` returns nothing for those, so they are read through
 * `getModelsByProvider`, which folds the route table in.
 */
function buildOpencodeModelMenu(): Array<{ id: string; provider: string }> {
  const supported = [
    { provider: "anthropic", prefix: "anthropic", router: false },
    { provider: "openai", prefix: "openai", router: false },
    { provider: "openrouter", prefix: "openrouter", router: false },
    { provider: "opencode-go", prefix: "opencode-go", router: true },
    { provider: "opencode", prefix: "opencode", router: true },
  ] as const

  const seen = new Set<string>()
  const out: Array<{ id: string; provider: string }> = []

  for (const { provider, prefix, router } of supported) {
    const models = router
      ? getModelsByProvider(provider).filter(model => model.kind === "llm")
      : listModels({ kind: "llm", provider })
    for (const model of models) {
      const bareId = model.id
      const canonicalId = bareId.includes("/") ? bareId : `${prefix}/${bareId}`
      const id = provider === "openrouter" ? `openrouter/${bareId}` : canonicalId
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, provider })
    }
  }

  return out.sort((a, b) => {
    if (a.provider !== b.provider) return a.provider.localeCompare(b.provider)
    return a.id.localeCompare(b.id)
  })
}

/**
 * Inline config the `lean` mode layers over the user's global opencode config:
 * switches the user's global `agentproto` MCP bridge off. The entry carries a
 * `type` (and a placeholder `url`) because opencode 1.19 rejects a typeless
 * MCP entry: with no global bridge to merge into (a fresh box, CI) the old
 * `{ enabled: false }` was logged as `level=ERROR "Ignoring MCP config entry
 * without type" key=agentproto` on every lean spawn. Typed, it still disables
 * a global bridge of either type (verified on 1.19.6: remote and local
 * globals both list as `disabled`) and logs nothing. The daemon's own mount
 * reaches opencode through ACP `session/new` `mcpServers`, not this config.
 */
export const LEAN_INLINE_CONFIG = {
  mcp: { agentproto: { type: "remote", url: "http://127.0.0.1:9/agentproto-disabled-by-lean", enabled: false } },
} as const

export const opencode: AgentCliHandle = defineHarness({
  name: "opencode",
  id: "opencode",
  description:
    "anomalyco/opencode — open-source coding agent with first-party ACP mode. Spawned via a version-pinned `npx -y @opencode/cli@2.6.7 acp` and driven over stdio JSON-RPC. Multi-provider (Anthropic / OpenAI / OpenRouter / Groq / OpenCode hosted).",
  version: "0.1.0",
  bin: "npx",
  // OpenCode 2 takes these as global flags. ACP reserves stdout for JSON-RPC
  // and sends diagnostics to stderr.
  // The npx target is version-pinned (like codex/claude-code): unpinned, npx
  // resolves the registry latest at session start, so what runs would drift
  // silently and the weekly pin check could neither move nor smoke-prove it.
  bin_args: ["-y", "@opencode/cli@2.6.7", "--print-logs", "--log-level", "error", "acp"],
  install: [
    { method: "npm", package: "@opencode/cli@2.6.7", global: true },
    { method: "curl", url: "https://opencode.ai/v2/install" },
  ],
  version_check: {
    // PRESENCE probe — local binary check, not a registry query. Covers BOTH
    // install methods: the npm -g package and the curl installer both put an
    // `opencode` executable on PATH, and it runs `--version` fully offline.
    cmd: "opencode --version",
    parse: "(\\d+\\.\\d+\\.\\d+)",
    range: "=2.6.7",
    timeout_ms: 15_000,
  },
  // `bin_args` pins `@opencode/cli@<x.y.z>`, so `harness outdated` reports the
  // npx pin (bump it in this file). The npm -g install below is what
  // `version_check` probes and this upgrade block moves; the curl installer
  // puts the same `opencode` binary on PATH, and `npm i -g @opencode/cli@latest`
  // is the documented way to move it forward. Rollback reinstalls the exact
  // version that was in place, so a failed post-upgrade ACP smoke probe can
  // restore it.
  upgrade: {
    latest: { npm: "@opencode/cli" },
    cmd: ["npm", "i", "-g", "@opencode/cli@latest"],
    rollback: ["npm", "i", "-g", "@opencode/cli@{version}"],
  },
  auth: {
    ref: "./SECRETS.md",
    state: {
      env: [
        "OPENCODE_API_KEY",
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENROUTER_API_KEY",
        "GROQ_API_KEY",
      ],
    },
  },
  // opencode keeps a console login (`account` row) in <XDG_DATA_HOME>/opencode/
  // opencode.db and, at every start, merges that login's active-org provider
  // block over env keys and inline config — so an engaged profile would bill
  // the ACTIVE ORG, not its own credential. An engaged spawn therefore runs in
  // a login-less data dir (`<configDir>/auth-data`).
  //
  // `disposable`: what a dead session's data home may lose. `snapshot/` is
  // opencode's shadow git of the worktree (undo/revert only, re-created on
  // the next step; 63 GB over 641 dead sessions on one host, 2026-10-27),
  // `tool-output/` the spilled full outputs of long tool results, `log/` its
  // logs. `opencode.db` (the conversation a resume reloads) is never listed.
  credentialDataHome: {
    env: "XDG_DATA_HOME",
    disposable: ["opencode/snapshot", "opencode/tool-output", "opencode/log"],
  },
  // opencode creates its cache, config and data directories at start, which an
  // app's session cannot do in the closed home. It gets its own ones, without
  // the user's settings or login. `auth-data` is where the usage reader and the
  // transcript exporter already look; the state directory is `stateHome` below.
  appSessionHome: {
    dirs: { XDG_CACHE_HOME: "cache", XDG_CONFIG_HOME: "config", XDG_DATA_HOME: CREDENTIAL_DATA_SUBDIR },
    unset: ["OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG_CONTENT", "OPENCODE_DB"],
    disposable: ["cache"],
  },
  // opencode keeps mutable runtime state (the lock/state store its MCP client
  // registers ACP-provided servers through, plus logs) in
  // `$XDG_STATE_HOME/opencode`. A confined spawn (workflow agent step under an
  // app boundary) denies `$HOME`, so that store cannot be created and
  // opencode SILENTLY drops every `session/new.mcpServers` entry: the ACP
  // handshake succeeds, the session runs with its native tools only, and no
  // `agentproto_*` tool ever appears (maintain/reviewOne sessions hand-posted
  // JSON-RPC over curl instead). Pointing XDG_STATE_HOME at the per-session
  // config dir gives the confined spawn a writable state home (the driver
  // grants it too), so the mount survives. Unlike `credentialDataHome` this
  // applies to EVERY confined spawn, credential or not.
  stateHome: { env: "XDG_STATE_HOME", defaultDir: ".local/state" },
  // `opencode acp` starts `opencode serve --port 0` and talks to it over 127.0.0.1.
  needsLocalServer: true,
  // opencode reads its GLOBAL config at startup even when
  // `OPENCODE_CONFIG_CONTENT` carries the per-session overrides. A confined
  // spawn (workflow agent step under an app boundary) denies `$HOME`, so
  // opencode exited before the ACP handshake and the step died as "ACP
  // connection closed" (run wfrun_162fea3e). Grant only the startup FILES,
  // never the whole `~/.config/opencode` tree (its `skills/` and any
  // operator extras stay outside the boundary): the per-spawn env is read
  // for `$XDG_CONFIG_HOME`/`$OPENCODE_CONFIG`/`$OPENCODE_CONFIG_DIR`, so an
  // overridden config dir is the one granted.
  confinedReadPaths: [
    "~/.config/opencode/opencode.json",
    "~/.config/opencode/opencode.jsonc",
    "~/.config/opencode/config.json",
    "$XDG_CONFIG_HOME/opencode/opencode.json",
    "$XDG_CONFIG_HOME/opencode/opencode.jsonc",
    "$XDG_CONFIG_HOME/opencode/config.json",
    "$OPENCODE_CONFIG",
    "$OPENCODE_CONFIG_DIR/opencode.json",
    "$OPENCODE_CONFIG_DIR/opencode.jsonc",
    "$OPENCODE_CONFIG_DIR/config.json",
  ],
  // opencode's "small model" (session titles, summaries) defaults to a pick
  // of its own — GPT-5.4 Nano on OpenCode Zen, a PAID model, so every
  // `-free` session logged a `402 Rejected` per title call and would bill
  // once the key held credit. Pin it to the session's own model (same route,
  // same bill) unless the spawn passes `small_model` or the user's opencode
  // config already sets one. The file list mirrors opencode 1.18's loader:
  // global config dir, $OPENCODE_CONFIG, project opencode.json(c) (skipped
  // under OPENCODE_DISABLE_PROJECT_CONFIG), `.opencode/` dirs, and
  // $OPENCODE_CONFIG_DIR. OPENCODE_CONFIG_CONTENT, where the pin lands, is
  // layered over all of them, hence the check.
  smallModel: {
    env: "OPENCODE_CONFIG_CONTENT",
    key: "small_model",
    option: "small_model",
    userConfig: {
      globalFiles: ["opencode/config.json", "opencode/opencode.json", "opencode/opencode.jsonc"],
      fileEnv: ["OPENCODE_CONFIG"],
      dirEnv: ["OPENCODE_CONFIG_DIR"],
      projectFiles: ["opencode.json", "opencode.jsonc"],
      dirFiles: [".opencode/opencode.json", ".opencode/opencode.jsonc"],
      projectDisableEnv: "OPENCODE_DISABLE_PROJECT_CONFIG",
    },
  },
  // AGENT.md-system-prompt channel: opencode concatenates `instructions`
  // arrays across config layers, so the driver writes the text to
  // `<configDir>/agentproto-system-prompt.md` and appends that path to
  // OPENCODE_CONFIG_CONTENT's `instructions` array (after the small-model
  // pin, which shares the same env var).
  systemPrompt: {
    via: "inline-config",
    env: "OPENCODE_CONFIG_CONTENT",
    key: "instructions",
    shape: "file-list",
  },
  sandbox: "./SANDBOX.md",
  protocol: "acp",
  acp: "./opencode-acp.ACP.md",
  session: {
    mode: "persistent",
    idle_timeout_ms: 1_800_000,
    context_carryover: true,
  },
  // opencode routes by the model id's own `<provider>/<id>` prefix itself, no
  // adapter mode — unlike claude-sdk/claude-code, which need ANTHROPIC_BASE_URL
  // pre-wired by a mode. So the route falls out of the chosen model →
  // derived-from-model. The API key env var is also derived from the model's
  // provider prefix, so the runtime must know to present api-key auth on the
  // model-derived direct endpoint.
  routeSelection: "derived-from-model",
  modelDerivedApiKey: true,
  // opencode ships TWO native OAuth logins reached via `opencode auth login`
  // (provider selection), both stored in its own auth.json — the runtime
  // declares one provider-scoped `authSubscription` surface per login (see
  // `subscriptionSurfaceFor` in `@agentproto/runtime`'s spawn-defaults.ts,
  // which resolves the matching entry for a spawn's resolved provider).
  // Both are EXTERNAL: the runtime injects no bearer — an agentproto-held
  // `sk-ant-oat…`/ChatGPT access token presented on opencode's x-api-key
  // channel is rejected upstream as an invalid key, so the ONLY working
  // subscription path is the CLI's own login. Each entry verifies its own
  // login is present (fail-loud, via the `opencode` provision recipe's
  // `anthropic-oauth`/`openai-oauth` methods) and scrubs the matching
  // api-key var so a leftover ANTHROPIC_API_KEY/OPENAI_API_KEY can't
  // override it.
  //   - anthropic: "Claude Pro/Max" OAuth login (browser/headless).
  //   - openai: "ChatGPT Pro/Plus" OAuth login (browser/headless, against
  //     auth.openai.com). Reverse-engineered from the shipped binary (no
  //     OSS source available for this build): opencode keys BOTH the
  //     ChatGPT OAuth login and the plain API-key credential for this
  //     provider under the SAME auth.json key `openai` (there is no
  //     separate "chatgpt" key) — the generic `Cli.providers.login` /
  //     `Auth.set(provider.id, …)` write path is provider-id-keyed, not
  //     method-keyed. See the `opencode` provision recipe's `openai-oauth`
  //     method docblock for the full trace.
  // Each is scoped to its own `provider`, so neither ever lights up the
  // other's (or openrouter/groq's) models.
  // BOX-LOGIN BRIDGE (both surfaces): a fresh box has no
  // `~/.local/share/opencode/auth.json`, so the box's own fail-loud login
  // verify would refuse every opencode subscription spawn. The host uploads a
  // REDACTED copy of just this provider's entry before `host.start()`:
  //   - `type` is the discriminator opencode keys the entry by
  //     (`Auth.set(provider.id, {type: "oauth", …})`) — without it the entry
  //     isn't recognized as an OAuth login at all;
  //   - `access` is the bearer the CLI presents, `expires` its epoch-MILLIS
  //     expiry (also the bridge's expiry gate — an already-dead login is
  //     refused instead of copied);
  //   - `refresh` is NEVER the host's value: it is keep-listed EXACTLY so the
  //     bridge empties it (same discipline as codex's `tokens.refresh_token`),
  //     so the box holds the field's shape and none of its material — a refresh
  //     attempt from the box fails loud rather than silently re-minting a
  //     long-lived credential the host never intended to share.
  // The sibling provider's entry (and everything else in the host's store)
  // stays on the host.
  authSubscription: [
    {
      external: true,
      provider: "anthropic",
      boxLogin: {
        recipe: "opencode",
        methodId: "anthropic-oauth",
        keep: ["anthropic.type", "anthropic.access", "anthropic.expires", "anthropic.refresh", "anthropic.enterpriseUrl"],
        expiresPath: "anthropic.expires",
      },
    },
    {
      external: true,
      provider: "openai",
      boxLogin: {
        recipe: "opencode",
        methodId: "openai-oauth",
        keep: ["openai.type", "openai.access", "openai.expires", "openai.refresh", "openai.accountId"],
        expiresPath: "openai.expires",
      },
    },
  ],
  models: {
    // Default to the platform-wide Anthropic canonical model declared in
    // the shared catalog (single source of truth, `DEFAULT_ANTHROPIC_MODEL`).
    default: `anthropic/${DEFAULT_ANTHROPIC_MODEL}`,
    // Generated from the shared provider catalog so the Configuration Lab /
    // harness picker shows genuinely runnable Anthropic / OpenAI / OpenRouter
    // / OpenCode Go / OpenCode Zen models instead of a hardcoded 3-item list.
    // Groq stays omitted — it is not a billing/auth CatalogProvider, so there
    // is nothing to enumerate; the free-form `model` option and `models.env`
    // still support it.
    allowed: buildOpencodeModelMenu(),
    env: {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
      // Both OpenCode endpoints read the SAME var — opencode's own convention
      // (models.dev records `env: ["OPENCODE_API_KEY"]` for each), mirrored in
      // the catalog's `PROVIDER_KEY_ENV`. Two DIFFERENT secrets share the name,
      // so which balance a spawn bills is decided by the resolved auth profile's
      // endpoint (`opencode` vs `opencode-go`), not by this map.
      opencode: "OPENCODE_API_KEY",
      "opencode-go": "OPENCODE_API_KEY",
      groq: "GROQ_API_KEY",
    },
  },
  capabilities: {
    // `session_command_self` allow-list (see harness types). The daemon also
    // requires the command to be in the session's live `availableCommands`.
    selfCommands: ["compact"],
    // It can run without built-in tools. Proven on this exact version: changing the pin above means
    // proving it again before changing it here.
    nativeToolsOff: {
      via: "opencode-config",
      provenOn: { "@opencode/cli": "2.6.7" },
      binaryEnv: ["AGENTPROTO_OPENCODE_BIN"],
    },
    streaming: true,
    tool_calls: true,
    sub_agents: false,
    file_io: true,
    // OpenCode forwards ACP image content blocks to the underlying
    // provider (Anthropic Messages API for Claude models, OpenAI vision
    // for GPT-5). Hosts SHOULD send `{type: "image", data, mimeType}`
    // blocks alongside text in `session.send`.
    multimodal: true,
    // OpenCode persists session state internally and the ACP server
    // implements newSession/loadSession/resumeSession. Pair with the
    // `native-resume` continuation strategy for cold-start reattach.
    resumable: true,
    bidirectional: true,
    // opencode validates a model's tool call against the tools it was last
    // given via `tools/list`: a tool the daemon hid behind `?deferred=1` is
    // rejected client-side ("Model tried to call unavailable tool") even
    // after `tool_search` returned its schema, so the daemon must mount
    // itself eagerly for this adapter (G5, sess_cfa279bb). Explicit false so
    // the intent is visible; absent would mean the same thing.
    deferredToolDiscovery: false,
    // opencode's ACP server does not implement the `_session/steering`
    // extension, but it folds a user message that arrives during a running
    // turn into that turn at its next step: `session/prompt` persists the
    // message and the running loop re-reads messages between steps, so a
    // concurrent `session/prompt` is a valid mid-turn steer (verified against
    // opencode 1.19.6, session/prompt.ts + run-state.ts ensureRunning). Opt in
    // so the daemon's steer path injects instead of queueing until turn end.
    steeringViaConcurrentPrompt: true,
    // AIP-72 section 9: no native memory projection here, the in-force
    // memory digest rides the declared system-prompt channel at spawn.
    memory: { inject: "system-prompt", capture: "none" },
  },
  // `modes[]` carries ONE entry, the `context` axis (`lean`). opencode's
  // operation profiles (default / plan / build) are POSTURE, which no longer
  // lives in the manifest (SPEC §3.4a): opencode's own ACP server advertises
  // them as native session modes and switches them on the wire via
  // `session/set_config_option` (configId:"mode") / `session/set_mode` —
  // precisely the harness ACP mode registry (`SessionModeState.availableModes`)
  // posture is sourced from. route comes from the model catalog. What enters
  // the model's context has no ACP home, so it is the one thing declared here.
  modes: [
    {
      id: "lean",
      kind: "context",
      description:
        "Keep opencode's first request near its own floor (~8k tokens): no auto-discovered " +
        "skills (`.claude/skills`, `.agents/skills`, `~/.claude/skills` — a repo with 100+ skills " +
        "lists them all, ~20k tokens), no AGENTS.md / CLAUDE.md / project opencode.json pulled in " +
        "from the cwd and its parents (agentproto's own AGENTS.md pointer in the first prompt " +
        "already names the contract), and the user's global `agentproto` MCP bridge " +
        "(`mcp.agentproto` in ~/.config/opencode/opencode.jsonc — 280+ tool schemas, ~100k tokens " +
        "on every start) switched off. A daemon mount (`daemonMount`) is unaffected and stays " +
        "the way to reach daemon tools (deferred by default for executors).",
      // OPENCODE_DISABLE_EXTERNAL_SKILLS and OPENCODE_DISABLE_PROJECT_CONFIG are
      // read by the pinned opencode (1.18.x) at startup; measured in
      // `OPENCODE.md` ("First-request size"). OPENCODE_CONFIG_CONTENT is the
      // highest-precedence config layer and is deep-merged over the user's
      // global config, so `enabled:false` turns the global bridge off without
      // touching the file. Other user-declared global MCP servers are left alone.
      env: {
        OPENCODE_DISABLE_EXTERNAL_SKILLS: "1",
        OPENCODE_DISABLE_PROJECT_CONFIG: "1",
        OPENCODE_CONFIG_CONTENT: JSON.stringify(LEAN_INLINE_CONFIG),
      },
    },
  ],
  options: [
    {
      id: "model",
      type: "string",
      description:
        "Provider/model override for this operator binding (e.g. `openrouter/anthropic/claude-sonnet-4-6`). Applied via ACP " +
        "session/set_config_option after the session is created (see " +
        "`models.apply`, default \"config\"); no CLI flag for this exists on " +
        "`opencode acp`. An id the server can't resolve REFUSES the spawn " +
        "with the server's reason (derived-from-model guard in " +
        "`define-agent-cli.ts`): opencode routes AND bills by the id's own " +
        "provider prefix, so silently keeping the server's default model " +
        "would run a model (and a bill) the operator didn't ask for.",
    },
    {
      id: "effort",
      // string, NOT enum: opencode advertises an `effort` config option
      // (category `thought_level`) ONLY for models that have a reasoning
      // axis, and the accepted vocabulary is MODEL-DEPENDENT — probed live
      // against `opencode acp` 1.18.x, one reasoning model offered
      // `high | max | default` while opencode's own `run --variant` help
      // names `high, max, minimal`. A static enum would reject labels that
      // are valid for models this adapter also routes to, so the value is
      // passed through and the server decides. Applied via ACP
      // `session/set_config_option(configId:"effort")` after the session is
      // created — `define-agent-cli.ts` reads `config.options.effort` and
      // forwards it to the ACP arm's `connect({effort})`; there is no
      // `opencode acp` CLI flag for it (`--variant` is a `run`-subcommand
      // flag, and the adapter spawns `acp`). The apply is best-effort and
      // non-fatal (`packages/acp`): a label the resolved model doesn't offer,
      // or a model with no effort axis at all, is warned about and ignored
      // rather than killing the spawn. Omit to keep the model's own default.
      type: "string" as const,
      description:
        "Reasoning effort (opencode's per-model thought level / `variant`). " +
        "Applied via ACP session/set_config_option(configId:\"effort\") after " +
        "the session is created; no `opencode acp` CLI flag exists for it. " +
        "The accepted vocabulary is MODEL-DEPENDENT — opencode advertises an " +
        "`effort` config option only for models with a reasoning axis, with " +
        "values like `high`/`max`/`default` (its `--variant` help also names " +
        "`minimal`). A label the resolved model doesn't offer is ignored " +
        "best-effort (never fails the spawn), and a model with no effort axis " +
        "ignores it entirely. Omit to keep the model's own default.",
    },
    {
      id: "small_model",
      type: "string",
      description:
        "Model opencode uses for its background chores (session titles, summaries), as " +
        "`provider/model`. Defaults to the session's own model so those calls bill exactly " +
        "like the session; without that, opencode picks its own (GPT-5.4 Nano on OpenCode " +
        "Zen, a paid model, even for a `-free` session). A `small_model` in the user's " +
        "opencode config is kept unless this option is passed.",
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
  tags: ["opencode", "sst", "acp", "agent-runtime", "coding"],
  metadata: {
    // Opts opencode into `agentproto install skill/<slug>` fan-out (no
    // --target given). Confirmed against the installed opencode CLI +
    // published docs (opencode.ai/docs/skills/): it auto-discovers
    // `~/.config/opencode/skills/<name>/SKILL.md` (global) in addition to
    // project-local `.opencode/skills/`, `.claude/skills/`, `.agents/skills/`
    // — same flat-dir, one-subdir-per-skill shape as hermes.
    skills: { format: "flat-dir", dir: "~/.config/opencode/skills" },
    // Per-session delivery (skill imports): the daemon copies each resolved
    // imported skill to `<session configDir>/skills/<alias>/` and points
    // OPENCODE_CONFIG_DIR at that dir. This is the ONLY route that survives
    // `lean` mode — OPENCODE_DISABLE_EXTERNAL_SKILLS=1 gates opencode's
    // auto-discovery of ~/.claude/skills, ~/.agents/skills and project-ancestor
    // `.claude`/`.agents` dirs, but opencode's own config-dir scan (every dir
    // in ConfigPaths.directories(), including $OPENCODE_CONFIG_DIR) runs
    // unconditionally. So `lean` sessions still load the imported set.
    sessionSkills: { dir: "skills", env: { OPENCODE_CONFIG_DIR: "<abs dir>" } },
  },
})

export function opencodeRuntime(): AgentCliRuntime {
  return createAgentCliRuntime(opencode)
}

/** opencode stores a session's model as JSON `{"id","providerID"}`. */
function parseOpenCodeModel(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  try {
    const m = JSON.parse(raw) as { id?: unknown; providerID?: unknown }
    if (typeof m.id !== "string" || !m.id) return undefined
    return typeof m.providerID === "string" && m.providerID ? `${m.providerID}/${m.id}` : m.id
  } catch {
    return raw
  }
}

/**
 * Best-effort per-session usage reader, mirroring `readHermesUsage` in
 * `@agentproto/adapter-hermes`. OpenCode's live ACP `usage_update` event only
 * ever carries `{used, size, cost}` — no token fields exist on that wire
 * event at all (confirmed by disassembling the installed opencode acp
 * binary) — so `session_usage` can't get tokensIn/tokensOut from the live
 * stream the way it does for other adapters. OpenCode does persist full
 * token detail to its own sqlite store though (the same store
 * `exportOpenCodeSession` in `@agentproto/runtime`'s transcript-export.ts
 * reads for `sessions export --json`), so this hook re-reads it directly.
 */
export async function readOpenCodeUsage(
  sessionId: string,
  ctx?: { cwd?: string; configDir?: string },
): Promise<{
  /** `providerID/modelID` of the session's model, when recorded. */
  model?: string
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
  outputIncludesReasoning?: false
} | null> {
  try {
    // An engaged-credential spawn ran with an isolated data home (see
    // `credentialDataHome`); its sessions live there, not in the global db.
    const isolatedDb = ctx?.configDir
      ? join(ctx.configDir, CREDENTIAL_DATA_SUBDIR, "opencode", "opencode.db")
      : undefined
    const dataHome = process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share")
    const dbPath =
      isolatedDb && existsSync(isolatedDb) ? isolatedDb : join(dataHome, "opencode", "opencode.db")
    const db = await openSqlite(dbPath, { readOnly: true })
    try {
      // `SELECT *` so an older opencode.db without the cache/reasoning
      // columns still reads (the missing ones just stay absent). A migrated
      // db retains the legacy `session` rows, so resolve the id per table,
      // v2 first — the same order the transcript exporter uses — instead of
      // picking one table for the whole db.
      let row:
        | {
            model?: string | null
            cost?: number | null
            tokens_input?: number | null
            tokens_output?: number | null
            tokens_cache_read?: number | null
            tokens_cache_write?: number | null
            tokens_reasoning?: number | null
          }
        | undefined
      for (const table of ["session_v2", "session"] as const) {
        if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)) continue
        row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(sessionId) as typeof row
        if (row) break
      }
      if (!row) return null
      const model = parseOpenCodeModel(row.model)
      return {
        ...(model ? { model } : {}),
        ...(row.cost != null ? { costUsd: Number(row.cost) } : {}),
        ...(row.tokens_input != null ? { tokensIn: row.tokens_input } : {}),
        ...(row.tokens_output != null ? { tokensOut: row.tokens_output, outputIncludesReasoning: false } : {}),
        ...(row.tokens_cache_read != null ? { cacheReadTokens: row.tokens_cache_read } : {}),
        ...(row.tokens_cache_write != null ? { cacheWriteTokens: row.tokens_cache_write } : {}),
        ...(row.tokens_reasoning != null ? { reasoningTokens: row.tokens_reasoning } : {}),
      }
    } finally {
      db.close()
    }
  } catch {
    return null
  }
}

export {
  OPENCODE_CONSOLE_SOURCE,
  OPENCODE_CONSOLE_ORG_KIND,
  OPENCODE_CONSOLE_TOKEN_ENV,
  createOpencodeSubaccountProvider,
  opencodeSubaccounts,
  opencodeDbPath,
  readOpencodeConsoleAccount,
  listOpencodeConsoleOrgs,
  resolveOpencodeConsoleOrg,
  OpencodeAccountExpiredError,
  OpencodeOrgOwnerNotFoundError,
} from "./subaccounts.js"
export { createOpencodeReauthAdapter, opencodeReauth } from "./reauth.js"
export type { AgentCliHandle, AgentCliRuntime }
