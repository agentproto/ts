---
name: opencode
id: opencode
description: anomalyco/opencode — open-source coding agent with first-party ACP mode. Spawned as `npx -y @opencode/cli acp`, drives the agent over stdio JSON-RPC. Multi-provider (Anthropic, OpenAI, Groq, OpenRouter, OpenCode-hosted, …) — operator picks the underlying model via env-keyed provider auth.
version: 0.1.0
bin: npx
bin_args: ["-y", "@opencode/cli@2.6.7", "--print-logs", "--log-level", "error", "acp"]
install:
  - method: npm
    package: "@opencode/cli@2.6.7"
    global: true
  - method: curl
    url: https://opencode.ai/v2/install
version_check:
  cmd: opencode --version
  parse: "(\\d+\\.\\d+\\.\\d+)"
  range: "=2.6.7"
  timeout_ms: 15000
auth:
  ref: ./SECRETS.md
  state:
    env: [OPENCODE_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY, OPENROUTER_API_KEY, GROQ_API_KEY]
sandbox: ./SANDBOX.md
protocol: acp
acp: ./opencode-acp.ACP.md
session:
  mode: persistent
  idle_timeout_ms: 1800000
  context_carryover: true
models:
  default: anthropic/claude-sonnet-4-6
  allowed:
    - anthropic/claude-sonnet-4-6
    - anthropic/claude-opus-4-7
    - anthropic/claude-haiku-4-5
    - openai/gpt-5
    - openai/gpt-5-mini
    - openrouter/anthropic/claude-sonnet-4-6
    - opencode-go/glm-5.3
    - opencode/claude-sonnet-4-6
  env:
    anthropic: ANTHROPIC_API_KEY
    openai: OPENAI_API_KEY
    openrouter: OPENROUTER_API_KEY
    opencode: OPENCODE_API_KEY
    opencode-go: OPENCODE_API_KEY
    groq: GROQ_API_KEY
capabilities:
  streaming: true
  tool_calls: true
  sub_agents: false
  file_io: true
  multimodal: true
  resumable: true
  bidirectional: true
tags: ["opencode", "sst", "acp", "agent-runtime", "coding"]
---

# OpenCode adapter

`@agentproto/adapter-opencode` wraps **anomalyco/opencode** as an AIP-45 agent
CLI. OpenCode ships its own ACP server — no third-party wrapper is
needed; the adapter spawns `npx -y @opencode/cli acp` and drives the
agent over stdio JSON-RPC.

## Why OpenCode

- Multi-provider (Anthropic, OpenAI, OpenRouter, Groq, OpenCode hosted)
- First-party ACP mode (vs claude-code which needs a wrapper)
- MIT-licensed, broad community plugin surface

## Install

```bash
# npm (global)
npm install -g @opencode/cli

# or curl bootstrap
curl -fsSL https://opencode.ai/v2/install | bash
```

The adapter runs the version it pins. When `npm install -g` put that exact
version on `PATH`, the installed `opencode` is started directly. Otherwise, or
on Windows, the adapter falls back to `npx -y @opencode/cli@<version> acp`,
which needs no global install but downloads the package the first time.

OpenCode 2 uses the same default `opencode.db` location as OpenCode 1 and
migrates an existing database when it opens it. ACP can resume migrated
sessions by their existing IDs. Keep a copy of the OpenCode 1 data directory
if you need to use OpenCode 1 again. For a global install, remove the
package-managed OpenCode 1 CLI before installing OpenCode 2. See the upstream
[migration guide](https://opencode.ai/docs/migrate-v1/).

Set `AGENTPROTO_OPENCODE_BIN` in the daemon host's environment to use an
installed OpenCode 2 executable for ACP. The value is an absolute path. On
Windows, this can point to `opencode-cli.exe` inside the desktop app.

```powershell
$env:AGENTPROTO_OPENCODE_BIN = 'C:\Program Files\OpenCode\opencode-cli.exe'
```

## First-request size

A bare `opencode` start is not small. Measured on opencode 1.18.32 with a
capture endpoint that records the first `chat/completions` body (about 4
characters per token), prompt "Reply with exactly: OK. Do not use any tool.":

| Variant (cwd, mount)                                   | Request body | ~Tokens |
|--------------------------------------------------------|-------------:|--------:|
| Before: `benchmark-harness` (under `demo-app`), global opencode config | 548,771 chars | ~137k |
| Before: empty temp dir, global opencode config         | 455,232 | ~114k |
| Clean `HOME`, `benchmark-harness` (AGENTS.md + skills)       | 129,642 | ~32k |
| Clean `HOME`, empty temp dir (opencode's own floor)    |  33,379 | ~8.3k |
| Clean `HOME`, empty dir, `daemonMount` eager (280 tools) | 428,530 | ~107k |
| Clean `HOME`, empty dir, `daemonMount` + `deferredTools` |  96,608 | ~24k |
| After: executor default (`lean`), `benchmark-harness`        |  33,751 | ~8.4k |
| After: executor default (`lean`) + `daemonMount` (deferred, opt-in) | 67,385 | ~17k |

Real counts, same probe on `opencode-go/longcat-2.5-preview-free` in
`benchmark-harness` (the provider's reported `tokensIn`): 140,909 with
`contextProfile: "full"` (reproduces the original 140,903), 7,672 with the
`lean` default.

Where the 548k went: tool schemas 447k (the *global* `mcp.agentproto`
bridge in `~/.config/opencode/opencode.jsonc` injects ~280 tool schemas into
every opencode start), skills list 85k (`.claude/skills`, `.agents/skills`,
home skill dirs), the repo's `AGENTS.md` ~23k, opencode's base prompt ~9.5k.
opencode's floor — 9.7k of system prompt plus its 11 built-in tools — is
about 33k chars, roughly 8k tokens.

The `lean` context mode (`contextProfile: "lean"`) turns off exactly the
agentproto-side parts: `OPENCODE_DISABLE_EXTERNAL_SKILLS`,
`OPENCODE_DISABLE_PROJECT_CONFIG` (no `AGENTS.md` autoload; OpenCode 2.6.7
still reads the project's `opencode.json`) and an inline config disabling the global `agentproto` MCP
server. It is the default for **executor** sessions (a depth-0 spawn with no
delegation reach). Opt out per spawn with `contextProfile: "full"`, or
globally with `defaults.adapters.opencode.contextProfile: "full"`; opt a
supervisor in with `contextProfile: "lean"`.

Caveats: `lean` drops the repo's `AGENTS.md`, so the agent no longer sees repo conventions unless the task prompt carries them.
Only the global `agentproto` MCP server is disabled — other MCP servers a user
declared globally stay on (opencode has no flag to drop them).

`daemonMount` is **eager by default** for opencode (manifest
`capabilities.deferredToolDiscovery: false`), regardless of role: opencode
validates a model's tool call against the tools it last received from
`tools/list`, so a tool hidden by the daemon's `?deferred=1` is rejected
client-side even after `tool_search` returns its schema. `deferredTools: true`
still opts in (and is useful only when the model already knows exact tool
names from the prompt), at the cost of the failure mode above when it does
not.

Imported skills (`skill_import`) still reach a `lean` session: the adapter's
`metadata.sessionSkills` copies each resolved skill into
`<session configDir>/skills/<alias>/` and points `OPENCODE_CONFIG_DIR` at that
dir. opencode's config-dir skill scan is not gated by
`OPENCODE_DISABLE_EXTERNAL_SKILLS`, which only disables its auto-discovery of
external skill folders.

## Small model

opencode runs a second, "small" model for background chores (session titles,
summaries). Left alone it picks its own — GPT-5.4 Nano on OpenCode Zen, a paid
model — so every `-free` session logged a rejected paid call per title. The
adapter therefore pins `small_model` to the session's own model (same route,
same bill) by layering it into `OPENCODE_CONFIG_CONTENT`. The pin is skipped
when the inline config or the user's own opencode config already sets
`small_model`. Pass the `small_model` spawn option (`provider/model`) to pick a
different one; it wins over the user's config.

## Auth

OpenCode reads provider keys from the environment. Set whichever
provider the operator's `models.default` is pinned to:

| Provider     | Env var               |
|--------------|-----------------------|
| Anthropic    | `ANTHROPIC_API_KEY`   |
| OpenAI       | `OPENAI_API_KEY`      |
| OpenRouter   | `OPENROUTER_API_KEY`  |
| Groq         | `GROQ_API_KEY`        |
| OpenCode Zen | `OPENCODE_API_KEY`    |
| OpenCode Go  | `OPENCODE_API_KEY`    |

## OpenCode Go / OpenCode Zen

OpenCode's own two hosted endpoints are first-class billing routes in the
catalog, so the generated model menu offers them directly:

| Route | Endpoint | Models | Billing |
|-------|----------|--------|---------|
| `opencode-go` | `https://opencode.ai/zen/go/v1` | 36 | Flat **OpenCode Go** subscription ($10/mo), metered against dollar caps at each model's own per-token price |
| `opencode` | `https://opencode.ai/zen/v1` | 102 | **OpenCode Zen**, pay-as-you-go (includes the whole Claude family, the gpt-5.x/codex family, Gemini, and many `-free` variants at a real $0) |

Model ids are `opencode-go/<id>` / `opencode/<id>` — opencode's own config
spelling, and exactly what goes on the wire. For these two the route IS the
id's leading segment, so there is no `@route` suffix; the runtime derives the
billing endpoint from that prefix and injects `OPENCODE_API_KEY`, the same
`modelDerivedApiKey` path the other providers use.

```bash
agentproto auth provider set opencode-go <key>    # or: opencode, for Zen
agentproto sessions start --adapter opencode --model opencode-go/glm-5.3
```

Both routes read the **same** env var (`OPENCODE_API_KEY`) — opencode's own
convention. A Zen key and a Go key are different secrets sharing one name, so a
host that stores both can only inject one; pin the rail you mean with an auth
profile whose `endpoint` is `opencode` or `opencode-go` (`--access-profile`),
which is what the spawn-time eligibility check joins on.

Neither endpoint is a login: **Go and Zen are API keys, not OAuth**. The
adapter's two `authSubscription` surfaces remain opencode's own
`opencode auth login` flows for Claude Pro/Max and ChatGPT, untouched by these
routes.

### In an app's session

An app's session does not see the user's home. opencode gets its own cache,
config, data and state directories inside the session's directory
(`appSessionHome`), so it also starts on a machine where it never ran. The
user's opencode settings and login are neither read nor copied.

Such a session therefore needs an API key, a free Zen model, or a provider
declared in the app's own `opencode.json`. With only a login made in opencode
itself, it is refused before it starts:

```bash
agentproto auth provider set <provider> <api-key> --harness opencode
```

Sessions the user starts, confined or not, are unchanged.

### Console workspaces (orgs) as separate wallets

opencode keeps one console login (an `account` row in
`~/.local/share/opencode/opencode.db`). At every start it calls
`<account.url>/api/config` for the **active org** and merges the returned
`provider` block over all other config — env keys and inline config included.
With that login present, every spawn bills the active org no matter which
agentproto profile it names.

The adapter therefore declares `credentialDataHome: { env: "XDG_DATA_HOME" }`:
whenever a spawn engages a profile credential, opencode runs with a login-less
data dir (`<configDir>/auth-data`, or a throwaway temp dir), so a plain
api-key profile really bills its own key. Session usage and transcripts are read
from that isolated `opencode.db` when it exists.

A console org is a **sub-account** of the console login (see the auth package's
sub-account providers): a source-backed profile that pins `org:<orgId>` — no
token is stored. The provider lives in this adapter (`src/subaccounts.ts`) and is
registered by the CLI at start-up.

```bash
agentproto auth subaccounts list opencode-console                    # list the orgs of every stored console login (expired or failing non-active logins are skipped)
agentproto auth subaccounts list opencode-console --create --prefix opencode   # -> opencode-<org-name> profiles
agentproto auth profile create example-ws01 --endpoint opencode-go \
  --method api-key --source opencode-console --subaccount org:<orgId>
```

`auth profile opencode-orgs` still works as a deprecated alias, and profiles
stored as `source: "opencode-console:<orgId>"` are migrated on read.

At spawn the provider reads the console session read-only from `opencode.db`,
fetches that org's provider block (`/api/config` with `x-org-id`), and injects
the bearer (`OPENCODE_CONSOLE_TOKEN`) plus the block (`OPENCODE_CONFIG_CONTENT`).
The session is never refreshed here (the refresh token rotates); an expired
session fails loud with a re-login hint. A `Go usage limit exceeded` turn
failure is tagged with the wallet profile that hit it.
