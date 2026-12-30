# Which tools can an app agent call?

An `@agentproto/app` app bundles one or more AIP-42 agents, each with its
own `AGENT.md`. This page covers what a `tools:` entry in that frontmatter
can actually resolve to once the daemon spawns the agent — the executor
behind each tool id, and the allowlist rule that keeps an app from reaching
tools it never declared.

> Scope: the resolution chain below is the **mastra-agent** adapter's — the
> one adapter whose manifest declares it reads an AGENT.md itself
> (`metadata.agentManifestOption: "agent"`). Every other adapter
> (`opencode`, `claude-code`, `hermes`, `codex`, ...) gets the same
> AGENT.md projected onto its spawn — see
> [Other adapters](#app_run-with-a-non-mastra-agent-adapter) below.

## Resolution order

For each id in an agent's `tools:` list, mastra-agent's `default-agent.ts`
(`resolveTool`) tries, in order:

| # | Source | Examples | Backed by |
| --- | --- | --- | --- |
| 1 | **Workspace toolset** | `read_file`, `write_file`, `edit_file`, `list_dir`, `run_command` | Local to the spawned process — reads/writes/execs confined to the agent's `cwd` (`workspace-tools.ts`) |
| 2 | **Curated daemon sub-agent tools** (modes-on only) | `agent_start`, `agent_prompt`, `agent_output`, `session_list` | A small, hand-wired REST client to the daemon (`daemon-client.ts` / `daemon-tools.ts`) |
| 3 | **Generic daemon MCP proxy** (modes-on only) | `app_data_read`, `app_data_write`, `app_data_list`, `mcp_imported_call`, `app_run`, `app_status`, any other daemon-registered MCP tool | A proxy over the daemon's own `/mcp` endpoint (`daemon-mcp-tools.ts`) — `tools/list` once, `tools/call` per invocation |
| — | *(none of the above)* | a typo, or a tool neither this adapter nor the daemon expose | An "unwired" stub that fails fast and clearly the moment it's called, instead of silently hanging the turn |

Tier 3 is what makes `app_data_read`, `mcp_imported_call`, and the rest of
the daemon's own MCP surface reachable from an app agent at all — before
this, any tool id outside tiers 1–2 always landed on the stub, no matter
what the daemon exposed.

## The allowlist rule

**An app agent can only call a tool its own `AGENT.md` declares in
`tools:`.** This isn't a separate check bolted on top — it falls out of how
resolution works: `resolveTool` is invoked once per id the manifest lists,
and tier 3's proxy is only ever *constructed* for an id that invocation
actually asked about. The daemon may expose dozens of other MCP tools (every
other `app_*` verb, `mcp_imported_call`, orchestration tools, ...) — none of
them become callable just because the daemon has them. An app that needs a
new daemon tool must add it to its agent's `tools:` list explicitly.

This is the same allowlist principle `app_tool_call`'s `ui.tools` enforces
for the UI-to-daemon bridge (`APP.md`'s `ui: { tools: [...] }`) — two
different surfaces (a UI panel's fetch calls vs. an agent's tool calls),
same rule: nothing reaches the daemon that wasn't explicitly declared.

**These two allowlists never merge.** An AGENT.md's `tools:` is what the
*agent* (the model running inside a spawned session) may call; `ui.tools`
(and its `ui.toolScope` refinement below) is what the app's *UI* may call
through the daemon's `app_tool_call` bridge. A UI panel never gets an
agent's tools just by being bundled in the same app, and an agent never
gets the UI's bridge. If you need a UI-originated action to be gated as
tightly as an agent's, that's `ui.toolScope` (below) — not a reason to add
a new allowlist mechanism.

## `ui.toolScope` — scoping a UI tool call to one link (AIP-53)

`ui.tools` says WHICH tools a UI panel may call; `ui.toolScope` narrows WHAT
ARGUMENTS it may call them with, but only when the call rides on a scoped
**app-link token** rather than the UI's normal (trusted) daemon connection:

```yaml
ui:
  tools: [conversation_read]
  toolScope:
    conversation_read:
      sessionId: "$link.sessionId"
```

Normally (the app's UI running in its usual embedded/standalone context) this
field does nothing — `ui.tools` behaves exactly as before. It only takes
effect for a request authenticated by a link-SESSION token: every argument
named here is checked against the token's own claim (absent → injected from
the claim; present-and-different → refused), and every tool NOT listed in
`toolScope` is refused outright, even if it's in `ui.tools` — scoped mode
has no union with the normal allowlist and no automatic discovery-tools
grant.

The concrete motivating case is a session-chat link sent over Telegram: the
daemon's `app_link_mint` tool (privileged — never itself placed in
`ui.tools`) mints a token bound to one `(appId, claims, telegramUserId)`
(`sessionId` is the usual claim);
opening it requires the holder's Telegram account to pass `POST
/apps/:appId/link-auth` before anything scoped actually works. The link
token is reusable until its own expiry (a second tap on the button, a
reload, a silent re-auth all work); each exchange needs fresh Telegram
`initData` signed for that same user, so the token alone is useless.
`link-auth` also accepts a same-origin browser POST (an `Origin` equal to the
origin the request was reached at, such as a tunnel hostname): it is gated by
the link token plus `initData`, not by the `daemon.allowedOrigins` allowlist,
and any other cross-origin `Origin` is still refused. See
`packages/runtime/src/app-link-token.ts`, `app-link-auth.ts` and
`app-link-gate.ts` for the full mechanism, and `AGENTS.md`/this file's note
above for why it's a UI-call concern only — it never touches an AGENT.md's
own `tools:`.

### What `app_link_mint` takes

- `appId`, `telegramUserId`: as above. `ttlMs`, `sessionTtlMs` and `botAlias`
  keep their defaults and caps.
- `sessionId` (optional): becomes the `sessionId` claim, which unlocks the
  session read routes below and `permissions_respond`'s ownership check.
- `claims` (optional): a map of string to string for a link about something
  other than a session (`{ approvalId: "a1" }`, a dossier id, ...). The app
  pins them with `"$link.<name>"` in its `ui.toolScope`. Names match
  `^[A-Za-z][A-Za-z0-9_]{0,31}$`, values are 1 to 200 characters, 8 claims at
  most. `telegramUserId`, `botAlias`, `sessionTtlMs`, `exp`, `kind`, `appId`
  (and the audit stamps `authIp`, `authUaHash`) are reserved and refused, and
  `sessionId` must come through its own argument, not through `claims`.
  The `approvalId` claim is only accepted for the approval page app.

At least one of `sessionId` or a non-empty `claims` is required. A link with
no `sessionId` claim reads no session over HTTP; it only calls the tools the
app's `toolScope` names, pinned on the claims it does carry.

`POST /apps/:appId/link-auth` answers `{ ok, token, exp, appId, sessionId?,
claims }`: `claims` is the link's non-reserved claims (so a UI can read its
`approvalId`), never the daemon-owned ones.

What a link-SESSION token can reach, and nothing more:

- **Reads over HTTP**, for its own session only (a token with a `sessionId`
  claim): `GET /sessions/:id`, `/sessions/:id/events`,
  `/sessions/:id/events/stream`, `/sessions/:id/capabilities`,
  `/sessions/:id/prs`, the live
  browser frames `/sessions/:id/screencast`, `/sessions/:id/screencast.jpg`,
  `/sessions/:id/screencast.mjpg`, and the live relay
  `/sessions/:id/live.mjpeg` plus `/sessions/:id/live/:streamId/replay.mp4`
  (that one also answers `HEAD`, for a `<video>` probe). The token may ride as
  `?token=<session token>` (an `<img>` cannot send headers). Any other
  `/sessions/*` route (kill, PTY, prompt, the plain `/stream` tail, another
  session's reads or screencast) and `/mcp` stay behind the tunnel bearer.
- **The screencast of the session's own open Bureau tab**: `GET
  /sessions/<sessionId>/screencast.jpg` answers a JPEG screenshot of the
  session's newest open Bureau tab (no recording, the session does nothing). The
  daemon asks Bureau as that session, so Bureau's own tab ownership decides what
  is visible: a link only ever sees the viewport of its own session's tabs,
  read-only, one JPEG per request. Frames are cached per session for 800 ms and
  at most 2 captures run at once daemon-wide, so a link reads at most about one
  fresh frame per 800 ms. No open tab, or Bureau unreachable, answers the same
  404 `no_screencast_frame`. Only `.jpg` is served this way; `.mjpg` and the
  extensionless viewer stay 404 for such an id.
- **The screencast of a chrome-live browser session** (retired), for a token
  with a `browserSessionId` claim (pass it through `claims`): the claim unlocks
  `GET /sessions/<browserSessionId>/screencast`, `.jpg` and `.mjpg` plus the
  live relay `/sessions/<browserSessionId>/live.mjpeg` and
  `/sessions/<browserSessionId>/live/:streamId/replay.mp4`, and nothing else.
  Only a chrome-live descriptor ever answered the screencast routes there and
  the daemon no longer registers one; the relay's Bureau lookup finds no tab
  for such an id either. A token may carry both `sessionId` and
  `browserSessionId`; each keeps its own rule.
- **One daemon approval**, for a token with an `approvalId` claim (pass it
  through `claims`; the token's app must be the approval page app): `GET /approvals/<approvalId>` reads that approval (the
  same record the route returns to the operator, no card ticket) and
  `POST /approvals/<approvalId>/decision/telegram` with
  `{"decision":"approve"|"deny"}` decides it through the `telegram` channel.
  `GET /approvals/<approvalId>/attachments` lists the files the approval's
  preview names and `GET /approvals/<approvalId>/attachments/<name>` serves one
  (action `files`, read only, for that approval id only). All of them need the token's verified `telegramUserId` to be listed in the
  owner-only `approvals.humanTelegramIds` (digits only, `writable: false`, so
  an agent cannot add itself; empty by default, which refuses every link).
  A decide also needs the approval to be `pending` with `telegram` among its
  channels. Every refusal is the same `403 {"error":"approval_link_forbidden"}`
  (which condition failed is only in the daemon's `approval-link:` audit
  line), the decision record and the `approval:decided` event carry the
  decider's `telegramUserId`, and the bot bridge's
  `approvals.telegramBotSecret` keeps working unchanged. The list, create,
  wait, consume and `web_click` routes, another approval id (files routes
  included) and any other method stay behind the tunnel bearer.
- **Tool calls** through its own app's `POST /apps/:appId/tool-call`, limited
  to that app's `ui.toolScope`. A link is not read-only: if the app scopes a
  write tool (e.g. `agent_prompt` or `agent_interrupt` with
  `sessionId: "$link.sessionId"`), the token can call it, for its own
  session only.

A tool addressed by an opaque id instead of a session argument has nothing
to pin from a claim. `permissions_respond` is the one such tool today: it is
declared with an empty entry,

```yaml
ui:
  tools: [permissions_list, permissions_respond]
  toolScope:
    permissions_list:
      sessionId: "$link.sessionId"
    permissions_respond: {}
```

and the daemon checks, before dispatching, that the permission `id` is a
pending permission of the link's session (the same inbox `permissions_list`
reads). An unknown id, or one parked by another session, is refused with
nothing dispatched. `defineApp` accepts an empty entry only for tools the
daemon checks this way (`TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS` in
`@agentproto/app`, matched by `LINK_OWNERSHIP_CHECKS` in
`packages/runtime/src/app-tools.ts`); for any other tool an empty entry is
an authoring error, and the daemon refuses it under a link token as well.

## `appId` — filled in for you

`app_data_read` / `app_data_write` / `app_data_list` / `app_run` and most
other `app_*` daemon tools require an `appId` argument — but the model
driving an app agent's session has no way to know its own app id. `app_run`
threads the spawning app's id to the child process (`AGENTPROTO_APP_ID`),
and the tier-3 proxy:

- auto-fills `appId` into any `app_*` call that omits it,
- relaxes `appId` out of the schema shown to the model (so the model isn't
  asked to supply something it doesn't know), and
- never overrides an `appId` a call did supply.

A model calling `app_data_read` from inside its own app therefore only ever
needs to pass `path` — not its own app id.

## `app_run` with a non-mastra-agent adapter

AIP-42 makes the manifest runner-agnostic, so `app_run` (and a workflow
`kind: agent` step with `agent.ref`) projects the AGENT.md onto whatever
adapter runs it (`packages/runtime/src/agent-projection.ts`):

| AGENT.md field | Becomes | When the harness can't take it |
| --- | --- | --- |
| body + `persona` (inline) + `boundaries` + `traits` | one instructions text (the same rendering mastra-agent uses) — on the adapter's system-prompt channel when its manifest declares one: claude-code via ACP `_meta.systemPrompt.append`, opencode via an `instructions` file, codex via `developer_instructions` in `CODEX_CONFIG`, pi via `--append-system-prompt` (an argv value, so the text is visible in the process list), hermes via the bundled agentproto plugin while that plugin is installed + enabled (`agentproto adapters hermes-plugin install --enable`, ≤ 7500 chars — re-checked on every spawn, so installing takes effect without a daemon restart) | every adapter with no declared channel — and hermes without its plugin, or with text over its 7500-char limit — the text rides the first prompt's prefix and a `session:harness-warning` says so (the hermes warning names the install command / the limit) — same for a sandbox spawn, whose box starts its own adapter build |
| `tools` (string ids) | the daemon gateway mount, scoped with `?allowTools=` (deferred loading off) — mounted for ANY adapter. A `tools` key is a declaration whatever its value. A list that admits no daemon tool (`tools: []`, `allow: []` on the daemon server, every listed name denied, or only entries with no gateway name) gives the session no daemon tool and no gateway mount, with a warning. A list that names only another MCP server leaves the default gateway, and no `tools` key leaves it too | the harness's own native tools stay available (warned) unless the card [turns them off](#an-agent-without-built-in-tools); no daemon `/mcp` URL or a caller-supplied `mcpServers` ⇒ warned as not applied |
| `skills` (string ids) | the spawn's `skills` — session-skill delivery (claude-code, opencode) or the adapter's `skills` option (hermes) | warned as not delivered |
| `model` | the spawn model (`app_run`'s `model` arg wins) | — |

**Tool names written with dots.** An app's exposed tool is `<prefix>_<name>` (for example `ledger_list`), and a manifest may name it with dots (`ledger.list`, or `ledger.*` for a family). The daemon matches such a name, when the mount is built, to the exposed tool it stands for, with the same rule that spells the exposed names. In an allow list, exactly one match admits that tool; none, or several, admit no exposed tool and the daemon warns with the name. In a deny list every match is refused, so a refusal holds whichever way the name is written. A `*` entry written with dots stands for the exposed tools it covers, never for a daemon tool. The entry as written is kept too (it names only itself), a name with no dot or a `skill.<name>` entry is unchanged, and an empty list still admits nothing. The refusals an agent's `deny` entries produce are resolved the same way, so a refusal holds at the mount, on the app route and at the `app_tool_call` door. Opting in to a `write` or `approve` exposed tool is not changed: it takes the exact exposed name under `{ kind: mcp, server: agentproto, allow }`, so a dotted name never opens one.

Structured `{ ref }` tool/skill entries have no id to pass on and are warned
about. Nothing is dropped silently: every gap is a `session:harness-warning`
on the session.

The daemon hands the AGENT.md **path** only to an adapter whose manifest
declares `metadata.agentManifestOption` (the id of the option that takes the
path). An option merely *named* `agent` is not enough — antigravity's `agent`
is an `agy` agent name, and gets the projection like any other harness.

## An agent without built-in tools

A coding agent comes with tools of its own (shell, file edits, web access),
which the `tools` list does not cover. An agent that only needs daemon tools can
drop them all:

```yaml
---
schema: agent/v1
id: clerk
description: Files the inbox.
model: auto
tools: [app_data_read, app_data_write]
metadata:
  agentproto:
    nativeTools: none
---
```

- `none` is the only value that drops every built-in tool; `web-search` keeps
  only web search (not web fetch, files, shell or sub-agents). Both need a
  `tools` list in the same card (`tools: []` is one). Anything else is refused
  when the agent starts.
- The daemon either starts the harness that way or refuses with
  `native_tools_unenforceable` (status 400 over HTTP); it never starts it with
  its tools on. This holds
  for `app_run`, `agent_start`, workflow steps and scheduled starts, and stays
  with the session when it is restarted, resumed, continued or handed off. A
  session it opens with `agent_start` is held to the same setting; a child of a
  `none` session stays `none` and cannot get `web-search`.
- Claude Code, Codex and OpenCode support `none`, each on the exact version its
  adapter pins, and Codex not on Windows for now. Claude Code alone supports
  `web-search` (its `WebSearch` tool); the other harnesses refuse it with
  `native_tools_unenforceable`. With `model: auto`, a harness
  that cannot do it is skipped for the next one.
- It works on this machine only, not in a sandbox or a cloud agent.
- The harness also leaves aside configuration that could bring tools back: Codex
  starts from its own fresh `config.toml` instead of yours, and OpenCode ignores
  the project's `opencode.json` and the servers of `OPENCODE_CONFIG_CONTENT`. A
  server from your global OpenCode config may still start, but the agent cannot
  call its tools.
- A daemon older than `web-search` refuses the card (`agent_native_tools_invalid`)
  rather than treating it as `none` or as every tool.

## Letting the machine choose the harness

An app meant for other people's machines should not name a harness, a model or
an account. AIP-42 requires `model`, so write `model: auto` and leave
`metadata.harness` out:

```yaml
---
schema: agent/v1
id: auditor
description: Audits a site.
model: auto
---
```

When `app_run` is also called without `harness`, `model` or `access`, the
daemon tries these in order and keeps the first that is installed and starts:

1. the harnesses you gave a default preset (`harness_preset_set_default`);
2. Claude Code, then Codex, when you are signed in (its own login, an enabled
   auth profile, or `defaults.harnesses.<slug>.auth`);
3. an API key alone: Claude Code (stored Anthropic key or profile), Codex
   (OpenAI key), then the Claude Agent SDK (Anthropic key, stored, in a profile
   or in the daemon's environment). Claude Code does not use a key found only in
   the environment.

App sessions are confined, so a harness that works in your terminal may not
start for an app. It is then skipped for the next one, before any prompt is
sent; so is a harness whose login no longer resolves. Any other refusal, such as
a default preset whose profile is disabled, stops the run with its own message
instead of moving to another account. Each entry of `sessions[]` in the `app_run` and `app_status` results
carries the chosen `harness` and a `harnessReason`, which also names what was
skipped. If nothing starts, the error says what to sign in to or store.
Credentials are only checked for presence; no token is copied or logged.

App sessions do not run on Hermes for now, because a Hermes session shares state
from the user's own Hermes home. An app or a workflow step that names it gets an
error asking for another agent, and a default Hermes preset is skipped for the
next harness. Support returns once an app session gets its own state. Hermes
sessions you start yourself are not affected.

App sessions do not receive your shared toolchain and credential files. Two
consequences:

- **The agent must be installed.** `agentproto install claude-code` (or `codex`,
  `opencode`) installs the version an app runs. When it is missing,
  the session is refused with the command to run, or skipped for the next
  harness if the machine was choosing.
- **Your git, GitHub and npm settings and logins are not there.** `git` works on
  the app's own files, but has no author name unless the app sets one, and a
  `git push`, a `gh` command or a private npm package that relied on your login
  fails. A package manager needs a cache in the app's data directory.

Sessions you start yourself are not affected.

Naming any harness, model or account, in the AGENT.md or in the call, turns
this off and keeps the resolution described above. An adapter that reads the
AGENT.md itself (`mastra-agent`) is never chosen, because it needs a real model
there. Workflow steps do not choose a harness yet: a step or its agent must
still name one.

## See also

- [`create-agentproto-app`](./create-agentproto-app.md) — scaffolding a new
  app, including where its `AGENT.md` lives.
- [`agentproto app`](../verbs/app.md) — the CLI verb (`pack`/`unpack`/`install`/`resync`/`list`/`catalog`/`uninstall`/`update`/`store`/`tunnel`/`serve`/`build`/`dev`/`init`/`validate`). Running an app's agent loop is `app_run`, an MCP tool — not a CLI subcommand.
