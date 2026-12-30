---
name: claude-code
id: claude-code
description: Anthropic's Claude Code wrapped as an ACP agent via @agentclientprotocol/claude-agent-acp. Spawns the wrapper as `npx @agentclientprotocol/claude-agent-acp` and drives Claude Code over stdio JSON-RPC. Use when an operator should run inside Claude Code's agent loop instead of in-process.
version: 0.1.0
bin: npx
bin_args: ["-y", "@agentclientprotocol/claude-agent-acp@0.120.1"]
install:
  - method: npm
    package: "@agentclientprotocol/claude-agent-acp@0.120.1"
    global: true
version_check:
  cmd: npm ls -g @agentclientprotocol/claude-agent-acp --depth=0 || npm ls -g --prefix /usr @agentclientprotocol/claude-agent-acp --depth=0
  parse: "@agentclientprotocol/claude-agent-acp@(\\d+\\.\\d+\\.\\d+)"
  range: "=0.120.1"
  timeout_ms: 15000
auth:
  ref: ./SECRETS.md
  state:
    env: [ANTHROPIC_API_KEY]
sandbox: ./SANDBOX.md
protocol: acp
acp: ./claude-code-acp.ACP.md
session:
  mode: persistent
  idle_timeout_ms: 1800000
  context_carryover: true
models:
  default: claude-sonnet-5-5
  allowed:
    # Native Anthropic models
    - { id: claude-sonnet-5-5, provider: anthropic }
    - { id: claude-sonnet-5, provider: anthropic }
    - { id: claude-opus-4-8, provider: anthropic }
    - { id: claude-haiku-4-5, provider: anthropic }
    - { id: claude-fable-5, provider: anthropic }
    # Gateway models — routing is derived from the model catalog `@route`
    # identity (or the per-spawn `base_url` / `auth_token` options), not from
    # a manifest mode binding.
    - { id: kimi-k2.7-code, provider: moonshot }
    - { id: z-ai/glm-5.2, provider: openrouter }
    - { id: deepseek/deepseek-v4-pro, provider: openrouter }
    - { id: moonshotai/kimi-k2, provider: openrouter }
    - { id: sference/thinkingcap-qwen3.6-27b, provider: requesty }
    - { id: sference/glm-5.2, provider: requesty }
    # OpenCode Go / OpenCode Zen. For these two endpoints the route IS the
    # id's leading segment (no `@route` suffix), and ONLY each endpoint's
    # Anthropic-surface ids are listed — the rest of their lineups speak
    # OpenAI chat/completions or Responses and 404 on /v1/messages. The real
    # lists are derived from the catalog, not hand-typed; Zen's is the whole
    # Claude family, Go's is four ids.
    - { id: opencode-go/minimax-m3, provider: opencode-go }
    - { id: opencode-go/qwen3.8-flash, provider: opencode-go }
    - { id: opencode/claude-sonnet-4-6, provider: opencode }
    - { id: opencode/claude-opus-5, provider: opencode }
  env:
    anthropic: ANTHROPIC_API_KEY
capabilities:
  streaming: true
  tool_calls: true
  sub_agents: false
  file_io: true
  # Claude Code's ACP wrapper announces `promptCapabilities.image: true`
  # — image content blocks in the user prompt flow through to the
  # underlying Anthropic Messages API as native vision content. See
  # `@agentclientprotocol/claude-agent-acp` v0.30+. Hosts that take
  # advantage of this should send `{type: "image", data, mimeType}`
  # blocks alongside the text in `session.send`.
  multimodal: true
  # The wrapper (@agentclientprotocol/claude-agent-acp >= 0.30) advertises
  # `loadSession: true` over ACP — newSession/loadSession/resumeSession
  # are all wired. The host pairs this with the `native-resume`
  # continuation strategy below to reattach to an existing session
  # across cold starts (API restart, sandbox reap, multi-machine).
  resumable: true
  bidirectional: true
  # AIP-72 section 9: in-force memory is projected into the session's
  # auto-memory dir and native writes are captured back as proposals.
  memory:
    inject: native-dir
    capture: native-dir-diff
modes:
  - id: lean
    description: >-
      Drop Claude Code's bundled skills and workflows from context (built-in
      slash commands stay typable but are hidden from the model). Plugins,
      project `.claude/skills/`, and `.claude/commands/` are unaffected. The
      wrapper has no CLI flag for this — the underlying `claude` binary reads
      `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS` directly, so this mode is env-only.
    env:
      CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1"
options:
  - id: model
    type: string
    description: >-
      Anthropic model ID or wrapper alias (e.g. 'claude-sonnet-5-5', 'sonnet',
      'opus'), applied via ACP session/set_config_option after the session is
      created. An id the wrapper can't resolve is warned about and ignored
      (the session keeps the claude-code default). Omit to use the default.
  - id: max_turns
    type: integer
    min: 1
    max: 200
    description: Hard cap on tool-use turns within a single send. Claude Code stops after this many cycles.
    bin_args_template: ["--max-turns", "{value}"]
  - id: base_url
    type: string
    description: >-
      Custom Anthropic base URL, injected as ANTHROPIC_BASE_URL. Front real
      Anthropic, Bedrock/Vertex/Azure, or an Anthropic-compatible gateway.
      Setting it auto-scrubs the ambient ANTHROPIC_API_KEY and all cloud-provider
      toggles (Bedrock/Vertex/Foundry/Mantle) so it can't leak to a third-party
      host — pair with `auth_token` to supply a per-spawn gateway key.
    env:
      ANTHROPIC_BASE_URL: "{value}"
    env_unset:
      - ANTHROPIC_API_KEY
      - CLAUDE_CODE_USE_BEDROCK
      - CLAUDE_CODE_USE_VERTEX
      - CLAUDE_CODE_USE_FOUNDRY
      - CLAUDE_CODE_USE_ANTHROPIC_AWS
      - CLAUDE_CODE_USE_MANTLE
      - CLAUDE_CODE_USE_GATEWAY
  - id: auth_token
    type: string
    description: >-
      Bearer token for the Anthropic API or a compatible gateway, injected as
      ANTHROPIC_AUTH_TOKEN (sent as `Authorization: Bearer`). Pair with
      `base_url` to target a gateway with a per-spawn key instead of the
      ambient ANTHROPIC_API_KEY.
    env:
      ANTHROPIC_AUTH_TOKEN: "{value}"
continuation:
  # `native-resume` is the right default now that the wrapper supports
  # `loadSession`: each turn cold-spawns claude with no overhead, then
  # reattaches to the saved session id via ACP loadSession. Survives
  # API restarts, sandbox reaps, and machine swaps because the session
  # state lives in claude's own JSONL store at the agent's chosen
  # storage location (CLAUDE_CONFIG_DIR-controlled).
  #
  # `pinned-session` is kept as a supported fallback for hosts that
  # haven't wired the native-resume hooks yet — same warm-process
  # behaviour as before, lost on process restart.
  default: native-resume
  supported: [native-resume, pinned-session, transcript, none]
  pinned_session:
    idle_timeout_ms: 1800000
    key_scope: [conversation, operator]
tags: [claude-code, anthropic, acp, agent-runtime, coding]
---

# Claude Code

Anthropic's coding agent driven over ACP via the
[`@agentclientprotocol/claude-agent-acp`](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)
wrapper.

## When to use this manifest

Bind an AIP-9 operator to Claude Code when the operator should run as
Anthropic's coding agent (file ops, command execution, planning) under
operator governance. Common cases: dev-tooling operators, code-review
operators, refactor-on-demand operators.

## Install

The wrapper is an npm package — `npm install -g @agentclientprotocol/claude-agent-acp`,
then it's reachable on PATH. The manifest invokes it via `npx -y` so a
fresh install isn't strictly required if `npx` is available.

## Auth

Claude Code reads `ANTHROPIC_API_KEY` at boot. The runner forwards it
via `sandbox.env.set` (never argv).

## Which `claude` runs

A session on your own Claude login (the `claude-code-oauth` source, or a
profile imported from it) runs the `claude` installed on the machine, found on
PATH, `~/.local/bin`, `~/.claude/local`, `~/.agentproto/npm/bin` and the usual
system directories. It needs Claude Code 2.1.327 or newer; a missing or older
one fails the start. `CLAUDE_CODE_EXECUTABLE`, when set, is used instead and
version-checked. API keys, stored tokens, gateways, confined sessions, remote
boxes and sessions without built-in tools run the copy bundled with the Agent
SDK. The session descriptor's `program` field says which ran, and why.

## Permissions

Permission profiles are not modes. Pass them as the session `posture`
(`default`, `plan`, `accept-edits`, `bypass`, `read-only`), for example
`agent_start({ harness: "claude-code", posture: "bypass" })`. The daemon
applies the posture through Claude Code's own permission modes. A request
that still passes a former permission mode id as `mode` (`bypass-permissions`,
or Claude Code's spelling `bypassPermissions`) is read as the matching
posture.

## Gateway routing

Gateway routing is no longer selected through manifest modes. The route to a
third-party endpoint (Moonshot, OpenRouter, Requesty, etc.) is derived at
runtime from the session `route` axis / the model catalog's `@route` identity,
which supplies the base URL and credential profile for the chosen model.

Until the catalog route apply-path is live, you can still reach a gateway
per-spawn by setting the `--base-url` and `--auth-token` options:

- `--base-url <url>` injects `ANTHROPIC_BASE_URL` and scrubs the ambient
  `ANTHROPIC_API_KEY` plus all cloud-provider redirect toggles, so the real
  credential cannot leak to the gateway host.
- `--auth-token <token>` injects `ANTHROPIC_AUTH_TOKEN` (sent as
  `Authorization: Bearer`) to authenticate with the gateway.

Pair the two options when targeting a non-Anthropic endpoint. Omit both to use
the default Anthropic endpoint with the ambient `ANTHROPIC_API_KEY`.

## Native memory

The adapter declares `capabilities.memory { inject: native-dir, capture:
native-dir-diff }` (AIP-72 section 9). For an agent that binds memory:

- **Where.** The driver adds `autoMemoryDirectory: <configDir>/memory` to the
  session's isolated `settings.json`, so Claude Code's auto memory lives at
  `~/.agentproto/adapter-config/<lineage>/memory` from any cwd, worktrees
  included. The user's real `~/.claude` is never written.
- **What.** One topic file per in-force item (`agentproto_<slug>.md`, native
  frontmatter plus `metadata.agentprotoId` / `agentprotoSlug` /
  `agentprotoSha`) and one fenced block at the top of `MEMORY.md`
  (`<!-- agentproto:begin -->` ... `<!-- agentproto:end -->`) with one index
  line per item, the fact in the hook. The block stays well under the CLI's
  200 lines / 25KB load cut and ends with the number of items left out. The
  agent's own lines and files are never touched; each spawn and resume
  rewrites only the block and the `agentproto_*` files.
- **Fallback.** With `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the spawn env, a
  repo `.claude/settings*.json` that sets `autoMemoryEnabled: false`, or one
  that pins its own `autoMemoryDirectory`, nothing is projected: the digest
  rides the system prompt (`acp-meta`) instead. Never both channels.
- **Capture.** At each turn end and at session exit the daemon diffs the dir
  against the snapshot written at spawn (`<configDir>/.agentproto-memory.json`)
  and writes each new or changed native file to the agent's memory store as a
  `memory/v1` proposal (`provenance.ref: claude-code:<originSessionId>`). An
  edit of a projected file is a proposal on the same item, a deletion a
  proposal to archive it. Nothing is committed. Sandbox sessions are not
  captured yet.
