# Config schema — `~/.agentproto/config.json`

The CLI's global config file. Location: `$AGENTPROTO_HOME/config.json`
(defaults to `~/.agentproto/config.json`). Created lazily — absent
until first `agentproto config set` or `agentproto adapters install`.

Read/write via [`agentproto config`](../verbs/config.md):

```bash
agentproto config show
agentproto config get adapters
agentproto config set daemon.port 18791
```

## Full shape

```jsonc
{
  // Runtime adapters loaded by `agentproto run-swarm`. Each entry is an
  // npm package id resolvable from the cli's install location OR the
  // user's cwd. Loaded in array order; last write wins on duplicate
  // adapter kinds.
  "adapters": [
    "@acme/agentproto-bridge",
    "@acme/agentproto-slack"
  ],

  // Slug → package-name aliases for `agentproto install
  // runtime-profile/<slug>`. Without an alias, the verb defaults to
  // `@agentproto/runtime-profile-<slug>`.
  "profileAliases": {
    "acme": "@acme/runtime-profile-acme"
  },

  // npm packages the `corpus` CLI scans for AIP-10 starter presets.
  // Each must declare `package.json#agentproto-corpus-preset` matching
  // the agentproto/corpus-preset/v1 schema. Defaults to just
  // ["@agentproto/corpus-presets"] when omitted.
  "corpusPresetPackages": [
    "@agentproto/corpus-presets",
    "@vendor/corpus-presets"
  ],

  // Per-app session access. `apps.door` is operator-only: hand-edit this
  // file and restart the daemon. See "apps.door" below.
  "apps": {
    "door": false
  },

  // Daemon-mode options. Read by `agentproto daemon` and
  // `agentproto serve` when launched without explicit flags.
  "daemon": {
    "port": 18791,
    "bind": "127.0.0.1",
    "allowedOrigins": [
      "https://example.com"
    ],
    "turnStallAfterMs": 300000
  },

  // End-to-end pairing over an untrusted rendezvous broker. Read by
  // `agentproto serve` / `pair offer`. See concepts/pairing.md.
  "pairing": {
    // Rendezvous broker WS URL used by `pair offer` and by autoconnect on
    // boot. Mirrors tunnel.host. Three states:
    //   - absent  → offers fall back to the hosted default,
    //               wss://rdv.agentproto.sh/v1 (the broker relays only
    //               ciphertext — see concepts/pairing.md).
    //   - a URL   → route through that broker (self-hosted or otherwise).
    //   - ""      → explicit opt-out: no default, `pair offer` requires
    //               an explicit --rendezvous.
    "rendezvous": "wss://rendezvous.example/v1",
    // Whether the daemon opens standing rendezvous connections for every
    // persisted pairing on boot (so a paired client can reconnect anytime).
    // Mirrors tunnel.autoconnect. Default true when a rendezvous is set.
    "autoconnect": true,
    // Web pair page for `pair offer --qr` (the offer rides in its URL
    // fragment). A template with {fp} in the HOSTNAME (the daemon
    // fingerprint) for one browser origin per daemon, or a plain http(s) URL
    // (one shared origin). Absent → https://{fp}.agentproto.cloud/pair.
    // `--pair-page` overrides it.
    // See concepts/pairing.md ("The phone pair page").
    "pairPage": "https://{fp}.pair.example.com/pair"
  },

  // Global and per-adapter defaults auto-applied to every `agent_start`
  // spawn (CLI, MCP, or HTTP). See "defaults" below.
  "defaults": {
    "skills": ["review-checklist"],
    "options": { "verbose": true },
    "adapters": {
      "hermes": {
        "skills": ["hermes-only-skill"],
        "options": { "model": "z-ai/glm-5.2" },
        "auth": { "mode": "api-key" }
      }
    },
    "defaultRoleDepthCutoff": 1,
    "maxGrantableDelegation": 2,
    "langfuseTracing": false,
    "traceRedactor": "secrets"
  },

  // How the MCP gateway treats a call that carries no caller identity
  // (a Claude Code / Claude Desktop session connecting to /mcp directly).
  // "block" (default) refuses with no_caller_identity; "accept" lets an
  // anonymous message_send through as a literal "claude-code" sender;
  // "ask" parks it on a human approval. Reads stay empty and
  // message_parent / message_reply still require a real identity.
  "mcp": {
    "noCallerIdentity": "block"
  },

  // Generic ACP agents — any CLI that speaks the Agent Client Protocol,
  // connectable with zero adapter code. Keyed by adapter slug; shadows a
  // curated ACP_CATALOG entry of the same slug. Managed via
  // `agentproto acp add|ls|rm`. See "acpAgents" below.
  "acpAgents": {
    "my-agent": {
      "bin": "my-agent",
      "bin_args": ["acp"],
      "resumable": true,
      "install_hint": "npm i -g my-agent"
    }
  },

  // Where `agentproto worktree new` creates worktrees + whether the daemon
  // isolates spawned agents into one. See "worktrees" below.
  "worktrees": {
    "root": "~/.agentproto/worktrees",
    "isolation": "on-request",
    "provisionConcurrency": 2,
    "provisionConcurrencyByRepo": { "~/code/big-monorepo": 1 },
    "provisionLoadFactor": 0,
    "provisionStallTimeoutMs": 120000,
    "provisionMaxMs": 1800000
  },

  // Repo-maintenance repo set + run defaults (`maintain --all`,
  // `maintain_run`). See "maintain" below.
  "maintain": {
    "workspaces": true,
    "discover": true,
    "repos": ["~/code/my-app"],
    "exclude": ["~/code/scratch"],
    "maxReviews": 10,
    "reviewPreset": "sonnet",
    "notify": { "provider": "telegram", "address": "<chat id>" },
    "concurrency": 2,
    "salvage": { "openDraftPrs": false }
  },

  // The default AIP-72 memory store. See "memory" below.
  "memory": {
    "root": "~/.agentproto/memory"
  },

  // Spawn-time policy for `agent_start` (dedupe, attach). See "spawn" below.
  "spawn": {
    "dedupe": "always",
    "attach": "always"
  },

  // Provenance policy — the opt-in `gh` PATH shim. See "provenance" below.
  "provenance": {
    "wrapGh": false
  },

  // Named terminal/TUI launch presets for `agentproto sessions terminal
  // --preset <name>`. See "terminalPresets" below.
  "terminalPresets": {
    "terra": { "argv": ["bash", "-l"], "env": { "TERM": "xterm-256color" } }
  },

  // Session-presence + transcript-storage policy. See "sessions" below.
  "sessions": {
    "attentionDelaySec": 60,
    "eventsDir": "~/.agentproto/sessions"
  },

  // Feature toggles. See "features" below.
  "features": {
    "pty": true,
    "llmEndpoint": false
  },

  // Model-role overrides — which model each built-in job uses.
  // Each key is a dotted role name; the value is a model id string or
  // { model, route?, profile? }. See "models" below.
  "models": {
    "review.small": "claude-sonnet-5-5",
    "review.large": "claude-opus-5-5",
    "review.pr": "openrouter/z-ai/glm-5.3-flash",
    "judge.session": "claude-sonnet-5-5"
  },

  // Jev (TypeSafe System One) judge configuration for the session steward.
  // See "jev" below.
  "jev": {
    "apiKey": "...",
    "model": "jev-latest",
    "baseUrl": "https://api.typesafe.ai/v1/systemone"
  }
}
```

## Keys

### `adapters: string[]`

npm packages with an `agentproto/adapter/v1` manifest. The CLI walks
this list at every `run-swarm` invocation, reads each adapter's
manifest, dynamic-imports declared adapter factories, and registers
them.

Managed via [`agentproto adapters`](../verbs/adapters.md) — the verb
renamed from `plugins` in 0.20.0. Direct edit is fine — the verb is
convenience.

### `profileAliases: Record<string, string>`

Maps a runtime-profile slug to an npm package name. Lets you install
third-party profiles without typing the full package name:

```bash
# Without alias:
agentproto install runtime-profile/acme \
  --package @acme/runtime-profile-acme

# With alias above:
agentproto install runtime-profile/acme
```

The default resolver (`@agentproto/runtime-profile-<slug>`) still
applies when no alias matches.

### `corpusPresetPackages: string[]`

Only consumed by the `corpus` binary (`@agentproto/corpus-cli`). Each
listed package must declare `package.json#agentproto-corpus-preset`
listing its starter presets. `corpus init <slug>` resolves against the
merged set. `corpus init --list` enumerates everything visible.

### `apps.door: boolean`

Operator-only and applied when the daemon restarts: hand-edit this file, then
restart the daemon. When true, each session of an app gets a fresh local address
and secret for its own start, a short list of tools only for its own app, and
the other network addresses of this machine are closed to the session and the
commands it runs. A session that cannot be started this way (no sandbox, a
harness that cannot be confined, or a proxy or model served on this machine) is
refused with the reason. With it on, the daemon does no pull request, workflow
run or git status lookup for such a session. Absent or `false` (default):
nothing changes. Any other value is read as `true`, with a warning in the
daemon log. Not settable through `config_set`. Other operator `apps.*` keys are
documented with the pages they affect, such as [`agentproto app`](../verbs/app.md)
and [`agentproto mcp-app`](../verbs/mcp-app.md).

### `access: object`

Use `agentproto access init --telegram-id <id> --door telegram` when creating the
registry, or `agentproto access door telegram on|off` to change the switch.
The host reads it at every check. `config_set` never writes it.
`{ "doors": { "telegram": "registry" } }` makes the owner opening
of an app from a Telegram Mini App also need the access registry
(`access/registry.json`) to allow the account `app.screen.open` on that app
([owner opening tools](../../reference/owner-opening-tools.md)). Absent: the
registry plays no part. Any other value, an unknown key under `access` or a key
written twice in the file refuses every such entry. A misspelt top-level key
(`acces`, `Access`) cannot be told apart from an unknown setting: check that the
`owner-opening` line of an opening says `door=registry`.

### `apps.framed: string[]`

Operator-only: hand-edit this file, then restart the daemon. Absent or empty
(default): nothing changes. For each installed app listed, the page at its usual
address (`/apps/<id>/ui`) is written by the daemon, and the app's HTML runs
inside it in a sandboxed frame with an opaque origin, under a
Content-Security-Policy of its own:

```json
{ "apps": { "framed": ["@acme/demo"] } }
```

The app calls its own tools through `window.McpApp.connect()`, the same bridge
it uses as a `ui://` resource, and the daemon judges each call as it does for
any screen. A framed screen is one HTML file: the `index.mcp.html` sibling of
`ui.path` is used when the app ships one, `ui/assets/*` answers 404 and
`external-blob` answers 403. Of the sources in `ui.csp`, only remote `https:`
and `wss:` hosts are kept, and nested frames are not loaded. A link the app asks
to open is shown in full, and opens only on the person's click.

The frame sees the path of the page's address (including a `/d/<id>` prefix over
pairing), never its query or fragment. The frame limits what the page can do in
the browser; it is not a guarantee that no data leaves.

Not available to a framed screen yet: browser storage (`localStorage`,
`IndexedDB`, cookies), service workers, cross-app and module role calls, the
operator session, signed links and owner openings, and deep links. Try an app in
this mode before relying on it.

**Before you frame an app that has already been opened**, clear the site data of
each browser that opened it. The daemon replaces a service worker the app
registered with one that removes itself, but it cannot reach a copy that a
browser or the pairing page already holds: on a paired device, the first opening
can still show the previous page.

An app also listed in `apps.isolated` keeps that mode. Its screen on its own
host is served as `apps.isolated` says, whatever `apps.framed` holds, a wrong
value included. `daemon_health` returns
`appFramed`, and the daemon log names each listed id that is not an installed
app. The screens of installed apps answer 503 naming the setting when its value
is not a list of app ids, when the configuration file cannot be read, or when a
file that names `framed` does not parse. MCP `ui://` resources are not affected.

### `apps.ownerOpening: object`

Operator-only: hand-edit this file. Applied hot: the daemon reads it again at
every check, so removing an id or switching it off acts at once, even on a page
that is already open. It decides who may open an installed app's screen from a
messaging client (AIP-53, "Owner opening from a messaging client"):

| Field            | Type     | Meaning                                                                              |
| ---------------- | -------- | ------------------------------------------------------------------------------------ |
| `enabled`        | boolean  | The one switch. Off unless it is `true`.                                             |
| `telegramIds`    | string[] | Telegram account ids (digits) that may open. Empty: nobody.                          |
| `telegramBotIds` | string[] | Ids of the bots whose Mini App proof is accepted (digits, not secret).               |
| `closedApps`     | string[] | App ids that are never opened this way.                                              |
| `buttonEpoch`    | number   | Default 0. Raising it withdraws every button value made before.                      |

The session link and imported tools need a key opened from the host's own button
([owner opening tools](../../reference/owner-opening-tools.md)).

The proof is the Ed25519 `signature` of the Mini App `initData`, checked with
Telegram's public key and the bot id: no bot token is stored or needed. The
list is apart from `approvals.humanTelegramIds`: being able to answer approvals
does not let anyone read the apps. An app with `access.remote: false`, an app
served on its own origin (`apps.isolated`) and an app that is not installed are
refused. A value that is wrong or unreadable closes the opening. Not settable
through `config_set`, so an agent cannot widen who reads the apps. What a call made
with the session key may run is decided by the host for each tool (see
[owner opening tools](../../reference/owner-opening-tools.md)): the app's reads,
the small writes the app opens with `ui.remote.open`, and a short list of host
reads. Anything else is refused with the code `host_only`.

Set the optional `launcher` object to enable the dedicated service integration.
Its hostname is reserved at runtime startup. See the
[owner launcher operations guide](../../operations/owner-launcher.md).

### `daemon: object`

Defaults for `agentproto daemon` and `agentproto serve`:

| Field            | Type     | Meaning                                                |
| ---------------- | -------- | ------------------------------------------------------ |
| `port`           | number   | Listen port (default `18790`).                         |
| `bind`           | string   | Bind address (default `127.0.0.1` — loopback-only).    |
| `allowedOrigins` | string[] | CORS allow-list for browser callers of the daemon API. |
| `env` | Record<string,string> | Extra environment variables for the daemon and the sessions it spawns. Service launchers apply configured values. A foreground `serve` keeps existing environment variables and fills in missing ones from config. `PATH` and `HOME` are ignored. Set with `agentproto config set daemon.env.<NAME> <value>`. The MCP `config_set` tool cannot write this key. Changes need a restart. See [Daemon environment](../verbs/daemon.md#daemon-environment). |
| `frameAncestors` | string[] | Extra origins allowed to embed the app page `GET /apps/:appId/ui` in an iframe, on top of the built-in `vscode-webview:` and `vscode-file:`. Lets a browser-based Telegram client frame the page (`https://web.telegram.org`). Only exact `https://host[:port]` origins (plain `http://` on loopback only) and custom schemes are kept; `*`, wildcards, bare `http:`/`https:`, paths and keywords are dropped with a warning at boot. Never `*`: the page injects the tool-call bridge, so a framer you cannot name could drive it. A single comma-separated string is read as a list. Absent: behaviour unchanged. Applies on daemon restart. |
| `authToken`      | string   | Stable bearer token for `/mcp`, `/events`, `/conversations*`, and the heartbeat tick route — survives restarts, unlike the per-boot token (kept in the daemon's registry entry). Overridden inline by `agentproto serve --auth-token <token>`. Loopback callers with no `X-Forwarded-For` header are still exempt. Unset ⇒ those routes stay open. |
| `turnStallAfterMs` | number | Turn-liveness watchdog threshold in ms. When a busy agent-cli session has had no adapter activity for longer than this, the daemon stamps `stalledSinceMs` on the descriptor and emits `session:stalled`. If the turn has produced no output or usage at all since its prompt (a provider silently retrying, e.g. a swallowed 429), the descriptor also gets `lastTurnErrorMessage: "no output since prompt — provider retrying?"`. Detection-only — never auto-kills. Default on at 5 minutes (`300000`). Set to `0` or a negative value to disable. Env override: `AGENTPROTO_TURN_STALL_AFTER_MS`. |
| `harnessCacheRetentionDays` | number | Quiet days after which a dead lineage's disposable adapter-config caches (`~/.agentproto/adapter-config/<id>/`, per `.agentproto-cache.json`) are swept. The periodic retention sweep and `agentproto sessions gc --adapter-caches` / `session_gc adapterCaches:true` both use it. Default `1`; a non-positive value disables the pass. The resume store is never reclaimed. |
| `adapterCacheRetentionDays` | number | Deprecated name of `harnessCacheRetentionDays`, read only when that key is unset; removed in the next major of `@agentproto/runtime`. |
| `externalSessionLivenessMs` | number | How long an `external` session (a Claude Desktop / `claude` CLI session the daemon did not spawn, registered from an authenticated `/mcp?callerSessionId=<id>&host=<label>` request) stays alive after its last MCP request or inbox poll. Default 30 minutes (`1800000`); a non-positive value falls back to the default. See [`hook inbox`](../verbs/hook.md). |
| `claudeSocketWake` | boolean | Off by default. When `true`, a level 2 or higher message (next-turn, steer) to an external Claude Code row (`cc:<session_id>`) is delivered directly over its per-session unix socket and is NOT parked in the inbox, so the hook cannot re-inject it. Only a socket owned by the current user is used. Level 1 (fyi) and a missing/unsafe registration, socket or key fall back to inbox delivery. A `bypassPermissions` target is written to as well, but Claude Code holds messages from other sessions until `crossSessionInbound` is `"accept"` in `~/.claude/settings.json`; until then the result is `reason: "held-by-receiver-bypass"` (with a hint), the message is also parked in the inbox, and `agentproto doctor --fix` sets the setting. See [`hook inbox`](../verbs/hook.md). |
| `sandboxGoneRestartDefault` | boolean | Off by default. When `true`, a sandbox (box) session spawned with no explicit `restartPolicy` gets `restartPolicy.on: ["sandbox-gone"]`, so if its box dies for good (lifetime cap, provider reclaim, unrecoverable unreachability) the daemon moves it to a fresh box instead of leaving it dead. An explicit per-session `restartPolicy` always wins. With `restartSweepIntervalMs` unset, turning it on also arms the restart sweep at 30s. Applies on daemon restart. See [`agent_start`](../../../packages/runtime/docs/mcp-tools/agent_start.md#restartpolicy). |

Verb flags override config; config overrides hard-coded defaults.

### `mcp: object`

How the MCP gateway handles a call that arrives with no caller identity.
This is an identity-less client (Claude Code, Claude Desktop) connecting to
`/mcp` without a `callerSessionId`; it is never a session and never acts as
one.

| Field             | Type   | Meaning |
| ----------------- | ------ | ------- |
| `noCallerIdentity`| string | `block` (default), `ask`, or `accept`. `block` refuses with `no_caller_identity`. `accept` lets an anonymous `message_send` through, delivered with `from: "claude-code"` and marked anonymous; its body is prefixed with a `reply to:` line when `replyTo` is supplied. `ask` raises a human approval and sends only on approval. In every mode `message_parent` and `message_reply` still require a real identity, and `inbox_list` / `inbox_wait` return empty with a hint to pass `cc:<session_id>` as `replyTo`. Writable via `config_set mcp.noCallerIdentity <value>`; takes effect on the next call. |

### `defaults: object`

Global and per-adapter defaults auto-applied to every `agent_start` spawn
(CLI `sessions start`/`run`, MCP `start_agent_session`, or the HTTP API) —
introduced in 0.5.0.

| Field                     | Type                                      | Meaning                                                              |
| ------------------------- | ------------------------------------------ | --------------------------------------------------------------------- |
| `skills`                  | `string[]`                                  | Global skills folded into every spawn's `options.skills`.             |
| `options`                 | `Record<string, boolean\|number\|string>`   | Global options merged into every spawn.                                |
| `harnesses`               | `Record<string, { skills?, options?, auth? }>` | Per-harness overrides, keyed by harness slug (e.g. `"hermes"`).        |
| `adapters`                | `Record<string, { skills?, options?, auth? }>` | Deprecated name of `harnesses`, still read as a fallback (a field set under `harnesses.<slug>` wins) with a warning; removed in the next major of `@agentproto/runtime`. |
| `auth` (per-harness)      | `{ mode?: "subscription" \| "api-key", token?: string, apiKey?: string, provider?: string }` | Per-adapter billing-auth defaults merged at spawn time. |
| `defaultRoleDepthCutoff`  | `number`                                    | Deprecated (removed in `@agentproto/runtime` 6.0.0). Spawn depth at/above which a session defaults to `executor` instead of `supervisor` (default `1`); still the boundary between `spawn.defaultAgent.root` and `.nested`. |
| `spawn.defaultAgent.root` | `string`                                    | Agent a root spawn (below the depth cutoff) with no `agent` or `role` binds. A role name. Unknown ⇒ the built-in default, with a warning. Default `supervisor`. |
| `spawn.defaultAgent.nested` | `string`                                  | Agent a nested spawn (at or above the depth cutoff) with no `agent` or `role` binds. A role name. Unknown ⇒ the built-in default, with a warning. Default `executor`. |
| `spawn.delegationGate`    | `"off" \| "observe" \| "enforce"`           | AIP-46 delegation gate for nested spawns. `observe` (default) counts what the caller's agent `delegatesTo` would refuse and changes no decision; `enforce` refuses a child the caller does not declare with `delegation_denied`; `off` skips evaluation. |
| `spawn.profileGate`       | `"off" \| "observe" \| "enforce"`           | AIP-46 auth-profile gate for spawns that name an access profile. `observe` (default) counts what the caller's profile set would refuse and changes no decision; `enforce` refuses a profile outside the caller's own profile plus `spawn.sharedProfiles` with `auth_profile_denied`; `off` skips evaluation. |
| `spawn.stdioMountGate`    | `"off" \| "observe" \| "enforce"`           | Command-allowlist gate for stdio MCP servers a spawn mounts (`agent_start.mcpServers` entries with `transport: "stdio"`). `observe` (default) counts what the workspace allowlist would refuse and changes no decision; `enforce` refuses a mount whose command is not admitted with `stdio_mount_denied`; `off` skips evaluation. A root spawn, an external or unknown caller and a sandboxed spawn are never gated. The allowlist is the daemon boot workspace's, the same one `command_execute` uses. |
| `spawn.bundleValidation`  | `"warn" \| "strict"`                       | How `agent_start` handles unknown ids in `bundles`. `warn` (default) skips them and adds a warning naming close valid bundles and the full valid list; `strict` refuses the spawn with error `unknown_bundle` and the valid bundle names. Overridden per-spawn by `agent_start.bundleValidation`. |
| `spawn.sharedProfiles`    | `string[]`                                  | Auth profile ids any session may name at spawn, in addition to its own recorded profile. The auth-profile gate admits these for every caller. Default `[]`. |
| `mcp.profile`             | `string`                                    | Default `/mcp` tool surface: `core`, `orchestrator`, `antigravity`, `apps`, `admin`, `full`, or a comma-composed list. Absent ⇒ `full`. A `?profile=` query on the request wins over this. `?denyTools=` still wins over any profile; `?allowTools=` intersects with it. |
| `maxGrantableDelegation`  | `number`                                    | Trust-boundary cap on how much delegation a supervisor can grant a child. |
| `langfuseTracing`         | `boolean`                                   | Opt in to per-session Langfuse tracing by default.                     |
| `reactions.brainIngest.workspaces` | `string[]` | Workspace slugs whose completed sessions are ingested into the workspace brain by the durable `agentproto:session-completed` reaction (receipts under `~/.agentproto/reaction-receipts/<bucket>.json`). Opt-in: unset or empty ⇒ the legacy exit subscriber ingests every workspace. A slug listed here is owned by the reaction only, never by both; remove it to hand it back. Read per completion, so edits apply to the next completed session without a restart. Example: `{ "defaults": { "reactions": { "brainIngest": { "workspaces": ["my-workspace"] } } } }`. |
| `reactions.clerk.workspaces` | `string[]` | Workspace slugs whose clerk passes are dispatched through the durable `agentproto:clerk-due` reaction instead of the legacy dispatch (receipts under `~/.agentproto/reaction-receipts/<bucket>.json`). Opt-in: unset or empty means every workspace stays on the legacy dispatch. A listed slug is owned by the reaction for a given firing, never by both; remove it to hand it back. Read per firing, so edits apply to the next firing without a restart. Example: `{ "defaults": { "reactions": { "clerk": { "workspaces": ["my-workspace"] } } } }`. |
| `traceRedactor`           | `string`                                    | Redactor slug (e.g. `"secrets"`) applied to traced session content.    |
| `agentPromptInterrupt`    | `boolean`                                   | Default `interrupt` behaviour for `agent_prompt` / `message_parent` calls that omit the `interrupt` field. `false` (the default) queues the prompt behind any in-flight turn. `true` cancels the in-flight turn and redirects the session onto the new prompt immediately. An explicit `interrupt: true\|false` on a single call always overrides this default. For `message_parent` this only *requests* an interrupt — whether it may cut the parent's turn is `messaging.agentInterrupt`. |
| `contextSettings`         | `{ mode?, warnAtPct?, compactAtPct?, continueFreshAtPct?, hardStopAtPct?, handoffAtQuotaRemaining?, compactRequiresOperator?, compactHandoffTurn?, coldWakeGuard?, autoCompactEnabled?, autoCompactAtPct?, autoCompactMinPct?, autoCompactAtTokens?, goal?, plan?, decisions?, changedFiles?, gitStatus?, tests?, errors?, risks?, nextStep?, config?, label? }` | AIP-46 name of the context-settings block; `contextContinuity` is its legacy alias. Each setting is its own axis: the daemon, adapter and request blocks layer per key, so a request that sets only `autoCompactAtTokens` keeps the daemon's `hardStopAtPct` instead of falling back to the built-in default. `contextSettings` wins over `contextContinuity` key by key within one layer. Bands that conflict once layered (each layer valid alone) fail the spawn as `invalid_context_settings`, naming the layer that sets each band. `coldWakeGuard` (`{ mode?: "off" \| "auto", atPct?: number, idleMinutes?: number }`, default `mode: "off"`, `atPct` 50, `idleMinutes` 60) layers per sub-key too: a layer that sets only `mode` keeps a lower layer's `atPct`. With `mode: "auto"`, an HTTP-route prompt reaching an idle session at or above `atPct` of context that has been idle for more than `idleMinutes` is checkpointed and queued on a fresh continuation instead of replaying the history on a cold prompt cache; a blocking prompt waits for its own turn there. The rapid-continuation cap applies: when it refuses, the prompt stays on the session, the refusal is written to its transcript (the parent is not notified) and the guard stops trying on it. It applies only to plain-text prompts received on the HTTP prompt route (`POST /sessions/:id/prompt`, blocking or `?wait=false`), whose caller follows the old session's `continuedTo`. Every other prompt (`agent_prompt`, `message_send`, the chat route, workflows, cron, supervisors and other in-daemon callers) and content-block prompts always run on the session they name. See the `contextContinuity` row. |
| `contextContinuity`       | `{ mode?, warnAtPct?, compactAtPct?, continueFreshAtPct?, hardStopAtPct?, handoffAtQuotaRemaining?, compactRequiresOperator?, compactHandoffTurn?, coldWakeGuard?, autoCompactEnabled?, autoCompactAtPct?, autoCompactMinPct?, autoCompactAtTokens?, goal?, plan?, decisions?, changedFiles?, gitStatus?, tests?, errors?, risks?, nextStep?, config?, label? }` | Context-window policy ([handoff guide](../guides/handoff.md#when-agentproto-suggests-a-handoff)). Compaction (a `/compact` or `/compress` prompt, runtime auto-compaction) and the hard stop each write a checkpoint first; compaction is refused if none can be written. `hardStopAtPct` is a trigger, not a wall: at the floor the runtime auto-compacts (checkpoint first, prompts wait with a retryable mid-turn error), then falls back to continue-fresh, and only stops as a last resort. Every outcome is announced in the transcript and as a `session:context-rescue` event (`compacted` / `continued` / `hard-stopped`). `compactRequiresOperator` (boolean, default `false`) refuses a compaction prompt attributed to a session (`agent_prompt`, `session_compact`, the session itself) so only an operator-originated prompt can compact. `compactHandoffTurn` (boolean, default `false`) has a `/compact` or `/compress` prompt ask the live session for a handoff turn before the checkpoint is built (one billed turn before the harness compacts in place); unset, the checkpoint is extracted from the transcript alone. The context-rescue path never asks. `coldWakeGuard` (`{ mode?: "off" | "auto", atPct?: number, idleMinutes?: number }`, default `mode: "off"`, `atPct` 50, `idleMinutes` 60): with `mode: "auto"`, a prompt received on the HTTP prompt route (`POST /sessions/:id/prompt`, only) reaching an idle session at or above `atPct` of context that has been idle for more than `idleMinutes` is checkpointed and delivered to a fresh continuation instead of replaying the history on a cold prompt cache; the rapid-continuation cap applies, and after a refusal the guard stops trying on that session. `handoffAtQuotaRemaining` (number ≥ 0, unset = off) emits a `session:handoff-suggested` event, once per quota window, when the session's Anthropic auth profile reports that many requests or fewer remaining. A raw `remaining` count (no limit is available to make a percentage); only sessions with an `access` profile are watched. It only suggests — it never switches harness. `autoCompactEnabled` (boolean, default `true`) turns automatic compaction on or off; `false` disables it (same as `autoCompactAtTokens: 0`), and some harness defaults disable it for harnesses that compact natively. `autoCompactAtPct` (number 0-100) is the percentage of the real model context window (from the embedded model catalog) at which auto-compaction triggers; unset falls back to `warnAtPct`. `autoCompactMinPct` (number 0-100, default `0`) is a relative minimum as a percentage of the same window, replacing the fixed 150k-token floor. `autoCompactAtTokens` (integer ≥ 0, clamped to `[1000, 600000]`, `0` disables) is the ABSOLUTE token counterpart of the percent thresholds: when an idle session's context reaches this many tokens, the runtime compacts it at the turn boundary (checkpoint first, then `/compact`). Unset, the threshold is `autoCompactAtPct`% (default `warnAtPct`%) of the real model context window, floored by `autoCompactMinPct`% of the same window (default `0`), so there is no fixed 150k-token floor; the result is clamped into `[1000, 600000]`. An explicit value is absolute and window-independent. |
| `messaging`               | `{ allowSiblings?: boolean, allowSameWorkspace?: boolean, peerGroups?: string[][], grants?: Array<{ principal: string, effect?: "allow" \| "deny", actions: Array<{ action: "session:message" \| "session:prompt" \| "session:control", scope?: string }>, ttl_seconds?: number, granted_at?: string, revoked?: boolean }>, agentInterrupt?: "allow" \| "deny", pendingPromptStaleMinutes?: number, anonymousSend?: "block" \| "label", labelAddressing?: "open" \| "tree" \| "operator" }` | Inter-session messaging policy ([`sessions` → Messages between sessions](../verbs/sessions.md#messages-between-sessions)). `allowSiblings` (default `false`) lets `message_send` / `message_reply` reach a sibling session. `allowSameWorkspace` (default `true`) lets `message_send` / `message_reply` reach any session of the same workspace, even without a tree edge. `peerGroups` (default `[]`) is a list of groups of workspace slugs: two sessions may message each other without a tree edge when both slugs sit in the SAME group (e.g. `[["demo-app", "app-orchestrator"]]`). It applies independently of `allowSameWorkspace` - a group link holds even when the same-workspace rule is off - and a session without a workspace slug is never linked. `grants` (default `[]`) is the one list of explicit AIP-38 session-to-session grants: a matching `session:message` allow admits a message pair the tree and the switches refuse (relation `granted`); a matching `session:prompt` allow may admit `agent_prompt`, and a matching `session:control` allow may admit `agent_interrupt` / `agent_kill` / `session_restart` / `session_continue_fresh`, when the legacy owner gate refuses. A matching deny wins, and scopes are matched against the target (`<sessionId>`, `label:<operatorLabel>`, `workspace:<verified slug>`). Only a string principal and `session:message`, `session:prompt` or `session:control` actions are accepted; see [`sessions` -> Explicit session grants](../verbs/sessions.md#explicit-session-grants). `agentInterrupt` (default `"deny"`) decides whether a **session** sender's `urgency: "interrupt"` may cancel the recipient's turn; when denied it's delivered as `steer` and the result reports it. Human (HTTP/CLI) senders always keep `interrupt`. `anonymousSend` (default `"label"`) decides what `message_send` / `message_reply` (and `POST /sessions/:id/messages`) do for a sender with no verified session identity: an identity-less MCP client under `mcp.noCallerIdentity: "accept"`, or a claimed external identity such as the shared `claude-desktop` Chat tab. `"label"` delivers to any live session with the text prefixed `[unverified sender: <label>] `, capped at `steer` (an `interrupt` request is delivered as `steer`, never refused); `"block"` keeps `forbidden_recipient` for an unverified session sender outside the tree and workspace relations. Verified senders and `agent_prompt` are unaffected. `labelAddressing` (default `"tree"`) decides who may reach a session by name (`message_send to:"label:<x>"`, `agent_prompt` / `agent_interrupt` / `agent_kill` `id:"label:<x>"`): `"tree"` makes the `label` a supervisor gives a child at `agent_start` a protected family name, resolvable only by its parent and siblings and unique among them; `"open"` lets any session address any label (no uniqueness check, a clash is `ambiguous_label`); `"operator"` keeps the earlier behaviour (only labels an operator or an owner stamped, via `agent_set_operator_label`, resolve; nothing is stamped from `agent_start` by a session). `agent_start.labelAddressing` overrides it for one session. Labels stamped on root sessions by an operator resolve for everyone in every mode. `pendingPromptStaleMinutes` (default `5`) is how long a prompt may sit queued behind a mid-turn session before it is flagged `stale` in `session_list` / `session_recap` (`pendingPrompts`) and its sender is told via a `notice` message. |
| `identity`                | `{ sessionTokens?: "off" \| "shadow" \| "enforce", requireProof?: ("session:spawn")[], anonymousOperator?: "allow" \| { refuse: Act[] }, originAsToken?: "allow" \| "refuse" }` | Per-session identity tokens. `"shadow"` (the default) mints a token per spawned claude-code / hermes session, sends it as `x-agentproto-session-token` on its daemon self-mount (stored hashed in `session-credentials.json`, revoked on retire) and counts verified, mismatching, invalid, claim-only and anonymous callers at `GET /identity` without refusing anything. `"enforce"`: minted the same way, and refusals on, see below. `"off"`: no token, no observation. Applies to sessions spawned after the change. `requireProof` lists actions a caller must be PROVEN to invoke; empty by default, and only `"session:spawn"` is evaluated today. `anonymousOperator` removes, act by act, what a local call without operator proof may do. Absent, it is `{ "refuse": ["approval_card_decision", "permission_answer", "device_pairing"] }`: only the owner answers an approval or a permission request (Telegram, a paired device, the approval cards in Claude Desktop, or the CLI on the daemon's machine). `"allow"` opens every act; `{ "refuse": [...] }` replaces the default list, with acts among `approval_card_decision`, `permission_answer`, `device_pairing`, `operator_launch`, `config_write`, `session_drive`, `host_exec_and_auth`; a refused call gets 403 `operator_proof_required`. A proven session, a verified scope token, an approval adapter channel (`/approvals/:id/decision/:channel`: Telegram, signed links) and a claim from a live session that could not be given a token are never refused, except on owner-only tools and routes. Owner-only answers include `POST /permissions/:id`, `POST /approvals/:id/decision`, `POST /approvals/:id/cancel`, `POST /workflows/:id/escalation/resolve`, the approval cards, and the answering tools and form called without a delegation. There only a proven operator or a paired device passes, plus an app opened from the owner's Telegram link for its own session. While `device_pairing` is refused, `pair_confirm` and `POST /pairings/confirm` require operator proof or an already paired device. Include `approval_card_decision`, `permission_answer`, and `device_pairing` in an explicit list to retain all three default checks; a list that names `host_exec_and_auth` or `unclassified` includes `device_pairing` on its own. Two more acts can be listed: `unclassified` (a tool or route that is neither a reserved act nor a known read) and `local_read` (a read-only tool, a GET/HEAD route that returns state, an MCP resource read); the health probe, the static page files and the routes that carry their own proof stay open. The web click of an approval (`POST /approvals/:id/decision`) is refused with no exception: the daemon token is not a proof of a human. A value or a file the daemon cannot fully read never opens an act already closed; `GET /identity` reports it as `anonymousOperatorProblem`. `originAsToken` (default `"allow"`) says whether an allowed `Origin`, a same-origin read from a daemon page or a widget token may stand in for the daemon token on the routes that check it (writes to `/sessions`, the routes under the write gate, the protected reads and the terminal upgrade; `/mcp`, `/tools` and the other local reads are governed by `anonymousOperator`): `"refuse"` makes `Origin` and `Sec-Fetch-Site`/`Referer` stop counting (a valid operator or paired-device proof counts instead, a session proof does not; a widget token is still accepted and counted apart, and it comes from reading an MCP resource, which `local_read` of `anonymousOperator` governs, so the two settings go together), and `GET /identity` shows the setting and, per path and route template, the calls accepted without the token (`acceptedWithoutToken`). It is read like `anonymousOperator`. Only a call that carries the operator proof can change this key; `GET /identity` shows the active value, the calls each act would refuse and the real refusals. |
| `nativeHooks`             | `{ preCompactCheckpoint?: "off" \| "on", command?: string }` | Hooks the daemon projects into a harness's own settings. `preCompactCheckpoint: "on"` gives a local claude-code session a synchronous `PreCompact` hook (auto compactions only) running `<command> hook pre-compact`, which writes a daemon checkpoint before the harness compacts its own context; it always exits 0, so a missed checkpoint never blocks the compaction. `"off"` (the default): no hook. `command` unset (the default) runs the CLI that serves this daemon, by absolute path, so a daemon with a minimal PATH still finds it; set a value to override it (a win32 daemon keeps the bare `agentproto` on the harness's PATH). Sandbox sessions and other adapters get no hook. Applies to sessions spawned, restarted or resumed after the change. |

`defaults.identity.sessionTokens: "enforce"` (AIP-46 §Session principals)
mints and delivers the token exactly like `"shadow"`, and refuses with 403,
before the handler acts, on `/mcp`, `POST /sessions/agent`,
`POST /sessions/chat` and `POST /sessions/:id/messages`: a token that is
malformed, unknown or revoked (`identity_unverified`), a token minted for
another session than the caller claim (`identity_mismatch`), and a claim
without token naming a session other than a live one that could not be given a
token (`identity_unverified`). An anonymous caller, an external identifier
(`?host=`), and a claim naming a live session on an adapter or placement that
gets no token (codex, opencode, a sandboxed session, one spawned while `"off"`, the workflow step of an app)
are never refused: enforcement never outruns delivery (rule 8). The default stays
`"shadow"`. `"shadow"` is an identity observation mode, not a delivery shadow:
it never changes whether a call, message or wake is delivered. Before turning
it on, read `GET /identity`: `claimOnlyByClass.delivered`
counts the requests enforce would refuse as claim-only, `counters.mismatch` and
`counters.invalid_token` the others, and `enforces` lists the surfaces and
adapters it covers; `refused` counts what it refused since the observations
began.

`defaults.identity.requireProof` (default `[]`) lists the actions that
require a PROVEN caller (AIP-46 §Session principals rule 9). Only
`"session:spawn"` is evaluated today. A listed action refuses a `claimed`
caller with `identity_unverified` and a token minted for another session than
the claim with `identity_mismatch`; a scoped orchestrator caller is proven by
its scope token, and an anonymous loopback caller is the operator and is
never refused. The list is ignored while `sessionTokens` is `"off"` (rule 8:
no token is minted, so nobody could be proven). Read
`GET /identity` `spawnProof.wouldRefuse` and its `claimedByClass` split
before listing it: a `claimed` caller that is a live session on an adapter or
placement that cannot carry a token (`undelivered`) cannot spawn while the action is listed. The
same trusted caller id now reaches the delegation, auth-profile and stdio
mount gates for a spawn made over the HTTP routes, so those spawns are
judged instead of reading `no_caller`. Those gates' `observe` mode (their
default) only counts and warns, changes no spawn decision, and has no effect
on delivery; none of the three is a "delivery shadow".

`GET /identity` also serves `spawnProof`: `counts` per verdict
(`proven`, `claimed`, `mismatch`, `none`, `caller_unknown`, `external`),
`claimedByClass` (`delivered` / `undelivered`), `wouldRefuse` (claimed plus
mismatch, what listing the action would refuse), `refused`,
`requireProofIgnored`, the currently listed `requireProof` actions, and
`since`. These counters are in memory and reset on a daemon restart.

The totals behind `GET /identity` persist in
`<AGENTPROTO_HOME|~/.agentproto>/identity-observations.json` and add up across
daemon restarts, so a deploy does not erase the window you are reading. `since`
is the first boot recorded in that file; `bootedAt` is the current boot, and
`boots` lists the last 50 boots with their time and build sha, so you can see
when and with what the daemon restarted. Deleting the file starts a new window
at zero.

Whatever the mode, a session caller (a valid session token, or a trusted claim
naming a session the daemon spawned) cannot write `defaults.messaging.*`,
`defaults.identity.*`, `defaults.tasks.operatorDelegates` or
`defaults.tasks.steward.*` (or an ancestor of them) through `config_set` or `PATCH /config`: `operator_only`, 403 on the
route. The operator (anonymous loopback, an external identifier) can. Like the
memory write policy, this is a write policy on the existing loopback trust
model, not an authentication boundary: a spawned session that deliberately
omits both its session token and its caller claim is indistinguishable from the
operator and can still write these keys. It stops the session's normal
identity-carrying self-mount from reconfiguring the daemon it runs on, not a
host process that drops its identity on purpose.

Merge precedence (low → high): `defaults.options` < `defaults.adapters.<slug>.options`
< the explicit `options` passed at spawn time. For `skills`, an explicit
`skills` array at spawn time *replaces* the union of `defaults.skills` and
`defaults.adapters.<slug>.skills` rather than merging with it. Adapters with
no declared `skills` option treat the resolved skills list as a no-op.

### `acpAgents: Record<string, object>`

Generic ACP agents — any CLI that already speaks the Agent Client Protocol,
connectable with zero adapter code. Keyed by adapter slug; each value is a
spawn recipe. A config entry **shadows** a curated `ACP_CATALOG` entry of the
same slug, and both lose to a real adapter npm package
(`@agentproto/harness-<slug>` or `@agentproto/adapter-<slug>`;
resolution order: npm → config → catalog). Managed via
[`agentproto acp`](../verbs/acp.md); direct edit is fine.

| Field          | Type                                  | Meaning                                                        |
| -------------- | ------------------------------------- | -------------------------------------------------------------- |
| `bin`          | `string` (**required**)               | Executable to spawn (e.g. `"my-agent"`).                        |
| `bin_args`     | `string[]`                            | Extra argv, e.g. `["--experimental-acp"]`.                     |
| `name`         | `string`                              | Display name. Default: the slug.                               |
| `description`  | `string`                              | One-line summary shown in `acp ls`.                            |
| `env`          | `Record<string, string>`              | Always-on environment variables for the spawn.                 |
| `resumable`    | `boolean`                             | Advertise `resumable` + native-resume continuation.           |
| `models`       | `{ default?, allowed? }`              | Known model ids (informational hint).                          |
| `install_hint` | `string`                              | Shown by `acp ls` when the bin is missing from `PATH`.        |

A malformed entry (no string `bin`) is dropped on load with a warning rather
than failing the whole config. See
[`concepts/harnesses.md`](../concepts/harnesses.md#generic-acp-agents-zero-code).

### `worktrees: object`

Where `agentproto worktree new` provisions new git worktrees, and the daemon's
policy for isolating spawned agent sessions into one.

| Field  | Type   | Meaning                                                                                                     |
| ------ | ------ | ------------------------------------------------------------------------------------------------------------- |
| `root` | string | Absolute path new worktrees are created under (layout `<root>/<repoName>/<slug>`). Resolution order: `--root` flag > `AGENTPROTO_WORKTREES_ROOT` env > this field > the hardcoded default `~/.agentproto/worktrees`. |
| `extraRoots` | string[] | Extra dirs `agentproto maintain --all` scans for worktrees, in addition to `root`: pools outside `root` such as a repo's own `_worktrees/`. A dir holds worktrees directly (`<dir>/<slug>`) or in buckets (`<dir>/<repo>/<slug>`); `~/` expands. The `--worktrees-root` flag adds to this list. |
| `isolation` | `"always"` \| `"on-request"` \| `"never"` | Policy for `agent_start`'s `worktree` field. `on-request` (default) isolates only when a spawn passes `worktree`; `always` isolates every **root** spawn whose cwd is inside a git repo (a spawn made through an orchestrator inherits its parent's tree; a cwd outside any repo spawns plain); `never` turns it off and **rejects** an explicit `worktree` rather than silently ignoring it. Resolution order: `AGENTPROTO_WORKTREES_ISOLATION` env > this field > the default `on-request`. The worktree is **not** auto-removed on session exit — reclaim it with `agentproto worktree rm\|archive\|gc`. |
| `provisionConcurrency` | integer >= 0 | Daemon-wide cap on concurrently running **heavy** provisioning phases (`depsCmd`, `cloneGlobs`/`copyGlobs`, `worktree.setup` hooks). Excess `agent_start({worktree})` spawns wait in a FIFO queue (fair across callers) and show `provisioning: { state: "queued", position }`. `0` disables the cap. Default `2`. Resolution order: `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY` env > this field > the default. Hot-applied: a change takes effect on the next provisioning without a daemon restart. `git worktree add` and the other cheap steps are never queued. |
| `provisionConcurrencyByRepo` | object | Extra per-repo cap, `{ "<repo path or directory name>": cap }` (`~/` expands; a bare name matches the repo's directory name). Applies **in addition to** `provisionConcurrency`, never looser than it. Invalid entries are ignored. |
| `provisionLoadFactor` | number | Optional load guard. When `> 0`, a queued provisioning is not admitted while the 1-minute load average exceeds `cores x provisionLoadFactor`, unless nothing is running (an idle scheduler always admits one, so a permanently loaded host cannot deadlock). Default `0` (off). |
| `provisionStallTimeoutMs` | integer >= 0 | Stall bound on the heavy provisioning segment, in ms: if the `depsCmd` / `worktree.setup` process prints nothing for this long, its whole process tree is killed and the spawn fails (session `error`) naming the phase, elapsed time and last output lines. Output resets the clock, so a slow install that keeps printing never trips it. Not counted while queued. `0` disables. Default `120000`. Resolution order: per-spawn `agent_start.worktree.stallTimeoutMs` > `AGENTPROTO_WORKTREES_PROVISION_STALL_TIMEOUT_MS` env > this field > the default. Hot-applied. |
| `provisionMaxMs` | integer >= 0 | Hard cap on the whole heavy provisioning segment, in ms, output or not; same failure path as the stall bound. `0` disables. Default `1800000` (30 min). Resolution order: per-spawn `agent_start.worktree.maxMs` > `AGENTPROTO_WORKTREES_PROVISION_MAX_MS` env > this field > the default. Hot-applied. |

### `maintain: object`

Which repos a repo-maintenance pass covers and its run defaults, read by
[`agentproto maintain --all`](../verbs/maintain.md#user-config-maintain) and
the daemon tool `maintain_run` (`all: true`), which the shipped
`repo-maintenance-daily`/`-weekly` routines call. Everything personal to one
operator lives here, so the shipped routines carry no path and no chat id.
Hot-applied: read on every run. An invalid section fails the run (exit `2`
for the CLI) instead of maintaining the wrong set. Several clones of one `origin` count
once (named > workspace > latest fetch, the others listed in `skipped`, see
[Clones of one remote](../verbs/maintain.md#clones-of-one-remote)), so a stale
clone needs no `exclude` entry.

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `workspaces` | boolean | Include every workspace registered with `agentproto workspace add` (`~/.agentproto/workspaces.json`) that is not app-owned (`ownerApp`) and whose path is a git repo's toplevel. Default `true`. This is how a repo gets maintained: `agentproto workspace add <path>`; take it out with `exclude`. |
| `discover` | boolean | Include every repo owning a worktree under `worktrees.root` + `worktrees.extraRoots`. Default `true`. `false`: only `repos` (plus explicit `--repo` / `repos` inputs). |
| `repos` | string[] | Repos added on top of discovery. Any dir inside a repo; `~/` expands; normalised to the main repo root. An entry outside a git repo is skipped with a warning. |
| `exclude` | string[] | Repos left out, compared by the realpath of the main repo root (a worktree or subdir of an excluded repo excludes it too). Does not filter an explicit `--repo` / `repos` input. |
| `maxReviews` | integer >= 1 | Run default for `maxReviews` when `--max-reviews` / the input is absent. Unset: the workflow's own (`40`). |
| `reviewPreset` | string | Run default for the reviewer model preset when `--review-preset` / the input is absent (same names as [`modelRolePreset`](#modelrolepreset-string)). |
| `notify` | object | Run default report target when the caller passes none: the maintain workflow's `notify` input, `{ provider?: "telegram" \| "agentpush", alias?, address?, source? }`. Unset: no notification. |
| `concurrency` | integer >= 1 | Most maintain runs (one per repo) executing at once, across `agentproto maintain` and `maintain_run`. The others are created with status `queued` and start, oldest first, as running ones end. Default `2`. |
| `salvage.openDraftPrs` | boolean | The maintain workflow opens each `pr-candidate` salvage tip already on the remote with no open PR as a draft PR (`gh pr create --draft`, the reviewer's proposed title); a local-only branch is never pushed. Default `false`: the report only prints the `gh pr create` command. The workflow's `openDraftPrs` input wins. |

### `spawn: object`

Daemon-side policy for `agent_start` spawns.

| Field | Type | Meaning |
| --- | --- | --- |
| `attach` | `"always"` \| `"on-request"` | Whether a spawn auto-attaches to its caller as parent lineage. `"always"` (default) nests a child under the spawning session whenever the identity is derivable; `"on-request"` disables auto-attribution unless the caller opts in. Resolution order: `AGENTPROTO_SPAWN_ATTACH` env > this field > `"always"`. A per-call `attach: false` opts out. |
| `dedupe` | `"always"` \| `"on-request"` | Implicit idempotency-key policy. `"always"` (default) derives a key from the spawn's `label` + a hash of the initial `prompt` when no explicit `idempotencyKey` is given; `"on-request"` disables implicit derivation. Resolution order: `AGENTPROTO_SPAWN_DEDUPE` env > this field > `"always"`. A per-call `dedupe: false` opts out. |

### `provenance: object`

Daemon-side provenance policy — the opt-in `gh` PATH shim.

| Field | Type | Meaning |
| --- | --- | --- |
| `wrapGh` | `boolean` | When `true`, every agent session the daemon spawns gets a shim directory prepended to its PATH so any `gh pr create` it — or an adapter subprocess shelling out (claude-code, codex, …) — runs has a deterministic `🤖 @agentproto-bot` provenance footer (session id, adapter, model, workspace) appended to the created PR's **body**, matching the footer the cloud runner stamps. The tool stamps, never the model; commit messages are never touched. Stamping is cosmetic — a failure never fails the underlying `gh`. Resolution order: `AGENTPROTO_PROVENANCE_WRAP_GH` env > this field > default `false` (off). |

### `terminalPresets: Record<string, object>`

User-defined named terminal/TUI launch recipes for `agentproto sessions
terminal --preset <name>` — local-only, never packaged in shared adapter
manifests or `defaults`.

| Field       | Type                      | Meaning                                                              |
| ----------- | ------------------------- | ----------------------------------------------------------------------- |
| `argv`      | `string[]`                | Command + args to spawn. When provided, `sessions terminal` can be used without `-- <argv...>`. |
| `env`       | `Record<string, string>`  | Extra environment variables layered on top of the daemon's inherited `process.env`. |
| `cwd`       | `string`                  | Working directory for the PTY session. Relative paths resolve against the CLI's cwd. |
| `workspace` | `string`                  | Workspace slug used for `cwd` fallback when `cwd` is omitted.           |
| `name`      | `string`                  | Stable session name passed to the registry.                            |
| `label`     | `string`                  | Human-readable label surfaced in session listings.                     |

### `sessions: object`

Session-presence and transcript-storage policy.

| Field              | Type     | Meaning |
| ------------------ | -------- | ------- |
| `attentionDelaySec`| `number` | How long (seconds) a session stays shown as `running` after its last turn ends before the dashboard settles it into `attention`/`quiet`. Absent ⇒ `60`. Env override: `AGENTPROTO_SESSIONS_ATTENTION_DELAY_SEC`. |
| `eventsDir`        | `string` | Root directory the daemon stores per-session transcripts under: each session's `events.jsonl` (and a terminal session's `terminal.jsonl`) lives at `<eventsDir>/<sessionId>/events.jsonl`. Every writer and reader (the transcript writer, `GET /sessions/:id/events`, `sessions export`, tool-call/usage logs) resolves through this single key. Relative paths resolve against the home directory. Absent ⇒ the hardcoded default `~/.agentproto/sessions` — zero behaviour change out of the box. Takes effect on daemon restart; existing transcripts are not moved. Spawn responses (`agent_start` descriptor) carry the resolved absolute path of the current session's `events.jsonl` as `descriptor.eventsPath`. |

### `memory: object`

The daemon's default [AIP-72](https://agentproto.sh/docs/aip-72) memory store,
read and written by the `memory_*` MCP tools and by the spawn digest.

| Field  | Type     | Meaning |
| ------ | -------- | ------- |
| `root` | `string` | Root of the reference-layout store (`items/<type>/<id>.md`, `proposals/<id>.md`). Absolute, `~/`, or relative to the home directory. Absent means `~/.agentproto/memory`. Read at daemon boot. An agent whose AGENT.md `memory.store` names a files root (`./memory`, `/abs/path`, `~/x`) uses that store instead, resolved against the session's workspace; a bare store id is not resolved yet and falls back to this root with a spawn warning. |
| `captureRefusals` | `boolean` | When the owner refuses an approval and gives a reason, write it to the memory store as a `feedback` proposal, in force only once committed. Only a refusal proved to be the owner's counts (not a delegate's, a rule's, or an unverified click). Default `false`. Read at each refusal. |

### `usage: object`

Durability settings for the local usage journal.

| Field | Type | Meaning |
| ----- | ---- | ------- |
| `journal.fsync` | `boolean` | When `true`, every append to the usage journal calls `fsync` before returning, so a record survives a machine crash and not only a process kill. Default `false`: the line is handed to the kernel synchronously (`O_APPEND`) but not flushed to disk. Read at daemon boot. |

### `features: object`

Daemon feature toggles. All fields are optional; defaults are conservative
(off / informational) so upgrades don't change behaviour.

| Field         | Type      | Meaning |
| ------------- | --------- | ------- |
| `pty`         | `boolean` | Informational hint that PTY support is desired. The daemon still detects `node-pty`'s presence at runtime. |
| `llmEndpoint` | `boolean` | Enable the local `@agentproto/inference-endpoint` proxy sidecar. When `true`, the daemon registers the `llm-endpoint` route and exposes the `llm_endpoint_*` MCP tools. Default `false` — opt-in because the sidecar spawns a child process and binds an extra port. |

### `models: Record<string, string | object>`

Model-role overrides — which model each built-in automated job uses. Each
key is a dotted role name; the value is either a bare model id string or
`{ model: string, route?: string, profile?: string }`.

Precedence (highest to lowest): explicit run input → the repo's
`agentproto.json` `models` → this daemon config → the active preset
(`modelRolePreset`, below) → built-in default. Read the
resolved table and its sources with `config_get models` or the read-only
`model_roles` MCP tool.

Built-in roles and their defaults:

| Role | Default | Description |
| ---- | ------- | ----------- |
| `review.small` | `claude-sonnet-5-5` | Reviewer for a small residual (repo-maintenance `review` step). |
| `review.large` | `claude-opus-5-5` | Reviewer for a large residual and the retry reviewer. |
| `review.pr` | `openrouter/z-ai/glm-5.3-flash` | CI pull-request reviewer. |
| `judge.session` | `claude-sonnet-5-5` | Session-steward agent judge. |

Override a role:

```bash
agentproto config set models.review.small claude-haiku-5
agentproto config set models.judge.session claude-opus-5-5
```

An id unknown to the model catalog is warned about at set time but accepted.
A `AGENT.md` step may reference a role with `model: role:<name>`, resolved
before adapter selection.

A role whose model id requires a specific adapter reports it as `adapter`
(`opencode/…` and `opencode-go/…` → `opencode`, `claude-*` → `claude-code`).
The repo-maintenance `review` step spawns each reviewer on that adapter.

### `modelRolePreset: string`

One key to switch the review roles (`review.small`, `review.large`) between
named model sets. Applied hot. An explicit `models.<role>` still wins.

| Preset | `review.small` | `review.large` (and retries) |
| ------ | -------------- | ---------------------------- |
| `opus` | `claude-sonnet-5-5` | `claude-opus-5-5` (same as the built-in defaults) |
| `sonnet` | `claude-sonnet-5-5` | `claude-sonnet-5-5` |
| `haiku` | `claude-haiku-5-5` | `claude-haiku-5-5` |
| `go-free` | `opencode-go/beam-contributor` | `opencode-go/beam-contributor` |
| `free-sonnet` | `opencode-go/beam-contributor` | `claude-sonnet-5-5` |

```bash
agentproto config set modelRolePreset go-free
agentproto config unset modelRolePreset        # back to the built-in defaults
agentproto maintain --review-preset haiku      # one run only
```

### `jev: object`

Configuration for the Jev (TypeSafe System One) judge backend used by the
[session steward](../verbs/steward.md). All fields are optional.

| Field      | Type     | Meaning |
| ---------- | -------- | ------- |
| `apiKey`   | `string` | Jev judge API key. Read **before** the `JEV_API_KEY` env var, so the key can live in agentproto's own config rather than a workspace env file. Not writable via `config_set`; hand-edit `~/.agentproto/config.json` (mode `0600` recommended for this field). |
| `model`    | `string` | Jev model id. Default `"jev-latest"`. Writable via `config_set jev.model <id>`. |
| `baseUrl`  | `string` | Jev endpoint override. Default `https://api.typesafe.ai/v1/systemone`. Writable via `config_set jev.baseUrl <url>`. |

### `tunnel: object`

Outbound tunnel defaults read by `agentproto serve` (and the managed
`agentproto daemon`) when `--connect` is not passed explicitly.

| Field        | Type      | Meaning |
| ------------ | --------- | ------- |
| `host`       | `string`  | WebSocket URL of the tunnel host. When set with `autoconnect: true`, the daemon connects on boot. |
| `token`      | `string`  | Bearer token used before falling back to `credentials.json`. Required for `e2e: true`. |
| `autoconnect`| `boolean` | Connect the tunnel automatically on daemon start. |
| `e2e`        | `boolean` | Opt into end-to-end encryption of the tunnel. Requires `token`. |

### `profiles: Record<string, object>` and `activeProfile: string`

Named connection bundles. `profiles.<name>` shallow-overrides the top-level
`daemon`/`tunnel`/`features` blocks when selected; `activeProfile` selects a
profile by default when `--profile` is not passed. Missing fields fall through
to the top-level config, so a profile typically only declares `tunnel.host` +
`tunnel.token`.

```jsonc
{
  "activeProfile": "prod",
  "profiles": {
    "prod": {
      "tunnel": { "host": "wss://tunnel.example/connect", "token": "apt_…" },
      "daemon": { "port": 18791 }
    }
  }
}
```

Explicit `--profile <name>` is fatal if the profile does not exist;
`activeProfile` pointing at a missing profile only warns and falls back to the
top-level config.

## Permissions

Mode `0600` is NOT enforced for `config.json` — unlike `credentials.json`,
this file doesn't carry secrets. Plugin names, ports, and alias maps
are not sensitive.

## Versioning

The config file is unversioned today. New keys may appear in any
minor release of the CLI; unknown keys are tolerated and preserved
across reads/writes. Removed keys are still readable but are no-ops.
See [`../../../VERSIONING.md`](../../../VERSIONING.md) for the broader
policy.


## `defaults.tasks.steward`

The task steward (see `task_steward_status`) reads these on every event, so a
change applies at once.

| Key | Default | Meaning |
| --- | --- | --- |
| `defaults.tasks.steward.mode` | `"dry-run"` | `off`, `dry-run` (journal only, no write) or `apply`. |
| `defaults.tasks.steward.excludeBoards` | `[]` | Board ids the steward never touches. |
| `defaults.tasks.steward.digestWindowMs` | `600000` | Window over which a board's moves are grouped into one `task:digest`. |
| `defaults.tasks.steward.staleDays` | `14` | Daily sweep: a `pending` task with no live owner untouched this long is flagged (an `operator`/`human`-held `in_progress` one too, flag only). |
| `defaults.tasks.steward.closeAfterFlagDays` | `7` | A task flagged stale or expired is cancelled this long after the flag if nobody wrote to it; a write clears the flag. |
| `defaults.tasks.steward.treeQuietDays` | `3` | A `tree:<root>` board closes once its whole lineage has been finished this long. |
| `defaults.tasks.steward.orphanBoard` | none | Board that receives, flagged, the tasks of a finished tree board that cannot be cancelled (open PR, hold, awaiting approval, human owner). |
