/**
 * @agentproto/adapter-mastracode — AIP-45 adapter for Mastra Code.
 *
 * Mastra Code does not currently expose a discoverable ACP subcommand
 * (`mastracode acp --help` prints the top-level CLI help). We spawn
 * its documented headless CLI via `npx -y mastracode` and mark this
 * adapter as a print/headless protocol arm rather than claiming ACP.
 *
 *   import { mastracode, mastracodeRuntime } from "@agentproto/adapter-mastracode"
 *   const session = await mastracodeRuntime().start()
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
import { DEFAULT_ANTHROPIC_MODEL, listModels } from "@agentproto/model-catalog"
import {
  deriveDeclaredCapabilities,
  type CapabilityStrategy,
  type ProviderCapability,
} from "@agentproto/provider-kit"

/**
 * Build mastracode's model menu from the shared provider catalog. Mastra Code
 * routes by the model id's own `<provider>/<id>` prefix, so every entry
 * carries the billing provider.
 *
 * Providers: Anthropic, OpenAI, OpenRouter, Google — matching models.env.
 */
function buildMastracodeModelMenu(): Array<{ id: string; provider: string }> {
  const supported = [
    { provider: "anthropic", prefix: "anthropic" },
    { provider: "openai", prefix: "openai" },
    { provider: "openrouter", prefix: "openrouter" },
    { provider: "google", prefix: "google" },
  ] as const

  const seen = new Set<string>()
  const out: Array<{ id: string; provider: string }> = []

  for (const { provider, prefix } of supported) {
    for (const model of listModels({ kind: "llm", provider })) {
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
 * The model a spawn runs when the caller picks none. The daemon already
 * resolves billing for a model-less spawn from `models.default` (an Anthropic
 * model), but nothing passed it to the CLI, so mastracode fell back to its OWN
 * built-in default, an OpenAI model (`openai/gpt-5.5` in 0.39, `gpt-5.6-sol`
 * in 0.50): the turn then failed without OPENAI_API_KEY, or billed a provider
 * the operator never chose. It rides the base `bin_args`, and a chosen
 * `model` option is composed AFTER it, so the caller's `--model` wins
 * (mastracode parses flags with `util.parseArgs`: the last value wins).
 */
export const MASTRACODE_DEFAULT_MODEL = `anthropic/${DEFAULT_ANTHROPIC_MODEL}`

export const mastracode: AgentCliHandle = defineHarness({
  name: "mastracode",
  id: "mastracode",
  description:
    "Mastra Code — terminal-based AI coding agent with persistent threads, tools, modes, and multi-provider model support. Current CLI exposes TUI/headless operation, not ACP; spawned via a version-pinned `npx -y mastracode@0.52.3`.",
  version: "0.1.0",
  bin: "npx",
  // Pinned like codex/claude-code: an unversioned npx target resolves the
  // registry latest at session start, so what runs would drift silently and
  // the weekly pin check could neither move nor smoke-prove it.
  bin_args: ["-y", "mastracode@0.52.3", "--model", MASTRACODE_DEFAULT_MODEL],
  install: [{ method: "npm", package: "mastracode@0.52.3", global: true }],
  version_check: {
    // PRESENCE probe — local (global npm tree), not a registry query.
    // Also probe the system npm prefix used by root/sudo installs (the
    // image may give the unprivileged user a different, writable prefix).
    cmd:
      "npm ls -g mastracode --depth=0 " +
      "|| npm ls -g --prefix /usr mastracode --depth=0",
    parse: "mastracode@(\\d+\\.\\d+\\.\\d+)",
    range: "=0.52.3",
    timeout_ms: 15_000,
  },
  // `bin_args` pins `mastracode@<x.y.z>`, so `harness outdated` reports the
  // npx pin (bump it in this file). This upgrade block only moves the global
  // npm install that `version_check` probes: registry latest, in-place
  // reinstall, and an exact-version rollback for a failed post-upgrade probe.
  upgrade: {
    latest: { npm: "mastracode" },
    cmd: ["npm", "i", "-g", "mastracode@latest"],
    rollback: ["npm", "i", "-g", "mastracode@{version}"],
  },
  auth: {
    ref: "./SECRETS.md",
    state: {
      // The env names mastracode actually consults per provider. For Google it
      // is GOOGLE_API_KEY, not GOOGLE_GENERATIVE_AI_API_KEY: @mastra/core's
      // PROVIDER_REGISTRY.google.apiKeyEnvVar is the alias array
      // ["GOOGLE_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY"], but @mastra/code-sdk
      // collapses it to envVars[0] (GOOGLE_API_KEY) before the env-key check.
      env: [
        "ANTHROPIC_API_KEY",
        "OPENAI_API_KEY",
        "OPENROUTER_API_KEY",
        "GOOGLE_API_KEY",
      ],
    },
  },
  // Mastra Code's model router reads the provider straight off each id's own
  // `<provider>/<id>` prefix and consults the matching provider env var
  // (ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, …). There is no
  // fixed provider. Declaring this lets the runtime's billing-auth
  // resolver and catalog eligibility manifest include api-key profiles for the
  // model-derived direct endpoint.
  modelDerivedApiKey: true,
  // mastracode ships TWO independent native OAuth logins, each reached via
  // its TUI `/login` flow and stored in the CLI's own auth.json under its
  // app-data dir — the runtime declares one provider-scoped `authSubscription`
  // surface per login (see `subscriptionSurfaceFor` in `@agentproto/runtime`'s
  // spawn-defaults.ts, which resolves the matching entry for a spawn's
  // resolved provider). Both are EXTERNAL: the runtime injects no bearer —
  // an agentproto-held `sk-ant-oat…`/ChatGPT access token presented on
  // mastracode's x-api-key channel is rejected upstream as an invalid key,
  // so the ONLY working subscription path is the CLI's own login. Each
  // entry verifies its own login is present (fail-loud, via the
  // `mastracode` provision recipe's `anthropic-oauth`/`openai-oauth`
  // methods) and scrubs the matching api-key var so a leftover
  // ANTHROPIC_API_KEY/OPENAI_API_KEY can't override it.
  //   - anthropic: `anthropicOAuthProvider` (Claude Pro/Max).
  //   - openai: `openaiCodexOAuthProvider` (ChatGPT), stored under the
  //     auth.json key `openai-codex` — verified against a live login.
  // Each is scoped to its own `provider`, so neither ever lights up the
  // other's (or openrouter/google's) models.
  authSubscription: [
    { external: true, provider: "anthropic" },
    { external: true, provider: "openai" },
  ],
  sandbox: "./SANDBOX.md",
  protocol: "print",
  print: {
    prompt_flag: "--prompt",
    output_format: ["--output", "jsonl"],
    pre_prompt: [],
    resume: { flag: "--thread", kind: "value" },
    event_schema: "mastra-jsonl",
  },
  session: {
    mode: "ephemeral",
    idle_timeout_ms: 1_800_000,
    context_carryover: false,
  },
  // Mastra's model router reads the provider straight off each id's own
  // `<provider>/<id>` prefix (no adapter mode), so the route falls out of the
  // chosen model — there is nothing independent to select → derived-from-model.
  routeSelection: "derived-from-model",
  models: {
    default: MASTRACODE_DEFAULT_MODEL,
    // Generated from the shared provider catalog so the Configuration Lab /
    // harness picker shows genuinely reachable Anthropic / OpenAI / OpenRouter
    // / Google models. The free-form `model` option still accepts any id.
    allowed: buildMastracodeModelMenu(),
    env: {
      anthropic: "ANTHROPIC_API_KEY",
      openai: "OPENAI_API_KEY",
      openrouter: "OPENROUTER_API_KEY",
      // mastracode reads GOOGLE_API_KEY for `google` (see the auth.state.env
      // note above) — NOT GOOGLE_GENERATIVE_AI_API_KEY.
      google: "GOOGLE_API_KEY",
    },
  },
  capabilities: {
    streaming: true,
    tool_calls: true,
    sub_agents: true,
    file_io: true,
    multimodal: false,
    // `mastracode --thread <id>` reattaches to a prior thread with real
    // persisted memory (confirmed cross-process: separate spawn, same
    // thread id, correct continuity). `print.resume` below drives this.
    resumable: true,
    bidirectional: false,
    // It refuses a tool name it was not listed, but the daemon's `tool_call`
    // is listed and reaches the hidden ones. Without this an executor loads
    // the schema of every daemon tool on each turn.
    deferredToolDiscovery: true,
  },
  modes: [
    {
      id: "default",
      description:
        "Default headless mode. Mastra Code defaults to build mode when omitted.",
    },
    {
      id: "plan",
      description:
        "Plan-only mode — analyze architecture and propose implementation plans before writing code.",
      bin_args_append: ["--mode", "plan"],
    },
    {
      id: "build",
      description:
        "Build mode — file edits and shell commands use Mastra Code's configured permissions.",
      bin_args_append: ["--mode", "build"],
    },
    {
      id: "fast",
      description: "Fast mode — lower-latency answers and small edits.",
      bin_args_append: ["--mode", "fast"],
    },
  ],
  options: [
    {
      id: "model",
      type: "string",
      description:
        "Provider/model override for this operator binding (e.g. `anthropic/claude-sonnet-5-5`).",
      bin_args_template: ["--model", "{value}"],
    },
    {
      id: "thinking_level",
      type: "enum",
      enum: ["off", "low", "medium", "high", "xhigh"],
      description: "Thinking level passed to Mastra Code.",
      bin_args_template: ["--thinking-level", "{value}"],
    },
    {
      id: "timeout",
      type: "integer",
      min: 1,
      max: 86_400,
      description: "Maximum headless run duration in seconds.",
      bin_args_template: ["--timeout", "{value}"],
    },
  ],
  continuation: {
    default: "none",
    supported: ["none", "transcript", "native-resume"],
  },
  metadata: {
    acp: {
      checked: "2026-06-30",
      result:
        "`mastracode acp --help` prints top-level Mastra Code help; no ACP subcommand is currently discoverable.",
    },
    lean: {
      checked: "2026-07-03",
      result:
        "No `lean` mode declared. The headless entrypoint this adapter spawns " +
        "(runMCCli, driven by `--prompt`) has no flag to drop skill/subagent/OM " +
        "scaffolding, and does not read the MASTRACODE_DISABLE_MCP / " +
        "MASTRACODE_DISABLE_HOOKS / MASTRACODE_DISABLE_MEMORY env vars — those " +
        "are wired only into the interactive TUI entrypoint (tuiMain), so declaring " +
        "them here would silently do nothing. `--settings <path>` could point at a " +
        "leaner packaged settings.json, but that means shipping and maintaining an " +
        "actual settings file, not just a manifest patch — revisit if worth doing.",
    },
  },
  tags: ["mastracode", "mastra", "print", "agent-runtime", "coding"],
})

export function mastracodeRuntime(): AgentCliRuntime {
  return createAgentCliRuntime(mastracode)
}

/**
 * Mastra Code reads provider API keys straight from the ambient env per
 * `models.env` (ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, …).
 * There is no native creds/model-listing store to discover, so this stays on
 * the manifest-derived env-slot projection for `providers`/`models`/
 * `authStores`. It does enhance the provider list with the wire protocol each
 * direct route speaks, and it is honest that every route is api-key only —
 * Mastra Code has no Anthropic subscription bearer path.
 */
function apiModeForProvider(id: string): ProviderCapability["apiMode"] {
  if (id === "anthropic") return "anthropic"
  if (id === "openai" || id === "openrouter") return "chat_completions"
  return undefined
}

export const mastracodeCapabilities: CapabilityStrategy = async (def, ctx) => {
  const base = deriveDeclaredCapabilities(def)
  const providers: ProviderCapability[] = base.providers.map((p) => ({
    ...p,
    apiMode: apiModeForProvider(p.id),
    cred: {
      ...p.cred,
      // The manifest already names the env var; reflect whether it is present
      // on this host without ever surfacing the value.
      present: !!ctx.env[p.cred.source.kind === "env" ? p.cred.source.var : ""],
    },
  }))
  return {
    ...base,
    source: "discovered",
    discoverable: "live",
    providers,
    application: { modelApply: "arg", postureApply: "arg", coupled: false },
  }
}

export type { AgentCliHandle, AgentCliRuntime }
