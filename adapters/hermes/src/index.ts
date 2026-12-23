/**
 * @agentproto/adapter-hermes — AIP-45 adapter for Nous Research's Hermes Agent.
 *
 * Re-exports a `defineHarness` instance plus the runtime factory so
 * a host can boot Hermes with one import:
 *
 *   import { hermes, hermesRuntime } from "@agentproto/adapter-hermes"
 *   const session = await hermesRuntime().start({ env: { OPENROUTER_API_KEY } })
 *   for await (const evt of session.send({ role: "user", content: "..." })) {
 *     console.log(evt)
 *   }
 *   await session.close()
 *
 * The companion HERMES.md / SECRETS.md / hermes-acp.ACP.md files in
 * this package describe the manifest, secret slots, and ACP wire
 * profile.
 */

import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  createAgentCliRuntime,
  defineHarness,
  type AgentCliHandle,
  type AgentCliRuntime,
} from "@agentproto/harness"
import { listModels } from "@agentproto/model-catalog"
import { openSqlite } from "@agentproto/provider-kit"
import type {
  AuthStore,
  CapabilityStrategy,
  CredSource,
  ProviderCapability,
} from "@agentproto/provider-kit"
import { HERMES_SESSION_HOME_MARKER, hermesStateHome } from "./session-home.js"
import { MAX_HERMES_SYSTEM_PROMPT_CHARS, resolveHermesHome } from "./system-prompt-plugin.js"

/**
 * Build hermes's model menu from the shared provider catalog instead of a
 * hand-maintained allowlist. Hermes routes by the model id's own vendor
 * prefix (routeSelection: "derived-from-model"), so every entry carries
 * the billing provider the runtime's eligibility projection needs.
 *
 * Only providers hermes genuinely supports today are included:
 *   - OpenRouter (`openrouter/<vendor>/<id>` router prefix)
 *   - OpenAI (direct `openai/<id>` vendor prefix)
 *
 * Anthropic models are excluded — hermes is the budget arm and those are
 * reserved for the claude-code adapter (enforced by models.deny).
 */
function buildHermesModelMenu(): Array<{ id: string; provider: string }> {
  const supported = [
    { provider: "openrouter", prefix: "openrouter" },
    { provider: "openai", prefix: "openai" },
  ] as const

  const seen = new Set<string>()
  const out: Array<{ id: string; provider: string }> = []

  for (const { provider, prefix } of supported) {
    for (const model of listModels({ kind: "llm", provider })) {
      const bareId = model.id
      // Skip anthropic models (reserved for claude-code adapter) and
      // tilde-prefixed OpenRouter provider aliases (~deepseek, ~google, …)
      // which aren't real vendor names and break the route-identity parser.
      if (/anthropic|claude|^~/.test(bareId)) continue
      const canonicalId = bareId.includes("/") ? bareId : `${prefix}/${bareId}`
      const id = provider === "openrouter" ? `${bareId}@openrouter` : canonicalId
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

export const hermes: AgentCliHandle = defineHarness({
  name: "hermes",
  id: "hermes",
  description:
    "Nous Research's Hermes Agent — autonomous CLI agent with skills, sandboxes, memory plugins, and a built-in ACP server. Spawned as `hermes acp` and driven over stdio JSON-RPC.",
  version: "0.1.0",
  bin: "hermes",
  bin_args: ["acp"],
  install: [
    {
      method: "curl",
      url: "https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh",
    },
  ],
  version_check: {
    cmd: "hermes --version",
    parse: "(\\d+\\.\\d+\\.\\d+)",
    range: ">=0.13.0 <2.0.0",
    timeout_ms: 5000,
  },
  // hermes is a git install (its own install.sh), so the latest version is
  // the newest GitHub release and the upgrade is hermes' own in-place
  // updater. No `rollback`: a git updater has no pinned previous version to
  // reinstall, so a failed smoke probe reports the old version instead of
  // pretending it can restore one.
  upgrade: {
    latest: { githubRelease: "NousResearch/hermes-agent" },
    cmd: ["hermes", "update"],
  },
  auth: {
    ref: "./SECRETS.md",
    // No ANTHROPIC_API_KEY — hermes is the budget arm and deliberately does
    // not route to Anthropic (see models.deny). Anthropic stays exclusive to
    // the claude-code adapter.
    state: { env: ["OPENROUTER_API_KEY", "OPENAI_API_KEY", "HF_TOKEN"] },
  },
  // Billing-auth (opt-in — no authEnforce, so unconfigured spawns stay
  // ambient). Single-provider adapter: api-key mode SETS providerEnvVar
  // ("openrouter") = OPENROUTER_API_KEY, derived from the catalog. No
  // authSubscription ⇒ `subscription` fails loud with `unsupported_auth_mode`.
  provider: "openrouter",
  // The endpoint falls out of the model id's vendor prefix — `openai/*` is
  // routed through OpenAI, everything else through OpenRouter (see the
  // `model` option) — so there is nothing independent to choose: picking the
  // model already fixes the route → derived-from-model.
  routeSelection: "derived-from-model",
  sandbox: "./SANDBOX.md",
  // Every session runs in its own HERMES_HOME, and with 1.x therefore on its
  // own background gateway: that process serves all clients of a home with the
  // first one's env, i.e. its system prompt and API key. See session-home.ts.
  stateHome: hermesStateHome,
  protocol: "acp",
  acp: "./hermes-acp.ACP.md",
  session: {
    mode: "persistent",
    idle_timeout_ms: 1_800_000,
    context_carryover: true,
    // hermes's own ACP server has been observed to hit its internal
    // max-tool-iterations cap, produce a final answer, and then never
    // send the `prompt` JSON-RPC response — hanging the daemon's turn
    // drain loop forever with no other adapter-side signal available.
    // 5 minutes of true silence (reset on any ACP traffic, so a long
    // legitimate tool-call chain doesn't false-positive) is generous
    // enough to not trip during normal use.
    turn_idle_timeout_ms: 300_000,
  },
  // System-prompt channel via the bundled `agentproto-system-prompt` hermes
  // plugin (plugin/agentproto-system-prompt/). Hermes' ACP mode passes no
  // `ephemeral_system_prompt` (and `HERMES_EPHEMERAL_SYSTEM_PROMPT` is only
  // read by the CLI/gateway, not `hermes acp`), so the plugin's
  // `register_system_prompt_section` is the ONLY channel: it reads the path
  // in this env var and registers the file's text as cache-safe sections
  // hermes renders once at session start and freezes (the text survives
  // resume). The runtime only routes through this channel while the plugin
  // is installed AND enabled on the host (`hermesSystemPromptPluginStatus`,
  // checked per spawn — `agentproto adapters hermes-plugin install
  // --enable`); over `maxChars` it falls back to a first-prompt prefix + a
  // warning naming the limit.
  systemPrompt: {
    via: "env-file",
    env: "AGENTPROTO_SYSTEM_PROMPT_FILE",
    maxChars: MAX_HERMES_SYSTEM_PROMPT_CHARS,
  },
  models: {
    // Cheap OpenRouter models by default — hermes is the budget delegation
    // arm (a Sonnet default would defeat the purpose). glm-5.2 + deepseek
    // are the go-to cheap coders.
    default: "z-ai/glm-5.2@openrouter",
    // Generated from the shared provider catalog so the Configuration Lab /
    // harness picker shows genuinely reachable OpenRouter + OpenAI models
    // instead of a hand-maintained static list. Anthropic models are filtered
    // out at generation time (and enforced by deny below). The free-form
    // `model` option still accepts any valid OpenRouter/OpenAI id.
    allowed: buildHermesModelMenu(),
    // Anthropic models are reserved for the dedicated claude-code adapter —
    // hermes must NEVER route to them, even if a caller passes the id
    // explicitly. Enforced at compose time (RuntimeConfigError), so the
    // budget arm can't silently burn premium Anthropic spend.
    deny: ["anthropic/*", "claude-*"],
    env: {
      openrouter: "OPENROUTER_API_KEY",
      openai: "OPENAI_API_KEY",
      // Hugging Face Inference Providers router (hermes' native `huggingface`
      // provider reads HF_TOKEN). Selected per session through the
      // `huggingface:<model>` /model form — see `normalizeModelForWire`.
      huggingface: "HF_TOKEN",
    },
    // hermes keeps its own configured default when given a model via the
    // ACP session config — selection must go through a `/model <id>`
    // control turn instead. See AgentCliModels.apply.
    apply: "command",
  },
  capabilities: {
    // `session_command_self` allow-list (see harness types). The daemon also
    // requires the command to be in the session's live `availableCommands`.
    selfCommands: ["compress", "model"],
    streaming: true,
    tool_calls: true,
    sub_agents: true,
    file_io: true,
    multimodal: true,
    resumable: false,
    bidirectional: true,
    // Hermes has a verified native TUI resume path:
    // `hermes --resume <SESSION> --tui`. This lets the daemon offer
    // provider-native terminal restart for Hermes sessions, distinct from
    // its ACP-level `resumable: false` honesty.
    // Gated on Node ≥22.5: hermes TUI uses node:sqlite which is
    // unavailable on older runtimes — attempting pty-native restart on
    // Node <22.5 errors at startup, not at resume.
    nativeTerminalResume: (() => {
      const [major, minor] = process.versions.node.split(".").map(Number)
      return (major ?? 0) > 22 || ((major ?? 0) === 22 && (minor ?? 0) >= 5)
    })(),
    // AIP-72 section 9: no native memory projection here, the in-force
    // memory digest rides the declared system-prompt channel at spawn.
    memory: { inject: "system-prompt", capture: "none" },
  },
  modes: [
    {
      id: "default",
      description:
        "Standard interactive mode — loads ~/.hermes/config.yaml and auto-injects " +
        "rules/memory/preloaded skills as usual.",
    },
    {
      id: "lean",
      description:
        "Same as `default`: hermes has no flag that shrinks its preloaded context.",
      status: "noop",
      status_note:
        "Measured no-op with `--ignore-user-config`, the flag this mode used to pass: hermes " +
        "skills live in a separate skills dir (not config), so prompt-size was " +
        "byte-identical. The flag is gone because hermes 1.x refuses it over ACP without a " +
        "model and a provider on the command line. The real lean lever is narrowing the " +
        "mounted toolset.",
    },
  ],
  options: [
    {
      id: "skills",
      type: "string" as const,
      description:
        "Preload one or more agentskills.io-compatible skills for the session " +
        "(comma-separate for multiple), via hermes' `--skills` global flag, " +
        "which MUST precede the `acp` subcommand baked into `bin_args`.",
      bin_args_prepend: ["--skills", "{value}"],
    },
    {
      id: "model",
      // string (not enum) so any valid OpenRouter/OpenAI model ID is accepted
      // without a code change to expand the list. Applied via ACP
      // newSession(model:...) — hermes reads the model from the ACP session
      // config, not from its own CLI args. Anthropic ids are denied
      // (models.deny) — those are reserved for the claude-code adapter.
      type: "string" as const,
      description:
        "Model ID routed through OpenRouter/OpenAI " +
        "(e.g. 'deepseek/deepseek-v4-pro', 'z-ai/glm-5.2@openrouter', 'moonshotai/kimi-k2@openrouter'). " +
        "Anthropic models are not permitted on hermes — use the claude-code " +
        "adapter for those. " +
        "Applied via a `/model <id>` control turn after the session is created " +
        "(hermes ignores the ACP session model config). " +
        "Omit to use the hermes default.",
    },
    {
      id: "effort",
      type: "enum" as const,
      enum: ["low", "medium", "high", "xhigh", "max"],
      description:
        "Reasoning effort level passed to hermes via ACP newSession. " +
        "Omit to use the hermes default.",
    },
  ],
  tags: ["hermes", "nous", "acp", "agent-runtime"],
  metadata: {
    // Opts hermes into `agentproto install skill/<slug>` fan-out (no
    // --target given): skills get copied one subdir per skill into
    // hermes's own skills directory, alongside whatever it ships
    // natively. See packages/cli/src/commands/skill-install/types.ts
    // `AdapterSkillsTarget` for the shape + guard.
    skills: { format: "flat-dir", dir: "~/.hermes/skills" },
  },
})

export function hermesRuntime(): AgentCliRuntime {
  return createAgentCliRuntime(hermes)
}

/** Shape of one `~/.hermes/auth.json` `credential_pool` entry this strategy
 *  reads. Only non-secret fields — never the credential value itself. The
 *  pool's own `key_env` (when present) is preserved verbatim: hermes' native
 *  kimi/moonshot slot is `KIMI_API_KEY`, NOT `MOONSHOT_API_KEY`, so this must
 *  never derive/normalize an env var name from the provider id. */
interface HermesCredentialPoolEntry {
  provider?: unknown
  key_env?: unknown
  fingerprint?: unknown
  base_url?: unknown
  baseUrl?: unknown
}

interface HermesAuthFile {
  credential_pool?: unknown
}

interface HermesModelsCacheFile {
  models?: unknown
}

/**
 * Best-effort capability discovery for hermes: parses hermes' OWN native
 * stores (`~/.hermes/auth.json`, `~/.hermes/provider_models_cache.json`)
 * rather than the manifest's generic `models.env` slots, so it reflects
 * what's ACTUALLY configured on this host, not just what the adapter
 * declares it's capable of. Never throws — `discoverCapabilities` also
 * catches, but every read here is independently defensive so a single
 * malformed file doesn't blank out the providers a good file already
 * yielded.
 */
export const hermesCapabilities: CapabilityStrategy = async (def, ctx) => {
  const authPath = join(ctx.homeDir, ".hermes", "auth.json")
  const modelsCachePath = join(ctx.homeDir, ".hermes", "provider_models_cache.json")

  const authStores: AuthStore[] = [
    { kind: "file", path: "~/.hermes/auth.json", format: "json", providerKeyed: true },
  ]

  const providers: ProviderCapability[] = []
  const authRaw = await ctx.readFile(authPath)
  if (authRaw !== null) {
    try {
      const parsed = JSON.parse(authRaw) as HermesAuthFile
      const pool = Array.isArray(parsed.credential_pool) ? parsed.credential_pool : []
      for (const entry of pool as HermesCredentialPoolEntry[]) {
        if (typeof entry !== "object" || entry === null) continue
        const id = typeof entry.provider === "string" ? entry.provider : undefined
        if (!id) continue
        const keyEnv = typeof entry.key_env === "string" ? entry.key_env : undefined
        const fingerprint = typeof entry.fingerprint === "string" ? entry.fingerprint : undefined
        const baseUrl =
          typeof entry.base_url === "string"
            ? entry.base_url
            : typeof entry.baseUrl === "string"
              ? entry.baseUrl
              : undefined
        // Never guess an env var from the provider id (that's exactly the
        // KIMI_API_KEY vs MOONSHOT_API_KEY trap) — only trust an explicit
        // key_env; otherwise the credential's origin is the pool file itself.
        const source: CredSource = keyEnv
          ? { kind: "env", var: keyEnv }
          : { kind: "file", path: "~/.hermes/auth.json", pointer: `credential_pool[provider=${id}]` }
        providers.push({
          id,
          billingEndpoint: id,
          cred: {
            present: true,
            source,
            ...(fingerprint ? { fingerprint } : {}),
          },
          ...(baseUrl ? { baseUrl } : {}),
        })
      }
    } catch (err) {
      ctx.warn(
        `hermes capability discovery: could not parse ~/.hermes/auth.json: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  let ids: string[] | undefined
  let stale = true
  const cacheRaw = await ctx.readFile(modelsCachePath)
  if (cacheRaw !== null) {
    try {
      const parsedCache = JSON.parse(cacheRaw) as HermesModelsCacheFile
      ids = Array.isArray(parsedCache.models)
        ? parsedCache.models.filter((m): m is string => typeof m === "string")
        : undefined
      stale = false
    } catch (err) {
      ctx.warn(
        `hermes capability discovery: could not parse ` +
          `~/.hermes/provider_models_cache.json: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }

  const modelApply = def.models?.apply
  return {
    adapter: def.id,
    source: "discovered",
    discoverable: "live",
    authStores,
    providers,
    models: {
      mechanism: "file-cache",
      ref: "hermes model --refresh",
      ...(ids ? { ids } : {}),
      stale,
    },
    endpointCompat: {},
    application: {
      modelApply: modelApply === "command" || modelApply === "arg" ? modelApply : "config",
      postureApply: "none",
      coupled: false,
    },
  }
}

/** Cumulative usage `readHermesUsage` returns; absent = not reported. */
export interface HermesUsage {
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number
}

interface HermesSessionUsageRow {
  billing_provider?: string | null
  estimated_cost_usd?: number | null
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_tokens?: number | null
  cache_write_tokens?: number | null
  reasoning_tokens?: number | null
}

/** Project a `sessions` row to `HermesUsage`, dropping NULL / missing
 *  columns instead of coercing them to 0. */
export function hermesRowUsage(row: HermesSessionUsageRow): HermesUsage {
  // hermes' own estimate for a Hugging Face router session comes from the
  // router's models API and is not a per-token USD price (observed: $4494 for
  // 18k tokens). Drop it so the daemon prices the tokens from the catalogue's
  // per-model/provider HF table, or reports the cost as unknown.
  const untrustedCost = row.billing_provider === "huggingface"
  return {
    ...(row.estimated_cost_usd != null && !untrustedCost ? { costUsd: row.estimated_cost_usd } : {}),
    ...(row.input_tokens != null ? { tokensIn: row.input_tokens } : {}),
    ...(row.output_tokens != null ? { tokensOut: row.output_tokens } : {}),
    ...(row.cache_read_tokens != null ? { cacheReadTokens: row.cache_read_tokens } : {}),
    ...(row.cache_write_tokens != null ? { cacheWriteTokens: row.cache_write_tokens } : {}),
    ...(row.reasoning_tokens != null ? { reasoningTokens: row.reasoning_tokens } : {}),
  }
}

/**
 * The state.db holding a session: the one of its private home (`configDir`, the
 * directory the session was spawned with), else the operator's own, for a
 * hermes run outside agentproto or a session older than per-session homes.
 */
export function hermesStateDbPath(configDir?: string): string {
  const own = configDir !== undefined && existsSync(join(configDir, HERMES_SESSION_HOME_MARKER))
  return join(own ? configDir : resolveHermesHome(), "state.db")
}

/** Best-effort read of a hermes session's cost/token usage from its state.db.
 *
 *  hermes writes the per-turn cost to state.db slightly AFTER the ACP turn
 *  ends, so a single read right at turn-end usually finds the cost column
 *  still null. We poll a few times with a short backoff until the cost lands
 *  (or give up — best-effort, never throws). Bounded so a missing write can't
 *  hang the caller (the turn-end path awaits this). */
export async function readHermesUsage(
  sessionId: string,
  ctx?: { configDir?: string },
): Promise<HermesUsage | null> {
  try {
    const dbPath = hermesStateDbPath(ctx?.configDir)
    const ATTEMPTS = 6
    const DELAY_MS = 130
    let last: HermesUsage | null = null
    for (let i = 0; i < ATTEMPTS; i++) {
      const db = await openSqlite(dbPath, { readOnly: true })
      // `select *` so an older state.db without the cache/reasoning columns
      // still reads (the missing ones just stay absent).
      const row = db.prepare("select * from sessions where id = ?").get(sessionId) as
        | HermesSessionUsageRow
        | undefined
      db.close()
      if (row) {
        last = hermesRowUsage(row)
        // Cost has landed (non-null) → done. Otherwise keep polling: the row
        // exists but hermes hasn't written the cost for this turn yet.
        if (row.estimated_cost_usd != null) return last
      }
      if (i < ATTEMPTS - 1) await new Promise(r => setTimeout(r, DELAY_MS))
    }
    return last
  } catch {
    return null
  }
}

export {
  HERMES_GATEWAY_IDLE_EXIT_SECONDS,
  HERMES_SESSION_HOME_MARKER,
  deriveSessionConfig,
  filterDotenv,
  hermesStateHome,
  stopHermesSessionGateway,
} from "./session-home.js"
export {
  HERMES_SYSTEM_PROMPT_PLUGIN_NAME,
  MAX_HERMES_SYSTEM_PROMPT_CHARS,
  bundledHermesSystemPromptPluginDir,
  hermesSystemPromptPluginStatus,
  installHermesSystemPromptPlugin,
  resolveHermesHome,
} from "./system-prompt-plugin.js"
export type {
  HermesSystemPromptPluginEnableResult,
  HermesSystemPromptPluginStatus,
  HermesSystemPromptPluginStatusOptions,
  InstallHermesSystemPromptPluginOptions,
  InstallHermesSystemPromptPluginResult,
} from "./system-prompt-plugin.js"

export type { AgentCliHandle, AgentCliRuntime }
