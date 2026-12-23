# Harnesses

A **harness** is the engine a session runs: the agent CLI itself — claude-code,
hermes, opencode, codex, mastra-agent, openclaw, antigravity, jcode, grok-cli,
copilot-cli, pi, and whatever your team ships. A harness package declares:

- Where to download the binary (npm / brew / curl / pip / cargo / go /
  download) — see [`verbs/install.md`](../verbs/install.md).
- How to verify the install (`version_check`).
- Optional post-install setup steps (AIP-29 § Setup; see
  [`verbs/setup.md`](../verbs/setup.md)).
- How to spawn the agent for a single turn or a long-lived session.

The CLI loads a harness by slug; the AgentProto runtime treats every harness
uniformly through `@agentproto/harness`.

> **Two words, one page.** The engine a session runs is its **harness**. An
> **adapter** is something else: a real translation between two formats or
> protocols (a messaging channel, a browser provider, a knowledge or tool-SDK
> bridge), plus the swarm-kernel extensions the `agentproto adapters` verb
> manages. The `adapter` spelling of *harness* still works everywhere and warns
> — see [below](#harness-is-the-canonical-name-adapter-is-deprecated) for the
> exact surface table, and [the end of this page](#harness-vs-adapter-vs-plugin)
> for the contrast.

## Naming convention

Per the
[`PLUGINS.md`](../../../PLUGINS.md#where-to-publish) conventions:

| Scope                          | Owner                       |
| ------------------------------ | --------------------------- |
| `@agentproto/harness-<slug>`   | blessed by agentproto-org (canonical, AIP-70) |
| `@agentproto/adapter-<slug>`   | blessed by agentproto-org (deprecated spelling, still published) |
| `@<vendor>/agentproto-harness-<slug>` | vendor-owned          |
| `@<vendor>/agentproto-adapter-<slug>` | vendor-owned (deprecated spelling) |
| `<slug>-agentproto-adapter`    | community / unscoped        |

Discovery (CLI ≥ 1.32.0) accepts both `harness-` and `adapter-` spellings and
gives the canonical `harness-` one the win on a same-slug collision; the bare
`@agentproto/harness` package never matches a slug. Today the first-party
packages still ship as `@agentproto/adapter-<slug>` — `agentproto install
<slug>` resolves either, so a config written against the old name keeps
working. The CLI doesn't care about the scope at all: any package on the
resolution path with a valid `AgentCliHandle` works, and the conventions exist
for human discoverability. The daemon's MCP surface exposes the same listing
under `harness_list` (canonical, rows under `harnesses`) and `adapter_list`
(deprecated alias, rows under `adapters`, retained for older clients and
daemons): both accept the same slug filters.

## `harness` is the canonical name, `adapter` is deprecated

Per the AIP-70 glossary, the agent CLI a session runs is its **harness**.
Every surface that took `adapter` now takes `harness`; the old name still
works, and every use of it returns a dated warning: "`adapter` is
deprecated and will be removed in the next major of @agentproto/runtime;
use `harness`". A later major release removes the old names.

| Surface | Canonical | Deprecated alias (still works, warns) |
| ------- | --------- | -------------------------------------- |
| MCP tools | `harness_list`, `harness_models`, `harness_install`, `harness_capabilities` | `adapter_list`, `adapter_models`, `adapter_install` |
| List key | `harnesses` (in `harness_list`, `GET /harnesses`) | `adapters` (repeated next to `harnesses` for now) |
| Tool argument | `harness` (`agent_start`, `session_continue_fresh`, `app_run`, `catalog_models`, `harness_models`, `harness_capabilities`, `agent_export`, `user_preset_save`, `workflow_start` steps, `inbound_watcher_start`, judge gates `judge.harness`, decision `profileOptions.escalation.harness`) | `adapter` |
| HTTP | `GET /harnesses`, `POST /harnesses/:slug/install`, `harness` in the `POST /sessions/agent` body, `?harness=` on `GET /sessions/:id/export` and `GET /catalog/models` | `GET /adapters`, `POST /adapters/:slug/install`, `adapter`, `?adapter=` |
| Session descriptor | `harness` (always set when the session has one) | `adapterSlug` (same value) |
| CLI flag | `--harness` (`cron add`, `preset add`, `auth provider set`, `sandbox egress-health`, `sessions export`/`story`, `worktree-agent run`) | `--adapter` (prints the warning on stderr) |
| Config | `defaults.harnesses.<slug>.*`, `daemon.harnessCacheRetentionDays` | `defaults.adapters.<slug>.*`, `daemon.adapterCacheRetentionDays` |

Resolution is always `harness ?? adapter ?? preset.harness ?? preset.adapter`.
In config, a field set under `defaults.harnesses.<slug>` wins over the same
field under `defaults.adapters.<slug>`; the daemon reads the old key as a
fallback and logs the warning once, it never rewrites your config file.
`config_get` lists the new keys and flags the old ones with
`deprecated: { replacedBy, message }`. The package names
(`@agentproto/adapter-<slug>`) and the `~/.agentproto/adapter-config/<id>`
directory are unchanged.

## Installing

```bash
agentproto install claude-code
```

The verb resolves `@agentproto/adapter-claude-code` from npm, reads
its manifest, walks the declared `install[]` steps in order until one
succeeds, then runs the optional `setup[]` pipeline. The ledger at
`~/.agentproto/setup/<slug>.json` records what landed so re-runs are
idempotent. Pass `--force` to redo, `--dry-run` to plan, `--skip-setup`
to install but defer configuration.

Harness package pins are checked weekly by `scripts/check-adapter-pins.mjs`; the schedule and tracking issue live in [`.github/workflows/adapter-pins.yml`](../../../.github/workflows/adapter-pins.yml). A pin is what really runs: the `<pkg>@<x.y.z>` npx target in `bin_args`, the versioned `install[].package` of a global CLI, or a harness dependency (`@mastra/*`, `mastracode`, `@agentclientprotocol/*`, `@anthropic-ai/claude-agent-sdk`) in the harness package's `package.json`. The checker also lints each harness package: an unpinned npx spawn or npm install, an install pin that differs from the spawn pin, an exact `version_check.range` guard that differs from the pin, and a global CLI floor below its install pin are reported, because the weekly bump cannot move them. `scripts/bump-adapter-pins.mjs` rewrites minor/patch drift (refreshing `pnpm-lock.yaml` when a `package.json` moved) and resyncs desynced `=` guards; majors stay a human migration. The checker also reports the `@agentclientprotocol/sdk` version declared in `packages/` (the client that talks to every ACP harness); that one is never bumped automatically.

## Running

Single turn:

```bash
agentproto run claude-code --prompt "Hello"
```

Persistent session:

```bash
agentproto sessions start claude-code --workspace my-project --attach
```

See [`verbs/run.md`](../verbs/run.md) and
[`verbs/sessions.md`](../verbs/sessions.md).

## The mastra-agent harness

`@agentproto/adapter-mastra-agent` is the **first-party harness** — unlike
the others, it does not wrap an external CLI. It parses an
AIP-42 `AGENT.md` manifest, builds a live Mastra agent
(`@agentproto/bridge`), and serves it over AIP-44 ACP (Agent Client
Protocol). Internally it uses Mastra's model router, which accepts any
`provider/model` string the Mastra gateway can route:

- `anthropic/claude-opus-4-8` → `ANTHROPIC_API_KEY`
- `openrouter/z-ai/glm-5.2` → `OPENROUTER_API_KEY` (the default model)
- `openai/gpt-4.1` → `OPENAI_API_KEY`
- `google/gemini-2.5-pro` → `GOOGLE_GENERATIVE_AI_API_KEY`
- Plus `groq/…`, `xai/…`, `mistral/…`, `deepseek/…`

The harness includes workspace tools (list_dir, read_file, write_file,
edit_file, run_command) confined to the session cwd, and per-conversation
memory via Mastra's LibSQL (SQLite) store at
`~/.agentproto/mastra-agent/memory.db`.

```bash
# Via the agentproto CLI
agentproto run mastra-agent --model anthropic/claude-opus-4-8 -p "Hello"

# Standalone ACP binary
agentproto-mastra acp --model openrouter/z-ai/glm-5.2
```

See [`models.md`](../verbs/models.md) to list mastra-agent's models with
provider-key status.

## Auth modes

How each harness bills, as declared in its manifest (`authSubscription` =
the user's own CLI login can be used; `agentproto adapters list` and `/agents`
read the same declaration). "Own login" means `auth.mode: "subscription"`
is accepted and the runtime verifies the CLI's existing login instead of
injecting a key.

| Harness        | Own login (subscription) | Notes                                                                 |
| -------------- | ------------------------ | --------------------------------------------------------------------- |
| `jcode`        | Yes: Claude Max, ChatGPT | `jcode login --provider claude\|openai`; API-key routes are separate. |
| `openclaw`     | Gateway-managed          | The Gateway holds the model login (OAuth or key); the harness only authenticates to the Gateway and declares no `authSubscription`. |
| `mastra-agent` | No, API key by design    | First-party runtime; model keys come from the spawn env.              |

The other harnesses are documented in their own manifests; this table lists
only the ones whose mode is easy to misread.

## Authoring a harness

The `defineHarness` API lives in `@agentproto/harness`. A minimal harness
looks like:

```ts
import { defineHarness } from "@agentproto/harness"

export const myAgent = defineHarness({
  id: "my-agent",
  displayName: "My Agent",
  install: [
    {
      method: "npm",
      package: "my-agent-cli",
      global: true,
    },
  ],
  version_check: {
    cmd: "my-agent --version",
    parse: "v(\\d+\\.\\d+\\.\\d+)",
  },
  spawn: {
    cwd: ".",
    args: ["--print"],
    stdin: "prompt",
  },
})
```

Newly shipped manifest fields (this release):

- `modes` entries can carry `status` (`active`/`noop`/`planned`),
  `status_note`, `bin_args_prepend`, `apply` (`bin_args`/`config`), and
  `env_unset`.
- `options` map entries can carry `bin_args_prepend`, `bin_args_template`,
  `bin_args_append_when_true`, `env`, and `env_unset`.
- `models.deny?: string[]` reserves provider/model patterns (e.g. hermes
  denies Anthropic ids so a dedicated claude-code harness owns them).
- `models.apply?: "config" | "command" | "arg"` selects how the requested
  model is applied at spawn time (`"config"` is the default; `"arg"` composes
  it into `bin_args` via `models.bin_args_template`, e.g. codex-acp's
  `-c model="<id>"`).
- `models.allowed` entries can be bare id strings (back-compat) or structured
  objects `{ id, provider?, mode? }` that bind a model to its billing provider
  and harness mode. This is what lets model pickers (e.g. the VS Code extension)
  pin the gateway when a user selects a model. (This manifest-level binding is
  what the runtime surfaces per-session as the **`route`** config axis — the
  endpoint/gateway rail; see [`verbs/sessions.md`](../verbs/sessions.md#config-axes-mcphttp).)
- `routeSelection?: "free" | "derived-from-model"` tells the launch UI how the
  route is chosen. `"free"` (default) means the user picks the route
  independently; `"derived-from-model"` means the endpoint is implied by the
  model id's vendor prefix (e.g. `pi`/`opencode`).
- `modelDerivedApiKey?: boolean` marks harnesses whose API-key auth is derived
  from the requested model rather than a fixed `provider` (e.g. `pi`,
  `opencode`, `mastracode`).
- `authSubscription?: { setEnv?: string, external?: true, conflictEnv?: string[], unsetEnvAdd?: string[] }`
  declares subscription (OAuth) billing support. `external: true` is the
  file-based / "use my existing login" shape (Codex, Gemini): the CLI reads
  its own login file, the runtime injects nothing, and only scrubs conflicting
  api-key env vars. `setEnv` is the bearer-injection shape (Claude Code). The
  two are mutually exclusive.
- `print.event_schema?: "claude-stream-json" | "mastra-jsonl" | "antigravity-stream-json"`
  selects the wire-event taxonomy for `protocol: "print"` harnesses. The
  `antigravity-stream-json` value still parses Google Antigravity's
  `--output-format stream-json` output, but no shipped harness runs it:
  antigravity now spawns `agy acp` on `protocol: "acp"` instead of the
  print arm.

The AgentProto spec for the harness shape is AIP-45 — see
<https://agentproto.sh/docs/aip-45>.

## Generic ACP agents (zero-code)

Not every ACP agent needs its own npm harness package. AgentProto's ACP
protocol arm is fully harness-agnostic — it performs the standard
[Agent Client Protocol](https://agentclientprotocol.com) `initialize` /
`session/new` handshake over stdio JSON-RPC regardless of which binary is
on the other end. So **any CLI that already speaks ACP is connectable with
zero code**, from a plain spawn recipe rather than a published package.

Two sources feed generic ACP agents:

- **Curated catalog** (`ACP_CATALOG`) — a conservative, built-in list of
  known, publicly-documented ACP CLIs (e.g. Gemini CLI via
  `gemini --experimental-acp`). Every entry ships with an install hint.
- **Config-defined agents** — your own entries under `acpAgents` in
  `~/.agentproto/config.json`. A config entry **shadows** a catalog entry
  of the same slug.

### Config format

```jsonc
{
  "acpAgents": {
    "my-agent": {
      "bin": "my-agent",              // executable to spawn (required)
      "bin_args": ["acp"],            // extra argv, e.g. the ACP flag
      "name": "My Agent",             // display name (default: the slug)
      "description": "…",             // one-line summary
      "env": { "MY_FLAG": "1" },      // always-on spawn env
      "resumable": true,              // advertise native-resume continuation
      "models": { "default": "m", "allowed": ["m"] },
      "install_hint": "npm i -g my-agent"
    }
  }
}
```

The working directory is passed to the agent over ACP (`session/new` `cwd`),
so most agents need nothing beyond `bin` + `bin_args`.

### The `acp` verb

Manage generic agents without hand-editing the config:

```bash
agentproto acp ls                                        # catalog + config, with status
agentproto acp add my-agent --bin my-agent --args acp    # writes config.acpAgents
agentproto acp rm my-agent                               # removes a config entry
```

See [`verbs/acp.md`](../verbs/acp.md).

### Resolution precedence

`agentproto run <slug>` (and every other path through `resolveAdapter`)
resolves a slug in this order:

1. **npm** — `@agentproto/harness-<slug>` first, then
   `@agentproto/adapter-<slug>` (a published package always wins; on a
   same-slug collision the `harness-` spelling wins).
2. **config** — `config.acpAgents[<slug>]`.
3. **catalog** — `ACP_CATALOG`.

So a published harness is never shadowed by a generic spec, and your config
overrides the built-in catalog. In `harness_list` / `adapter_list` / `GET /adapters`, generic
agents appear with status `available` (bin found on `PATH`) or `supported`
(not installed — shows the install hint).

Reach for a real harness package (not a generic spec) when the agent needs
bespoke env scrubbing, gateway modes, permission handling, or a non-stdio
transport.

## Harness vs adapter vs plugin

These are different things:

- **Harness** — the engine a session runs. Goes through `agentproto install
  <slug>`. Pulled in by `agentproto run`, `agentproto sessions`, and the
  daemon's `participant.executor = agent-cli` swarm executor.
- **Adapter** — a real translation between two formats or protocols: a
  messaging channel, a browser provider, a knowledge or tool-SDK bridge
  (`@agentproto/adapter-ai-sdk`, `-browser-*`, `-knowledge-*`,
  `-code-brain-gbrain`). Kept, by design — that is what the word means.
- **Plugin** — extends the swarm kernel with new substrates, dispatchers,
  executors, or state stores. Managed with `agentproto adapters install
  <pkg>` — the verb was renamed from `plugins` in 0.20.0 (config key
  `plugins[]` → `adapters[]`). See [`./plugins.md`](./plugins.md).

> Naming note: the `adapters` *verb* manages those swarm-kernel extensions
> (formerly "plugins"), not harness packages. That is why two different things
> still legitimately answer to "adapter" — the kernel extension the verb
> manages, and the protocol bridge above. The one sense that was wrong was
> calling a harness an adapter; this page and the deprecations above fix that,
> and the remaining two stay.

Most users only ever install harnesses. Adapters and plugins matter when your
swarm needs to read/write through a non-default transport (Slack, MCP, custom
chat), to drive a browser, or to add a dispatcher that isn't built in.
