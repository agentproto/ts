---
name: hermes
id: hermes
description: Nous Research's Hermes Agent — autonomous CLI agent with skills, sandboxes, memory plugins, and a built-in ACP server. Spawned as `hermes acp` and driven over stdio JSON-RPC; per-turn streaming via ACP session/update notifications. Use when an operator wants the Hermes runtime as its execution surface (multimodal, multi-provider, agentskills.io-compatible).
version: 0.1.0
bin: hermes
bin_args: [acp]
install:
  - method: curl
    url: https://raw.githubusercontent.com/NousResearch/hermes-agent/main/scripts/install.sh
  - method: brew
    package: hermes-agent
    experimental: true
version_check:
  cmd: hermes --version
  parse: "(\\d+\\.\\d+\\.\\d+)"
  range: ">=0.13.0 <2.0.0"
  timeout_ms: 5000
auth:
  ref: ./SECRETS.md
  state:
    env: [OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY]
sandbox: ./SANDBOX.md
protocol: acp
acp: ./hermes-acp.ACP.md
session:
  mode: persistent
  idle_timeout_ms: 1800000
  context_carryover: true
models:
  default: z-ai/glm-5.2
  allowed:
    - z-ai/glm-5.2
    - deepseek/deepseek-v4-pro
    - meta-llama/llama-3.3-70b
    - openai/gpt-4
  # Anthropic models are reserved for the dedicated claude-code adapter —
  # hermes must NEVER route to them, even if a caller passes the id
  # explicitly. Enforced at compose time (RuntimeConfigError).
  deny:
    - anthropic/*
    - claude-*
  env:
    openrouter: OPENROUTER_API_KEY
    openai: OPENAI_API_KEY
  # hermes keeps its own configured default when given a model via the ACP
  # session config — selection must go through a `/model <id>` control turn
  # instead. See the "Model selection" section below.
  apply: command
capabilities:
  streaming: true
  tool_calls: true
  sub_agents: true
  file_io: true
  multimodal: true
  resumable: false
  bidirectional: true
modes:
  - id: default
    description: Standard interactive mode — loads ~/.hermes/config.yaml and auto-injects rules/memory/preloaded skills as usual.
  - id: lean
    description: >-
      Same as `default`: hermes has no flag that shrinks its preloaded context
      (a measured no-op, kept so existing presets still resolve).
    status: noop
options:
  - id: skills
    type: string
    description: >-
      Preload one or more agentskills.io-compatible skills for the session
      (comma-separate for multiple), via hermes' `--skills` global flag.
      The flag must precede the `acp` subcommand baked into `bin_args`.
    bin_args_prepend: ["--skills", "{value}"]
  - id: model
    type: string
    description: >-
      Model ID routed through OpenRouter/OpenAI (e.g.
      'deepseek/deepseek-v4-pro', 'z-ai/glm-5.2', 'moonshotai/kimi-k2').
      Free-form: any valid OpenRouter/OpenAI id is accepted even when not
      in `allowed`. Anthropic models are denied (see `models.deny`) — use
      the claude-code adapter for those. Applied via a `/model <id>`
      control turn after the session is created (hermes ignores the ACP
      session model config). Omit to use the hermes default.
  - id: effort
    type: enum
    enum: [low, medium, high, xhigh, max]
    description: >-
      Reasoning effort level passed to hermes via ACP newSession. Omit to
      use the hermes default.
tags: [hermes, nous, acp, agent-runtime]
---

# Hermes Agent

Nous Research's open-source autonomous agent CLI. Implements the
Agent Client Protocol server-side, exposing its agent loop —
skills (agentskills.io-compatible), tools, sandboxed subagents,
plugin-based memory (Honcho, mem0, supermemory, …), and
multi-provider model routing — over stdio JSON-RPC.

## When to use this manifest

Bind an AIP-9 operator to Hermes when the operator should run inside
Hermes' agent loop instead of in-process. Common cases: surfacing
the Acme / Nova operator inside an IDE Shell view (M5), running
a power-user-style agent CLI under operator governance, or letting
the operator delegate to Hermes-native skills the host doesn't ship.

## Auth

Hermes consumes per-provider API keys via environment variables.
[`./SECRETS.md`](./SECRETS.md) inventories the slots; values are
resolved from the operator's secret store and passed via
`sandbox.env.set` (never argv). At minimum one of
`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` MUST
be present at boot.

## Model selection

Hermes does **not** read the model from its ACP session config — it keeps
whatever its own `~/.hermes/config.yaml` resolves as default. So unlike the
claude-code / claude-sdk adapters (which pin the model at spawn via a CLI
flag), the `model` option here is applied as a **`/model <id>` control turn
sent after the session is created** (`models.apply: command`).

Two consequences an operator should know:

- **Provider is whatever hermes resolves at session start.** The `/model`
  turn only switches the model id; it does not re-resolve the provider. If
  `~/.hermes/config.yaml`'s default provider is `moa` (Mixture of Agents),
  a `/model moonshotai/kimi-k2` turn targets a model moa can't serve and
  fails. Point hermes at the right provider (e.g. set
  `model.default.provider: openrouter`, or a direct `moonshot` provider
  block) before relying on the `model` option. The interactive CLI
  `hermes --model <id>` resolves the provider at launch and does not have
  this constraint.
- **No `provider` option is exposed.** Agentproto can only set the model
  id, not force OpenRouter/Moonshot routing. To run Kimi through a
  provider-pinned path, prefer the `claude-sdk` adapter with
  `mode: moonshot` (or `mode: openrouter` + a model slug).

`models.deny` (`anthropic/*`, `claude-*`) is enforced at compose time — a
RuntimeConfigError — so the budget arm can never silently burn premium
Anthropic spend.

## One private home per session

Since 1.x `hermes acp` is only a viewer. A background gateway, one per
`HERMES_HOME`, runs the sessions with the env of whichever client started it.
On a shared `~/.hermes` a second session would answer with the first one's
system prompt and bill the first one's API key. So every session gets its own
`HERMES_HOME`: the session's config dir (stable across restarts, so resume
works), or a temp dir removed on close when the host gives none. 0.x uses the
same layout; it does not need it, but the version is not known before the spawn.

| | |
| --- | --- |
| **Shared, both ways** (links) | logins (`auth.json`, `.anthropic_oauth.json`, `google_*.json`, `mcp-tokens`), `SOUL.md`, `memories`, `skills`, `plugin-data`, the public model catalogue cache |
| **Shared, read** (links) | `installs`, `tools`, `bin`, `node`, `models`, `runtimes`, `scripts`, `skins`, `skill-bundles`, each installed plugin |
| **Private copy** | `config.yaml`, derived at every spawn: messaging platforms and the web app off, idle exit at 60 s. `.env` is linked, or copied without the names agentproto sets for this session |
| **Private** | `state.db` (history), `gateway.*`, `cron`, `logs`, `cache`, `hooks`, everything else |

What this changes for a session:

- What it learns (`memories`, `skills`) is still kept in the real home, if that
  home has the directory. If not, it stays in the session's home.
- A session older than private homes cannot be loaded by its new home. Prompting
  or restarting it starts a fresh one with the transcript handed over.
- A settings change, a cron job or a plugin install made from inside a session
  stays in that session. A cron job stops with it.
- It cannot message through your Telegram, Slack, ... accounts: two gateways on
  one bot would steal each other's updates.
- `hermes sessions list` does not show it unless `HERMES_HOME` points at its
  home. `agentproto sessions export` finds it.
- A key in `~/.hermes/.env` no longer beats the one agentproto was given.
- A native terminal resume (`hermes --resume <id> --tui`) runs in the session's
  home, without the key agentproto injected: it needs a login hermes can find.
- A login made inside a session is kept only if that login file already existed.

Each 1.x session runs its own gateway (about 580 MB resident, measured on macOS
with 1.0.8). agentproto stops it when the session closes. If agentproto died
first, the gateway leaves by itself 60 to 90 s after its last client.

`hermes acp` needs an optional package on 1.x. If the spawn fails with a message
about it, run `hermes pm install --extra acp`.

## System prompt (agentproto plugin)

Hermes' ACP server exposes no system-prompt channel — it builds its agent
without `ephemeral_system_prompt`, and `HERMES_EPHEMERAL_SYSTEM_PROMPT` is
only read by the CLI/gateway, not by `hermes acp`. Hermes plugins, however,
can add cache-safe system-prompt sections, so this package ships a small
plugin (`plugin/agentproto-system-prompt/`):

- it reads the path in `AGENTPROTO_SYSTEM_PROMPT_FILE` (set per session by
  agentproto, whose private hermes home per session gives each one its own
  gateway, so the env var always reaches the right process),
- registers the file's text as sections `agentproto.system-prompt.00`,
  `.01`, … at position `after_memory`, each ≤ 3900 chars (split on
  paragraph boundaries when possible),
- hermes renders the sections **once at session start and freezes the
  rendered bytes** — the text survives resume without re-reading the file.
  When a restart brings another text, agentproto runs
  `hermes sessions refresh-prompts` in the session's home first (1.x; 0.x
  keeps the first text).

Install and enable (enabling is an explicit consent — it makes the plugin
part of every new hermes session on this machine):

```sh
agentproto adapters hermes-plugin install --enable
agentproto adapters hermes-plugin status   # installed / enabled state
```

`--enable` runs `hermes plugins enable agentproto-system-prompt` (argv,
never a shell); `~/.hermes/config.yaml` is never edited by hand.

The manifest declares the channel as
`systemPrompt: { via: "env-file", env: "AGENTPROTO_SYSTEM_PROMPT_FILE", maxChars: 7500 }`:
at spawn the driver writes the text to
`<session config dir>/agentproto-system-prompt.md` (a private temp dir
when there is no config dir, removed with the session) and points that
env var at the file. The runtime only routes through the channel while
`hermesSystemPromptPluginStatus` reports the plugin installed AND
enabled — cheap file reads under `$HERMES_HOME`, re-evaluated on every
spawn, so installing the plugin takes effect without a daemon restart.

**Limit: 7500 chars** (`MAX_HERMES_SYSTEM_PROMPT_CHARS`). Hermes caps all
plugin system-prompt sections — including the audit headings it prepends —
at 8000 chars and 32 sections; 7500 leaves headroom for the headings.
Longer text is not delivered through the plugin.

Without the plugin (not installed, or not listed in `plugins.enabled` of
`~/.hermes/config.yaml`), or with text over the 7500-char limit, hermes
has no usable system-prompt channel for that spawn and projected AGENT.md
text rides the first prompt as a prefix with a `session:harness-warning`
— the no-plugin warning names the `agentproto adapters hermes-plugin
install --enable` fix, the over-limit warning names the limit.

## Protocol

`protocol: acp` — Hermes ships an ACP server in
[`acp_adapter/`](https://github.com/NousResearch/hermes-agent/tree/main/acp_adapter).
The `[hermes-acp.ACP.md](./hermes-acp.ACP.md)` sidecar (AIP-44)
declares the wire profile this manifest binds to.

## Sandbox

[`./SANDBOX.md`](./SANDBOX.md) declares a `local` provider for dev.
Production deployments swap to `mastra-modal` / `mastra-daytona` for
process isolation; the runner change is one field, no driver edits.

## Versioning

Hermes changes its API surface frequently. The
`version_check.range` pin is `>=0.13.0 <2.0.0`: 1.x is safe only
because of the private homes described above. Bump
the manifest's `version` whenever Hermes ships a behaviour or
protocol change that affects this binding.
