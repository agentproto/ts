# @agentproto/cli

## 2.4.0

### Minor Changes

- 26da287: Access model: `agentproto access` writes and reads the access registry at the machine (`init`, `show`, `explain`, `bind`, `deny`, `remove`, `identity`, `withdraw`, `repair`), through one locked, journalled writer that never takes an unreadable journal for an empty one and restores only a copy the journal's digest vouches for, exported as `@agentproto/runtime/access`. Every command that writes needs the operator's proof and a typed confirmation. Nothing reads the registry yet; `withdraw` also removes the account from `apps.ownerOpening.telegramIds`.
- 5b49034: Add `agentproto mcp add-local <alias> --from <config> [--allow-tools ...]` to import a local loopback MCP config using a managed `host-file:<alias>` credential file. Expose `resolveImportConnection` via a runtime subpath export for package-boundary-safe tests.
- 81e4ee5: The agent env filter now also covers the commands a session runs (`sessions.spawn`, `sessions.spawnPty`) and the local sandbox daemon: they inherit the ordinary variables, the worktree session env and the declared env, and no other secret-looking name, following the same `on` / `observe` / `off` setting. The daemon reports, over its authenticated `/daemon/env-status`, how many secret-looking variables its own environment holds (names and the filter mode, never values), and `agentproto doctor` shows that count instead of its own shell's.
- 8370638: An agent started by the daemon no longer inherits every secret-looking variable of the daemon's environment: it keeps the ordinary variables and the key of its own model route, and what a session needs on top is declared (`agent_start` secrets, project settings). The filter has three modes, `on`, `observe` (logs the names it would remove, removes nothing) and `off`, set with `AGENTPROTO_AGENT_ENV_FILTER` or `~/.agentproto/agent-env-filter.json`; a fresh install starts in `on`, an install that already ran sessions in `observe`. Only names are ever logged. `agentproto doctor` reports how many unneeded keys the environment would carry to an agent.
- 14342b4: `agentproto approvals confirm <id>` also answers an ordinary approval request at the terminal, and an approval refusal names that command with the request's id.
- 5b19594: `agentproto approvals propose <rules.json>` (and `POST /approvals/rules/request`) lets the operator open a proposal for the approval rules, a first set included. Opening writes nothing: the rules are sealed only by `agentproto approvals confirm <id>` or the owner's answer. The command is refused inside an agent session and without a terminal, and the terminal display now writes out more invisible characters.
- df40741: `agentproto auth profile rotate <id> [--endpoint <e>] [--credential-file <f> |
--credential-env <VAR>]` replaces a profile's stored secret **in place**.

  `auth profile create` refuses an id that already exists, so the only way to
  re-key a profile used to be delete-then-create. That loses everything the
  profile carries (label, curated `models`, `routes`, `disabled`, a `subaccount`
  pin), and a failing re-create leaves the machine with no profile at all.
  Rotation writes the credential slot the profile already points at and touches
  no metadata, so the profile keeps its identity and can never be left
  half-created.

  Refusals, before anything is written: an unknown id (never silently created), a
  profile with no stored slot of its own (`source`-backed, or linked to a key
  another tool owns), and an `--endpoint` that is not the profile's (the key
  would be spent on a billing endpoint it was not issued for). The secret stays
  INPUT-only: it is read from stdin, `--credential-file` or `--credential-env`,
  never from an argument, and only its one-way fingerprint and `last4` come back.

- 9c2a2df: Command guard: the environment variable `AGENTPROTO_COMMAND_GUARD_ALLOW` is now
  ignored. An exception is granted by the operator with
  `agentproto host guard-exception --session <id> --reason <why>`, is limited in
  time, applies only to that session's processes, and is journaled when granted or
  revoked. Scripts that set the variable must be changed. The guard's other
  environment settings are unchanged and are still read.
- c06d9d9: One lock for the writers of `config.json` (`updateConfig`, `withConfigLock`), held by the operating system through a SQLite exclusive transaction on `<config>.lock`: it is dropped when its holder exits, however it exits, so nothing is ever stale. The phone connection `allow`/`revoke`, the `config_set` tool, `agentproto config set|unset` and the account-slot swap and prefer take it, so one never writes back an old copy over another's change; `config_set` also refuses to write over a change made to the file between its read and its write. A writer waits up to 5 seconds, then refuses without writing, and without `node:sqlite` it refuses too. `config_set` gains the error code `write_failed` (HTTP 503) for those refusals.
- c356e9c: `maxCostUsd` now covers the whole chain of a session: a fresh continuation (context limit, handoff) keeps the cap with what was already spent, instead of starting the count again from zero. When the cap stops a session, its parent always gets a message with the total spent and how to raise the cap. `session_restart`, `POST /sessions/:id/restart` and `agentproto sessions restart --max-cost-usd` take a new ceiling for the total and resume the conversation. Only a restart or fresh continuation asked for by the operator or the parent grants a spent cap again: a daemon restart, a schedule, a follow, a restart after a crash or a prompt keeps the spend already made.
- 6adffcc: `create_agent` and `agentproto agent create` take this installation's default model when none is given: the model role `agent.default` (`agentproto config set models.agent.default <model-id>`), else the model the default harness presets agree on, else `claude-sonnet-5` — the model earlier versions stamped — with a warning saying what to set. `create_agent` returns the warning in `warnings`; the CLI prints it on stderr and still succeeds. Nothing breaks on upgrade.

  A `create_tool` refusal now gives the operator's commands: create an agent with `--grant create_tool`, start the session with that agent, and expect each call of the created tool to ask for approval. No right is added.

- 8ed3d4f: Apply configured daemon environment variables on Linux and when running serve directly. Protect systemd unit files, restart the service on changed installs, and report names of stale variables through authenticated daemon status.
- 4e14d7a: Daemon command targets now resolve the same way `agentproto serve` does: an explicit `--port` or `AGENTPROTO_DAEMON_PORT` wins, then the home's configured `daemon.port`, then the default 18790. The daemon's `/health` reports which agentproto home it serves, and CLI writes now refuse to modify a daemon that serves another home unless the caller explicitly targeted it. The same check now covers tool calls forwarded by `mcp-bridge`, `app serve`, `app dev` and `mcp-app`; a tool the daemon declares read-only is never refused, and only a tool of unknown access is treated as a write. Read-only CLI verbs and an explicitly named remote target are not checked. An invalid `AGENTPROTO_DAEMON_PORT` prints a one-line error instead of a stack trace.
- ad8f80d: Per-hosting-provider prices reach the surfaces a caller reads. The catalog has
  carried `LLMPricing.endpoints[]` (provider, routing tag, input/output price,
  cache multipliers, quantization, availability) since #3584, but nothing exposed
  them, and nothing said how old they were.

  - `LLMPricing.endpointsAsOf` is the ISO date those rows were last observed to
    CHANGE, stamped per route through the existing `fetched-at` ledger
    (`catalog-sync` gains `ledger/llm-openrouter-endpoints.json`). A refresh that
    reads the same rates keeps the committed date, so the value reports the age of
    the panel instead of the date of the last sync run.
  - `GET /catalog/models?providers=true`, the `catalog_models` MCP tool's
    `providers: true`, and `agentproto models --providers` now return those rows
    per route: `endpoints[]` (`provider`, `tag`?, `inPer1M`, `outPer1M`,
    `quantization`?, `available`) plus `endpointsAsOf`. Off by default, so every
    existing payload is unchanged.
  - Generic: whatever source fills `endpoints[]` for a route shows up in all three
    surfaces, and a route with no per-host panel omits the fields.
  - `catalog_models` keeps working for ids an adapter spells as
    `<router>/<vendor>/<product>`: `resolveRoutePricingRow` resolves that form (and
    the canonical `vendor/product@route` one) to the pricing row, so the CLI can
    print the hosts of an id exactly as the adapter declares it.

- e2701b4: `agentproto install codex` no longer prints a misleading version-check warning when the OpenAI Codex CLI is missing and about to be installed. `agentproto app install` now prints a short summary with the installed app version, data directory and open address; pass `--json` for the full install record. The React app template now renders agent start errors as readable alerts instead of raw JSON.
- 4f277bd: Handoff drops MCP servers the target harness cannot carry.

  - Declare supported MCP transports in harness capabilities (`mcpTransports`); `codex` declares `stdio` and `http` (no `sse`).
  - Before handoff, filter mounted and carried native MCP servers whose transport the target harness does not support, list them as warnings, and refuse only when `strictMcp` is requested.
  - Expose `--strict-mcp` on `agentproto sessions handoff`.

- 7be7c77: A home other than the default one now keeps its credentials in slots of its own, and creating a profile no longer replaces a credential already stored at its slot.

  - With `AGENTPROTO_HOME` set to another directory, the macOS Keychain and the Linux Secret Service entries it writes, tests and deletes carry a stable suffix derived from that directory's real path. The default home keeps the names it has always used. A slot a profile already records in another home still resolves for reading.
  - `createAuthProfile` fails with a clear error when the slot is occupied, for a derived slot and for an explicit `credentialRef`. Pass `overwriteExisting` (`--overwrite-credential` on `agentproto auth profile create`) to replace it on purpose. Updating a stored key and signing in again are unchanged.

  A profile's recorded slot is still read from the shared store when the home's own slot is empty; plain reads, checks and deletes only see the home's own slot.

  Upgrade note for a home other than the default one that already holds secrets: app secrets, imported MCP secrets and connections, and workspace git tokens saved before this change sit in the shared slot, which that home no longer reads. When one is missing and an entry of that name exists in the shared slot, the error says so (existence only, never the value): store the secret again, or sign in again for an MCP connection. Nothing is copied automatically, so a single-use refresh token is never shared between two homes. Deleting a profile whose key only exists in the shared slot leaves that entry alone and says it is still there. A read that fails on the home's own slot (timeout, locked keychain) is an error and never falls through to the shared one.

  A workspace remote's git token is likewise read only from the home's own slot, so a token stored in the default home must be stored again from another home (the error says so). The daemon HTTP `POST /auth/profiles` route and the `auth_profile_create` tool accept `overwriteExisting`.

- 8c82bd5: `agentproto mcp add <name> -- <command> <args…>` (or `--url <address>`) imports an MCP server without a `.mcp.json` or a registered workspace. It shows the exact command and package version, warns when an `npx` package is not pinned, starts the server and lists its tools, and saves nothing if it does not start. `--env` and `--header` values go to the OS keychain, and a secret found in the server arguments or the URL is refused. `agentproto mcp list` and `agentproto mcp remove <name>` complete the set.

  Writes to the imports file now take the system lock of the configuration writers, so the CLI and the daemon cannot overwrite each other's imports.

- b994fab: Open MCP library: `agentproto mcp search <words>` looks in the official MCP registry (exported as `@agentproto/runtime/mcp-library`), ranks the results, and tests the best ones from this machine before showing them, to public addresses only, with no registration, no token and never the search words. `agentproto mcp add --read-only` allows only the actions the server declares read-only at that moment, and refuses a server that lists an action named with a pattern character. `agentproto mcp add` now needs an interactive terminal, with or without `--read-only`. `public-fetch` can now POST. `ExternalConnectorMcp` gains an optional `transport` ("http" or "sse"). The check also refuses a process started by the daemon, even on a terminal, because that is not a person; `mcp add-local`, `mcp login --url` when it would create an import, `mcp login --allow-tool` (which now names the actions it adds), `mcp mount-default`, and `settings import` of a bundle that adds an MCP server or sets what sessions run or mount or who approves (capability bundles, the browser import, `daemonMount`, `acpAgents`, `approvals`, `sudo`) follow the same rule. The `settings import` plan now names each address, program and key it adds.
- 8f5f881: `agentproto mcp login` can connect to a service that requires your own OAuth client: `--client-file` (client id and secret from the downloaded JSON, secret kept only in the keychain and reused on reconnection), explicit scopes, `--auth-param` extra authorization parameters and `--allow-tool` allow-list set in the same locked write. `mcp remove` also deletes the stored client; `mcp logout` keeps it.
- 0b80e30: `sessions migrate` (CLI, HTTP, MCP) now refuses with `uncommitted_not_delivered` when the latest checkpoint reports uncommitted files that never reached the remote, names the files, and leaves the old sandbox box running; pass `--discard-uncommitted` (or `discardUncommitted: true`) to migrate with only the pushed commits. When the snapshot is not pushed, the host saves it as a private 0600 patch and reports the real path or that no copy was saved. Sessions that die at start now record a readable `lastError`, and turn-retry's skip reason includes it.
- c96b589: Agent cards can declare `metadata.agentproto.nativeTools: web-search`, keeping web search as the session's only built-in tool. Claude Code starts with `tools: ["WebSearch"]` (not `WebFetch`, files, shell or sub-agents), allows `WebSearch` in its settings so no permission prompt stops an unattended session, and keeps `strictMcpConfig: true`; every other harness refuses the mode with `native_tools_unenforceable`. The restriction stays with the session across restart, resume, continuation and handoff, and a child of a `none` session stays `none`. Older daemons refuse the new value as `agent_native_tools_invalid`.
- b5c9902: Phone connection, owner access (interfaces only, no route or page yet): the `accounts.phoneConnect` setting (closed by default, never writable by `config_set` or an agent tool), the proof-to-page-key chain bound to bot, account and opening with a live withdrawal check, a content-free audit, and `agentproto auth phone-connect allow|revoke|status`.
- e34144d: Worktrees can leave as soon as their pull request ends. Set `worktrees.gcOnPrEnd` to `true` (default `false`) and, when a watched PR is merged or closed, the daemon runs `worktree gc` on the worktree of that PR's head branch only. Every gc guard applies (never `salvageDirty`, never a forced removal), plus a 2 h idle floor and an open-file check (`lsof`); any error keeps the worktree, and one retry follows after the idle window. The scheduled sweep stays the catch-all.

  `worktree_gc` and `POST /worktrees/gc` accept `onlyBranches` to restrict a run to the worktrees on those branches. The gc engine also takes `refuseRemoval`, a last veto before a removal, and the sentinel runtime an `onEvent` observer.

  Every daemon gc run (the scheduled sweep included), `agentproto worktree gc` and the session-exit reclaim now keep a worktree an installed app runs from. An `apps.json` that is there but unreadable stops the removal, with the reason.

- 2739393: Add `@agentproto/sandbox-daytona`, a real Daytona sandbox provider (persistent sandbox, daemon behind a preview URL, pause/resume, exec, file transfer, exposed ports), wired into the sandbox catalog, the registry (`DAYTONA_API_KEY`, capabilities) and the CLI's bundled providers. Box is now called boat (boat.dev): labels and docs say so, `BOAT_API_KEY` is accepted as an alias of `BOX_API_KEY`, and the `box` slug, package and legacy API URL are unchanged.
- a8c696c: Add Gaara as a sandbox provider (`provider: "gaara"`, `GAARA_API_KEY`): boot, exec, binary-safe files, exposed ports, pause/reconnect, probe and teardown. The public address of a new VM can answer 404 for about 3 minutes, so a first boot can take that long.
- c8c0304: Add host-managed GitHub App grants for one repository per sandbox, including CLI commands, credential renewal, durable revocation, and an audit journal. Allow E2B to recover from an interrupted credential attachment.
- f0bf8ea: Add a person, and answer whether they may speak to an agent

  `@agentproto/runtime/access` gains `speak()`: for one person, one agent and the
  account a channel proved, it answers yes or no through the same decision the host
  enforces, on `agent.message.send` and on `host/agents/<agent>`, and it says apart
  when the records cannot be read at all.

  `agentproto access person add` creates a person held by one channel account,
  `access speak grant|revoke` gives or takes the right away once the operator has
  typed yes on the act itself, and `access ask` prints the answer for one person
  and one agent.

- 58bcf80: Let the local operator enable the Telegram access registry check while creating the first owner record, or toggle it separately with `agentproto access door telegram on|off`. Preview the setting and affected Telegram accounts before confirmation, and report door health in `access show`.
- 3fdd261: For a bot that answers approvals, creating, changing or deleting its Telegram inbound entry and `telegram_bot_set_webhook` take the operator proof or a paired device by default, and the approval bridge takes a button press only from an entry set with it. An existing entry is taken over with `agentproto approvals secure-webhook`. The bot token protection now also applies when only `approvals.permissionTelegramUserIds` names who answers. Changing `ingress.publicUrl` now takes the operator proof.
- 7d5eddd: Add owner-side voice provider setup. The voice registry reads a persistent local credential store with environment-variable transition fallback, the daemon exposes diagnostic voice provider status, and the CLI adds `agentproto voice setup`, `list`, `status`, and `prefs` for credential entry from stdin, file, or environment variable with bounded access verification. Failed rotations keep the existing valid profile, and secrets are never passed as command arguments or returned by tools.

### Patch Changes

- d41cebc: `agentproto access` says more before it asks and checks more before it writes: a file the journal did not write is printed in full, with its roles, groups, agents and the reader's warnings, before it can be accepted; input typed before a question is discarded, and Ctrl-C, Ctrl-D or an input that ends writes nothing; `repair` exits 0 only if this machine then gets in; `withdraw` names every place the account may still be, the copy `repair` would restore included; more invisible characters and spaces are written as codes. In `@agentproto/runtime/access`, the writer's `acceptDrift` is no longer a boolean: it takes the drift that was shown (`inspectAccessDrift`) and refuses if it has changed.
- 7e04f12: The ACP client now advertises `clientCapabilities.session.notices`, so an agent's own messages (a hook's `systemMessage`, a model fallback) arrive as a `notice` stream event instead of being written into the reply text. The daemon keeps them as `[notice]` lines and transcript records, the chat route sends them as a `data-notice` part and the VS Code conversation shows them on their own line. An agent that follows the notice contract may not send its `info`-level messages at all.
- ae4e156: One invalid entry in `auth-profiles.json` no longer empties the profile list, and the next write no longer drops every other profile.

  - An entry that cannot be read is skipped with a warning naming the profile and the fields, and is written back unchanged. `auth_profile_create` does not replace it, and the credential slot it points at is neither deleted nor re-keyed.
  - A file that cannot be read at all is never rewritten: writes fail with the reason, and the file is copied aside.
  - Writes replace the file by rename, with mode 0600.

- 3141ef0: Say what a refused revoke leaves, and what would bring the agent back

  `speakCard()` no longer announces a removal that decides nothing: when another
  line still gives the person the agent, it refuses and names that line and its
  right, with the command that removes it and the advice to run the revoke again.

  When the removal goes through but something would later give the agent back on
  its own — a suspended account, a disabled person, or a deny that ends — the act
  carries a note naming every such line, and a revoke with nothing to take away
  says the same instead of "no line gives it this agent". `agentproto access speak
revoke` prints that note before asking for the yes.

- b6cc2c3: Make the `app` command family resolve one daemon target, display the targeted daemon identity, refuse mismatched daemon homes before HTTP calls, and honor explicit `--daemon <url|port>` selection.
- b65741a: New tunnel provider `cloudflare-token`: runs a Cloudflare tunnel created outside the daemon with its connector token, read from an owner-only `0600` file configured through `setup_tunnel_provider` (owner proof only). The token is passed to `cloudflared` via `TUNNEL_TOKEN` only and is never stored in the credentials file, echoed by a tool or logged. The tunnel refuses to start while the daemon's own fixed bearer token (`--auth-token` / `daemon.authToken`) is not active. Multi-field setup tools now declare their fields as optional in the shared schema and enforce requiredness per provider once the slug is known.
- c30a22a: Harden the command guard against session-supplied environment overrides.

  Security: the command guard shim no longer reads its settings from the command's environment. A session or child process could previously set `AGENTPROTO_COMMAND_GUARD=off` (or redirect `AGENTPROTO_COMMAND_GUARD_HOME` to a forged config) to disable the guard, or export `SLOTS`, `BROAD`, `HEAVY_PACKAGES`, `LOAD`/`MEMORY` to defeat saturation refusal, slot limits, broad-command refusal and package classification. Mode, home, slots, broad policy, heavy packages and the load/memory facts now come from the daemon's host-owned config files only, so nothing a command can set changes a decision.

  The three wait settings are the exception, and only in one direction: `AGENTPROTO_COMMAND_GUARD_TOP_WAIT`, `_MAX_WAIT` and `_HOST_WAIT` are read as CEILINGS. A caller may ask for a shorter wait than the host allows — a session's own command has to end before its harness's tool timeout, an app UI build before its own timeout — and the shim keeps the smaller value. Asking for a longer one has no effect, so a session cannot use those variables to keep its command waiting past what the host permits.

  The `AGENTPROTO_COMMAND_GUARD_ALLOW` environment variable was already ignored by the shim. Operator unblocking continues to work through `agentproto host guard-exception`, which writes a host-owned, pid-bound exception file in the daemon home.

  Nested-command admission is proven from host-side state (a live slot/overflow holder, or a shim-written admission record under the baked home) instead of trusting the `AGENTPROTO_COMMAND_GUARD_ADMITTED` environment marker. An admission record now carries the process start time of the command it describes and is only accepted while that pid still has it, so a recycled pid cannot inherit an admission inside the record's 24-hour window; stale write temporaries are swept. Ancestry and slot reclamation come from an absolute `ps` (or, on hosts without one, from `/proc`),
  never from a `ps` found on `PATH`: a forged one could report a live holder's process group as
  empty, get its slot reclaimed by the next command, and let one heavy command too many run.

  Terminals now follow the host `mode` file like any other guarded session (session env can no longer
  pin them to observe). `agentproto hook command-guard` no longer writes the ignored
  `AGENTPROTO_COMMAND_GUARD=observe` line and removes it from a block written by an older version:
  the shim takes its mode from the host config file, so the variable was a knob in appearance only.
  Both `--mode` values are still accepted, for hooks already installed.

  Behaviour change: broad policy is a host-level decision now. A command that spans the workspace — an app UI build, a worktree `pnpm build` bootstrap — is queued when the host `broad` file says `queue` and refused when it says `deny` (the default). The per-command `BROAD` override the daemon used to pass in the environment is gone, because a command that could ask for `queue` would lift the refusal for itself.

- e6a8845: The CLI writers of `config.json` that were left out take the configuration lock too, and write only over the bytes they read: `acp add|rm`, `devices share-inference|allow-spawn`, `tool-modes set|unset`, `mcp mount-default`, `settings import` (its config keys), the adapter helpers (`adapters`, `install`, `auth provider set`) and `config edit` (the file it creates before opening the editor). A writer that cannot get the lock within a few seconds says so and writes nothing.
- b5e640f: The phone connection setting writer reads `config.json` with the shared strict loader (`loadConfigStrictWithRaw`), `approval_rules_propose` no longer repeats the parser's message when the configuration is unreadable, and `settings import` re-reads the configuration right before writing its keys.
- 209a2a6: `agentproto config set|unset|edit`, `tool-modes set`, `devices share-inference|spawn-allow`, `acp add|rm`, `mcp mount-default`, `adapters add|rm`, `install` and `auth provider set` (the adapter helpers), the settings import, the `config_set` and `tool_modes_set` tools and the approval routing write now refuse to start from a `config.json` that exists but cannot be read (cut file, invalid JSON, a JSON array or any non-object): they say so, without printing the file's content, and change nothing. They used to start from `{}` and replace the whole file, silently dropping every other setting. An absent file is still created. The adapter helpers now write through the runtime's atomic writer, so a `config.json` that was 0600 stays 0600 instead of becoming 0644. `mcp mount-default` reads the file before it creates its bundle. The VS Code extension's knob editor does the same strict read and an atomic 0600 write. `tool_modes_set` answers with a structured `invalid_config` refusal instead of throwing; `settings import` reads the file before it writes anything else and reports one clean line; the account slot swap and prefer writers read strictly, so an unreadable file is reported as such and not as a slot that changed.
- dc0878d: A `prompt-session` cron job now follows a named agent across sessions. A session id of a named agent (a root session with an operator label that has been relaunched, handed over or is permanent) is recorded as that agent's label on create and update, and the answer says which target was kept. Older jobs follow the declared successor of their session, then the only live session of the agent; two live holders fail the run instead of guessing. A job's owner is followed the same way. A failed `prompt-session` run is now told to the job's recipient, or marked `unaddressed` for the operator webhook.
- a4bfba8: `agentproto serve` stops when the disk holding its code or its workspace goes away (an external volume that drops and comes back), instead of holding its port without ever answering. It writes one `[disk-watch] disk lost` line and exits with code 75, so launchd or systemd starts a fresh daemon. If the workspace's volume is not mounted yet at boot, the daemon waits for it, checking every 2 seconds at first and every minute at most.
- 1002b51: The daemon now starts a stdio MCP server only when it has it on record. What is
  in place at the first start (stored imports and harness configs; editor configs
  such as Cursor's apart) is recorded without asking and logged by name, except a
  server whose environment changes what runs: the operator imports that one. After
  that, an import made with the operator's proof, outside a workflow step and not
  from an app's page, is recorded, and any other new or changed command asks the
  owner once, on a card (on Telegram, a link to the approval page only) that shows the whole command,
  cwd and environment (secrets hidden, and said to be). A start too long to show
  whole is refused. Nobody is offered a card that
  would hide the value of a variable that changes what runs; only the operator is
  offered one that shows such a variable, hides a secret-looking value under an
  ordinary name (by its name, so read it) or whose command reads a hidden value
  back. Once on record, sessions may use the server, and the files such a variable
  names are not bound. After the update, an existing server whose environment sets
  such a variable (PATH and HOME are the likely ones) is not taken on its own: the
  daemon log names it, and sessions are refused until the owner imports it again
  or starts it and says yes. Discovery and import answers
  name a server's variables and flag those that change what runs. An http or sse
  server that is the daemon itself, from an import or a config file, answers the
  operator and paired devices only, outside a workflow step and not from an
  app's page.

  A process the daemon starts no longer presents the operator proof: it carries
  `AGENTPROTO_DAEMON_PID`. This protects confined sessions; a program of the same
  operating-system user that is not confined is outside its scope.

- bc5b2d8: Doctor now falls back to the shell's `AGENTPROTO_AGENT_ENV_FILTER` value when a daemon reports agent env status without a `forced` field, so the suggested fix still points at the right place for older daemons. `applyAgentEnvFilter` also documents that filter mode resolution follows `processEnv`, not the ambient record being filtered.
- 10b8b9d: `worktree gc` now says why it keeps each worktree. Every held plan entry and apply outcome carries `heldBecause` (open PR, uncommitted changes, commits beyond the merged PR, unmerged commits, and so on), where most used to be a bare `held`. A worktree locked with `git worktree lock` is now held as `locked`, with the reason given to git, instead of ending as `failed`; the reviewed and leftover passes leave it alone too.
- 78bd27f: Host guard: the busy-session count no longer makes the host CRIT on its own. A high number of sessions mid-turn now caps at WARN and only contributes to CRIT together with a real resource signal (load per core at the critical limit, or the combined memory-pressure check). This prevents idle-session reaping and workflow-start blocks when the host has free memory and normal load but many sessions are waiting on a remote model. Host health thresholds can also be configured in `~/.agentproto/config.json` under `hostGuard.health` (validated; precedence: command flag > config > default), and the CRIT marker / workflow refusal message keeps the real blocking reasons.
- 141aa22: When `agentproto install` or a CLI app build is terminated by a signal (commonly SIGKILL / status 137 from the OOM killer), report that the npm/build child was killed, the machine's free memory, and what to run next instead of treating it as an ordinary exit or missing binary. `agentproto app install` now checks the daemon pidfile and per-port process record, so an unreachable daemon that is still starting is reported as starting rather than not running.
- 34cf8c6: Tighten app install by showing a clear trust notice and source details before an app is installed. The CLI, the app install approval card, and the store panel all show the same notice and the install source (publisher marked as declared, not verified, plus the package, file, or git address) before the install goes ahead. Updates that add new UI tools or access to other apps also report what is new.
- 1c51e1f: On macOS, swap no longer gates memory pressure: the command guard and `agentproto host health` use the free-memory percentage reported by `memory_pressure` (with the load average for the command guard) and keep swap as a reported number. Linux keeps its combined swap-and-available-RAM limit. Refusal messages now name only the measure that caused the refusal.
- 2807333: Share MCP secret-URL detection between `/mcps/login` and `mcp add`, check the import before the keychain store, and narrow failed-login rollback to the fields that login changed.
- a0784fe: A program launched for a newly imported stdio MCP server, including one registered by the local browser plugin, gets a basic set (PATH, HOME, locale, temporary folder), the daemon home and the variables its entry declares, not the daemon's whole environment. The daemon home is the daemon's own: a declared `AGENTPROTO_HOME` is ignored and logged. The launch card says which environment the program receives. A yes to a launch now also covers the environment the card announces, and a yes for the daemon's whole environment covers the basic one. It is not started when its entry refers to a variable that is not set, and the error names the variable. `agentproto mcp add` starts a stdio server under the same rule. Imports accepted before keep the whole environment and log a warning that names variables only. For MCP import proposals, a consented value holding a `${NAME}` placeholder is refused, and the cards sent over an hour are bounded.
- 6e29c56: `agentproto pair exec` now also resolves hosts registered with `devices add`, so one `pair offer --host` offer serves both. `agentproto pair revoke` run on the accepting machine now removes that machine's half of the pairing when the local daemon doesn't own it, and says what to run on the offering machine.
- 61731b2: Isolate test runs from the developer's own `~/.agentproto` (temp HOME per test file, fs guard, run-scoped temp root).
- df431a7: Publishing a local app no longer reports an address that does not answer.

  - `agentproto app serve` inside an E2B sandbox prints its `https://<port>-<sandboxId>.e2b.app/` address. On the default loopback bind, E2B publishes the page but tool calls are refused there, so it also prints the command with `--host 0.0.0.0` and where the access token is. The default bind is unchanged.
  - A quick tunnel is `active` only once its public URL has answered an HTTP request. A URL not answering within 40 s comes back `starting` and turns `active` when it does, or `error` after 10 more minutes. `remote_status` says `pending` meanwhile.

- 9f5ae99: Add an optional app manifest link route and host link policy. The policy defaults to disabled. When enabled, Telegram owner access and existing signed-link exchanges follow the app's current route and host overrides. Requests to mint new signed app links, bearer phone links, and external approval console links direct the owner to the paired browser.

  Existing signed-link sessions also follow the current policy. An invalid policy temporarily withholds access and is preserved by daemon and extension config writes until the owner corrects it.

- 61266f5: `agentproto settings export` / `import` now carry an imported MCP server's `allowTools` (an empty list included). Importing a bundle written by an older version adds its imports as before and warns that their allowed tools are unknown.
- 9ef9da3: Require an auth token when starting the daemon on a non-loopback bind address, and raise the minimum `ws` dependency to `^8.23.4`. Box and Daytona sandboxes created by an earlier version have no daemon token, so reconnecting to them is now refused: recreate them (nothing is deleted automatically).
- abf2e9e: The daemon's tools that write at a path their caller chose (file tools, app data, data dir placement, `review_export`, `workflow_publish`, the doctype verbs) refuse the host's access records, their journal, and `config.json` with its lock, and any removal or move of a folder that contains them. `worktree_gc` keeps a worktree that holds them. `createMcpServer` takes an `assertWritable` option for the doctype verbs.
- Updated dependencies [7e04f12]
- Updated dependencies [9dfc93a]
- Updated dependencies [8f1f1ec]
- Updated dependencies [15c3bd6]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [f94846a]
- Updated dependencies [8cc98e3]
- Updated dependencies [085dde7]
- Updated dependencies [df40741]
- Updated dependencies [ae4e156]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [b65741a]
- Updated dependencies [76a6214]
- Updated dependencies [9e39c3f]
- Updated dependencies [0af3623]
- Updated dependencies [19ff781]
- Updated dependencies [bc5b2d8]
- Updated dependencies [4119b17]
- Updated dependencies [ad8f80d]
- Updated dependencies [e2701b4]
- Updated dependencies [10b8b9d]
- Updated dependencies [4f277bd]
- Updated dependencies [7be7c77]
- Updated dependencies [415e1d1]
- Updated dependencies [8236559]
- Updated dependencies [470a436]
- Updated dependencies [34cf8c6]
- Updated dependencies [329aa6a]
- Updated dependencies [32ef6af]
- Updated dependencies [af618fc]
- Updated dependencies [d65ba07]
- Updated dependencies [820f261]
- Updated dependencies [c96b589]
- Updated dependencies [95c5305]
- Updated dependencies [840f116]
- Updated dependencies [9595725]
- Updated dependencies [0b86764]
- Updated dependencies [61731b2]
- Updated dependencies [9f5ae99]
- Updated dependencies [4e6578a]
- Updated dependencies [e34144d]
- Updated dependencies [b273496]
- Updated dependencies [1c55e02]
- Updated dependencies [bbfd90c]
- Updated dependencies [5151bc0]
- Updated dependencies [2739393]
- Updated dependencies [10c391f]
- Updated dependencies [38ddc60]
- Updated dependencies [a8c696c]
- Updated dependencies [c8c0304]
- Updated dependencies [70536fd]
- Updated dependencies [ca76392]
- Updated dependencies [e22e165]
- Updated dependencies [989b37b]
- Updated dependencies [4019fd5]
- Updated dependencies [9ef9da3]
- Updated dependencies [abf2e9e]
- Updated dependencies [a7a099e]
- Updated dependencies [7d5eddd]
- Updated dependencies [4ad456e]
- Updated dependencies [37c791d]
- Updated dependencies [79a81b3]
- Updated dependencies [f7394f3]
  - @agentproto/acp@0.19.0
  - @agentproto/harness@4.10.0
  - @agentproto/voice@1.0.0
  - @agentproto/apps@0.33.2
  - @agentproto/auth@2.5.0
  - @agentproto/provider-kit@0.9.1
  - @agentproto/model-catalog@0.23.0
  - @agentproto/sandbox-e2b@0.14.0
  - create-agentproto-app@0.6.1
  - @agentproto/worktree@0.32.0
  - @agentproto/inference-endpoint@1.1.0
  - @agentproto/sandbox-instabox@0.3.0
  - @agentproto/app@2.16.0
  - @agentproto/pairing-host@0.7.1
  - @agentproto/rendezvous@0.2.8
  - @agentproto/sentinel@0.11.0
  - @agentproto/sandbox-box@0.3.0
  - @agentproto/sandbox-computer@0.10.0
  - @agentproto/sandbox-daytona@0.1.0
  - @agentproto/sandbox-gaara@0.1.0
  - @agentproto/adapter-browser@0.9.15
  - @agentproto/secrets@2.7.1

## 2.3.0

### Minor Changes

- 02533bd: One state per account, login and quota together: `ok`, `expiring`, `exhausted`, `probing`, `login_required` (expired, missing or rejected) or `unknown`. `account_health_list` and `agentproto accounts health` show it for every enabled auth profile, and the daemon announces each change once as an `account.state` event on `/events`.

  A stored login that cannot be read right now (a locked keychain) is `unknown`, no longer `expired`: `inspect` marks it `undetermined`. `agentproto auth connect` now recognises a daemon that has no login route and says to update it.

  The macOS keychain source of a recipe is read without blocking the process, within 15 seconds; past that it is unreadable, not absent.

- 86a79f0: Claude Code sessions use Claude Code's own login instead of a short-lived token read out of it, so a long session no longer ends up signed out when that token expires. A session confined by the filesystem policy, a sandbox box and an explicitly configured token keep the injected token. `agentproto auth connect start claude` logs Claude in without a terminal: open the link, then hand the code the page shows to `agentproto auth connect input <id>` (or `POST /auth/logins/:id/input`). `auth` now shows the Claude account and the real end of its login. A stored Claude login that cannot be read (locked keychain, file without permission) and an API key kept by Claude Code are no longer taken for an absence: they are left alone unless replacing them is asked for.
- 3ed46da: The throughput a session measures is now visible from the command line, and `GET /sessions` serves it.

  `agentproto sessions` gains an `OUT/S` column — the measured generation rate, in tokens per second — shown only when some row actually carries one, so a daemon that never timed a turn prints exactly what it printed before. `agentproto sessions show <id>` gains a `speed:` line (generation, text and reasoning rates with each rate's coverage, plus the share of turn time spent generating) reading `n.d.` where a category was not measured, never `0`. `agentproto sessions --stats` reports the same rate per session row, again only when something was timed. `agentproto usage rollup` appends the window's three rates and their coverage to every bucket line (total, by profile, by model, by harness, by type), reading `n.d.` for a rate the window could not measure.

  Under it, `GET /sessions` (and a `?fields=speed` allowlist) now carries the derived `speed` block on each row, like the `session_list` MCP tool already did; it is omitted for a session with no timing counters. The CLI adds no rate math of its own: it formats what the daemon derived.

- c15e74e: `agentproto daemon status --json` prints one JSON document (state, version, pid, port, service, autostart, interface address). `agentproto daemon autostart on|off` changes the logon setting on macOS, Linux and Windows without starting or stopping the daemon. `daemon stop` leaves a "stopped on purpose" marker that `mcp-bridge --ensure-daemon` respects; `start`, `restart`, `install` and a booting daemon clear it. `serve` and `install` write `~/.agentproto/cli.json` with the Node and CLI paths.
- b3fc955: Worktree gc rules accept `mergedIdleHours`: a finished worktree (PR merged, tree clean, no session) can leave after a short idle window while everything else still waits for `minIdleHours`. The maintain report now lists why worktrees are held and flags a pass that removes almost nothing from a large pool.

  Gc now backs up machine-local files (`.env*`, `*.local.json`) that differ from the main checkout before it removes a worktree, and keeps the worktree if the backup fails.

- 2a9c369: Make the one-sentence agent install path work end to end. The real Node.js floor is now 22.19.0 everywhere — `install.sh`'s default `--min-node`, the CLI's `engines`, the doctor preflight message and the docs — because the CLI's dependencies declare `>=22.19.0` (the daemon crashed with `ERR_REQUIRE_ESM` on Node 20.9 while the script accepted it). `agentproto setup --yes` accepts `--install-agent <slug>` to install the named harness(es) in the same run; with no harness installed it treats that as a warning instead of a failed required step, still exits 0, and its Next output names the exact `agentproto install opencode` command. `agentproto install-mcp --agent opencode` writes OpenCode 2.x's `mcp.servers.agentproto` entry (keeping the legacy `mcp.agentproto` alias), reads the file back to verify the entry landed, and prints `opencode mcp list` as the check to run after restarting OpenCode. `--workspace` on `sessions start`, `sessions terminal`, `chat` and `chat-tui` now also accepts a path inside a registered workspace (resolved locally to its slug); an unregistered path fails fast with the exact `agentproto workspace add`/`--cwd`/`workspace list` instructions.
- 10551af: Log an account in without a terminal. `agentproto auth connect start codex` and `POST /auth/logins` make the daemon run `codex login --device-auth` and expose it as an operation: link and code, waiting, then succeeded, expired, cancelled or failed with a reason, never a token. Anything already stored is only replaced on request, and only once the new login is checked: `codex login` runs in a directory of its own, so a login that is cancelled or fails keeps the previous one. Also, each ChatGPT workspace can have its own Codex home, and a profile that pins a workspace refuses a login for another one. `agentproto auth reauth codex` picks the device code by itself over SSH and on Linux without a display (`--headless` / `--browser` to choose).
- 85835f3: Add hidden Windows daemon supervisor and env file support
- 56d9582: `agentproto mcp login` now supports OAuth Client ID Metadata Documents (SEP-991): when an authorization server advertises `client_id_metadata_document_supported: true`, the OAuth provider presents the hosted metadata document URL as `client_id` instead of falling back to dynamic client registration, while servers without that capability keep using RFC 7591 registration unchanged. The document is shipped at `docs/mcp/oauth-client-metadata.json` for `https://agentproto.sh/oauth/client-metadata.json`, the login listener prefers the fixed loopback port `33418` (with an ephemeral fallback) so exact-match servers accept the registered `redirect_uri`, and `--client-metadata-url <url>` / `--client-id <id>` let a login override the metadata URL or use a pre-registered client. Refused clients now fail with a clear error naming the metadata document or client_id and the redirect URI, instead of the generic dynamic-registration failure.
- f2dbf9c: MCP OAuth login checks the authorization response issuer (RFC 9207): an `iss` that differs from the server's metadata issuer is always refused, and a missing `iss` is refused only when the server announces `authorization_response_iss_parameter_supported`, so servers that never send it keep working. The check covers both the loopback callback and a pasted callback URL.

  `agentproto mcp logout` now revokes the stored tokens at the server's `revocation_endpoint` (RFC 7009) when it publishes one, then erases the local copy even if the revocation fails or times out, and says which happened.

- 6d6c4ec: Pairing dial diagnostics and parked-loop visibility: `errMsg` now describes `AggregateError` and empty-message errors (name, code, syscall, `address:port`, and joined child error codes) instead of logging an empty line; the host's rendezvous WebSocket dial applies a connect/handshake timeout and logs timeouts as a distinct failure; a standing dial that succeeds after a failure streak logs the recovery; and the pairing registry exposes the number of loops currently parked at the broker (separate from `online`) in its heap stats, reconnect log, `reconnect()` result, and `agentproto pair reconnect` output (`--json` includes `parked`).
- e27cbea: Register the `agentproto reach` CLI verb in the skill coverage manifest (as an exception pointing to `docs/cli/verbs/reach.md`), alongside the local REACH connect workflow and `agentproto reach connect|status|test`.
- e27cbea: Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card with required message-id binding and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (explicit consent before generating a code on the Linux plaintext file fallback, the announced storage backend frozen for the pairing write with refusal on change, journal recording the backend used so cleanup targets it, exclusive store lock using a complete temp file and atomic hard link with stale-lock and pid-reuse checks, unreadable-index suspension, pending staging cleanup retried until confirmed, cursor and test result persisted before announcing, bounded secret-store calls, bounded stop with deferred lock release after in-flight writes or live guard contention, and retry of timely test answers after transient save failures, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt and plaintext-storage question or dedicated flag. `@agentproto/auth` tightens the Linux file fallback write (0600 temp file renamed into place, 0700 directory), adds forced-backend Linux operations, bounds Keychain / secret-tool calls with a timeout and abort signal, and refuses the macOS Keychain command-argument fallback on request.
- 00f6047: Keep provider-paused sandboxes when their daemons become unreachable. The
  watchdog checks provider state before probing the box daemon or releasing it, so a paused box is neither woken by health probes (traffic-triggered resume) nor treated as dead.

  Add durable retention for E2B sandboxes with `sandbox.config.retain: true`.
  Retained boxes pause during session teardown and garbage collection and have
  no paused expiry. Use `agentproto sandbox protect <sandboxId>` to protect
  an existing box and check whether provider-side expiry could be removed.

- 6c1f186: Adds `agentproto sandbox watch <id>`, an external watchdog for an e2b box. It announces the box down after three consecutive bad measurements, then cold-restarts it at most once per cooldown. It announces recovery once health and history checks pass, and reports what it tried if the restart fails.

  Use a time-limited `sandbox watch hold` for deliberate pauses, restores, and activations. A fresh in-box hold marker also works while the box is running. Gaps caused by a sleeping or offline watcher host and provider API outages are inconclusive. The watchdog retries undelivered notices, including when a configured notification command times out.

- 23e394b: New subcommand `agentproto sessions speed <id-or-name> [--json]`: one session's measured throughput, on its own.

  The `speed:` line is the one `sessions show` prints — tokens per second of generation overall, in text and in reasoning, each with the coverage that says how much of the matching token count it was measured over, plus the share of turn time spent generating (the rest is tools and waiting). Below it, `walls:` gives the wall time each rate was measured against, `output:` the output tokens (and how many of them were reasoning) and the turn count, `time:` the time spent inside turns and the tool calls made — the volumes that turn a rate into a duration.

  Read-only, and the same projection the `session_usage` tool reports, so the two can never disagree: the CLI adds no rate math of its own. A category the daemon did not measure reads `n.d.` and is left out of the volume lines, never shown as `0`.

- 909342f: `usage import` says when it could not prove the journal complete, and exits 1.

  The command used to exit 1 only on a failed append, so a pass that could not journal the whole store — an unreadable transcript, a sessions directory it could not list, a snapshot the journal cannot represent — printed `0 failed, 0 invalid` and returned 0, leaving the completeness marker retracted with no hint why rollups kept reading transcripts. It now names the counts (`N transcript source(s) unreadable, N snapshot(s) the journal cannot represent`) and returns 1 for those cases too; `--json` carries the same two counters in the result.

- 3950ab5: `agentproto usage import` backfills the local usage journal from the durable `usage_snapshot` records already written in every session transcript. Each snapshot keeps its own `ts` and `transcriptSeq`, lands in the journal day file of the import instant, and receives the stable `eventId` (`journalId:sessionId:transcriptSeq`) the live writer would have minted, so the import is replayable: a second run skips every record already present and appends nothing twice. Descriptor sidecars supply the attribution the live writer copies (parent, depth, account, harness, workspace), no transcript or existing journal line is rewritten, and the command works without a running daemon and reports counts as text or `--json`. The runtime exports `importUsageJournal` and `appendUsageJournal` accepts an optional `writtenAt` day for backfills.
- 77d44d1: A `mistral-vibe` session now reports its reasoning tokens, and its tokens mid-turn.

  Its ACP frames carry cumulative input/output/cache counts at turn end only, and never a reasoning count — so the reasoning throughput the plan measures could not be derived for that harness, and a long turn showed nothing until it closed. Vibe's own journal records one usage block per completion, `reasoning_tokens` included, so `readVibeUsage` reads it: `<VIBE_HOME>/logs/session/unified/<adapterSessionId>/journal/*.jsonl`, one `action_result` record per completion. Vibe counts reasoning inside `output_tokens` (no completion in a large corpus has reasoning above output), so the reader declares `outputIncludesReasoning: true`; and since `input_tokens` is the whole prompt a completion sent, the cache-read and cache-write parts are split out of it into `cacheReadTokens` / `cacheWriteTokens`, leaving `tokensIn` as uncached input like every other reader's — the same tokens cannot be priced twice. Only `completion_succeeded` rows count.

  `accounts/terminal-usage.ts`'s module doc is corrected in passing: it stated that Vibe writes no per-session token journal, which this reader disproves.

  Reads are incremental and rotation-aware: each journal file keeps a byte offset and its own running sum, only complete lines are consumed, and a file Vibe rotates away has its tokens kept instead of dropped. They are also overlap-safe — the daemon's live poller and a turn-end refresh can both be mid-read, so a refresh derives a new state instead of mutating the one the other call holds, and commits it only if nobody committed in between; the same bytes are never folded twice. No journal, or a journal whose usage shape is not recognised, reads as no usage at all — never as zeros.

- d4ac869: `agentproto sandbox watch`: a healthy box that is paused (the provider's idle pause) is no longer treated as down, so it is never alerted on or cold-restarted; a real failure after its wake-up is still seen. When a frozen box refuses the pause, the pause is retried a bounded number of times before giving up. The "back" notice no longer claims a complete history when the resumed disk may be older than the freeze: with the new `--history-stamp-command` it names the lost period, without it it says the disk may be older. Every text the watchdog sends, including the pieces inside notices, now goes through `--messages-file`, and an unknown key in that file is a usage error.
- f8ff27c: Add read-only `GET /workflow-definitions` and `GET /workflow-definitions/:ref` HTTP routes (the HTTP twins of `workflow_definition_list` / `workflow_definition_get`, sharing their scan and JSON shape) and the `agentproto workflow definitions` / `agentproto workflow definition <ref>` subcommands that call them.

### Patch Changes

- 084dd94: An app page now gets the daemon tool's real answer: `callTool` opens the second MCP envelope the daemon's app tool route puts around it, so the dashboard finds the session it started. The generated react-ts dashboard shows the agent's answer alone (not the raw log or the priming prompt), its next-steps text says to run `agentproto daemon install` (registers and starts the daemon; safe to repeat) then `agentproto doctor`, and `agentproto app install` prints the app's address.
- 4448598: `agentproto serve` boot banner now shows the real bind address, labels an unauthenticated loopback bind `open — loopback only`, highlights a non-loopback bind without a token as red `EXPOSED`, reports the resolved `defaults.identity.sessionTokens` identity mode, and is rendered by the extracted boot-banner utility.
- 715bdef: `capability_discover` answers "what on this daemon serves this need?" instead of leaving a session to guess a tool name. `capability_discover({ query })` takes a capability id (`mail`, `google-calendar`) or a plain-language request and returns at most ten findings: the bundles whose `provides` claims the capability, each with its access level (`read`, `write`, `approve`), the state of the imported servers it mounts (`connected`, `error`, `pending`, `unknown`, or `missing` for an import the daemon no longer has) and the skills it carries; and the registry skills that relate. A bundle is also reached through a skill it carries, so "prepare a reply to everyone" finds the bundle whose skill describes replies without either side naming a capability id. `total` and `truncated` say when the shortlist was cut. When no bundle claims the capability, `next` names the shortest path to one: `mcp_discovered_list`, `mcp_import`, `bundle_create` with `provides`, or `skill_import`. It never returns a tool definition — ids, access levels, server states and skill names only — so a caller that needs arguments reads one tool through `tool_help`. Skill findings obey the caller's own visibility, the same catalogue, AIP-53 filter and confined paths as the served `/mcp` skills extension, so a skill this caller may not see is simply absent. Declared as a `read` tool, classified with the host-configuration reads, documented in its own `discovery` tool family, and refused to a session belonging to an app, which may not read this machine's bundles and skill registry. The CLI README's tool table lists it.

  The skills catalogue also gains the typed accessors `skillView(name)` and `skillViews()`: `get` answers a plain record because it is the MCP wire method, so an in-process caller had to cast that record back to `ServedSkillView` and a rename there would have broken the extension without breaking the caller. `skill_get` reads through `skillView` now, which leaves only the wire method untyped.

- 940a72c: Report why node-pty is unavailable in the daemon startup banner and onboarding preflight. Include the expected spawn-helper paths when the helper is missing.
- 21fe480: `agentproto install codex` (and `claude-code`) no longer reports a CLI as installed when npm ended successfully but left no command in the directory it names: it fails with exit 1 and prints the exact `npm i -g` command to run. A failed npm run also prints that command. `agentproto app install <dir>`, from a home of its own (`AGENTPROTO_HOME` or a `HOME` that is not the account's), says which daemon it handed the app to: the daemon is found by `daemon.port` (default 18790), not by `HOME`, and it writes to its own registry.
- 657d209: A login waiting for its code now starts the program again after a transient network failure, waiting longer after each failure in a row and until its own time is up, instead of failing; the login view carries a notice that the earlier code no longer works. An account first seen already spent or logged out is announced once, and the last announced state of each account is kept on disk so a change made while the daemon was stopped is announced at the next start, without repeating states already announced.
- a11b55a: Mail Triage grants its own pass-report tools (`mailtriage_run_open`, `mailtriage_run_record`) to its agents through `requires.apps`, so an `app_run` session can see them and the triager can record its pass.

  The triager now names the six mailbox tools filing needs and never files billing, payment, account or API-key alerts; the starting rules gain a guard term for them. Existing installs keep their own `rules.json`: add the guard term there by hand.

  The install planner and the catalog entry builder no longer treat an optional `requires.apps` entry that names the app itself as a dependency (it is a grant to the app's own agents): `app_install_plan` accepts such an app, and a packed catalog entry does not list the app as depending on itself. A non-optional self entry is still a cycle.

- 02efbca: `agentproto mcp-app <appId>` on an app without `exposes.tools` (the legacy `ui.tools` branch) now forwards flat top-level tool arguments instead of silently collapsing them to `{}`; the historical `{ args: {...} }` wrapper still works. The tool input schema accepts both forms.
- 05a70a0: Opt-in memory guard for small Linux hosts, both parts off by default. `AGENTPROTO_MEMORY_GUARD_ADMISSION=1` defers a new `agent_start` (code `capacity_deferred`, HTTP 503, with a reason and `retryAfterMs`) when available memory minus the share reserved for spawns still starting is below the floor, or at a live-session cap; the check runs after validation and the idempotency/dedupe claim (a retry gets its session back, never a deferral), and each accepted spawn reserves memory until a TTL (a fresh agent's memory ramps up after it starts), so simultaneous starts do not all pass on the same reading; the 503 carries `Retry-After`. `AGENTPROTO_MEMORY_GUARD_CRITICAL_STOP=1` runs a daemon timer that reads only `/proc/meminfo` every few seconds and, at the critical level (or when the drain rate would reach it within seconds), stops one working child session the resumable way (`endedReason: "memory-guard-stopped"`, history kept) and tells its supervisor why. `host health` memory-pressure can now reach CRIT on a host with no swap.
- 89e4721: `skill_get` reads one skill of the imported-skills registry back out of the daemon, the way `app_skill_get` does for an installed app. `skill_get({ name })` returns the SKILL.md text, its description and the list of its annex files (`{ path, size }`); `skill_get({ name, path })` returns one of those files as text, or `{ binary: true }` with its mime type when the file is not text. It reads the durable copy under `~/.agentproto/skills` at call time, so an edit outside the registry shows up only after `skill_resync`. Visibility is the served `/mcp` skills extension's, unchanged: the same catalog, the same AIP-53 filter and the same confined paths, so a skill the caller may not see (a `write`/`approve` skill without its `skill.<id>` opt-in, or one its session is refused) answers exactly like a name that does not exist, and only the files listed in the answer can be read. The caller identity is the served extension's exactly: the request's caller session, with that session's opt-ins and refusals. Declared as a `read` tool; it belongs to the `full` MCP profile, next to the rest of the registry family, and a session belonging to an app cannot call it. The CLI README's tool table lists it with the rest of the skill-import family.
- ab9476d: The injected UI bridge only lands after a real structural tag again: the tag
  name has to be followed by a space, `/` or `>`, so `<header>` is no longer
  taken for `<head>`. On a page without a `<head>`, the old pattern matched a
  `<header>` element — or a `<header>` string inside an inline script — and
  inserted the bridge there, breaking the script and spilling its source into
  the page as text. The fallback now reaches `<body>` (then `<html>`, then a
  prepend) as documented. A self-closing `<head/>` still counts as a head,
  which HTML agrees with: the closing slash is ignored on a non-void element.

  Same anchor in the four other copies of the pattern: the app-client
  runner-select script, the CLI's standalone `app serve` bridge, the install
  manifest/link tags (`injectIntoHead`), and the session-chat blob pass-through
  that adds `<base>` to the fetched widget html.

- 3d5c663: Autostart tunnels now retry transient boot failures (429, 5xx, network errors) with a fast phase of growing, bounded, jittered delays, honouring `Retry-After` when present, then continue indefinitely at a slow capped jittered pace (default every 5 minutes) while the failure stays transient; permanent failures (other 4xx, bad configuration) are not retried. Retry timers are unref'd so they do not keep the process alive, and slow retries do not repeat a log line per attempt. One failing tunnel does not block the others, and `cloudflare-provisioned` boot starts are spaced. A pending retry is visible on the descriptor as `retryAt`/`retryAttempt` while `status` stays `error`, and is cancelled by stop, delete, manual start or shutdown, including in-flight retry and initial boot attempts before any provider process is spawned. `agentproto tunnel status` prints the scheduled retry, and retry logs redact credentials.
- 8b51ec8: Creating a tunnel that fails to start no longer leaves a ghost `error` descriptor for local-state providers: `TunnelRegistry.create` rolls back the unstarted entry and persists the rollback, while remote-state providers (`cloudflare-managed`, `cloudflare-provisioned`) keep their error descriptor so `purge`/`delete` can still clean up remote resources. `agentproto tunnel create` now checks for a local `cloudflared` binary before asking the daemon to create anything and prints the shared install instructions when it is missing (with `AGENTPROTO_TUNNEL_SKIP_BINARY_CHECK=1` for forwarded daemons); daemon-side create errors are printed as readable messages rather than the raw JSON envelope.
- 56c0b12: Two review follow-ups from the throughput work.

  A window's visible-output count is only derivable from a declared split when the record also carries the output it splits: the writer records no `textTokens` for a record without `tokensOut`, and the rollup now refuses that baseline the same way instead of reading it as 0 — a 0 denominator would divide the window by the session's lifetime count, which is the bug the per-snapshot baseline exists to prevent. Rates that carry their own deltas stay measured; only coverage is withheld.

  The overlap regression test for the `mistral-vibe` reader now reproduces the race it guards. It primes the incremental cache with a first read, appends one completion, then overlaps two reads and asserts the total advances by exactly that completion — and that a third read changes nothing. Previously both calls started from an empty cache, where the pre-fix reader (`previous ?? fresh`) gave each its own state, so the double-fold could not manifest and the test passed against the bug too. (The `@agentproto/cli` entry is this test-only change.)

- deaa243: Windows terminal sessions no longer leak a console host per session: stopping a Windows PTY no longer forwards a signal that node-pty rejects before closing the pseudo console, normal process exit also releases the console, repeated stops are idempotent, and PTY stop failures are logged instead of swallowed.
- 125c7b4: Report why a worktree command or daemon request could not resolve a git repository. A missing `git` binary and a directory outside a repository now produce distinct messages that name the directory, the cause, and how to pass `--repo`.
- Updated dependencies [02533bd]
- Updated dependencies [52a1d43]
- Updated dependencies [048d1b5]
- Updated dependencies [084dd94]
- Updated dependencies [ca53b80]
- Updated dependencies [86a79f0]
- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
- Updated dependencies [ce7f029]
- Updated dependencies [0700043]
- Updated dependencies [948d57b]
- Updated dependencies [4417b15]
- Updated dependencies [73adb50]
- Updated dependencies [b3fc955]
- Updated dependencies [657d209]
- Updated dependencies [10551af]
- Updated dependencies [a11b55a]
- Updated dependencies [e67181b]
- Updated dependencies [5550531]
- Updated dependencies [c64c8aa]
- Updated dependencies [ecc7b39]
- Updated dependencies [0299a1a]
- Updated dependencies [72c5211]
- Updated dependencies [6d6c4ec]
- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
- Updated dependencies [d5e2b6b]
- Updated dependencies [eb42309]
- Updated dependencies [00f6047]
- Updated dependencies [6c1f186]
- Updated dependencies [2b413b4]
- Updated dependencies [51c5662]
- Updated dependencies [ab9476d]
- Updated dependencies [578aba9]
- Updated dependencies [1c18229]
- Updated dependencies [d4ac869]
  - @agentproto/auth@2.4.0
  - @agentproto/secrets@2.7.0
  - @agentproto/acp@0.18.2
  - @agentproto/app@2.15.0
  - @agentproto/app-client@0.10.1
  - create-agentproto-app@0.6.0
  - @agentproto/model-catalog@0.22.2
  - @agentproto/harness@4.9.0
  - @agentproto/driver@0.7.0
  - @agentproto/worktree@0.31.0
  - @agentproto/apps@0.33.1
  - @agentproto/sandbox-e2b@0.13.0
  - @agentproto/pairing-host@0.7.0
  - @agentproto/sentinel@0.10.2
  - @agentproto/inference-endpoint@1.0.24
  - @agentproto/sandbox-box@0.2.62
  - @agentproto/sandbox-computer@0.9.12
  - @agentproto/sandbox-instabox@0.2.29
  - @agentproto/workspace@2.0.8
  - @agentproto/workflow-loader@0.2.18
  - @agentproto/adapter-browser@0.9.14
  - @agentproto/runtime-profile-standard@0.1.6

## 2.2.0

### Minor Changes

- a799253: The App Store panel and `agentproto app install <appId>` show everything an install would add before installing it: the apps it requires in install order and where each comes from, what is already installed and what is optional. One confirmation installs exactly that list through `app_install_plan_apply`; if a step fails, the panel and the CLI say what was removed again and which data and state folders were left in place, and which folders of an earlier installation were set aside and are still there (also after a success, when one could not be deleted). `--yes` accepts the list without asking and `--no-dependencies` installs the app alone. An app that adds nothing installs exactly as before. The panel's tool list gains `app_install_plan` and `app_install_plan_apply`.
- addf7ad: Add `app_install_plan`: lists everything installing an app would install (the app, the apps it requires and those they require, in install order, each with its version, pinned source and catalog), plus what is already installed, what is optional and every problem that makes the plan not installable. Nothing is installed. A new extension point lets a check refuse an app before anything is installed. `app_catalog` entries now carry `dependencies`. `app pack --entry` now refuses a malformed `requires.apps` entry with the manifest loader's own message instead of leaving it out of `dependencies`; `@agentproto/app` exports `parseRequiredApps`.
- 71547ed: `agentproto app serve` and `agentproto app dev` accept bridge calls from their own pages only. On `/__agentproto/*` (tool calls and uploads) a request is answered when it has no `Origin` (unless the browser says `Sec-Fetch-Site: cross-site`), when its `Origin` is the address being served, a loopback page, an origin given with the new repeatable `--allow-origin <origin>` or the origin of `AGENTPROTO_PUBLIC_URL`; any other `Origin`, `null` included, gets 403 before the body is read, with no tool called and no file written. CORS headers are sent only to an accepted origin, never `*`, preflight included, and `Vary: Origin` is added. While listening on loopback, a `Host` that is not a loopback name (and not the host of an `--allow-origin`) gets 403.

  **Behavior change:** pages served from another origin, and pages opened from `file://` (their `Origin` is `null`), are no longer accepted; serve the page with `app serve`, or declare its origin with `--allow-origin`. `app dev` applies the same rules to its bridge (it listens on `127.0.0.1` only); a Vite page opened through a network name needs `--allow-origin`.

  The runtime launches `app serve` in a sandbox box with the box's public address in `AGENTPROTO_PUBLIC_URL` (its origin only), so the page reached through that address keeps working; an older CLI in the box image ignores the variable.

- bd530e1: A catalog entry can now list the apps its app depends on: a new optional `dependencies` field (`[{ id, version?, optional? }]`). `agentproto app pack --release --entry` writes it from the app's `requires.apps` (ids, version ranges and `optional` only; never the workflows or tools it may call). An entry without the field is unchanged, and an older daemon ignores it. `app_catalog` returns the field, and `agentproto catalog verify` refuses an entry that depends on itself or names the same app twice.
- e2a04bc: Experimental: updates of a paid app follow the update window of its license. `app_updates` says whether the new version is `covered`, and names in `coveredVersion` a version the license does cover, when it is newer than the installed one. `app_resync` then installs that one and says so (`insteadOf`, `renewal`); otherwise it refuses, with the renewal address and the license id, and never goes back to an earlier version. A new installation also gets the latest version the license covers. That version is asked at the catalog's `latestCoveredUrl`, only when that address is on the origin of the catalog. `agentproto app update` shows what is not covered; `--all` installs the covered version, and skips the app when there is none. An installed app is not checked when it starts.
- a999839: Experimental: the editions and repairs a paid catalog announces are applied. A listing with `entitlement.editions` opens only for a license of one of these editions, at installation and at update; another one is refused as `entitlement-invalid` before any download. `agentproto app license add` refuses a license for another edition than the installed one, and keeps the recorded one. A version marked `entitlement.fix` is installed even when it came out after the update window; nothing else is lifted. When the publisher refuses that repair to the license, the latest version it covers is asked for once, and installed only if it is newer than the installed one. The install record also notes the editions the package accepts and the address where the app is sold.
- e2a04bc: Experimental: `agentproto app license add <appId>` records the license of a paid app, and `agentproto app install <appId> --license <file|https url|->` records it and installs. A publisher that is new, or whose keys changed, is trusted only after a typed "yes" at a terminal or with its exact fingerprint in `--trust-publisher`, never from an agent session. Neither the license address nor the entitlement is ever printed. The runtime gains the `@agentproto/runtime/app-license` subpath.
- 21d567a: Experimental: publishing tools for paid catalog entries. `agentproto app pack --release --entry` takes `--purchase-url` and `--released-at` (both or neither) and writes a paid entry; without them the entry is unchanged. `agentproto catalog build --base` now carries the base's `keys`, `latestCoveredUrl` and showcases as written, fails on an unreadable key, and never accepts a private key; a showcase file is accepted like an entry file. `agentproto catalog verify` downloads nothing for a showcase, checks `paidEntryProblems` on paid entries, and reports a reserved bundle that answers HTTP 401 or 403 as "not checked, entitlement required" with exit code 3. The runtime exports `normalizeCatalogUrl`, `parseReleaseDate` and `readEntitlementKeys` from `app-catalog`, and `buildCatalogDocument` takes the document-level extras.
- e2a04bc: Experimental: a paid catalog can announce more. A source may announce `entitlementRefreshUrl` (https, on the catalog's own origin; another address is dropped with a warning), reported in the `{ sources }` block of `app_catalog`. A paid listing may carry `entitlement.editions`, `entitlement.fix` (this version repairs a version that was sold; it lifts the end of the update window and nothing else), and, for display only, `entitlement.model` and `entitlement.trialUrl`. An `.agentapp` source may carry `archiveSha256`, the SHA-256 of the whole file: `agentproto app pack --entry` writes it, `agentproto catalog verify` checks it before opening the archive, and `paidEntryProblems` now reports a paid entry that has none. `agentproto catalog build --base` keeps all of these as written. A free entry reads as before.
- 5bace99: `session_rename` takes a `newSlug`: the session's addressable handle, slugified and set as written (`slug` keeps addressing the target, like `sessionId` and `idOrName`). A slug another session holds, live or stopped, is refused with `slug_taken` and the holder's state, never bent into `-2`. `PATCH /sessions/:id` takes a `slug` body field with the same rule and answers 409 `slug_taken`. `POST /sessions/agent` takes a `slug` and `agentproto sessions start` takes `--slug`, with the `sessions terminal` collision rule (a live holder makes it `-2`, a stopped holder's handle is reused). `agentproto sessions terminal` takes `--slug`, with `--name` kept as an alias; the request carries both `slug` and `name`, so `--name` keeps working against a daemon that predates `slug`.

### Patch Changes

- 85b48b6: App sessions, and the commands they ask the daemon to run, no longer receive the daemon's whole environment. They get a short list of system and network variables, and what the launch sets: an agent keeps the credential chosen for it, or the key of its model's provider when none was chosen. The user's SSH agent is not passed to them. This holds on every machine, also where the operating system offers no confinement. **Behavior change for apps:** an app's agent, or a command it asks for, that relied on another key of the daemon's environment no longer finds it. git runs without the user's global settings in these commands, as in the agent. With `apps.door` on, a session is refused for a local address among what it is given or inherits, not for one elsewhere in the daemon's environment. An app's tools, services and workflow command steps are not affected, nor are the sessions the user starts outside an app.
- 1bcaaf4: `agentproto steward`, `agentproto maintain` and the `maintain_run` tool now install their bundled app with `app_provision`: an app the user installed from their own folder keeps its folder, data and record, and the command says which copy it uses and how to switch. A daemon that does not know `app_provision` still gets `app_install`.
- 489b069: The per-boot token is kept in the daemon's own home only: its registry entry (`daemons/<port>.json`) and the home's own `runtime.json`. The `runtime.json` of any other workspace is written without it, and an old one that carries it is rewritten at boot. The registry entry is written first, atomically, in a `0700` directory with `0600` files (existing ones are tightened by the boot sweep). If it cannot be written the daemon still starts, logs the error, and reports `status: "degraded"` with a `daemonRegistry` field in `/health` and `daemon_health`; the workspace file never gets the token to make up for it. At shutdown a daemon removes its registry entry and `runtime.json` only if it published them, so stopping an older daemon after a newer one took over the same port leaves the newer one's files. The 401 messages now point to the registry entry instead of `runtime.json`. The boot sweep also removes unreadable entries and leftover temporary files once no writer can still be finishing them. The recipes and docs that read the token from the workspace file read the registry entry first and fall back to the workspace file of an older daemon. When the registry entry cannot be written, the daemon tries again a minute later (and after each failure) until it succeeds or stops, and never writes once it began to stop; `agentproto doctor` reports it as its own `daemon.registry` warning with the error code, while `daemon.health` stays ok.
- 074e475: Import the missing `DaemonEndpoint` type in the `maintain` command, so the package type-checks again.
- 179b4ed: Maintenance never touches `canary/*` branches: `branch gc` does not list them, `worktree gc` holds a worktree on one (`canary-branch`, at plan and apply time, prunable ones included), and `resolveLeftovers` refuses to park or publish them. The CLI labels the new hold reason. Canary branches and their PRs are read-only evidence for full-main CI runs.
- 2bbdace: The App Store panel and the CLI no longer offer to install a catalog showcase (a listing with no package, `installable: false`). The panel draws links to buy it and to the publisher's catalog instead of an Install button, and only for https addresses without credentials. `agentproto app catalog` lists showcases apart, and `agentproto app install` answers one with its addresses. `agentproto app catalog --json` now includes the `{ sources }` block of the daemon (each source's `keys` and `latestCoveredUrl`) when a source announces any, and the store's "available" count no longer counts showcases. `agentproto catalog verify` checks the release date of a paid showcase as it does for a paid entry, and a showcase file received to publish is written as the schema read it with unknown members refused, while a showcase of the base is still carried as written.
- a505459: The stage board answers a parked approval with the run id that `workflow_escalation_resolve` requires, so Approve is no longer refused. A row without a run id sends nothing and says so. A refusal and a lost answer show two different messages, the status is read again after both, and the buttons are off while the call is in flight. An unreadable status keeps the rows already shown and says it could not be read. Who is deciding is an inline field (default "human") instead of a prompt, which a sandboxed page cannot open. A new Reject button asks for a note and sends `approved: false` with it; the rejection goes to the approval the form was opened on, the form closes if that approval is no longer waiting, and the board is not redrawn while a note or the name field is being typed in.
- e100062: A page that calls a tool through the HTTP bridge can no longer make the tool run twice when the browser re-sends a request whose connection dropped before the reply. Each `callTool` of the injected bridges (`POST /apps/:appId/tool-call` and `app serve` / `app dev`'s `POST /__agentproto/tool-call`, plus `@agentproto/app-client`'s bridge fetch) now mints one `requestId`, outside the tool's arguments, before the first send. The daemon runs a call once per (caller, `requestId`): a second request with the same id waits for the running call or gets the kept reply (an error reply included); the same id with another tool or other arguments is refused with `409 request_id_reused` and nothing runs; an id is never answered to another caller. An unusable id is a `400`. A request without `requestId` behaves as before.

  The kept state is in memory only, bounded to 256 calls, 8 MiB in total, 1 MiB per reply and 120 s after a call finishes; a daemon restart forgets it. A call with an id is no longer cancelled the moment its client disconnects, only when no client has been attached for 5 s. `@agentproto/runtime/tool-call-dedupe` exports the store.

- 861894a: `agentproto app validate` now accepts `imported:<alias>/<tool>` entries in `ui.tools`. A malformed form (`imported:`, `imported:x`, `imported:/y`, `imported:x/`) is still an error, with a message naming the expected shape.
- 470041a: Parse front matter as YAML only. `@agentproto/manifest/front-matter` is now the one reader and writer of front matter: a header in another language is refused with an error. `@agentproto/app`, `@agentproto/runtime` and `@agentproto/cli` use it instead of calling the parser directly.
- Updated dependencies [65762ed]
- Updated dependencies [80199d3]
- Updated dependencies [a799253]
- Updated dependencies [addf7ad]
- Updated dependencies [85b48b6]
- Updated dependencies [29680a8]
- Updated dependencies [353cf91]
- Updated dependencies [79f2be7]
- Updated dependencies [5c6e629]
- Updated dependencies [fae136d]
- Updated dependencies [179b4ed]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [e2a04bc]
- Updated dependencies [2bbdace]
- Updated dependencies [e100062]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/app@2.14.0
  - @agentproto/app-client@0.10.0
  - @agentproto/apps@0.33.0
  - @agentproto/harness@4.8.0
  - @agentproto/model-catalog@0.22.1
  - @agentproto/acp@0.18.1
  - @agentproto/auth@2.3.1
  - @agentproto/driver@0.6.2
  - @agentproto/secrets@2.6.4
  - @agentproto/workspace@2.0.7
  - @agentproto/worktree@0.30.2
  - @agentproto/workflow-loader@0.2.17
  - @agentproto/adapter-browser@0.9.13
  - @agentproto/sandbox-box@0.2.61
  - @agentproto/sandbox-computer@0.9.11
  - @agentproto/sandbox-e2b@0.12.12
  - @agentproto/sandbox-instabox@0.2.28
  - @agentproto/pairing-host@0.6.10
  - @agentproto/runtime-profile-standard@0.1.6
  - @agentproto/inference-endpoint@1.0.23

## 2.1.0

### Minor Changes

- dba8709: An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.
- 97178ad: An app can declare the oldest agentproto release it runs on: `requires: { agentproto: "2.1.0" }` in APP.md. An older daemon refuses to install it, to update to it or to run it or its workflows, and says to update agentproto; an app that is already installed stays, with its data. `agentproto app pack --entry` copies it to the catalog entry. A daemon built from a checkout counts as the release its pending changes will become, shown by `agentproto --version` and `agentproto daemon status`.
- 0a15f7c: New command `agentproto app secret set|rm|list <appId> [<NAME>]`: store, remove and list the secrets an installed app declares under `requires.secrets`, on macOS, Windows and Linux. The value comes from a hidden prompt, a pipe or `--from-file`, is never printed, and never replaces a stored one without `--replace`. On macOS and Windows, a credential written to the key store no longer appears in the process list or in an error message; on macOS, one longer than about 4,000 characters is still passed as an argument, and a write that the Keychain did not keep is now an error. A stored value with accents or other non-ASCII characters now reads back unchanged on both systems.

  A Hermes key followed by a comment on the same line is now read without the comment. For a Hermes key, `planCredentialImport` returns `copy` next to `link` again, deprecated and with the same content, so callers written before the link keep working.

- 3287630: A new setting, `apps.door` (off by default, applied when the daemon restarts), gives each session of an app an access to the daemon of its own.

  - The session gets a fresh local address and a secret for each start. Both end with the session, its program or the daemon, and a restarted session gets new ones.
  - Through it the session is offered a short list of tools, and only for its own app.
  - The other network addresses of this machine are closed to the session and to the commands it runs. A session that cannot be closed this way (no sandbox for it, a harness that cannot do it such as OpenCode, which talks to a local server of its own, or a proxy or a model served on this machine, also when the daemon's own environment names it) does not start.
  - `@agentproto/command-sandbox`: zones accept `localPorts`, the only ports of this machine a confined program may reach. It needs the macOS sandbox; elsewhere the call is refused unless the network is closed.
  - With it on, the daemon does no pull request, workflow run or git status lookup for such a session.

  With the setting off, nothing changes.

- 053219d: The daemon runs the `setup[]` steps (AIP-53) of an installed app. `app_setup_status` reads where setup stands and `app_setup_run` runs one step, some or all of them, with the answers passed in (`answers`, `yes`, `decline`, `force`, `only`, `dryRun`); `agentproto app setup <appId>` takes the same input. The steps `prompt` (no secret), `choice`, `external`, `check` and `auth-profile` are handled; any other kind (a secret `prompt`, `pairing`, `oauth`, `cmd`, `x-*`) fails with `setup_unsupported_step` while the other steps still run. The ledger is kept per app, workspace and user, with the status, fingerprint, slot name and non-secret answers of each step; a `check` is evaluated on every pass and never recorded as done, a lost ledger converges through the live probes, and the older harness ledger format is still read. `app_list` shows `setup: {state, pending}` beside each app that declares steps.
- a30e9a0: A change to the approval rules can now be sent for confirmation from the approvals panel, and answered either on the phone (the owner's signed card, as before) or at the terminal with `agentproto approvals confirm <id>`. The panel's own host gets three exact POST calls (prepare a draft, send it, cancel what the same read grant sent) and a read of their state; none of them writes a rule. Sending opens one request of the kind a proposal opens, one from the panel at a time, with the notes the approval page shows first (what the real gate says before and after, and the effect of a first seal). The terminal answer is a channel of its own that only that kind of request carries and only a decision marked by the confirmation route can use: it needs the operator's own proof, no `Origin`, the hash the command displayed to approve, and a real keyboard. Every change that is sealed now keeps the block it replaces in a file of its own, and its audit line carries the difference and the request. A change that cannot keep that block is not made.
- 8c234b5: Discovering, importing and reading an API key from the Hermes config now looks where Hermes keeps it: `config.yaml` in `$HERMES_HOME` when that variable is set (a leading `~` and variables are expanded, as Hermes does), and in `%LOCALAPPDATA%\hermes` on Windows. Before, only `~/.hermes/config.yaml` was read. `@agentproto/auth` exports `hermesHomeDir`.

  `agentproto auth profile import … --replace-copy` can now be run again when the old copy could not be removed: the error says that the profile is already linked, `agentproto doctor` keeps listing it, and the next run finishes. A credential that the key store refuses to delete is now an error; before, the failure was silent. `auth profile rm` then keeps the profile, so it can be run again.

  For a Hermes key, `planCredentialImport` returns `copy` next to `link`, deprecated and with the same content, so callers written before the link keep working.

- 535df54: `agentproto install codex` now installs the Codex CLI when it is missing, as `install claude-code` does for Claude Code, and offers its sign-in. When the command was just installed in a directory this terminal does not see, the message names that directory instead of asking to install it again. On a machine whose Node came from the install script, `npm i -g` now puts commands in a directory that is on `PATH`.
- 209fea0: Importing an API key from the Hermes config no longer copies it. The profile links to the key, which is read from `~/.hermes/config.yaml` each time it is used. A profile imported earlier keeps working and keeps its copy until you run `agentproto auth profile import hermes-config <endpoint> --id <id> --replace-copy`, which links it and removes the copy; `agentproto doctor` lists those profiles. The bootstrap script's `--uninstall --purge-data` now also deletes the data when an earlier `--uninstall` had kept it. For a Hermes key, `planCredentialImport` now returns `link` instead of `copy`.
- 0ae5a6a: A process a session launches can now prove which session it runs in. At every start of a claude-code or hermes session (spawn, restart, lazy resume, continue-fresh) the daemon writes the session's token to an owner-only file in the session's config dir and puts only its path in `AGENTPROTO_SESSION_TOKEN_FILE`; the token is the same one the daemon mount carries, and a new start replaces it. The CLI presents it, as `x-agentproto-session-token`, only to the loopback daemon that minted it and only for the session it was minted for. Nothing is refused by this change itself.
- 3ef17e4: `agentproto setup` now offers the catalog's agents on a machine that has none, instead of only pointing at an install command. Nothing is selected in advance, on Windows either: an agent is installed only if you pick it, and `--yes` installs none. `agentproto doctor` names OpenCode, which has free models and needs no account, next to Claude Code.
- 71ea9f2: One generic call path for daemon tools. `GET /tools` lists the tools the caller may call (name, description, input JSON schema, `access`, an app tool's being the one its `exposes.tools` line declares, `approve` included), and `POST /tools/<name>` calls one with the body as its arguments: both go through the same per-caller server as `/mcp` (deferred loading off), so identity, rights, the call gate and validation are the MCP ones. An unknown field is refused with 400 before anything runs (an object whose schema sets `additionalProperties` takes any key); a refusal (an approval not yet given included) is 403 with its code, a malformed tool name in the path 400, an unknown or unavailable tool 404, a failure 500 with the tool's code (`errorCode` when it gives one) and its message. A session is proven by its token: a claim without the token is refused when the daemon delivered that session a token, and a bare claim never carries the grants of its manifest (exposed app tools, `create_tool`, `delete_tool`, `create_agent`); `/tools` is observed and gated by caller identity like `/mcp`, so `GET /identity` counts it. A device or widget credential is refused. `agentproto tools [--json]` and `agentproto call <name> [--<field> value ...] [--input @file.json] [--json]` use it, with options derived from the tool's schema (`--<field>` / `--no-<field>` for a boolean), and inside a daemon-spawned session they name that session (`AGENTPROTO_SESSION_ID`), so the daemon answers with the session's rights, never the operator's (exit 0 ok, 2 invalid input, 1 refusal or failure). Pagination and long jobs keep their MCP form.
- 79b953c: One result shape for `/tools` and `agentproto call`. The daemon reads each call's MCP result once into a neutral result (a value, a page, a detached job, or an error with a stable code), then answers it per surface. MCP output is unchanged for every tool.

  Visible changes on REST (`POST /tools/<name>`):

  - A paged tool (one that takes `cursor`) answers `200 { items, nextCursor? }` plus its other fields (`total`, ...), not `{ result: { ... } }`. Its unpaged form (`{ jobs: [...] }`, `{ roles: [...] }`) is read the same way, the list under `items`.
  - A call the tool-call detach wrapper detached answers `202 { jobId, tool, status: "running", location }` with `Location: /tools/jobs/<id>` (which repeats a `?callerSessionId=` claim the call carried in its query). New: `GET /tools/jobs/<id>` reads that job through `tool_job_get`: `202` while it runs, then the tool's own result (value, page or error), or `500` with `tool_failed`, `job_cancelled` or `job_timed_out`.
  - Errors carry their code (`{ error: <code>, message }`) and a status by kind: 400 for invalid input (`invalid_input`, `invalid_*`, `bad_request`), 403 for a refusal (`tool_denied`, `caller_required`, `operator_only`, `*_denied`, `*_refused`, `identity_*`, `*_forbidden*`, ...), 404 for not found (`not_found`, `*_not_found`, `no_such_*`), 409 for a conflict (`conflict`, `stale_revision`, `*_in_use`, `already_*`), else 500. A code reads the same with `-` or `_` (`session-refused` is a refusal). A code a tool gives as `<tool> failed [<code>]: ...` text is read too. Before, only a refusal and SDK input errors had their own status, everything else was 500.
  - `approval_required` stays a 403 refusal for now.

  Visible changes on `agentproto call`:

  - A page prints its items, and on stderr the same call with the `--cursor` that reads the next one.
  - A detached call prints its job id (exit 0). `--wait-for-job` waits for its result through `GET /tools/jobs/<id>`, bounded by `--job-timeout <seconds>` (default 600); past it, exit 1 with `wait_timed_out` and the job id.
  - Exit codes: 0 ok, 2 invalid input, 1 a refusal, not found, conflict or failure; the code is printed, and with `--json` the full error.
  - A tool field named `wait-for-job` or `job-timeout` is passed through `--input`, like `json`, `input` and `help`. A tool's own `wait` field keeps its `--wait` option.

### Patch Changes

- e060aed: App sessions no longer receive the user's shared toolchain and credential files. An app's agent now runs from its installed package: when that package is missing, the session is refused with the `agentproto install` command to run (on Windows, where no confinement exists, it still starts through `npx`). **Behavior change for apps that use git, gh or npm:** git no longer sees the user's global settings, so a commit needs an author set by the app, and a push, a `gh` command or a private npm package that relied on the user's login fails. Sessions the user starts are not affected. `agentproto install` now looks for the exact npm package an agent runs, as an app does: another version, or a copy from another installer, no longer counts as installed, and a package whose program does not start is installed again. It now fails when, once the steps have run, the package is still missing or does not start. An agent package that gives one file two command names, as OpenCode does, is now recognised when it is installed.
- cf7e855: A session started without naming a model no longer fails when the harness does not serve its declared default (for example OpenCode with no Anthropic key): it starts on the harness's own default, and the session and a warning name the model that runs. A session started in a sandbox without naming a model now also records the model its box runs. A requested model that is unavailable is still refused, and so is the default when a credential, an access profile, a route or a model policy was given. The model catalog now marks OpenCode's free models as runnable without a credential, so pickers can list them.
- 3d0dab0: An empty tool list is now an empty allowlist. `?allowTools=` present but empty on a `/mcp` mount admits no tool (an absent parameter still applies no allowlist). An agent manifest whose `tools` list admits no daemon tool (`tools: []`, `allow: []` on the daemon server, every listed name denied, or only entries with no gateway name) gives the session no daemon tool and no gateway mount, with a launch warning; a list that names only another MCP server keeps the default gateway; the same holds for a workflow agent step and for `agent_start`, and the empty list is kept on the session record across a restart or fresh continuation. A manifest with no `tools` key is unchanged, and a manifest file that cannot be read is treated as declaring its list. The authoring tools (`create_agent`, `create_tool`, `delete_tool`, `created_tool_call`) and `self_inspect` now obey `allowTools` and `denyTools` like every other tool; `profile` and deferred loading are unchanged.

  Existing manifests: an AGENT.md that already carries `tools: []` no longer receives any daemon tool; removing the key restores the default gateway. `create_agent` and `agentproto agent create` no longer write `tools: []`, so an agent they create keeps the default gateway. With deferred loading, the listing, `tool_search` and `tool_call` follow the same allow and deny lists: an empty list offers nothing, a list that names a tool deferred loading hides keeps `tool_search` and `tool_call` and they reach only the listed tools, and a denied `tool_search` or `tool_call` is not offered.

- a64e767: `agentproto setup` no longer selects the logins it finds in advance: a login is imported only if you pick it, and `--yes` imports none. On macOS, credential discovery asks the Keychain whether the Claude Code login exists without reading its value, and names the login file as well when both exist. `discoverCredentials` accepts `keychainHas`, which returns a boolean and takes priority; `keychainLookup` still works and is deprecated.
- Updated dependencies [dba8709]
- Updated dependencies [0f2665a]
- Updated dependencies [50cdba7]
- Updated dependencies [97178ad]
- Updated dependencies [0a15f7c]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [053219d]
- Updated dependencies [855a82f]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [ff5d4ba]
- Updated dependencies [c78d4a9]
- Updated dependencies [8c234b5]
- Updated dependencies [209fea0]
- Updated dependencies [84d1394]
- Updated dependencies [2c4e44a]
- Updated dependencies [7ed69a0]
- Updated dependencies [6be45e8]
- Updated dependencies [a1d65a0]
- Updated dependencies [c87d68b]
- Updated dependencies [df8cc7a]
- Updated dependencies [ef81201]
- Updated dependencies [659194a]
- Updated dependencies [659292b]
  - @agentproto/harness@4.7.0
  - @agentproto/app-client@0.9.0
  - @agentproto/apps@0.32.0
  - @agentproto/app@2.13.0
  - @agentproto/auth@2.3.0
  - @agentproto/provider-kit@0.9.0
  - @agentproto/sandbox-e2b@0.12.11
  - create-agentproto-app@0.5.1
  - @agentproto/worktree@0.30.1
  - @agentproto/inference-endpoint@1.0.22
  - @agentproto/secrets@2.6.3
  - @agentproto/sentinel@0.10.1
  - @agentproto/sandbox-box@0.2.60
  - @agentproto/sandbox-computer@0.9.10
  - @agentproto/sandbox-instabox@0.2.27
  - @agentproto/workflow-loader@0.2.16
  - @agentproto/driver@0.6.1
  - @agentproto/acp@0.18.0
  - @agentproto/pairing-host@0.6.9
  - @agentproto/model-catalog@0.22.0
  - @agentproto/adapter-browser@0.9.12

## 2.0.0

### Major Changes

- a5387e7: Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

  `@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.

### Minor Changes

- 6c28caa: Add `defaults.identity.anonymousOperator`: by default nothing changes; the operator can list reserved acts that a local call without operator proof may no longer perform. A refused call gets a stable `operator_proof_required` answer (403 over HTTP, an error result for a tool, a refused upgrade for the terminal socket) before anything runs. Only a call that carries the operator proof can change the setting. `GET /identity` shows the active setting and the real refusals per act next to the calls each act would refuse. `daemonFetch` now also signs byte bodies.
- 560d9fe: `agentproto approvals panel` opens the approvals panel in the browser with its "Rules" tab able to read the rules. It asks the daemon for a one-time code (valid 60 seconds, used once) with this machine's operator proof and puts it in the address's fragment, so a browser never sends it to a server; the page exchanges it for a token that reads the rules for 15 minutes, kept in the page's memory only. The address is shown only when the browser could not be opened, or with `--print`. The command is the operator's: it is refused inside an agent session.
- a86d48d: A Claude Code session now starts with the `ask` lines its written rules call for, and the daemon judges the questions those lines raise.

  At each start of a Claude Code session (launch, restart, resume, reattach at boot) the daemon reads the written rules and the identities of the session, turns them into native `ask` lines and sends them in `_meta.claudeCode.options.settings` of `session/new` / `session/load` (new `nativeSettings` option of the harness, new `NativeSettings` export). A rule that speaks about a tool, a command or a path makes Claude Code ask about the calls it recognises as matching; rules that cannot be read, or whose seal is missing, make it ask about everything (the start says so in one log line). A rule no line can spell (a category, for instance) writes no line and does not make the harness ask about everything: the session still sends the question to the daemon when the harness asks it, and the start says so in one log line. When no written rule touches the agent, nothing is sent and the session starts exactly as before.

  The question a line raises reaches the daemon through a new `rulesLook` option of the ACP client and the harness: it tells which permission requests the rules speak about (those are held and judged by the rules read at that moment, like a `permissionHold` session) and which they do not (those keep the answer they always had). A request whose tool name was not established is held, and a look that fails holds the request. A rule never makes a session more permissive than it is: when a rule speaks about a request, the permission handler is consulted once, and its refusal (in plan mode: writes, commands, plan exit, an MCP tool nobody granted) is the answer; the handler is called at most once per request. The identity the lines are computed under is the one the launch gives (operator, proof, launcher), since the session has no descriptor yet when its adapter starts. An operator's `permissionHold` keeps priority: the lines are added, the look is not.

  The lines are computed once per start: a rule written afterwards reaches the session at its next start. The runtime change is one wrapper around the adapter resolver, so every path that starts a Claude Code session gets the same lines. The translator now also keeps a rule's own precise line when a launcher of the chain has no operator (reason `launcher_not_identified`), instead of widening it.

  Limit: a session whose adapter runs in a sandbox or on a remote machine does not go through the daemon's adapter resolver on this host, so it gets no lines here.

- 5f37c87: Command guard: cover app UI builds, `command_execute` and Claude Desktop sessions.

  - An app's `ui.build` runs behind the installed guard shims (caller `ui-build`), waits at most 60 s and has 180 s in total instead of 120. A build refused as busy (exit 75) is no longer a build failure: the previous bundle is served and the next request tries again; `app pack --release` refuses to ship that stale bundle. A build that times out is stopped with everything it started.
  - `command_execute` and cron `command` jobs run behind the guard (caller `command-execute`) and wait at most half their timeout.
  - New `agentproto hook command-guard`, a Claude Code SessionStart hook that puts the shims on the PATH of a Claude Desktop session, in observe mode by default. Opt-in: `agentproto hook install --host claude-desktop --command-guard observe|configured|off`.
  - A daemon started from a Claude Desktop shell drops the guard variables it inherited from it.
  - The journal keeps the reason of `AGENTPROTO_COMMAND_GUARD_ALLOW` for every accepted command, also when the decision is `allow`.
  - New lean subpath `@agentproto/runtime/command-guard-env`.

- 34d2694: Command guard: a type check scoped to a heavy package (`pnpm --filter=@agentproto/runtime check-types`, `... exec tsc`) now takes a heavy slot, as it already did when run from the package directory. The list is the `heavy-packages` setting.

  `agentproto host health` has a `daemon mem` check (WARN from 3 GB, `--warn-daemon-mem`), and `host guard` alerts its supervisor when the daemon goes over that limit, whatever the host level.

- e0814b7: Worktree gc rules are now layered and composable: built-in defaults → host `~/.agentproto/gc-rules.json` → the repo's `worktree.gc` in `agentproto.json` (`ignoredArtifacts` additive, `replaceIgnoredArtifacts`, `minIdleHours`, `activeMinutes`). `minIdleHours` is measured on the last commit and tracked/untracked file mtimes, never the git index or fetch writes. Artifact patterns accept relative path globs (`envs/**/.env.local`), `.pnpm-vstores` and `.husky/_` join the defaults, and the ignored-mtime walk no longer descends into nested `.git`. `worktree_gc`, `POST /worktrees/gc` and `agentproto worktree gc` all apply the layers; explicit inputs still win.
- b5782a3: `maintain` can now settle the work stopped sessions leave behind, not only report it. With `applyMerged` and the new `resolveLeftovers` (CLI: `--apply-merged --resolve-leftovers`), a worktree idle for 48 h with uncommitted changes or a detached HEAD is committed on a branch, locally, so the next run can review it; a tip the reviewer called `salvage` is pushed, opened as a draft PR (`maxDraftPrs`, default 5 per run) and its worktree removed, branch kept.

  Nothing is pushed or committed when it may hold a secret, unpushed work never goes to a public repository, and a PR somebody closed is not reopened. The report gains a "Leftovers" section with what was settled, what waits, and one short "Needs your answer" list. `worktree_gc` exposes the same pass as `leftovers` and `maxNewPrs`; `@agentproto/worktree` exports `resolveLeftovers`. Off by default.

- 3bf9f1e: Add an operator credential and count reserved acts by caller proof. The daemon creates a secret file under the agentproto home when it starts with persistence (mode 0600, written atomically), keeps only its hash, and recognises a per-request proof in a dedicated header on `/mcp` and on HTTP routes (direct loopback only). The CLI and `mcp-bridge` send that proof, bound to the request, read from the file at call time and never from inside a daemon-launched session; the secret itself is never sent. `agentproto operator-credential status|rotate` manages the file without ever printing the value. `GET /identity` now reports, per reserved act (MCP tools and HTTP routes), how many calls would have been refused by caller proof, with claims counted by class. No call is refused or changed.
- 1ede049: Traffic of an ordinary paired device now reaches the daemon with a per-request proof (HTTP and terminal WebSocket) labelled with its origin, and the daemon classes it as `paired`: a distinct kind that stays served when the operator closes reserved acts to unproven calls, that is never `operator`, and that cannot change `defaults.identity.anonymousOperator`. A `host` pairing and the `serve --connect` tunnel stay without proof. The tunnel server drops a proof header sent by the far end and accepts per-request header computation. `GET /identity` reports paired calls by origin.
- dd084be: A held permission request and its `session:permission-request` event now carry `resolvedToolName`, the tool's own name (`Write`, `Bash`, `mcp__<server>__<tool>`), next to `toolName`, which stays the title the harness displays (`Write new.txt`, the command itself). The runtime `permission.requested` event and the compact `permissions_list` rows carry it too, and `GET /permissions` returns it. It is absent when the harness could not establish the name.

  `agentproto permissions watch` now approves only on the tool's own name: an `--allow-tool` pattern or an `approve` rule never matches a title, so a request whose name is unknown is left parked. A `--deny-tool` pattern or a `deny` rule still matches the name or the title, since refusing on a title is the safe side. Before, an auto-approval matched the displayed title.

  Consequence, intended: a harness that does not give the tool's name, or a daemon older than this field that does not send `resolvedToolName`, no longer gets an automatic approval by name from `permissions watch`; the request stays parked until it is approved by hand. Refusals are unchanged. The notification filters of the Telegram bridge and of the reach router still choose the tools to announce from the title; they approve nothing.

- 6d15549: Daemon texts now come with optional structured fields, so a client can word them in its own language. Every existing text and field is unchanged.

  A `turn` activity (`activities_list`, `GET /activities`) carries `turn: { number, phase, sessionName }`, where `phase` is `running`, `completed`, `interrupted`, `permission` or `input`. A harness row (`adapter_list`, `harness_list`, `GET /adapters`, `GET /harnesses`) carries `hintCode` (`billing-credential-missing` or `import-failed`) beside the two computed hints, `hintCommands` (`{ apiKey, subscription }`, the two exact commands inside the billing hint, without backticks; only with `billing-credential-missing`), and `traits` (the pieces of a static catalog hint such as `multi-provider · ACP · resumable`) when the row shows that catalog hint. The catalog now builds each hint from its traits, so the two cannot drift apart.

- 444847a: `agentproto workspace remote apply <slug>` makes git in the local checkout use the workspace's registered URL and stored token, for that repository only (`--block-ssh` also disables ssh there, `--revert` undoes it). `agentproto workspace remote verify <slug>` checks, without pushing, that the token writes to that repository, to no other one, and does not expire soon.

### Patch Changes

- a265bef: `agentproto-home` also exports `agentprotoHomeFor(env, home)`, the same decision as `agentprotoHome()` for an environment and a home that are given. The CLI uses it to name the daemon's own entry in its help, so a blank `AGENTPROTO_HOME` counts as not set there too, as it does everywhere else.
- 120985d: An app's screen can call chosen tools of another installed app. The app declares them in `ui.crossApp` (`[{ app, tools }]`, distinct from `requires.apps`), and the screen calls `callAppTool(appId, tool, args)` on `window.McpApp` (or `callAppTool` on an `@agentproto/app-client` connection). The daemon decides on every call: the calling app must declare the tool, the target must expose it in `exposes.tools`, a `write` tool must also be in the target's own `ui.tools`, an `approve` tool is refused, and a link-session or device token is always refused. The call then meets every gate a direct `POST /apps/<target>/tool-call` meets, evaluated for the target, so it never reaches more than a local page already can. The calling app is the route's app: declared by the page, not proven. The declaration gives the app's agent nothing, and each call, accepted or refused, is journaled without its arguments. In an MCP host panel and in `app serve`, `callAppTool` rejects instead of sending an unchecked call. Without a declaration nothing changes. The field is validated by `defineApp`, kept at install and resync, and documented in `docs/reference/screen-reads-another-app.md`.
- e50d8d9: The user presets file is now replaced atomically, so a reader never sees it empty or half written while a spawn stamps `lastUsedAt` or a save runs. Saves, deletes and `lastUsedAt` stamps run one after another inside the process. A presets file that exists but cannot be read or parsed is no longer overwritten: `saveUserPreset` and `deleteUserPreset` throw the new `UserPresetsFileError` (naming the file and what to do), `touchUserPreset` does nothing, and plain reads still return an empty list. `DELETE /user-presets/:id` and `agentproto preset delete` now report that error instead of failing silently.
- 816023e: Build the CLI bundle without tsup's extra Rollup tree-shaking pass. esbuild already tree-shakes the bundle; the second pass more than tripled the build's memory use for a size gain under 1%.
- a1c8932: Share code between the CLI's entry points instead of inlining a copy of the runtime into each of them. The published package is about half its previous size (tarball 43.6 MB to 20.9 MB, unpacked 173 MB to 84 MB); commands and public subpaths are unchanged.
- 032f25c: The clients that need the daemon's bearer token now look first at the daemon's own entry in its home (`$AGENTPROTO_HOME/daemons/<port>.json`, else `~/.agentproto/daemons/<port>.json`) and use a workspace `runtime.json` only as a fallback. A `runtime.json` that carries no token no longer gives an endpoint without one when the entry for that port has a token.

  A token is only used for the daemon it belongs to: the entry must name the port being dialled, its pid must be alive, and the address must be one the daemon can be reached at: loopback for a daemon bound to loopback, the bind itself for a daemon bound to one address, and, for a daemon that listens on every interface, loopback, the wildcard address it was discovered at, an address of this machine or its name. The workspace fallback checks the address before it asks the server anything. With `AGENTPROTO_DAEMON_URL` and no token, the token of the entry for that port is used for a local address, and none for any other. The relay, the VS Code extension, the mastra agent adapter, the CLI (for the home `runtime.json` too) and the repository's daemon scripts follow `$AGENTPROTO_HOME` instead of assuming `~/.agentproto`. With `AGENTPROTO_DAEMON_URL` set to a remote address, no workspace file is read for a token. The action and the conformance runner only take a token from an entry written by the daemon process they started. The 401 help messages point at the daemon's entry. The daemon itself is unchanged.

- 956923a: `agent_start` takes `commandSandboxUnreadable`, a list of absolute (or `~/`) paths a confined session may neither read nor write.

  By default a confined session can read `~/Library/Keychains` and `~/.config/gh` (the built-in toolchain reads that let a push use the machine's git and GitHub credentials). The new field closes any paths, those two included, as the last rule of the profile, so no default grant, `extraReadPaths` or `extraWritePaths` re-opens them. A path and its symlink target are both closed; a path that does not exist at launch is denied by path on macOS (a file created there later is denied too), while on Linux a missing path is simply not mounted over. Off by default.

  It follows the same rules as `commandSandboxWrites`: a launch request only (no config-file twin the session could rewrite), refused rather than ignored with `commandSandbox: "off"`, with no effective mode, with `sandbox` or `cloud`, or for an adapter that cannot apply it, carried by `session_restart`, `session_continue_fresh` and lazy resume, and echoed as `commandSandboxUnreadable` on the session descriptor only when it was applied. `@agentproto/command-sandbox` also gains `SandboxPolicy.unreadable`, the same mechanism as `zones.unreadable` without zones.

- 956923a: A confined process can no longer rewrite the sandbox config, and a launch can now limit its writes to the workspace.

  Config protection, always on in `workspace` and `strict`: the Seatbelt profile ends with rules that deny modifying, creating, deleting, renaming, chmod-ing or hard-linking `<workspace>/.agentproto/command-sandbox.json`, and deleting or renaming `.agentproto`, the workspace directory and its parents. No `extraWritePaths` grant re-opens them, and the rest of the workspace (including other files in `.agentproto`) stays writable. A workspace whose `.agentproto` or `command-sandbox.json` is a symbolic link that leads nowhere is refused at launch (`SandboxConfigError`) rather than half-protected; with bubblewrap any such link is refused, since a mount cannot protect the link itself. This holds for `command_execute` and for the adapter-spawn confinement, since both read that file. On Linux (bubblewrap) the config directory is bound onto itself with the file read-only on top; for a workspace with no `.agentproto` yet, the launch first creates the empty directory and binds it read-only, so the config file cannot be created there either (the session cannot write other files in that `.agentproto`).

  Write scope, off by default: `agent_start` takes `commandSandboxWrites: "workspace"`. On macOS, `commandSandbox: "workspace"` only closed `$HOME`, so a confined process could still write to another volume or a checkout elsewhere; with the scope, writes are limited to the workspace, the paths the daemon grants the adapter (toolchain caches, its isolated config dir) and the OS temp dirs. Reads are unchanged. Real paths are resolved for the workspace and every grant, so a cache that is a symlink to another volume still works, and a symlink the session creates afterwards does not open anything. The field is a launch request only, with no config-file twin the session could rewrite. It is refused (never ignored) with `commandSandbox: "off"`, with no effective mode, or with `sandbox` / `cloud`, and an unknown value is rejected. The daemon refuses an adapter that cannot apply it. It is echoed as `commandSandboxWrites` on the session descriptor, so a caller can tell it was applied (an older daemon leaves it absent), and it is carried across `session_restart`, `session_continue_fresh` and lazy resume.

- 8334f29: A session started with an `effort` (a cron job, `agentproto run --effort`) now applies it through the option the harness declares: `effort`, or `reasoning_effort` for codex. Before, codex spawns failed with `unknown_option at config.options.effort`. Levels the declared option's enum does not know (e.g. `max`/`ultracode` on pi) now fold onto the closest declared level, and an explicit effort on a harness with no effort axis fails with a clear error instead of being silently ignored.
- e8b362e: The daemon log no longer writes a line for every routine call. A `[tool-mode]` line for a tool running on its own `auto` default is written once per tool per process; a mode a user pinned, or one that asks for an approval or a bypass, is still written on every call. A `[tunnel-http]` line is no longer written for a GET answered below 400, in full, in under one second (the pair page's polls of `/sessions`, `/permissions`, `/approvals`); failures, slow or cut-short requests and every non-GET still are. `AGENTPROTO_TUNNEL_HTTP_LOG=all` brings the quiet GETs back for debugging.
- 1fac398: Apply `daemon.env` to the macOS launchd service on `daemon install`, `start` and `restart`. The key was accepted in `config.json` but never reached the daemon.
- 80acbf9: Support Hermes Agent 1.x (0.13+ still works). Since 1.x one background gateway per `HERMES_HOME` runs every session with the env of the first client, so two sessions on `~/.hermes` could share a system prompt and an API key. Each hermes session now gets its own private `HERMES_HOME` (its adapter config dir), and its gateway stops with it, or 60 to 90 s later if agentproto died.

  Logins, `SOUL.md`, memories, skills and installed plugins stay shared with `~/.hermes`. What changes: settings, cron jobs and plugins made from inside a session stay in that session, a session no longer connects to your messaging platforms, and `hermes sessions list` does not show it unless `HERMES_HOME` points at its home. The `lean` mode no longer passes `--ignore-user-config`, a measured no-op that 1.x refuses over ACP.

  `session_restart` and a prompt after a daemon restart now bring back a hermes session's real conversation, not a summary. A session started before this version is not loaded natively any more: prompting or restarting it starts a fresh one with its transcript handed over, and `agent_start` with its id fails with a clear message. A restart that changes the system prompt now takes effect on 1.x, which otherwise keeps the first one.

  `AgentCliStateHome` gains `isolate: "always"`, `shareReadOnly`, `disposable`, and the code-only hooks `prepare` and `release`.

- 5ed8833: The CLI reads the home's `runtime.json` through the same function that decides where the daemon keeps its state, so the file it reads follows `AGENTPROTO_HOME` exactly as the daemon does.
- cf3a2a8: `maintain --resolve-leftovers` no longer waits a flat 48 h before it settles a worktree. The wait now follows how the last agent session in it ended: 1 h when it was marked completed, 6 h when it was stopped and its parent is closed or it had none, 24 h when it may resume (parent still open, turn cut short, daemon restart, idle reap, crash, usage cap), and 48 h when no agent session is known. It counts from the last change or the session's end, whichever is later. A repo's `gc.minIdleHours` still wins when set. A worktree left alone says which wait applies and why. `@agentproto/worktree` exports `leftoverIdleRule` and `LEFTOVER_IDLE_HOURS` in place of `DEFAULT_LEFTOVER_IDLE_HOURS`.
- 0f21d81: `agentproto mcp-bridge` serves the last known tool list when the daemon takes more than 3 s to answer `tools/list`, then refreshes it in the background and sends `notifications/tools/list_changed` if it differs. A host such as Claude Desktop no longer drops the connector when the daemon is slow after a restart. Tool calls are never cached.
- 35fed47: An OpenCode session now gets the daemon's ask lines, so a rule that asks or refuses a tool makes OpenCode ask about it and the daemon judge the question. The runtime's native lines are no longer only Claude Code's: the same wrapper computes them for OpenCode, spelled by OpenCode's own names (`shell`, `write`, `edit`, `webfetch`, `read`, `glob`, `grep`, `websearch`, each verified on 2.6.7). A rule on a command, a path or an address asks its whole tool, because an OpenCode pattern does not see a command behind a wrapper such as `timeout`; any other tool name, or a server's tools, asks every tool. A session that holds only what a rule speaks about now reads the rules with the name the request declares: a rule on `git push` holds `git push` and lets `ls` go alone, and a tool no rule names keeps the answer of its mode (plan mode still refuses a write by its own handler).

  The config files are folded in OpenCode's own order (measured on 2.6.7: the global config, then the project files from the farthest directory down to the working directory, the nearest winning), and a `deny` seen in any layer holds its key even when another layer covers it with an `allow`: the entries of the family and of `*` are folded in order into one list of patterns (a simple value, or a pattern `*`, starts it again; another pattern is put back last), inside a layer and across layers (`bash: allow` then `*: deny` denies), and a key is refused when one layer alone or the layers together leave a `deny`. A permission key is read as a glob (measured: `sh*` and `?hell` deny `shell`; `ba*` does not, `bash` being only an alias), and after a `*` line a denied glob is followed, in OpenCode's order, by the later entries that may overlap it, so what it allowed stays allowed. The inline value decides alone when its own entries start the list again. The places are ordered as measured: the global files, `OPENCODE_CONFIG_DIR/opencode.json(c)`, `OPENCODE_CONFIG`, the project files from the farthest directory to the working directory, then the `.opencode/` files in the same order; two global files that both speak about a tool we write (by name or alias, by glob, in an agent's block, or by any shared key under a `*` line; one matching function decides whether two keys meet: the same family, a glob that matches the other's name, or two globs) leave an order that could not be established, so no line is written and the limit says so. A key a layer denies and another covers keeps the value OpenCode applies to its whole family after a `*` line, never the raw last value. A line may then be missing where the `deny` is only in one layer and a stronger one does not apply it: the tool is not refused, OpenCode's own question is not asked, and the session's capabilities say so (`adapter.notAskedLayerDeny`) (a `*` line keeps the effective value of such a key, never a `deny` the harness would not apply). A line written only in an agent's own block shows as such (`adapter.onlyInAgentBlocks`), and the `adapter` block is kept under the operator's `permissionHold` too.

  The harness writes the lines into the session's own `OPENCODE_CONFIG_CONTENT`, last, and leaves that value byte for byte when there is no line. It reads the effective config first (the config files as strict JSON, the inline value, and each `agent.<name>.permission` block): a key the operator's own OpenCode config denies is never softened, and a deny holds the whole family OpenCode answers as one permission (`shell` and `bash`; `write`, `edit` and `apply_patch`), in a pattern or by `*` too, and an agent whose block would answer after ours gets the same line. When a config file cannot be read as strict JSON (a comment or a trailing comma), no line is written and the session's capabilities say so, naming the file: its rules then apply only when OpenCode asks. Agents defined as markdown files, and permissions added by a tool or plugin, are not read; the capabilities say that too, and that `execute`, `worktree_*` and `automation.*` go through no rule. An `allow` rule still does not apply to OpenCode (its tool names are not proved).

  A fetch made inside OpenCode's `execute` arrives named `execute` with the program as input: it is judged as a `webfetch`, its card says the address is not known, and a refusal of it reminds the model of nothing. A session that holds only what a rule speaks about holds an `execute` only when a rule, read at that moment, speaks about `webfetch` (by its name, a prefix that reaches it, or every tool of the harness), whatever the address; otherwise it goes alone. Limit: in a session started with `permissionHold`, every call of a tool a line was written for waits for a person, even when no rule speaks about it (the lines are asked about before the daemon looks at the rules; a follow-up lets the daemon release a question that only our line raised). A person who writes to a session through the HTTP route (`/prompt` and `/chat`), the CLI or a panel now starts the count of refusal reminders again: `session:turn-start` says whether the turn has a prompt source (`unattributed`, or `promptSource`), `session:prompt` is unchanged. Only a known human source starts the count again (no source, `user`, `http:chat`, and the inbound providers classified as a person next to the list of providers; a provider added without being classified fails a test; a channel added by configuration alone routes its messages with no source, which already counts): any other source, a daemon-written one or one nobody listed, never does; `isAutomatedPromptSource` itself is unchanged. An internal resend that records no source looks the same, so it starts the count again too; the policy gate's nudge is bounded by its own retry cap (2 by default).

  A `hooks.json` rule that holds or refuses is now read on the name the request declares as well as on its title, and an `execute` fetch also on `webfetch`, the name it is judged under (a rule on an address cannot match it, the address being unknown: it neither refuses nor approves it); a rule that approves keeps today's reading (title, or the proved name), so a name that is not proved gets no approval. The declared name is also shown on the held request (`declaredToolName` on `permissions_list`, the pending permission and the permission events), described as declared, not proved: an approval never matches it.

  `agentproto permissions` knows the new `declaredToolName` field of a held request (shown in `ls --json`; approvals and `--allow-tool` still match `resolvedToolName` only).

  OpenCode's own agents refuse some tools before any config is read (the explore sub-agent refuses everything but a few tools, plan refuses `edit` outside its plan folder, summary and title refuse everything, general refuses `question`), and a general line of ours came after that and softened it: with `edit: ask`, an explore sub-agent's `edit` reached the handler and the file changed. After the general lines, the harness now writes the refusal back in `agent.<name>.permission`, with the value the agent had (an exception such as the plan folder stays a pattern, its allow asked like every other write, so a rule on `edit` or `write` plays there too; an `allow` of a key our lines ask is written nowhere), read with the same effective-value function as an operator's block, and only when nothing the operator wrote allowed it first (an allowance of the operator keeps its allowance, asked like any other). The list of those agents is a table measured on OpenCode 2.6.7 (running `opencode debug agents` at session start was measured and left: it starts a background service that keeps the first launch's config, and what it prints already holds the operator's layers); the plan folder follows the session's own HOME. With another version, none pinned, a HOME that is not an absolute path or on Windows, no line is written and `adapter.limit` says so. A block is never written for an agent that does not exist, for one the operator disabled (a block would bring it back), or for one a markdown file defines (`adapter.agentsNotWritten`); when such a file carries the name of a built-in agent that has a refusal to put back, no line is written at all and `adapter.limit` (`builtin-agent-overridden`) names the files; `adapter.restoredInAgents` lists what was put back.

- d49e43b: Map variable OpenRouter pricing to an explicit `variablePricing` flag: expose cache/reasoning metadata when supplied, treat 0/0 placeholders on variable-priced routes as unpriced (not free) in pricing, diffing, snapshots, usage and billing fallback paths, and label them as "variable pricing" in CLI and UI renderers.
- dbffe38: Stabilize the daemon restart handoff test by driving polling with a deterministic clock and mock sleep instead of wall-clock delays.
- 0b09bf8: The PR provenance footer no longer writes the machine's hostname, on any of its three paths (the daemon stamp, the `gh` shim and the `hook pr-stamp` hook). The host label is `local` by default and can be set with the `AGENTPROTO_PR_FOOTER_HOST` environment variable, which the daemon also forwards to the sessions it spawns.
- 7c0e18f: Include the full queued prompt `text` (next to the existing `preview`) in `session_queue_list` and `GET /sessions/:id/queue`, so clients can reopen a queued message for editing.
- aacd032: Values inserted into a setup persist command and into an adapter's spawn arguments and environment are kept as they are, whatever characters they hold.
- 97d1644: Rotate the redirected daemon log in place at 20 MB, keeping three archived generations
- 1210407: `sentinel_list`, `GET /sentinels` and `agentproto sentinel list` take filters `sessionId`, `status` and `subject` (AND), leave expired records out unless asked for (`status` naming them, or `includeEnded`), return the newest 50 by default (`limit`, `0` = no cut) and say what they left out (`total`, `endedOmitted`, `truncated`). `feeds` is returned by `sentinel_list` only when no filter is given, or with `includeFeeds`. `agentproto sentinel list --json` still prints the bare array and writes what was left out to stderr.

  `sentinel_watch` (create and join, MCP and `POST /sentinels`) drops empty or blank names from `types` before anything is stored or checked, so `types: [""]` behaves like no types given instead of storing a watch that never matches.

- 12fb4a3: `sentinel_watch` (MCP and `POST /sentinels`) now refuses a `types` name no provider of the subject can send (`unknown_types`, nothing created, the message lists the real names), refuses a request where none of the types can arrive through the chosen provider (`types_never_sent`), and returns `emits` and `neverSent` on success. Providers declare what they send through the new optional `emittedTypes(subject)`. `agentproto sentinel watch` prints the `neverSent` list as a warning. local-gh's shared poller now also reports failed workflow runs outside a PR, so a repo watch can ask for `github.workflow_run.completed` (one extra `gh run list` per snapshot, only while a live repo-wide watch can receive it; a PR-only feed still costs one `gh` call per snapshot). A `github:` name without an event and action (`github.pull_request`, `github.foo`) is refused.
- 5c0bc97: Link tasks to the work that closes them. `agent_start` takes a `taskId`: the spawned session is recorded on the task and claims it through the same CAS as `task_claim` (refused for a human-owned, held or `awaiting_approval` task, and when the claim loses a race: the session is then only linked, `taskClaim: "linked-only"`). Pull requests a session opens are recorded on its tasks as `prs` (`linkedBy`: `spawn`, `claim`, `closing-word` for `Closes task_…`, `mention`), and survive the session leaving the registry. The PR sweep now follows the PRs linked on open tasks with a rotating cursor, emits `pr:settled`, and writes the final `state`/`mergedAt` on the tasks. The CLI adds `makePrTextReader` (a PR's title, branch and body) behind a new `readPrText` gateway option; the periodic sweep still asks only `state,mergedAt`.
- Updated dependencies [42217df]
- Updated dependencies [19d11ce]
- Updated dependencies [237326c]
- Updated dependencies [f120a34]
- Updated dependencies [718f0ee]
- Updated dependencies [120985d]
- Updated dependencies [e9afe63]
- Updated dependencies [560d9fe]
- Updated dependencies [48ada03]
- Updated dependencies [1cdc7e5]
- Updated dependencies [318b02f]
- Updated dependencies [47e0dfa]
- Updated dependencies [63da4cd]
- Updated dependencies [a86d48d]
- Updated dependencies [ee84c2d]
- Updated dependencies [1ad37c6]
- Updated dependencies [cb85f67]
- Updated dependencies [956923a]
- Updated dependencies [956923a]
- Updated dependencies [d22d127]
- Updated dependencies [e0814b7]
- Updated dependencies [bf257ba]
- Updated dependencies [f6f924a]
- Updated dependencies [487d507]
- Updated dependencies [20706e9]
- Updated dependencies [76ee4ad]
- Updated dependencies [80acbf9]
- Updated dependencies [cf3a2a8]
- Updated dependencies [bcb98fb]
- Updated dependencies [ae62eb8]
- Updated dependencies [2d3b3f1]
- Updated dependencies [b5782a3]
- Updated dependencies [608dd86]
- Updated dependencies [8c3fd6d]
- Updated dependencies [35fed47]
- Updated dependencies [0ed85a7]
- Updated dependencies [d49e43b]
- Updated dependencies [8146de5]
- Updated dependencies [1ede049]
- Updated dependencies [a5387e7]
- Updated dependencies [aacd032]
- Updated dependencies [b3dc64e]
- Updated dependencies [e26a575]
- Updated dependencies [d2568d6]
- Updated dependencies [9de063f]
- Updated dependencies [1210407]
- Updated dependencies [20979f1]
- Updated dependencies [712f404]
- Updated dependencies [f12f786]
- Updated dependencies [446972e]
- Updated dependencies [12fb4a3]
- Updated dependencies [cc43294]
- Updated dependencies [d1a7d07]
  - @agentproto/acp@0.18.0
  - @agentproto/harness@4.6.0
  - @agentproto/app-client@0.8.0
  - @agentproto/apps@0.31.0
  - @agentproto/app@2.12.0
  - @agentproto/model-catalog@0.22.0
  - @agentproto/worktree@0.30.0
  - @agentproto/auth@2.2.2
  - @agentproto/driver@0.6.0
  - @agentproto/sentinel@0.10.0
  - @agentproto/pairing-host@0.6.8
  - @agentproto/inference-endpoint@1.0.21
  - @agentproto/secrets@2.6.2
  - @agentproto/sandbox-box@0.2.59
  - @agentproto/sandbox-computer@0.9.9
  - @agentproto/sandbox-e2b@0.12.10
  - @agentproto/sandbox-instabox@0.2.26
  - @agentproto/runtime-profile-standard@0.1.6

## 1.49.0

### Minor Changes

- 02daa9b: Restore stable tunnels by default on daemon boot, adopt a still-running connector process instead of spawning a duplicate, and add `agentproto tunnel start <id-or-name>` (alias `restart`) over `POST /tunnels/:id/start` to restart an existing stopped or errored tunnel in place without creating a new one or changing its stable URL or provider identity.
- 531753c: Add a session-type dimension to the usage rollup. A new `SessionType` (`local` | `sandbox` | `ci`) and `deriveSessionType()` classify a session from fields that already exist on its descriptor — an `origin` starting `ci:` is `ci`, one starting `sandbox:` or a descriptor carrying `sandboxId` / `sandboxDeliveryTarget` is `sandbox`, and anything else, including an absent or unknown origin, is `local`. `rollupUsage()` now returns a `byType` breakdown that partitions `total` like the other axes, the `usage_rollup` tool accepts `type` in `groupBy` and returns `byType`, and `agentproto usage` prints a `by type` section.

### Patch Changes

- bac5076: Accept bundled app tool IDs declared in `.agentproto/tools/` when validating `ui.tools`, matching runtime tool dispatch.
- 0b89c46: `cron_run` gains `wait` (default `true`): `wait: false` returns once the action is dispatched with `fired` and `sessionId`, leaving the observation and the ledger write in the background, and `fired: false` reports a run already in progress. An operator-stopped session is recorded with `reason: "stopped"` without counting as a job failure or auto-pausing. `cron_update` merges a partial action patch when its kind is unchanged. `POST /cron/:id/run` now also returns `fired` and `sessionId`, and `agentproto cron run` reports an already-running job instead of a stale result.
- 5fc930a: Handle transient launchd busy errors during daemon service reload and recover missing or busy launchd jobs on start/restart instead of reporting a false success or a misleading reinstall hint.
- ef2fd95: Run macOS daemon restarts from a detached helper so the launchd stop/start sequence survives the daemon tearing down its own session tree.
- cc2aa06: Make daemon reloads resilient to launchd's transient `5` (I/O error) as well as `37` (busy) with a bounded, growing back-off, and stop reporting a daemon `start` as successful when the only `/health` answer comes from the outgoing pid.
- be5c298: `daemon stop|restart|uninstall` no longer act on the registered service from another HOME (including an `AGENTPROTO_HOME` override): they stop only that HOME's own daemon, by pid, and `--force-service` can no longer cross HOMEs (it still overrides a port mismatch within the service's HOME). Each stop is traced in `daemon.log` with the requester (pid and parent command) and the HOME it targeted.
- eee4912: The tunnel server can report one entry per forwarded HTTP request (`onHttpLog`: method, path without query string, status, response bytes, duration, and whether it ended early), and the daemon writes it as one `[tunnel-http]` log line. It makes a dropped or slow pairing channel observable instead of guessed. No headers, query string or body are ever included.
- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [15775c0]
- Updated dependencies [92c7ad7]
- Updated dependencies [e0ae1b2]
- Updated dependencies [aa12bb3]
- Updated dependencies [eee4912]
  - @agentproto/model-catalog@0.21.0
  - @agentproto/auth@2.2.1
  - @agentproto/pairing-host@0.6.7
  - @agentproto/acp@0.17.5
  - @agentproto/inference-endpoint@1.0.20
  - @agentproto/secrets@2.6.1
  - @agentproto/sentinel@0.9.4
  - @agentproto/harness@4.5.6
  - @agentproto/sandbox-box@0.2.58
  - @agentproto/sandbox-computer@0.9.8
  - @agentproto/sandbox-e2b@0.12.9
  - @agentproto/sandbox-instabox@0.2.25

## 1.48.0

### Minor Changes

- 4697000: Add the Command Code ACP harness with API-key profiles, model selection, and session cost reporting.
- 5fb7885: Warn when worktree provisioning uses a shallow source checkout, and expose the source checkout shallow flag in worktree status output.
- 8429fab: Regular daemon worktree provisioning now starts sessions as soon as sources are ready and runs dependency installation and `worktree.setup` in the background through `worktreePreparation`. A failed dependency installation leaves `sources: ready`, exposes `deps: failed` with an actionable message, and no longer fails provisioning. Command-guard admission waits release the provisioning scheduler slot and re-acquire it before the guarded command runs.

### Patch Changes

- 1ff198e: App visibility: `app_catalog` marks builtin panels with `builtin: true` and hides the builtin `@agentproto/store` and `@agentproto/session-chat-widget` fallbacks once their native apps are installed; `app catalog` separates installed, available, and builtin entries and labels builtins; `app list` shows each app's version, source (local/git/bundle plus catalog URL), and available updates.
- 7e98419: Regenerate the embedded first-party app catalog from the published catalog, so a fresh offline install lists App Store 0.3.5 and Control Center (`@agentproto/session-chat` 0.1.29, featured) instead of the old session-chat id. `app_catalog` now reports `installedVersion` for every installed catalog entry. `agentproto setup` now preselects the App Store and Control Center explicitly (accepting the previous session-chat id), shows installed/available versions and update availability in app checks, and offers replacing an app installed under a replaced id with its successor.
- 16f9746: Sync documentation with the latest release: README and getting-started now describe harness CLI auto-install and interactive sign-in, credentials/auth docs document the Linux libsecret and keychain-file fallback, harness-upgrades and capability-matrix docs reflect the pinned `@opencode/cli` package, tool-modes docs list imported `<alias>/<tool>` targets, daemon docs describe PATH self-heal across platforms, and the collect README matches the new title-extraction order.
- 740bb3b: Add a dev-only `pair-any-verb.mts` script that drives arbitrary `agentproto <verb>` invocations (or raw HTTP requests) against a paired host's daemon through the existing pairing loopback bridge, without `pair exec`'s verb whitelist.
- f18e387: `agentproto setup` shows each app's own card in the install picker: the listing's description (first sentence), what it costs from `license`, and what it needs from the machine from `requires` (browser, filesystem, named secrets).
- Updated dependencies [13bf660]
- Updated dependencies [4697000]
- Updated dependencies [53436a9]
- Updated dependencies [480d6ce]
- Updated dependencies [58b0af5]
- Updated dependencies [480d6ce]
- Updated dependencies [5fb7885]
- Updated dependencies [8429fab]
  - @agentproto/model-catalog@0.20.0
  - @agentproto/acp@0.17.4
  - @agentproto/sandbox-e2b@0.12.8
  - @agentproto/worktree@0.29.0
  - @agentproto/harness@4.5.5
  - @agentproto/pairing-host@0.6.6
  - @agentproto/inference-endpoint@1.0.19
  - @agentproto/sandbox-box@0.2.57
  - @agentproto/sandbox-computer@0.9.7
  - @agentproto/sandbox-instabox@0.2.24

## 1.47.0

### Minor Changes

- bad9011: Every non-allow hooks rule on an imported MCP tool (`hold`, `gate`, `deny` and `approve`) now opens a pinned approval from the approvals engine instead of a plain pending permission (`requestToolPermission` is no longer reached by this seam): the request kind is `imported-tool:<alias>/<tool>`, it carries the target and its `approver`, so it appears in `GET /approvals`, is delivered through `approvals.routing`/REACH, and can be decided from the same surfaces as every other engine approval. A `deny` hooks rule at this seam is a human decision, not a silent refusal (the hard refusals stay the deny grants and the action gate's `deny` verdict). The `tools.modes` per-target table now accepts the imported target `<alias>/<tool>`: a line wins over the hooks rules (`auto` runs with nothing opened, `approve` asks through the engine with the line's `approver`, `bypass` runs without a prompt or a verdict, journalled on the action gate, and binds to the daemon's owner only). The action gate's `ask` verdict on a classified effectful call (or in `enforce`) forces an engine approval in every mode but `bypass`, even when no hooks rule matches.
- 7043093: Choose apps from the public catalog during setup, with the App Store selected by default and linked from the final Next screen.
- 7e82e32: Add an isolated sudo approval authority that creates verified Telegram cards and persists a single short-lived signed ticket per consumed decision.
- 6fa71eb: Add typed WinGet machine package requests, status lookup, and fail-closed routing to configured paired hosts.

### Patch Changes

- cb52ebb: Extend the daemon PATH self-heal beyond macOS: the login-shell probe is platform-aware (`cmd /c echo %PATH%` and `;`-separated entries on Windows, `$SHELL -lc` with a `/bin/sh` fallback on Linux), the Windows launcher gets its `set "PATH=..."` line refreshed on `daemon start`/`restart`, and the Linux pidfile fallback passes the fresh PATH in the detached serve's env.
- 8031e53: Reject unwritable daemon workspaces and use a safe default working directory for the installed daemon service.
- 10f3c9c: Add a Linux secret store: libsecret via `secret-tool` when a Secret Service is reachable, with a 0600 file fallback under `~/.agentproto/keychain-file/` for headless hosts (plus a one-time notice). `activeSecretBackend()` reports the resolved backend and `agentproto doctor` surfaces it in preflight.
- d718a5d: Restrict pair exec to supported remote session commands and preserve working directories for the paired daemon.
- e4825b0: Guide Windows setup through Claude Code installation and subscription sign-in. Show the client confirmation code and probe the rendezvous with a valid WebSocket route.

  Install the Claude Code and OpenCode CLIs through their harness install commands and offer interactive sign-in.

- 7b0ff7a: Recognize the Windows Startup launcher in doctor and setup when Task Scheduler registration is unavailable.
  The Startup launcher now runs the daemon without a visible console. Running daemon install or setup can replace an older launcher.
- Updated dependencies [44f0b6c]
- Updated dependencies [1f81d2d]
- Updated dependencies [5afa66e]
- Updated dependencies [10f3c9c]
- Updated dependencies [0a6d9f8]
- Updated dependencies [cb3b290]
- Updated dependencies [1de6db6]
- Updated dependencies [0831b96]
- Updated dependencies [2175136]
- Updated dependencies [c2c4620]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/model-catalog@0.19.1
  - @agentproto/pairing-host@0.6.5
  - @agentproto/secrets@2.6.0
  - @agentproto/acp@0.17.3
  - @agentproto/auth@2.2.0
  - @agentproto/driver@0.5.0
  - @agentproto/app@2.11.0
  - @agentproto/worktree@0.28.0
  - @agentproto/inference-endpoint@1.0.18
  - @agentproto/apps@0.30.2
  - @agentproto/workspace@2.0.6
  - @agentproto/sandbox-box@0.2.56
  - @agentproto/sandbox-computer@0.9.6
  - @agentproto/sandbox-e2b@0.12.7
  - @agentproto/sandbox-instabox@0.2.23
  - @agentproto/adapter-browser@0.9.11
  - @agentproto/workflow-loader@0.2.15

## 1.46.0

### Minor Changes

- de1279c: One rule for app share links: a paired device's permanent `/d/<route>/apps/<app>/ui/…` route wins, a tunnel is only the fallback (`app_link_mint`, `resolveAppShareLink`); `app_tunnel` refuses a silent ephemeral `*.trycloudflare.com` URL and flags an explicitly chosen quick tunnel as unstable; `[[app: Label | appId | path]]` markers parse into chat buttons; new `agentproto tunnel access-health` probe with a relogin hook for an expired Cloudflare Access login; the pair page attempts QR-less recovery before ever declaring a phone unpaired.
- 4866f30: App tool calls run under a user-set execution mode, resolved per call from the daemon config's `tools.modes` record: `auto` runs without a prompt while the action gate still decides, `approve` asks through the approval engine, `bypass` runs without a prompt and ignores the action gate's ask verdict (an explicit deny still applies). A TOOL.md can declare the action it performs (`metadata["agentproto.action"]`), which registers the action in the action gate's registry; a user pin then applies per tool (`app:<appId>/<toolId>`) or per action (`action:<action>`). A settings line may add `approver` (`human` by default, `agent` or `any`), which only rides on `approve` and is written onto the approval request; nothing reads it yet, so it changes no behavior. `human` remains accepted as a deprecated alias of `approve`: reads normalize it to `approve` with approver `human`, and both write surfaces store `approve`. New MCP tools (`tool_modes_get`, `tool_modes_set`) and a new `agentproto tool-modes` command (`set` takes `--approver` on `approve`) manage the pins.
- f51ac94: The REACH router now delivers approvals through `approvals.routing`: a line announces on its channels, in line order, until one acknowledges, and the legacy single-channel walk (`telegramApprovalCards` card posting, the whole-route fallback) only applies when no line fixes the channels. Every field of a line resolves on its own: the first line on the ladder (exact tool line, the declared action's line, the longest matching prefix, the app default, the owner's global `default`) that writes a field fixes it, so a line may pin only the mode, or only the channel. An explicit `channels: []` pins the session chat surface only; when no line fixes any channel, the delivery falls back to the whole `reach.routes.owner` route. A channel that never acknowledges emits `reach:undelivered` and the request stays `pending`, and an `onUndelivered: "deny"` line refuses it once no channel has acknowledged past the delivery floor (60 s, decision channel `undelivered`; a delegate session of an `approver: "any"` request that already received the ask counts as an acknowledgement). `approval_routing_explain` and the CLI report, per resolved field, the level that fixed it.

  The request's `approver` now steers the delivery: `human` announces on the line's channels; `agent` never announces over a channel — the ask is delivered, as a daemon message in the inbox, to the live sessions whose launch operator holds an `approval:decide` grant over the request's target (the same check `decideByDelegate` applies, re-read per delivery); `any` does both, the first decision wins and an announced card closes on it. Nothing falls back to a more permissive mode: an `agent` approval with no reachable delegate stays pending until it expires. `approvals.permissionTelegramTools` (harness permissions) is untouched.

- 688654b: Add the operator path for `approvals.routing` (U-4b). Over HTTP, the daemon now serves `GET /approvals/routing`, `GET /approvals/routing/explain/<target>` and `POST /approvals/routing/<target>` (set or unset one line): the write route is gated by the daemon's per-boot bearer token, re-validates the whole table with the load-time validator (channels refused on a `bypass` target, an absent channel warned and dropped), applies hot, and appends one hash-chained audit event (`approval.routing_set` / `approval.routing_unset`) naming the principal, the target and the previous and next line.

  Over MCP, a read-only `approval_routing_explain` tool answers, for one target, the line that answers, the priority level that gave it, the resolved channels and hints, and the table's warnings. There is no MCP tool that writes the table: `config_set` still refuses the key, and the operator writes through the new CLI, `agentproto approvals routing ls|get|set|unset|explain <target>` (`--principal` rides on every sub-verb, `owner` by default).

- cae884d: **Default change:** `POST /sessions/:id/handoff` now stops the source session unless `keepSource: true`.

  `sessions handoff` (CLI and `POST /sessions/:id/handoff`) now goes through `performSessionHandoff`: the source session is stopped once the new one runs (`--keep-source` to keep it), crons are re-pointed and orchestrator scopes transferred. The original spawn request (skills, secrets, model policy, tool filters, budgets, restart policy, orchestrator) is stored on the session and replayed on the successor, MCP servers from the source harness's own config are carried when the target harness accepts them (otherwise listed as warnings), and sandbox, browser and cloud sessions are refused with a pointer to `sessions migrate`.

- cd6e0fd: External sessions (a Claude Desktop chat or a plain `claude` CLI running the `agentproto hook pr-stamp` hook) now get the PR sentinel auto-link: the hook records the PR they opened on the daemon through a new `POST /sessions/:id/opened-prs` route, which arms the same `sentinel.autoWatchPrs` watch a daemon-spawned session gets. The touch and opened-prs route handlers moved to `packages/runtime/src/http/external-session-routes.ts`, keeping `http-server.ts` under its freeze baseline.
- c51b9e0: Modes table for `policy:` tool approval classes. A `tools.modes` pin on a new `policy:<name>` target applies to every app tool whose `approval` field references that policy, and the pinned mode wins over the approval policy's own answer: an `approve` (or deprecated `human`) pin asks through the approval engine even when the policy allows, a `bypass` pin runs without a verdict even when the policy would ask (an explicit `deny` verdict from the action gate still applies), and an `auto` pin runs without a prompt before the policy is consulted at all — a policy that would `deny` is not evaluated, only the action gate's deny applies. Pins are operator-only, so this is the operator's own decision.

  With no pin, the policy's answer governs as before — provided a policy is supplied. Visible change: a `policy:<name>` tool no longer fails with `approval policy ... is not configured` when none is supplied. The daemon now supplies `defaultToolApprovalPolicy` (it answers `approve`, the daemon ships no policy engine yet) at every approval site, so the same call previously refused outright now asks for a human approval and never runs without one. A caller passing no policy at all still gets the fail-closed refusal. `tool_modes_get`/`tool_modes_set` and `agentproto tool-modes` accept the `policy:` target.

- e3f1d04: Allow host-configured worktrees to start a session once sources are ready while dependencies and TypeScript outputs prepare in the background. Expose preparation status in session views and add `agentproto worktree wait` for dependent commands.

### Patch Changes

- 8fce9f2: Cron one-shots no longer jump a year, declared routines whose job vanished are re-registered and reported, and orphans get a safe operator-only stop path.

  - A persisted ONE-SHOT job whose `nextRunAt` already passed is no longer "advanced" to the next cron occurrence — for a yearly date (`0 10 24 12 *`) that meant the same date a year later, so the reminder silently never fired. `planMissedFire` keeps a recent miss due (it fires once on the first tick) and retires an old or opted-out one as `missed one-shot scheduled for …`, never re-arming it.
  - The routine reconcile records the ids that had a live cron job in `~/.agentproto/routine-jobs.json`; when a declared routine's job is missing on the next pass (a lost job file, a manual delete, a restart that dropped it) it is re-registered and reported in `reRegistered`, the daemon emits a `heartbeat-error` alert, and a periodic (5 min) reconcile keeps it from staying offline. Previously only boot reconciled, silently.
  - `agentproto host reap-orphans` (and `POST /host/orphans/reap`) is the operator-only, whitelist-based way to stop agentproto-owned orphans (ppid 1, a gone session's adapter-config dir / worktree in argv or an `AGENTPROTO_SESSION_ID` marker in env) that `host stop-process` refuses as `not-in-session`. A dry run lists the plan; `--apply` requires a reason and the exact root pids, which are re-checked against a FRESH attribution before any signal (a process since claimed by a live session is refused). SIGTERM then SIGKILL after the grace, every attempt logged.

- c4c2842: Move the runtime HTTP transport modules into an `http/` folder; imports updated, no behaviour change.
- 47e0e0f: Add a Mistral quota reader: `quota status` now reports the monthly coding-agent and API budgets (`vibe-month`, `api-month`) of Mistral API-key profiles from the billing budget endpoint, with the amount used, the cap, the currency and the reset date. Refresh the Mistral model list and prices: add the models now served (including `mistral-large-4-0`, `zai-glm-5-4`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017` and the Voxtral transcribe and text-to-speech 3 models) and drop the ids Mistral no longer lists. Mistral prices now come from the public La Plateforme price list (OpenRouter only for ids it does not carry), every alias is priced as the model it bills as, and the models served under the Vibe budget carry `subscriptionIncluded: ["mistral-vibe"]`. The retired Devstral placeholder rows are gone. The `mistral-vibe` harness now declares the models Vibe's own catalog offers (read by catalog-sync from `/v1/model-catalog?surface=vibe-code`, with their list price and cost relative to Mistral Large 4) instead of a hand-written list. A bare model id the catalog does not know yet is now accepted by a profile's allow-list when the requested route is the profile's own endpoint, so a model newer than the running build no longer needs a vendor prefix.
- 49be9ee: Internal reorganisation: the app modules of the runtime source move into an `apps/` folder and the deep imports that pointed at them are updated. No behaviour or public export change.
- a11aa6f: Internal reorganisation: the orchestration and automation modules of the runtime source move into `orchestration/` and `automation/` folders, the deep imports that pointed at them are updated, and the package docs that cite those paths follow. No behaviour or public export change.
- c2bcc0c: Move the runtime session cluster into `sessions/`, `spawn/` and `lifecycle/` folders; imports updated, no behaviour change.
- 954ec48: Group the runtime's tool framework into `tools/` and its authorization model into `permissions/`. Pure move: no behaviour change, no shim at the old paths; the internal import paths in the CLI, the Claude Code adapter and two reference docs follow the new locations.
- 9ee5ef9: A WORKFLOW.md is orchestration only. `entry`, `runtime` and `requires` on the manifest are now deprecated aliases: still accepted, with a warning. `code`, `run`, `runner`, `secrets` and `network` on the manifest are rejected with a message naming the DRIVER field to use. Migration for authors: move runner, secrets and egress settings from the manifest to the DRIVER of each tool step (`driver.runner`, `driver.auth.ref`, `driver.network.egress`), and declare the step graph in the manifest instead of `entry`. `app validate` also rejects a manifest that mixes the legacy form with manifest-level `secrets`, `network`, `run` or `code`. `reconcileEntry` now names a step present on only one side.
- 97e295f: Sessions that start from prepared sources are reclaimed on exit again, once their background preparation has stopped. An opted-in `sourcesFirst` that cannot apply (dependency or clone settings, committed setup hooks) now says so in the setup output. The agent tool doc mentions `worktreePreparation` and `agentproto worktree wait`.
- Updated dependencies [878e09b]
- Updated dependencies [a71f4e2]
- Updated dependencies [e32bf25]
- Updated dependencies [c4c2842]
- Updated dependencies [47e0e0f]
- Updated dependencies [2389830]
- Updated dependencies [f14cc9f]
- Updated dependencies [40456cc]
- Updated dependencies [5617083]
- Updated dependencies [49be9ee]
- Updated dependencies [8990513]
- Updated dependencies [a11aa6f]
- Updated dependencies [c2bcc0c]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
- Updated dependencies [97e295f]
- Updated dependencies [e3f1d04]
  - @agentproto/app@2.10.3
  - @agentproto/driver@0.4.9
  - @agentproto/sentinel@0.9.3
  - @agentproto/sandbox-e2b@0.12.6
  - @agentproto/inference-endpoint@1.0.17
  - @agentproto/model-catalog@0.19.0
  - @agentproto/worktree@0.27.0
  - @agentproto/apps@0.30.1
  - @agentproto/app-client@0.7.3
  - @agentproto/workflow-loader@0.2.14
  - @agentproto/sandbox-box@0.2.55
  - @agentproto/sandbox-computer@0.9.5
  - @agentproto/sandbox-instabox@0.2.22

## 1.45.0

### Minor Changes

- ae89f12: New subpaths `@agentproto/cli/daemon-tool-names`, `/cloudflare-tunnel-engine`, `/app-install-offline`,
  `/app-data-plan` and `/decision` (`decide`, `parseDecisionPolicy`). They re-export the matching runtime
  entry points and the decision primitive, with self-contained type declarations, so a consumer of these
  no longer needs a direct `@agentproto/runtime` dependency. The runtime subpaths are unchanged.
- 13c8a86: The `sessions` table now reads the shared session status classifier. Output changes: a session with passive waits shows `◐` and a `waits: <label> +N` suffix, an idle session flagged as awaiting input shows `?` and `idle-awaiting`, a session with pending background tasks and no wake-up path shows `◌` and `bg-unwatched`, a silent turn shows `stalled`, and the table ends with a totals line computed by `countSessions`.
- c36f4ef: `agentproto mcp-bridge --ensure-daemon` and `agentproto mcp-app <appId> --ensure-daemon`: launch `agentproto daemon start` once (detached, file lock, no second daemon on a healthy port) when `GET /health` fails; `mcp-app` waits up to 20 s at the first tool call, then returns a clear error.
- ad4c471: Repo maintenance and session gc, three changes:

  - `maintain_run` takes `models` (`review.small` / `review.large` -> model or `{ model, profile? }`) and `agentproto maintain` takes `--review-model-small`, `--review-model-large` and `--review-profile`: the reviewer models go in at the workflow's `input` layer, so they win over a repo's `agentproto.json` `models` pin. When such a pin (or the daemon config `models`) masks a requested `reviewPreset`, `model_roles` returns `presetShadowed`, `maintain_run` lists it per repo, the CLI prints it and the run's report says so. The maintain workflow gains `reviewProfileSmall` / `reviewProfileLarge` inputs.
  - `workflow_run_file` takes `concurrencyGroup` + `concurrencyLimit`: runs over the cap are created at once with the new run status `queued` and start oldest first as running ones end (cancellable; a daemon restart fails them). Every maintain run uses the `maintain` group with config `maintain.concurrency` (default 2), so `maintain_run { all: true }` no longer starts every repo at once.
  - `session_gc` takes `wait: false` / `waitMs` and answers with a `jobId`, polled with the new `session_gc_status`. Archive mode no longer re-archives rows that are already archived.

- 4d6b4c5: Repo maintenance survives restarts, partial failures and stale clones.

  - `branch_gc` without `base` fetches the remote first, then compares against its default branch (`origin/HEAD`, else an existing `origin/main` or `origin/master`); a repo with none fails with a clear `no base` reason (`BranchGcBaseUnresolvedError`) instead of a raw `rev-parse` error.
  - `branch_gc` holds every `remote` ref (`stale-remote-refs`) when the base remote's fetch failed, or was skipped (new `fetch: false` / `--no-fetch`) and FETCH_HEAD records no fetch of that remote within `maxFetchAgeHours` (default 24, also `--max-fetch-age-hours`). The plan reports it in `remoteFreshness`, and apply re-checks it before any upstream delete.
  - The `maintain` workflow keeps going when the branch or checkpoint plan fails (e.g. a refused `ls-remote origin`): the worktree gc and the report still run, the dependent verify/apply calls are skipped, and the report opens with a "Partial failures" section (also the run output's `failures`).
  - Workflows can set `resumeOnRestart: true`; the runner retries a run of such a workflow that a daemon restart interrupted at the next boot (completed steps replay from the journal). `maintain` opts in.

### Patch Changes

- 2e32e63: Command guard: heavy local commands now queue on host health and machine-wide slots instead of only being refused.

  - Host health in the shim: besides the host guard marker and the 1-minute load, memory exhaustion (swap and available RAM both past `HOST_MEM_PRESSURE_LIMITS`, the limits `agentproto host health` grades `mem pressure` CRIT on) counts as saturated. The shim measures it itself with the parsers `host_load` uses (`hostMemoryParsers`), and fails open.
  - Queue: in `active` mode a heavy command on a saturated host, or with every slot taken, waits (one stderr line naming the reason and the holders), re-checking health, up to the max wait, then exits 1. N slots machine-wide through the same crash-safe lock `pnpm gate` uses (`machine-slots.mjs`). Settings: `AGENTPROTO_COMMAND_GUARD_SLOTS` / file `slots` (default 2), `AGENTPROTO_COMMAND_GUARD_MAX_WAIT` / file `max-wait` (seconds, default 480). The journal records the slot, wait seconds, swap and RAM.
  - Coverage: shims for `npx`, `turbo`, `tsup`, `tsc` and `vitest` besides `pnpm`, `npm`, `yarn`, including `npx` / `pnpm exec` / `pnpm dlx` forms. Scoped work stays light. A command under an admitted one passes without a slot, by env marker or by an ancestor that holds a slot (turbo strict env).
  - Worktree `depsCmd` and `setup` hooks launched by the daemon run with the command guard PATH and the session id (`commandGuardHookEnv`; new `env` on the provision request and the provision context).
  - Fix: the shim never picks a `*/.agentproto/heavy-gate/bin` entry as the real binary (that shim hands back to the guard, so the two exec each other forever). In tests, `ensureCommandGuardShims` refuses to write outside a temp dir.

- d03e8db: `agentproto maintain --all` and `maintain_run`: keep one checkout per `origin` (normalised to `host/owner/repo`, SSH aliases folded). A named repo wins, then a registered workspace, then the most recent `FETCH_HEAD`; the other clones are listed in `skipped` as `clone-of:<repo>` instead of being reviewed (and applied) from stale remote refs.
- e5163eb: Pairing: standing rendezvous sockets now send a keepalive ping (a socket that misses two pongs is terminated and re-dialed), a socket the broker closes on arrival (`token_in_use`) is logged, and `agentproto pair reconnect` (`POST /pairings/reconnect`) re-dials the loops of offline pairings without restarting the daemon.
- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- 0097ac5: `sessions restart` types its descriptor input as the slice it reads instead of casting a placeholder to a full session descriptor. No behavior change.
- 7dd0eec: Internal: the account, profile, quota and usage modules of the runtime move into an `accounts/` folder. Files are moved, imports repointed, behaviour unchanged.
- 7e0840e: Rename the official session-chat app to `@agentproto/session-chat` ("Control Center") with a transition that keeps `@agentik/session-chat` accepted. A small `RENAMED_APPS` table (old id to new id, with `canonicalAppId`, `appIdAliases`, `isSameApp`, `resolveInstalledAppId`) is exported by `@agentproto/apps` and re-exported by the runtime. `/apps/<either id>/ui` (and its assets, manifest, icons and tool-call route) serve the installed app whichever id it is installed under, and an AIP-53 link token minted for one id is accepted for the other, and for nothing wider. The "is the Control Center installed" checks (remote phone link, agent_start launch card, builtin panel, onboarding, VS Code) accept both ids. Catalog entries gain an optional `replaces` (one id or a list): `app_updates` offers the entry to an app installed under a replaced id (the update carries `replacedBy`), `app_catalog` lists the field, and `catalog verify` checks it.
- 3ca5f29: Unify session status classification in a pure, browser-safe module. New subpath `@agentproto/runtime/session-status` exports `fineStatusFor` (14 fine statuses), `presenceOf`, `sectionOf`, `presenceFor`, `countSessions`, `deriveChildrenBusy`, `FINE_STATUS_RANK`, `busierFineStatus`, `isOlderThan` and `isOutcomeCompleted`, with no `node:` imports. `session-presence` becomes a facade over it (same exports plus `resolveAttentionDelaySec`).

  Behaviour changes in `presenceFor` (and so in the CLI sessions table and the editor tree): `awaitingInput` without a derived question reads quiet (a held permission stays attention); `pendingBgTasks` alone reads quiet instead of tending; live `backgroundTasks`, a non-empty `waitingOn` with a target or deadline, and an idle session with `watchers` read tending; a busy session with `stalledSinceMs` (or silent for 10 minutes with nothing pending) reads attention; a `running` row with `processAlive: false` reads attention.

  The CLI sessions table now derives its presence input type from the runtime `SessionStatusInput`, so every field the classifier reads is part of its contract (type-only change).

- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- 6b2ec6a: `worktree_gc` plans finish on large repos. The precious-ignored mtime walk no longer follows symlinks, skips artifact directories and caps the entries it visits; `planGc` classifies each worktree under a deadline (`worktreeTimeoutMs`, default 180 s) that kills its git/gh children, and a worktree that times out or errors is planned `hold` with `holdReason: "classify-failed"` and the reason in `holdDetail`. `gh` calls, GitHub REST requests and PR-head fetches now time out. `worktree_gc_status` and `GET /worktrees/gc/jobs/:id` report `progress` (`done`/`total`) while a job runs.
- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [2e32e63]
- Updated dependencies [3852d25]
- Updated dependencies [50bf215]
- Updated dependencies [4200dbc]
- Updated dependencies [ad4c471]
- Updated dependencies [7d659d2]
- Updated dependencies [4d6b4c5]
- Updated dependencies [386d931]
- Updated dependencies [f2a780e]
- Updated dependencies [e5163eb]
- Updated dependencies [f60fb39]
- Updated dependencies [7e0840e]
- Updated dependencies [9b14e0b]
- Updated dependencies [eac371a]
- Updated dependencies [6b2ec6a]
  - @agentproto/model-catalog@0.18.0
  - @agentproto/worktree@0.26.0
  - @agentproto/apps@0.30.0
  - @agentproto/provider-kit@0.8.0
  - @agentproto/inference-endpoint@1.0.16
  - @agentproto/harness@4.5.3
  - @agentproto/acp@0.17.2
  - @agentproto/secrets@2.5.1
  - @agentproto/workspace@2.0.5
  - @agentproto/pairing-host@0.6.4
  - @agentproto/app-client@0.7.2
  - @agentproto/driver@0.4.8
  - @agentproto/sandbox-e2b@0.12.5
  - @agentproto/workflow-loader@0.2.13
  - @agentproto/app@2.10.2
  - @agentproto/adapter-browser@0.9.10
  - @agentproto/sentinel@0.9.2
  - @agentproto/sandbox-box@0.2.54
  - @agentproto/sandbox-computer@0.9.4
  - @agentproto/sandbox-instabox@0.2.21

## 1.44.2

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [f6d0d13]
- Updated dependencies [ef061cb]
- Updated dependencies [ba7ad47]
- Updated dependencies [3ebb25e]
  - @agentproto/secrets@2.5.0
  - @agentproto/model-catalog@0.17.6
  - create-agentproto-app@0.5.0
  - @agentproto/sentinel@0.9.1
  - @agentproto/acp@0.17.1
  - @agentproto/pairing-host@0.6.3
  - @agentproto/sandbox-box@0.2.53
  - @agentproto/sandbox-computer@0.9.3
  - @agentproto/sandbox-e2b@0.12.4
  - @agentproto/sandbox-instabox@0.2.20
  - @agentproto/inference-endpoint@1.0.15

## 1.44.1

### Patch Changes

- 0994a9b: Sync stale documentation with the latest release: claude-code default model `claude-sonnet-5-5`, the `jury` CLI verb and MCP tools, `conversation_*` tools, `app_run` bundles, and the app-client `sendMessage` / `canDraftMessage` API.
- Updated dependencies [4615d68]
- Updated dependencies [0994a9b]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0
  - @agentproto/app-client@0.7.1
  - @agentproto/acp@0.17.1
  - @agentproto/pairing-host@0.6.2
  - @agentproto/apps@0.29.4
  - create-agentproto-app@0.4.2
  - @agentproto/sandbox-box@0.2.52
  - @agentproto/sandbox-computer@0.9.2
  - @agentproto/sandbox-e2b@0.12.3
  - @agentproto/sandbox-instabox@0.2.19

## 1.44.0

### Minor Changes

- fcc7e99: Jury host in the daemon: `jury_run`, `jury_status` and `jury_cancel` run a `@agentproto/jury` jury with each juror as a child session (executor role, read-only, no worktree) kept for the whole run, so the reveal and the debate are follow-up prompts in the same session. A named jury, the per-profile ceiling on simultaneous jurors (2 by default) and the batch spending ceiling come from `~/.agentproto/juries.json`; a Claude juror routed through OpenRouter and a private subject sent to a juror whose exposure is not allowed are refused before anything is sent. Runs keep a journal on disk, a daemon restart marks a running jury `interrupted`, and `jury_run` with `resume` continues from the last complete round. The review host's shared pieces (preset resolution, OpenRouter check, wallet cooldowns, transcript read) moved to a shared module the review keeps using. New CLI verb: `agentproto jury run|status|cancel`.

### Patch Changes

- c64c93a: A daemon started with its own `AGENTPROTO_HOME` (a test daemon, a second install) no longer reads or writes the default `~/.agentproto`. Every state path (sessions, sandbox ledger, workspaces and their `RULES.md`, brain ingestion inputs, config, credentials stores, worktree state, the `~/.agentproto/...` defaults of `memory.root`, `sessions.eventsDir`, `apps.dataRoot`...) now derives from one resolved home (`agentprotoHome()`, exported as `@agentproto/runtime/agentproto-home`). The deliberate sharing of other tools' own config and credentials under the user's home (`~/.claude`, `~/.codex`...) stays read-only and is listed explicitly in the isolation test.
- b37c62f: Widen `check-private-names` to guard operator access-profile names and private
  app names, and neutralize the examples, tests and shipped defaults that leaked
  them. The guard's exception list now also accepts dated entries with a reason,
  for a real functional datum that cannot be renamed.
- Updated dependencies [b56dc35]
- Updated dependencies [c64c93a]
- Updated dependencies [af50e41]
- Updated dependencies [d0dd0df]
- Updated dependencies [6feca8c]
- Updated dependencies [b37c62f]
- Updated dependencies [57ee077]
- Updated dependencies [e24c060]
  - @agentproto/acp@0.17.1
  - @agentproto/auth@2.1.4
  - @agentproto/inference-endpoint@1.0.14
  - @agentproto/worktree@0.25.2
  - @agentproto/app-client@0.7.0
  - @agentproto/model-catalog@0.17.5
  - @agentproto/harness@4.5.2
  - @agentproto/apps@0.29.3
  - @agentproto/usage-presets@0.1.4
  - @agentproto/pairing-host@0.6.1
  - @agentproto/secrets@2.3.2
  - create-agentproto-app@0.4.1
  - @agentproto/sandbox-box@0.2.51
  - @agentproto/sandbox-computer@0.9.1
  - @agentproto/sandbox-e2b@0.12.2
  - @agentproto/sandbox-instabox@0.2.18

## 1.43.1

### Patch Changes

- c921665: `POST /sessions/:id/restart` (and so `agentproto sessions restart <id>`) now restarts a session the daemon's in-memory registry no longer holds, from its disk sidecar (`sessions/<id>/index.json`) and the conversation link index, instead of answering "no session found". The adapter conversation is resumed. The sidecar now also records the spawn settings a restart needs (posture, effort, harness, context profile and continuity, access profile reference, keep-alive, command sandbox, permission hold, prompt allow-list, adapter conversation id and config dir, and the mount names only, never their env or header values). The response carries `coldRestore: { from: "disk", notRestored: [...] }` naming what the disk could not give back (mounts always; the other settings for a sidecar written before this change), and the CLI prints it. A session on disk with no recorded conversation id answers `409 cold_session_not_resumable`; a session unknown everywhere still answers 404.
- Updated dependencies [af78dae]
- Updated dependencies [0b08d37]
- Updated dependencies [1a092d4]
- Updated dependencies [6a8970b]
- Updated dependencies [aed5434]
  - @agentproto/model-catalog@0.17.4
  - @agentproto/sandbox-computer@0.9.0
  - @agentproto/apps@0.29.2
  - @agentproto/worktree@0.25.1
  - @agentproto/inference-endpoint@1.0.13
  - @agentproto/sandbox-box@0.2.50
  - @agentproto/sandbox-e2b@0.12.1
  - @agentproto/sandbox-instabox@0.2.17

## 1.43.0

### Minor Changes

- 151bc76: Delete revoked pairings outright.

  - `PairingRegistry.revoke(idOrName, { force: true })` keeps no tombstone; on an already revoked pairing it deletes the tombstone. New `purgeRevoked(idOrName?)` drops one or every tombstone at once. Either way the rendezvous connections the tombstone kept open close immediately.
  - Daemon: `DELETE /pairings/:fingerprint?force=1` and `POST /pairings/purge-revoked` (`{ target? }`); the `pair_revoke` tool takes `force`.
  - CLI: `agentproto pair revoke <fp|name> --force` and `agentproto pair purge --revoked [<fp|name>]`.

### Patch Changes

- dcb57e2: Warn when an app declares a `data` block but none of its scripts read `AGENTPROTO_APP_DATA_DIR`.

  An app whose scripts compute their own data folder keeps writing to the old place after its data dir is relocated. `agentproto app validate` now reports a warning for it, and `app_install` adds it to the install warnings. Nothing is blocked; apps without scripts are not flagged.

- 0d044d0: Internal refactor: move the Linux (systemd --user / pidfile fallback) branch of `agentproto daemon` into `commands/daemon/linux.ts`. No behavior change.
- 061b644: Internal refactor: move the Windows (Task Scheduler / Startup-folder fallback) branch of `agentproto daemon` into `commands/daemon/windows.ts`. No behavior change.
- 5a4953d: Clearer messages on a first run.

  - A daemon error is printed as its message, with the error code and HTTP status on a second line, instead of the raw `HTTP 500: {"error":…}` JSON body. `--json` output is unchanged.
  - The missing-credential error for claude-code lists the two ways to fix it (subscription or API key) with the exact commands, in order.
  - `agentproto` with an unknown argument prints the error and points to `agentproto --help` instead of the full usage. The usage starts with a short "New here?" block naming `agentproto setup` and `agentproto doctor`.
  - `agentproto install <unknown slug>` prints the known adapters instead of a stack trace.
  - `agentproto adapters list` no longer warns about the browser adapters that ship with the CLI.
  - `doctor`, `setup` and `auth discover` no longer print the macOS `security: … could not be found in the keychain` line when no Claude Code login exists.
  - `agentproto auth --help` says what the verb manages (provider API keys, auth profiles, host login) and opens with the two first-run credential commands. A test checks that `--help` on every `auth profile` sub-verb prints before any stdin or keychain read.
  - `agentproto install <adapter>` ends with "Next:" lines (`agentproto serve`, `agentproto auth --help`, `agentproto doctor`) and, for claude-code, warns when `claude` is not on PATH with the same fix command as `doctor`.
  - `agentproto setup`: when the first-run test session is not offered, the "First run" step says why (no harness ready) and gives the fix, instead of "Nothing to change automatically here".
  - The credential hints of `agentproto run` and `agentproto adapters list` give the same commands as the missing-credential error, instead of `claude setup-token` alone.

- 4eb30cc: Internal refactor: move the `AGENTPROTO_JOIN` box-side wiring and the rendezvous dialer of `agentproto serve` into `commands/serve/join.ts`, and its env-over-config interval resolvers into `commands/serve/env-resolvers.ts`. No behavior change.
- 69fee68: Internal refactor: move `agentproto sessions mirror` and the interactive session attach (SSE and PTY) into `commands/sessions/attach.ts`. No behavior change.
- 2247c4f: Internal refactor: move the `agentproto sessions --watch` dashboard pane rendering (sidebar, DETAIL pane, ANSI width helpers) into `commands/sessions/detail-render.ts`. No behavior change.
- 5485e7c: Internal refactor: move `agentproto sessions export` and `agentproto sessions story` into `commands/sessions/export.ts`. No behavior change.
- 52b98c7: Internal refactor: move `agentproto sessions checkpoint`, `handoff` and `migrate` into `commands/sessions/handoff.ts`. No behavior change.
- 618527a: Internal refactor: move `agentproto sessions restart` and the dashboard inline restart into `commands/sessions/restart.ts`. No behavior change.
- 7d99102: Internal refactor: move the `agentproto sessions` list-table and status-badge rendering into `commands/sessions/table.ts`. No behavior change.
- a1a7d6a: Internal refactor: move `agentproto sessions wait` (single, multi-session and policy waits) into `commands/sessions/wait.ts`. No behavior change.
- cfec9e3: Rewrite the README quick start: one first-run path from `npm i -g @agentproto/cli` to a first session.

  The README now lists the prerequisites (Node 20.9 or newer, and the `claude` binary, which `agentproto install claude-code` does not install), puts `agentproto setup` and `agentproto doctor` first, and gives the exact commands that give claude-code a credential (an API key with `agentproto auth provider set anthropic`, or a Claude subscription through `defaults.harnesses.claude-code.auth`). The verb table matches `agentproto --help` again: `plugins` is gone, `adapters`, `doctor`, `harness`, `remote`, `devices` and `help` are listed.

- 564fb76: Add direct tests for the `agentproto doctor` hook-PATH check (`commands/doctor-hook-path.ts`): the login-shell lookup success, the warn path with an export line and an absolute-path proposal, the warn path when the binary resolves nowhere, quoting of paths with spaces, and the no-settings / no-bare-hook-command short circuits. Test-only.
- Updated dependencies [dcb57e2]
- Updated dependencies [a9c5361]
- Updated dependencies [5a4953d]
- Updated dependencies [151bc76]
- Updated dependencies [4d43dd6]
- Updated dependencies [a27d228]
  - @agentproto/app@2.10.1
  - @agentproto/model-catalog@0.17.3
  - @agentproto/harness@4.5.1
  - @agentproto/pairing-host@0.6.0
  - @agentproto/sentinel@0.9.0
  - @agentproto/apps@0.29.1
  - @agentproto/inference-endpoint@1.0.12

## 1.42.0

### Minor Changes

- e1e85fc: AIP-53 lot A7: the `data` block and its DATA.md dictionary.

  `@agentproto/app` reads and validates the new `data` keys (`dictionary`, `config { example, file }`, `seed`, `enforce`), parses the DATA.md `entries` header (top-level `path` + `durability: durable | cache | secret`) and exposes the matching helpers. `@agentproto/runtime` refuses a NEW install whose declared `data` block has no readable dictionary (an already-installed app keeps its installation with an alert), reads the dictionary at write time (`enforce: warn` logs and reports a warning, `strict` refuses an undeclared top-level entry), never returns a `secret` entry from `app_data_read`, and copies `data.seed` into the data dir at first initialization without overwriting on replay. `@agentproto/cli` applies the same dictionary rule in `app validate`. The `create-agentproto-app` trame template ships its dictionary at `.agentproto/DATA.md` with the new `entries` header.

- 7c95652: Restore compatibility with app installations that predate the AIP-53 data markers. The daemon's own default data root (`~/.agentproto/app-data`) and default state root (`~/.agentproto/app-state`) no longer require a root marker for a never-initialized app: an existing install there is served in legacy mode instead of being refused `APP_DATA_UNAVAILABLE`. The exemption is narrow - a configured `apps.dataRoot` / `apps.stateRoot` / `apps.dataDirs`, a non-default `AGENTPROTO_APP_DATA_ROOT`, or a recorded root id still requires the marker. A data dir that holds files but no app marker is now adopted (served on read, app marker and root id written on the first write) instead of refused `APP_DATA_CONFLICT`; an unreadable marker, a marker naming another app or root, and a recorded root-id mismatch are still refused.
- 51284f0: Add the AIP-53 data markers and the availability guard for app data. A data root (the nearest ancestor of a data dir, the folder itself included) now carries `.agentproto-data-root.json`, written only by the new operator command `agentproto app data init-root <path>` (idempotent, the daemon never creates it); an initialized app's data dir carries `.agentproto-app-data.json` and the install records the root id. From there a single guard covers every entry point (`app_run`, `app_call`, `app_tool_call`, the `app_data_*` and `app_state_*` tools, background service start): an app whose data root carries a foreign marker is refused `APP_DATA_UNAVAILABLE` (the error names the expected marker and its path, nothing is created), an initialized app whose data dir or its marker is gone is refused `APP_DATA_MISSING` (never silently recreated), and a data dir with a foreign or unreadable marker is refused `APP_DATA_CONFLICT` (never overwritten). A dir that holds files but no marker file is the pre-A4 install: it is served on read and ADOPTED on the first write (app marker written, root id recorded, files kept). The daemon's OWN default root on its internal disk (`~/.agentproto/app-data`, `~/.agentproto/app-state`) is exempt from the root marker for a never-initialized app, so an install that predates the scheme keeps working; a configured root (`apps.dataRoot` / `apps.stateRoot` / `apps.dataDirs`), a non-default `AGENTPROTO_APP_DATA_ROOT`, or a recorded root id still requires the marker. A first write into a marked root initializes the app's data dir, and a reinstall onto a DIFFERENT data dir is a relocation: the stale root id is dropped and the new dir is initialized (adopted when its marker names this app under the new root, refused on foreign data) instead of stranding the app behind the old root id. A conflict at install is fatal, while an unmarked root only downgrades the install to an immediate `data-unavailable` registry issue naming `init-root`. Apps whose recorded data dir still sits under their code dir (a pre-data-plan layout) are exempt and keep the legacy behaviour; for every other app the legacy read fallback into the code dir is cut. The daemon audits availability at boot and periodically: `data-unavailable` / `data-missing` registry issues show in `app_list` (`registryProblems`) and `daemon_health`, and a root whose marker comes back re-ensures the app's services. The marker files are reserved names: listed but never readable or writable through the data plane.
- 6e04a48: Add a configurable data plan for installed apps (AIP-53): `apps.dataRoot`, `apps.stateRoot` and `apps.dataDirs.<appId>` in the daemon config, plus the `AGENTPROTO_APP_DATA_ROOT` environment variable. An install's data dir now resolves by precedence — explicit install argument, `apps.dataDirs.<appId>`, the recorded data dir, `apps.dataRoot`, the env var, then `<daemon dir>/app-data` — and a recorded data dir keeps winning over the global root. Changing the default behaviour: a fresh install no longer places its data under the app's code dir (`<dir>/data`); it lands in `<daemon dir>/app-data/<encoded appId>` unless configured otherwise. The APP.md `data.dir` hint no longer places data, and the worktree self-heal repair re-points the code dir without ever rewriting the recorded data path. `agentproto app list` resolves pre-field records through the same plan instead of showing `<dir>/data`. The three config keys are operator-only (hand-edit + restart), like `apps.readGrants`.
- ec579ed: Add the AIP-53 relocation with rollback for app data. `agentproto app data relocate <appId> [--to <path>]` (and the MCP twin `app_data_relocate`) copies an installed app's durable data dir to its new location — a copy, never a move — verifies it byte for byte against a SHA-256 source manifest, re-checks the source did not change mid-copy, then switches the record in one atomic write keeping `previousDataDir`/`previousStateDir`, renames the source `<source>.migrated-<date>` and leaves it intact until a purge. The state dir moves with the data when its recorded path differs from the plan. It refuses a busy app (running service, live run, agent session), takes a per-app lock next to `apps.json` (a second relocation, or a second daemon, is refused rather than merged), refuses a target on an uninitialized data root or one that already holds files, and blocks a source symbolic link that resolves outside the tree (SQLite `-wal`/`-shm` sidecars travel as ordinary files). While the copy runs, every write to the app's data plane is refused in-process so neither the source manifest nor the copy can change mid-flight. `--rollback` switches the record back — refused once the target has received a write since the switch (naming the added/changed/removed paths) unless `--discard-new` abandons them. `agentproto app data purge <path> [--yes]` (and `app_data_purge`) is the only verb of the plane that deletes: a retired `<source>.migrated-<date>` dir, refusing an active data/state dir, a busy app, and unconfirmed runs; with `AGENTPROTO_APPS_BACKUP` configured an unverifiable backup freshness refuses the purge.
- 6c16ee8: Add the "example followed, real config ignored" rule for an app's `data.config`, using the canonical AIP-53 `{ example, file }` pair (both required, both app-relative paths with no absolute path and no `..`). `example` is the committed example tracked in the app's code dir; `file` is the REAL config resolved in the data dir only. Installing an app whose declared example is missing from code now fails with a clear message. On first initialization the daemon seeds the real file in the data dir from the example without overwriting an existing file, and `app_list` reports `configPending: true` (with `configFile`) until the real file diverges from the shipped example, so an app that is not configured yet shows up without ever being refused. `agentproto app validate` now fails when the declared example is missing, and when the real config file (`config.file`) sits in the app's code dir without being git-ignored (it belongs in the data dir); the trame template ships `config.example.json`, declares `config: { example: config.example.json, file: config.json }`, and ignores `config.json` plus the data dir (keeping `data/DATA.md` tracked).
- b513d18: Worktree gc counts gitignored entries that are not reconstructible artifacts as dirt: a worktree holding an ignored directory no artifact pattern explains (`node_modules`, `dist`, `build`, `.turbo`, caches — configurable via `ignoredArtifacts` / `--ignored-artifacts`, `[]` counts everything) now salvages (archived, then removed only under `--salvage-dirty`) or holds instead of being reclaimed as clean, and a salvage archives those ignored entries under `ignored/` with a manifest record.

### Patch Changes

- 8233c72: branch gc: an apply with `includeReviewed` that deletes unmerged refs first writes one `git bundle` of those tips (`restore-<ts>.bundle` next to the restore log, refs first, `^<base>` last), verifies it and checks that every tip is in it. Its path is recorded in the restore log (`bundle`), the apply result and `applySummary.bundle`. If the bundle cannot be written or verified, the apply is refused: every confirmed ref is reported `failed` and nothing is deleted. Before this, deleting an unmerged remote branch left only shas that become unreachable on the remote.
- cbfa88f: Give the `pack skill` / `pack build` integration tests a 30 s per-test timeout. They spawn the built CLI, and on a loaded CI runner a spawn took longer than vitest's 5 s default, failing tests whose CLI worked fine. Test-only change.
- d257ebc: Survive benign socket errors and reap spawned children on daemon exit and restart
- 784e8a0: Count the daemon's GitHub CLI calls. All daemon `gh` calls now go through one labelled runner factory feeding an `EgressMeter` (bucket per sub-command, `unknown` bucket for unlisted ones), reconciled every 5 minutes against `gh api rate_limit`. `usage_rollup` gains `githubEgress: true` (top callers per bucket plus the unattributed share). `@agentproto/worktree` exposes `setGhExecutor`. `scripts/calibrate-gh-buckets.mjs` is a manual calibration tool.
- 6bdfb6f: First-party providers and `ToolError` keep working when their code is bundled into another package instead of installed next to it.

  - `@agentproto/runtime`: `registerFirstPartyModules` / `importProviderModule` give every first-party provider a literal `import()` that a bundler can inline. The shared probe cache (sandbox, remote, sentinel and tunnel registries) and the voice and billing registries use a registered loader before falling back to `import(name)`, which stays the path for third-party packages. The runtime registers `@agentproto/sandbox-computer` and `@agentproto/sandbox-e2b`.
  - `@agentproto/cli`: registers `@agentproto/sandbox-box` and `@agentproto/sandbox-instabox` at startup.
  - `@agentproto/tool`: `ToolError` carries a `Symbol.for("agentproto.tool.ToolError")` brand, and `instanceof ToolError` checks it (new `isToolError`, `TOOL_ERROR_BRAND`), so a tool error thrown through another copy of the package keeps its code instead of being re-wrapped as `internal`. `toToolResult` reads the error's fields instead of calling `toJSON()`.

- c0d1bee: `agentproto mcp-bridge` answers the host's stdio `initialize` before it reaches the daemon. The daemon connection is made in the background with retry and backoff: a slow daemon no longer makes the host time out the server (about 30 s), a daemon that is down at startup no longer makes the bridge exit 1, and a daemon restart is recovered without restarting the host. Requests made before the daemon is connected wait up to `AGENTPROTO_MCP_READY_TIMEOUT_MS` (default 120000) and then fail with a clear MCP error.
- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- b2b8cd7: Refuse known-bad Node versions at daemon startup, install, start and restart, and keep the installed service's Node binary during PATH self-heal.
- b609447: reauth: list only the profiles a re-logged-in opencode parent owns, and restore opencode's own active account/org after the login moves it
- 1af9da1: Review follow-up for the worktree-gc ignored-entries fix: the check-ignore batch is NUL-delimited end to end (a newline inside an ignored path no longer vanishes from the listing), the destructive primitives re-list precious ignored entries before acting (reclaim and reviewed removal refuse on a new entry; salvage re-derives the set at archive time), the recent-write signal walks precious ignored entries too, `*.ext` artifact globs match files only, and the docs state that an explicit `ignoredArtifacts` list replaces the default one.
- Updated dependencies [e1e85fc]
- Updated dependencies [3390363]
- Updated dependencies [19030aa]
- Updated dependencies [8233c72]
- Updated dependencies [a62ef71]
- Updated dependencies [d257ebc]
- Updated dependencies [fd45441]
- Updated dependencies [8aa71ed]
- Updated dependencies [de785dd]
- Updated dependencies [784e8a0]
- Updated dependencies [78dacbe]
- Updated dependencies [4dcb4e2]
- Updated dependencies [9ad3ae1]
- Updated dependencies [394805a]
- Updated dependencies [a7dc9f5]
- Updated dependencies [b245dbd]
- Updated dependencies [8d4b846]
- Updated dependencies [6c16ee8]
- Updated dependencies [a9fed9f]
- Updated dependencies [a9fed9f]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
- Updated dependencies [b609447]
- Updated dependencies [d847c78]
- Updated dependencies [3c4f6a3]
- Updated dependencies [66f876c]
- Updated dependencies [ea20a28]
- Updated dependencies [b513d18]
- Updated dependencies [1af9da1]
  - @agentproto/app@2.10.0
  - create-agentproto-app@0.4.0
  - @agentproto/sentinel@0.8.0
  - @agentproto/acp@0.17.0
  - @agentproto/worktree@0.25.0
  - @agentproto/harness@4.5.0
  - @agentproto/sandbox-e2b@0.12.0
  - @agentproto/apps@0.29.0
  - @agentproto/adapter-browser@0.9.9
  - @agentproto/app-client@0.6.2
  - @agentproto/auth@2.1.3
  - @agentproto/driver@0.4.7
  - @agentproto/inference-endpoint@1.0.11
  - @agentproto/model-catalog@0.17.2
  - @agentproto/pairing-host@0.5.1
  - @agentproto/provider-kit@0.7.2
  - @agentproto/rendezvous@0.2.7
  - @agentproto/runtime-profile-standard@0.1.6
  - @agentproto/sandbox-box@0.2.49
  - @agentproto/sandbox-computer@0.8.8
  - @agentproto/sandbox-instabox@0.2.16
  - @agentproto/secrets@2.3.1
  - @agentproto/usage-presets@0.1.3
  - @agentproto/workflow-loader@0.2.12
  - @agentproto/workspace@2.0.4

## 1.41.0

### Minor Changes

- 87d4515: `agentproto app pack` now refuses to package internal working notes and operator-defined names. In `--release` mode a file named like working notes (`*BRIEF*.md`, `HANDOFF*.md`, `WORKLOG*`, `SCRATCH*`, `CLAUDE.md`, `.claude/`) fails the pack. A new `--deny-file <rules.json>` option (or `AGENTPROTO_PACK_DENY_FILE`) takes `{"paths": [globs], "content": [regular expressions]}`, kept outside the app, and fails the pack when a file to ship matches a path glob or when its name or text matches a content pattern; with `--entry` the catalog metadata is checked against the content patterns too. The error lists every offending file and the rule, never the matched text. `@agentproto/app` exports `readDenyRules`, `findPackDenyViolations`, `assertNoPackDenyViolations`, `RELEASE_FORBIDDEN_PATHS` and the `forbidden-content` / `invalid-deny-rules` error codes.
- 97be93e: Record installed skills, prune removed ones, add install --status
- dac447f: Fall back to tool family docs in help and suggest close tool names
- 70db063: `agentproto pack build` accepts `--manifest <path>` to build from a manifest other than `<dir>/manifest.json` (its `sourceDir` resolves against the manifest's own directory); without it nothing changes. `skill-pack-agentproto` now stages `dist/gen/` before the pack build: tool family markers in a skill are replaced by the generated tool reference, a generated `ap-tool-index` skill lists every family, and the master card's tool count and skills table are generated. `ap-desktop` takes its tool reference from the generated block.

### Patch Changes

- 861d2c5: `agentproto app pack` refusals, review follow-ups: a text file over 8 MiB that cannot be scanned is now refused when content rules are set (fail closed; binary files are still skipped), and the built-in working-notes names match regardless of case (`task-brief.md`). The operator's own path globs keep their exact case. The `app pack --help` text documents the size limit.
- b1ea1b1: Document the remaining file, browser, panel, daemon status and introspection tools as family docs (fs, browser, panels, daemon-status, introspection). Every daemon tool now has a family doc, so `tool_help` and `agentproto help` drop the unreachable "known tool without a doc" answer.
- 6693b03: Published source maps no longer carry absolute build paths. Source maps embed the full text of each bundled source file (`sourcesContent`), so absolute local paths written in comments of `@agentproto/runtime` and `@agentproto/corpus` sources ended up inside the `@agentproto/cli` maps. Those comments now use generic placeholder paths. A new `scripts/check-published-paths.mjs` check, run in CI and before `changeset publish`, fails when any published file or source map contains an absolute local path or the build user's name.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [861d2c5]
- Updated dependencies [87d4515]
- Updated dependencies [7b7be14]
- Updated dependencies [31c4639]
- Updated dependencies [74b5f86]
- Updated dependencies [84d8f26]
- Updated dependencies [d4fc593]
  - @agentproto/app@2.9.0
  - @agentproto/model-catalog@0.17.1
  - @agentproto/apps@0.28.5
  - @agentproto/harness@4.4.2
  - @agentproto/secrets@2.3.0
  - @agentproto/pairing-host@0.5.0
  - @agentproto/acp@0.16.3
  - @agentproto/adapter-browser@0.9.8
  - @agentproto/app-client@0.6.1
  - @agentproto/auth@2.1.2
  - @agentproto/driver@0.4.6
  - @agentproto/inference-endpoint@1.0.10
  - @agentproto/provider-kit@0.7.1
  - @agentproto/rendezvous@0.2.6
  - @agentproto/runtime-profile-standard@0.1.5
  - @agentproto/sandbox-box@0.2.48
  - @agentproto/sandbox-computer@0.8.7
  - @agentproto/sandbox-e2b@0.11.10
  - @agentproto/sandbox-instabox@0.2.15
  - @agentproto/sentinel@0.7.2
  - @agentproto/usage-presets@0.1.2
  - @agentproto/workflow-loader@0.2.11
  - @agentproto/workspace@2.0.3
  - @agentproto/worktree@0.24.2
  - create-agentproto-app@0.3.13

## 1.40.1

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests
- e268e42: Show manifest-declared harness deprecations in adapter listings and when starting a session or running a harness directly. The Gemini CLI deprecation names Antigravity as its replacement.
- Updated dependencies [4b307d0]
- Updated dependencies [3b1890d]
- Updated dependencies [42ab0c0]
  - @agentproto/app@2.8.1
  - @agentproto/auth@2.1.1
  - @agentproto/inference-endpoint@1.0.9
  - @agentproto/model-catalog@0.17.0
  - @agentproto/workspace@2.0.2
  - @agentproto/acp@0.16.2
  - @agentproto/apps@0.28.4
  - @agentproto/secrets@2.2.4
  - @agentproto/driver@0.4.5
  - @agentproto/harness@4.4.1
  - @agentproto/pairing-host@0.4.4
  - @agentproto/worktree@0.24.1
  - @agentproto/sandbox-box@0.2.47
  - @agentproto/sandbox-computer@0.8.6
  - @agentproto/sandbox-e2b@0.11.9
  - @agentproto/sandbox-instabox@0.2.14
  - @agentproto/adapter-browser@0.9.7

## 1.40.0

### Minor Changes

- 72e4161: Worktrees no longer fill the disk with per-worktree pnpm copies. Setup hooks now run against one pnpm store per worktrees pool (`<root>/<repo>/.pnpm-store`, same volume as the worktrees; override with `AGENTPROTO_WORKTREES_PNPM_STORE_DIR`) with `package-import-method=clone-or-copy`, so packages are cloned instead of copied. Removing a worktree also deletes its own out-of-tree pnpm virtual store (only a real directory named like the worktree that looks like a pnpm virtual store and holds no `.git`), and can prune the shared store in the background (opt-in: `AGENTPROTO_WORKTREES_PNPM_STORE_PRUNE=1`). `worktree new` warns when `worktrees.root` is on a nearly full system disk, and the `worktrees.root` help and the worktree README document how to move it.

### Patch Changes

- ad0fe72: Harness manifests gain an optional `deprecated: { replacedBy, message }` field. A spawn of a deprecated harness still runs and returns a warning naming the replacement. The `gemini` harness declares it, pointing to `antigravity`: only the Gemini CLI harness is deprecated, and Gemini models stay available through antigravity.
- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
- Updated dependencies [72e4161]
  - @agentproto/harness@4.4.0
  - @agentproto/worktree@0.24.0
  - @agentproto/adapter-browser@0.9.6
  - @agentproto/sandbox-box@0.2.46
  - @agentproto/sandbox-computer@0.8.5
  - @agentproto/sandbox-e2b@0.11.8
  - @agentproto/sandbox-instabox@0.2.13

## 1.39.0

### Minor Changes

- 4b635c3: `agentproto app serve` no longer lets anyone call an app's tools when it listens beyond loopback. With `--host` set to a non-loopback address, the page still loads without a credential, but tool calls and uploads need an access token: `Authorization: Bearer <token>`, or the cookie a first visit to `/?t=<token>` sets. The token comes from `--access-token-file`, `AGENTPROTO_APP_SERVE_TOKEN`, or a generated file in `~/.agentproto/app-serve/` (mode 0600, outside the app folder); `--insecure-no-auth` opts out.

  `app serve` also stops serving dotfiles and dot-directories from the UI root (`.well-known` stays).

  An app served from a sandbox box (`agent_start` with `appServe`) is protected the same way. The result carries `appServe.entryUrl`, the public URL with the token, and the spawn fails and stops the server if the box's `agentproto` is too old to enforce it. Before this change, the public URL of a served app let anyone run the app's allowed tools inside the box without any token.

- f4a1f64: Use two ChatGPT/Codex subscriptions (one per workspace), the same way two Claude profiles work. A Codex profile (`source: "codex"`) can now carry `codexHome`, the directory holding its own `auth.json`, and a `workspace` pin (`subaccount: { kind: "workspace", id }`, the login's account id). A ChatGPT login is bound to one workspace, so use one home per workspace: `CODEX_HOME=<dir> codex login`, then `agentproto auth profile create codex-solo openai --method oauth-bearer --source codex --codex-home <dir> --subaccount workspace:<account id>`.

  - Spawn: the home becomes the session's `CODEX_HOME` (also for a confined session and after a resume); the login in it, and its workspace against the pin, are checked before the spawn, fail-loud. A profile without these fields behaves exactly as before.
  - `auth reauth`, `auth discover` / `auth profile import`, the box-login bridge and `auth_profile_create` / `auth_profile_update` / `auth_profile_list` (which lists the workspace titles of the login, never a token) all follow the profile's home.
  - `quota_status` now reads Codex subscriptions: the 5 h and 7 d windows from the ChatGPT usage endpoint (`probe` basis, undocumented response, parsed defensively).

- 9cfd7d7: A phone app can now be connected to your agent apps with a one-time link, without holding the key to the whole daemon. The new `device_offer` tool sends a link (Telegram message with a button, or returned on request) that works once for 10 minutes; the device that opens it shows a two-digit number, and you confirm on the machine's chat channel by comparing it. The device then receives its own revocable token, limited to the apps you granted (`"*"` or a list) and optionally the session read routes. Out-of-grant use answers `grant_out_of_scope`; a revoked device answers `access_revoked`, and a device idle for 90 days loses its access.

  Such a device shows up in `agentproto devices list` (kind `app`, with its apps) and is renamed and revoked with `device_rename` / `device_revoke` and the `devices` commands; `device_pair_pending` lists requests waiting for confirmation. No tool can confirm a request, and without a confirmation channel nothing is granted. The daemon serves the link's landing page at `/pair` and the Android App Links proof from `~/.agentproto/assetlinks.json`.

  An app can opt out of being opened from another device with `access: { remote: false }` in `APP.md`. Follows AIP-59 section 9 and AIP-53 `access`.

- 40a373d: feat(mcp-apps): serve MCP App views from a dedicated sandbox origin, as the MCP Apps spec requires (host and view on different origins, `allow-same-origin`, CSP as an HTTP header). The daemon registers views at `POST /mcp-app-sandbox/views` and serves them on `<token>.sandbox.localhost` (or a dedicated port, or a fixed public hostname via `daemon.mcpAppSandbox`). A sandbox origin is never trusted by the daemon: any request carrying one in `Origin`/`Referer`, and any WebSocket upgrade from one, is refused with 403 whatever the allowlist says, and a sandbox host serves documents only. `mountMcpApp` uses the sandbox origin automatically when the daemon offers one and otherwise falls back to the opaque-origin `srcdoc` (logged as "restricted mode"); new `@agentproto/mcp-app-host/csp` export with `buildSandboxCspHeader`.

### Patch Changes

- 83ac390: `agentproto daemon stop|restart|uninstall` now refuse to act (exit 1, with a clear message) when the current HOME or port differs from the registered service's, so a daemon started under another HOME or port, such as an isolated test daemon, can no longer take down the per-user service by accident. Pass `--force-service` to target the service anyway.
- Updated dependencies [f4a1f64]
- Updated dependencies [9cfd7d7]
- Updated dependencies [ad9125f]
- Updated dependencies [325c582]
  - @agentproto/auth@2.1.0
  - @agentproto/harness@4.3.0
  - @agentproto/app@2.8.0
  - @agentproto/acp@0.16.1
  - @agentproto/inference-endpoint@1.0.8
  - @agentproto/secrets@2.2.3
  - @agentproto/apps@0.28.3
  - @agentproto/pairing-host@0.4.3
  - @agentproto/sandbox-box@0.2.45
  - @agentproto/sandbox-computer@0.8.4
  - @agentproto/sandbox-e2b@0.11.7
  - @agentproto/sandbox-instabox@0.2.12

## 1.38.0

### Minor Changes

- f6a3b5e: `agentproto host guard` escalates when the host level changes, not on every run. The last level is remembered in `~/.agentproto/host-guard/level.json` (`--level-state <path>`, `--no-level-state` to restore the per-run behaviour), and the guard escalates only when the host crosses into a level at or above `--escalate-on` (`crit` by default, or `warn`): OK→WARN, WARN→CRIT, OK→CRIT. A host that stays CRIT is escalated again after `--renotify-after <min>` (default 120, 0 = never); the same delay is the cooldown before a host that drops below a level and climbs back is escalated again for it. A WARN host found CRIT on the re-check now arms the workflow block too. A failed escalation is not recorded as sent, so the next run retries it.
- d33d2e4: Stop ONE process that saturates the host, through a narrow daemon-checked right.

  - **`agentproto host stop-process <pid> --reason <text>`** (`POST /host/processes/:pid/stop`) stops a process only when it descends from a live daemon session. It refuses the daemon, its ancestors, a session's own adapter process, another user's process, and anything outside every session. SIGTERM first; SIGKILL after `--grace` only if the pid still runs the same command. Every attempt is logged with the caller and the reason (`~/.agentproto/host-stop-process.log`), and the owning session gets a system notice.
  - **`agentproto host guard`** escalates a whole-disk scan (`find`/`bfs`/`fd`/`du` rooted at `/`, the home dir, `/Volumes`) at once, whatever the host level, once per pid. The escalation names the owning session and the exact stop command. Scan detection now also reads a root that follows an option taking an argument (`bfs -S dfs /`, `-j 8`, `-D`, `-O`, BSD `find -f`), and `/System/Volumes/Data`.
  - **`defaults.permissionGrants`** (operator-only) adds Claude Code `permissions.allow` rules per session label, written into the isolated settings at spawn, restart and resume. The built-in default lets `host-guard-escalation` run `Bash(agentproto host stop-process:*)` and nothing else; `{}` removes every grant. The harness gains `permissionAllow` on `start()`.

- 7544250: Answer the terminal queries a PTY child sends (device attributes, XTVERSION, cell size, mode state, graphics probe). The most recently attached terminal answers them; the other clients get the output without the queries, so the child never receives two replies. With no terminal attached, the daemon answers a minimal set itself. New config keys `sessions.terminalQueries` (`auto` | `off`), `sessions.terminalGraphics`, `sessions.terminalCellSize` and `sessions.terminalName` (env `AGENTPROTO_PTY_QUERIES`, `AGENTPROTO_PTY_GRAPHICS`, `AGENTPROTO_PTY_CELL_SIZE`, `AGENTPROTO_PTY_TERMINAL_NAME`). `WS /sessions/:id/pty?answers=0` attaches a client that never answers queries; the read-only CLI mirror, the terminal panel and the relay's input delivery use it. The PTY resize now passes the window pixel size; node-pty applies it from 1.2 on, and the installed 1.1 keeps `ws_xpixel`/`ws_ypixel` at 0.

### Patch Changes

- 6c9fc60: `agentproto sessions kill <id>` is now an alias of `sessions stop`. Any other unknown `sessions` subcommand now exits with code 2 and a clear message on stderr (with a "did you mean" hint when one is near) instead of a `util.parseArgs` stack trace.
- aca256a: `GET /store` (and so `agentproto app store` and the install links apps point at) now redirects to the installed `@agentproto/app-store` app when it is installed and can serve its page (its UI bundle exists, or a `ui.build` can produce it), instead of always opening the builtin `@agentproto/store` panel. A machine with the app installed no longer shows two different App Stores; the builtin panel stays the fallback on a fresh daemon.
- Updated dependencies [fd9d763]
- Updated dependencies [537e9ef]
- Updated dependencies [6b5a1a7]
- Updated dependencies [d33d2e4]
- Updated dependencies [b693448]
- Updated dependencies [468cbc4]
  - @agentproto/app@2.7.0
  - @agentproto/model-catalog@0.16.2
  - @agentproto/harness@4.2.0
  - @agentproto/apps@0.28.2
  - @agentproto/driver@0.4.4
  - @agentproto/worktree@0.23.2
  - @agentproto/inference-endpoint@1.0.7
  - @agentproto/adapter-browser@0.9.5
  - @agentproto/sandbox-box@0.2.44
  - @agentproto/sandbox-computer@0.8.3
  - @agentproto/sandbox-e2b@0.11.6
  - @agentproto/sandbox-instabox@0.2.11

## 1.37.1

### Patch Changes

- Updated dependencies [b84d691]
- Updated dependencies [a98623c]
- Updated dependencies [7bbbeee]
- Updated dependencies [48a0e38]
- Updated dependencies [8e61d2f]
  - @agentproto/model-catalog@0.16.1
  - @agentproto/app-client@0.6.0
  - @agentproto/apps@0.28.1
  - @agentproto/adapter-browser@0.9.4
  - create-agentproto-app@0.3.12
  - @agentproto/app@2.6.2
  - @agentproto/driver@0.4.3
  - @agentproto/worktree@0.23.1
  - @agentproto/inference-endpoint@1.0.6
  - @agentproto/sandbox-box@0.2.43
  - @agentproto/sandbox-computer@0.8.2
  - @agentproto/sandbox-e2b@0.11.5
  - @agentproto/sandbox-instabox@0.2.10

## 1.37.0

### Minor Changes

- 6e0a7aa: Repo maintenance covers every repo agentproto manages, from the CLI and from the daemon. The default source is the workspace registry: every workspace registered with `agentproto workspace add` that is not app-owned and whose path is a git repo's toplevel, plus the repos owning a worktree under the worktrees roots.

  - New `maintain` section in `~/.agentproto/config.json` (`workspaces`, `discover`, `repos`, `exclude`, `maxReviews`, `reviewPreset`, `notify`), typed and validated like the rest of the config.
  - New `@agentproto/runtime/maintain-repos` module: worktree-owning repo discovery plus `resolveMaintainRepos(config, extra)` (workspaces/discover/repos/exclude, deduped by realpath of the main repo root), shared by the CLI and the daemon.
  - New daemon tool `maintain_run` (`all` or `repos`, `applyMerged`, `applyReviewed`, `requireOperatorBelowGuard`, `maxReviews`, `reviewPreset`, `notify`): installs the repo-maintenance app, starts one background `maintain` run per repo and returns `{repo, runId}` at once. A repo that fails to start does not stop the others. Usable from MCP and as a routine `target.tool`.
  - `agentproto maintain --all` honors the registry and `maintain.workspaces/discover/repos/exclude`, and every `maintain` run takes `maxReviews`/`reviewPreset`/`notify` from the config when the flags are absent (flags win). An invalid `maintain` section exits 2.
  - The shipped `repo-maintenance-daily`/`-weekly` routines now target `maintain_run` with `all: true` and hold no repo path and no chat id.

- e446a6a: `agentproto mcp login` gains `--timeout <duration>` (e.g. `30m`, `1800s`; 10s–2h, default 5m) and `--manual`/`--paste`, which also accepts the pasted callback URL on stdin alongside the loopback listener. `loginMcpOAuth` takes a `manualCallback` option and exports `parseAuthorizationCallback`; the pasted state is verified and code/state are never logged.
- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

- 7c0f9fd: A provider TUI launched as a PTY (`agentproto sessions terminal -- claude|codex|opencode|hermes|…`) can now RECEIVE `message_send`, not only emit it: the message is parked in the terminal's inbox and typed into the PTY (bracketed paste + Enter) once the TUI is idle (no activity-grade paint for `quietMs`; invisible chunks and isolated status-bar clock ticks are ignored). Plain shells still refuse. `codex` and `copilot` bare bins are now classified as provider TUIs. `sessions terminal --access <profile>` (and a preset's `accessProfile`, `terminal_start.accessProfile`, `POST /sessions/terminal {accessProfile}`) pins a named auth profile onto the PTY (credential env set, conflicting vars scrubbed, `accessProfile` echo recorded), failing closed when it cannot be resolved.
- fb34c1f: Native-TUI terminal sessions (`claude`, `codex`, `opencode`, `hermes` run in a PTY) now carry model, tokens and cost like agent-cli sessions. Once the PTY is linked to its provider conversation, the daemon polls that harness's own usage journal (Claude Code transcript JSONL, Codex rollout `token_count`, `opencode.db`, hermes `state.db`) and prices the tokens against the model catalog. New `billing` (`subscription` | `api-key` | `free` | `unknown`) and `paidCostUsd` fields keep `costUsd` as the value at API price and report what the account actually pays (0 on a subscription or free model). The Claude Code and OpenCode usage readers also return the session's model.

### Patch Changes

- 6aa9a10: Make `agentproto adapters list`, `show`, and `outdated` consistent for installed adapters without an `agentproto/adapter/v1` runtime manifest (such as AIP-45 agent-CLI adapters like `@agentproto/adapter-antigravity` and legacy side-effect packages):

  - `adapters show <pkg|slug>` accepts both bare slugs (`antigravity`) and full package names (`@agentproto/adapter-antigravity`), falling back from runtime manifests to `resolveAdapter(slug)` (AIP-45 handle summary) and installed `package.json` inspection instead of failing with `not installed (or doesn't declare an agentproto manifest)`.
  - `adapters list` surfaces AIP-45 agent-CLI metadata (slug, protocol, package version) and installed-but-unconfigured adapters alongside configured entries instead of labeling agent-CLI packages as `(no manifest — legacy side-effect adapter)`.
  - `adapters outdated` reads the resolved adapter's `package.json#version` (`AdapterInfo.packageVersion`) before falling back to `npm ls -g`, eliminating `(not global — version unknown)` for local/workspace/non-global installs, and pins `npm ls -g` to the CLI's global prefix when applicable.

- d5c1494: Antigravity adapter: switch from the print/headless arm to the first-party ACP server (`agy acp`, agy >= 1.5.13). Drops the argv `model`/`effort`/`print_timeout` options, which `agy acp` does not accept. Gemini CLI is replaced by Antigravity: the gemini adapter and its catalog entry are marked deprecated, and first-run prefers antigravity.
- 4c7253f: Stop context-continuation loops. (1) A fresh continuation now receives the STATE first (`## status: DONE` when the source finished its turn with no open task, else `IN PROGRESS` with the next step) and the original prompt only as a labelled reference (`## goal (reference only ...)`), so it never re-runs a task that was already carried out (and its side effects). (2) A chain of consecutive "rapid" continuations (each session lived under 15 min, cap 3) is refused with `ContinueFreshSpawnError` code `continuation_cap`; the automatic path hard-stops the last link and sends the parent a `[continuation-loop]` blocker message instead of spawning another successor. A long-lived session (a brain running for hours) is unaffected. (3) `mistral-vibe` declares `deferredToolDiscovery` (new `acpAgents.*.deferred_tool_discovery` config field), proved live: the daemon self-mount is now deferred for Vibe, which stays at ~16% context instead of starting at 85-88% with every tool schema loaded. This reproduces and fixes the 2026-11-18 loop where a Vibe sub-session was continued 11 times in a row.
- 98a217c: Price the models the `copilot-cli` harness runs from GitHub Copilot's own price list, synced automatically like the other vendors. New `scripts/catalog-sync/sync-copilot.mjs` (picked up by the weekly `run-all.mjs`) reads `data/tables/copilot/models-and-pricing.yml` and the promo footnotes of `models-and-pricing.md` in github/docs and writes `copilot-pricing.generated.ts`: `mai-code-2`, `mai-code-2-flash`, `mai-code-1.1-flash` and the dotted ids (`claude-sonnet-5.5`, `claude-haiku-5.5`, ...) that no native vendor sync spells that way. Native generators still win on any id they also price. Rows carry `priceSource: "github-copilot"`, cache-read/write ratios and prompt-length tiers. New optional `LLMPricing.promo` (`until` + `then`) and `effectivePricing()`: a dated promo (MAI Code 2: $0.50/$2.50 until 2027-05-17, $1/$5 from that day) resolves to its standard price on its own, in `resolvePricing*` and `agentproto models`. If the source is unreachable or its layout changes, the sync keeps the committed file and exits 2 with the reason.

  `agentproto models`: a model with no price now prints `price n/a: <reason>` (and `priceNote` in `--json`) instead of a blank; `copilot-cli` models are `runnable` when the adapter is ready (its own login), not "unavailable" for lack of a provider key.

- 28b4c6b: Sessions handoff/profiles fixes (issue: orchestrator brain → Mistral Large 4.0 handoff, 2026-11-21):

  - `sessions handoff --dry-run` now validates the eligibility chain the real handoff enforces — the target harness resolves, and the access profile the successor would use (--profile override or the source's inherited wallet) is eligible for the target adapter+route and allows the model — and fails EARLY with the same error code and message the real run gives, before building the checkpoint preview.
  - `access_profile_ineligible` refusals now SUGGEST the fix: which stored profiles would be eligible for the target adapter+route (and would allow the requested model), so the caller no longer has to guess the --profile value.
  - `agentproto auth status` lists credential-backed profiles (api-key, no login — e.g. mistral-vibe-pro, mistral-api): a `credentialProfiles` array in --json and a table section naming the flag that uses them. Login-backed `profiles` rows are unchanged.
  - `agentproto models <adapter>` reads the merged native + generic-ACP listing, so a curated generic-ACP harness (mistral-vibe, kimi-cli, …) lists its models instead of coming back empty; per-model provider declarations decide runnability (mistral-vibe's hosted z-ai ids bill through mistral).
  - `sessions start` accepts `--profile` (short alias of `--access-profile`); `sessions handoff` accepts `--access-profile` (long alias of `--profile`); conflicting values are exit 2 before any daemon call. Handoff/checkpoint errors frame the daemon's structured access_profile_* refusals with the same actionable hint `sessions start` prints.

- 6b45014: `agentproto host health` / `host guard`: swap and RAM are now warnings only. Each caps at WARN on its own; the memory CRIT verdict (which arms the host-guard marker and refuses gates and workflow starts) needs both swap >= 95% and RAM available <= 5% at the same time, reported by a new `mem pressure` check. The default `--crit-swap` moves from 85 to 95 (health only; the runtime `host_load` swap warning is unchanged), and `--crit-swap` / `--crit-mem` now configure that combined limit. Load, daemon, disk and session checks are unchanged.
- 0cf4ee3: mistral-vibe: default to Mistral Large 4 (`mistral-large-4-0`) and list the ids Vibe 3.1.3 really offers (Medium 3.5, GLM 5.3, GLM 5.3 Flash); Devstral and `local` are dropped. Catalog: Large 4 pricing synced, `mistral-large-latest` / `mistral-medium-latest` derive from the current models, Devstral rows marked legacy.
- e527c05: Align the `mistral-vibe` generic ACP harness's model list with what Vibe 2.24.1 accepts: `mistral-medium-3.5` (default), `devstral-small` and `local`. The previous 12 declared ids (e.g. `devstral-latest`) were rejected with "Unsupported config option model" and the session silently fell back to the default.
- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- 069a055: Slim `session_handoff`: no `full-resume` mode, the new-session case reuses `session_continue_fresh`'s path, and every continuation prompt now points at `transcript_read` for the previous session. `harness-compact` is source-less for an operator call (honours `compactRequiresOperator`) and refuses when the harness doesn't advertise the compact command; a self-handoff reports `sourceClosePending`. Adapter manifests declare only the confirmed `selfCommands` (`compact`; hermes `compress`, `model`).
- 89258dd: Weekly dependency refresh (minor-patch).

  Held back: `@mastra/code-sdk` stays at 1.14.0 via a root `pnpm.overrides` entry.

  From 1.16.0, `@mastra/code-sdk` declares `@mastra/core` as a peer (`>=1.80.0`)
  instead of an exact dependency, so pnpm binds it to this workspace's deliberately
  pinned `@mastra/core@1.66.0` — a version whose "exports" map does not define the
  `./knowledge` subpath that code-sdk's dist imports, which makes importing
  `@agentproto/adapter-mastracode-inprocess` (and every CLI test that imports it)
  fail with `Package subpath './knowledge' is not defined by "exports"`. 1.14.0 is
  the resolution this lockfile already proved green, so the hold pins it exactly
  rather than float onto an untested 1.15.x. Lift the hold once the
  mastracode-inprocess adapter moves to a `@mastra/core` that exports
  `./knowledge` (>= 1.78.0).

- Updated dependencies [ed6759b]
- Updated dependencies [9c1faeb]
- Updated dependencies [2727165]
- Updated dependencies [98a217c]
- Updated dependencies [fdb4d55]
- Updated dependencies [8fe3dd3]
- Updated dependencies [6e0a7aa]
- Updated dependencies [0cf4ee3]
- Updated dependencies [4b56ce9]
- Updated dependencies [5b792bc]
- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [e3f1165]
- Updated dependencies [d1b33fa]
- Updated dependencies [89258dd]
  - @agentproto/model-catalog@0.16.0
  - @agentproto/acp@0.16.0
  - @agentproto/apps@0.28.0
  - @agentproto/usage-presets@0.1.1
  - @agentproto/adapter-browser@0.9.3
  - @agentproto/provider-kit@0.7.0
  - @agentproto/app@2.6.1
  - @agentproto/auth@2.0.0
  - @agentproto/harness@4.1.0
  - @agentproto/secrets@2.2.2
  - @agentproto/workspace@2.0.1
  - @agentproto/worktree@0.23.0
  - @agentproto/app-client@0.5.1
  - @agentproto/pairing-host@0.4.2
  - @agentproto/rendezvous@0.2.5
  - @agentproto/sandbox-computer@0.8.1
  - @agentproto/sandbox-e2b@0.11.4
  - @agentproto/sandbox-instabox@0.2.9
  - @agentproto/sentinel@0.7.1
  - create-agentproto-app@0.3.11
  - @agentproto/driver@0.4.2
  - @agentproto/inference-endpoint@1.0.5
  - @agentproto/runtime-profile-standard@0.1.4
  - @agentproto/sandbox-box@0.2.42
  - @agentproto/workflow-loader@0.2.10

## 1.36.0

### Minor Changes

- 8f5a1e7: Account health and multi-account slots.

  `@agentproto/runtime`:

  - Persistent per-account circuit breaker in `~/.agentproto/account-health.json` (new `account-health.ts`: `markAccountExhausted`, `accountHealthOf`, `listAccountHealth`, `clearAccountHealth`, `parseExhaustionUntil`, `createAccountHealthStore`). A turn that ends in a usage cap closes the billed profile until the provider's own reset time (`resets in 1d 9h`, `resets 12pm (Europe/Paris)`, retry-after), a quota reader's `resetsAt`, or a 30 min / 2 h / 6 h / 24 h strike backoff; `until` passing reopens it (state `probing`), a clean turn clears it. Anthropic quota readers close an account at 0 percent. The free-tier per-IP cap never closes an account.
  - An empty wallet is a usage cap: 402, `payment required`, `insufficient balance / credits / funds / quota` and `credit balance is too low` now classify as `usage-limit` instead of `auth` (401, 403 and a rejected key stay `auth`). The real OpenCode Go message `Insufficient balance. Top up at ...` is pinned. A wallet or plan-window message no longer cools a model daemon-wide or an egress address. `turnRetry.on` / `rotateOn` also accept the AIP-46 name `quota-exhausted` as an alias of `usage-limit`.
  - `accountSlots.<name>` accepts an ordered list of profile ids besides one id. `slot:<name>` resolves to the first account that is enabled, may run the model and is not exhausted; every account spent is the typed `account_slot_exhausted` (`details.retryAfter`). A session that runs dry on an account of such a slot is restarted with context on the next account, same model, before `rotate` and `turnRetry.fallback`.
  - MCP: `account_health_list`, `account_health_clear`, `account_slots_prefer`; `account_slots_list` shows each account's health on a multi-account slot; `daemon_health` carries `accountHealth`. `agent_start` can fail with `account_slot_exhausted`.

  `@agentproto/cli`: `agentproto accounts health [--clear <profile>]` and `agentproto accounts prefer <slot> <profile> [--move-alive] [--dry-run]`; `accounts slots` prints a multi-account slot with each account's health.

- c0260c6: Reach Bureau natively from stdio clients, and stop the daemon browser relays from misleading agents.

  `@agentproto/cli`: `agentproto mcp-bridge --import <alias|importId>` dials the daemon's `/mcp/imported/<id>` instead of `/mcp`, so a stdio client (Codex app, Claude Desktop) gets one imported server (for example `bureau`) under its own tool names. Same auth and caller identity as `/mcp`; refused together with `--surface`. `agentproto install-mcp --import <alias>` writes such an entry (cursor, codex, claude-desktop, windsurf), named after the alias.

  `@agentproto/runtime`: every relayed `browser_*` tool's description now starts by saying it is a deprecated relay and names the Bureau tool it runs; the `deprecated` note on results says how to reach Bureau (a `bureau` MCP server, or `mcp_imported_call` with alias `bureau`). `browser_press_key` refuses `selector` and `count` with an error instead of forwarding them to a Bureau tool that ignores them. Stale comments and README lines about `browser_new_tab` / `browser_upload_file` corrected.

  `@agentproto/apps`: the `agentproto_bureau_sessions` panel description says what it is (a legacy chrome-live browser-session list, not Bureau).

### Patch Changes

- c38b62d: Session-follow digests no longer present restart catch-up as news.

  After a daemon restart the PR settlement sweep re-asks the forge for every un-settled PR of every live registry session, so PRs merged weeks ago were emitted as `pr-merged` stamped with the sweep time and delivered to followers as fresh events from long-dead sessions.

  - `makePrStateResolver` reads `state,mergedAt`; a merged PR's activity carries `endedAt` (the real merge time) and the `pr-merged` follow event uses it as its timestamp (`PrResolution` is exported; a resolver may still return a bare state).
  - A `pr-merged` event older than 24 h (`FOLLOW_STALE_EVENT_MS`) is ignored and logged, never delivered as new.
  - Every digest line now carries the event time: `[il y a 18 j, 29/10 05:27Z]`, and `[fusionnée il y a 18 j, 29/10 05:28Z]` for a pr-merged.

- 02114df: A harness preset can omit `profileRef` and `defaultModel`. No `profileRef` means the harness bills on its own login (`claude-code-cloud`, or `claude-code`/`codex` logged in): a spawn through that default passes no `access`, exactly like an `agent_start` without `access`. No `defaultModel` means the vendor picks its own default (no model sent). An explicit `profileRef` keeps the existing exists/enabled/allowlist checks. `harness_preset_create`, `harness_preset_list`, default resolution at spawn, `agentproto preset resolve`, reviewer preset resolution `user_preset_resolve` and the config UI's display handle the absent fields (creating one from the config UI form is not supported yet).
- 686e88a: Derive Desktop follow identity from per-call chat metadata
- 686e88a: Derive Desktop follow identity from per-call Codex thread metadata in the MCP bridge, using a request-local connection so concurrent chats cannot share identity, and report `external-inbox` delivery for external followers without claiming a Desktop wake.
- Updated dependencies [c0260c6]
- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
- Updated dependencies [02114df]
- Updated dependencies [a786b17]
  - @agentproto/apps@0.27.2
  - @agentproto/model-catalog@0.15.3
  - @agentproto/sentinel@0.7.0
  - @agentproto/inference-endpoint@1.0.4

## 1.35.0

### Minor Changes

- d6c35a2: Account slots: a `profileRef` may name a slot, `slot:claude-primary`, resolved through the new `accountSlots` map in config.json (slot name -> real auth profile id, settable with `config_set accountSlots.<slot>`). One resolver, `resolveProfileRef`, is used at spawn (before host auth resolution, so a box receives the resolved credential), at restart, and when a `turnRetry.fallback` fires (the slot is kept in `fallbackBase` and resolved late, so a swap made while the session lives is followed). An unknown slot, or one naming a missing or disabled profile, is an explicit error (`account_slot_unresolved`), never a fallback. Sessions record the real profile in `accessProfile` and the requested slot in the new `accessSlot` field, recomputed at each restart. Slots are also accepted by `profileRefs` / `delegateProfileRefs`, `app_run`, cron agent actions, `decision_*` escalation targets, `session_continue_fresh`, `session_migrate`, `sandbox_exec.envProfiles`, workflow agent steps and harness presets; `llm_endpoint_set_upstream_link` refuses them explicitly. New MCP tools `account_slots_list` / `account_slots_swap` and CLI `agentproto accounts slots|swap <family> [--move-alive] [--dry-run]`; `--move-alive` restarts only alive sessions. `agentproto sessions switch-profile` now moves only alive sessions by default; `--include-dead` restores the old behaviour.
- f69f42b: Re-authentication is a first-class verb, per PARENT account. `agentproto auth reauth <profile|parent> [--check] [--json]` runs the parent's own login (opencode-console fully; claude-code, codex and gemini by delegating to their CLI, or saying what to run when it cannot be automated), then verifies the result, reports side effects such as a moved active account, and says what it could not check. One reauth fixes every sub-account profile under that parent, and switching sub-account never needs a re-login. `@agentproto/auth` adds the `ReauthAdapter` registry (one small module per source), `deriveAuthState`, `profileAuthStatus` and the `AuthReauthRequiredError` / `reauthHintOf` seam. `auth profile list` and `auth status` show `expiresAt` and a derived `state` (ok | expiring | expired | unknown) read from the parent account, plus the parent id for a sub-account profile, never a token. A spawn that fails because the owning parent's session is expired or missing now names the `agentproto auth reauth ...` command in the message and in `details.reauth`, instead of a bare 403.
- 42ffebb: A tool authored by `create_tool` can now be run by an agent, in the same session that created it: the new daemon verb `created_tool_call` is in every session's tool list from the start. Every call needs a human-approved, single-use `created_tool_call` approval bound to the tool id, the exact arguments and a hash of the tool's TOOL.md, DRIVER.md and every file in its bundle directory (`.agentproto/tools/<id>/`, where the driver's script must live: an argv, `cwd` or relative-path `..` pointing elsewhere is refused, and an absolute `bin` is refused inside the workspace or hashed when outside it), requested by the calling session; the TOOL.md `approval` class does not lift it. Only tools carrying the `create_tool` authoring marker run this way. `agentproto agent create --grant <action>` (repeatable) and `create_agent`'s `grants` write `actions.granted`; nothing is granted by default, and `create_agent` only lets a calling agent grant actions its own manifest holds.

  The bundle is read once, hashed, and run from a private snapshot, so a script edited after the approval is refused and cannot swap in during the run. `approval_request` for this kind ignores the caller's `title` and `preview`: the daemon builds them from the real tool id, driver command, args, files and hash, and refuses a payload whose hash is not the tool's current one.

- 6d3eec7: New daemon config key `daemon.frameAncestors` lets the operator choose who may frame the app page `GET /apps/:appId/ui`, for example `agentproto config set daemon.frameAncestors https://web.telegram.org,https://webk.telegram.org,https://webz.telegram.org` so a browser-based Telegram client can open an app link inside its iframe. `agentproto serve` validates the list (exact `https://host[:port]` origins, plain `http://` on loopback only, custom schemes such as `vscode-webview:`; never `*`, wildcards, bare `http:`/`https:`, paths or keywords, each dropped with one warning) and passes it to `createGateway({ frameAncestors })`, which forwards it to the HTTP server. With the key absent the response headers are unchanged.
- 9b4ba07: Give the Claude Desktop Chat tab one shared, declared `claude-desktop` identity: `install-mcp` pins the shared MCP URL (with `--dry-run` to print the entry without writing), `hook install --host claude-desktop` prints that URL and ignores `--session`, and messages from a claimed external id are labelled `unverified` in delivered text and inbox digests.
- 6998655: Apps expose imported MCP tools at write and approve access, and `requires.apps[].tools` grants provider tools to the consumer's own agents.

  - `exposes.tools` accepts an `imported:<alias>/<tool>` entry at `access: write` or `approve`, with the same visibility as a bundled entry: hidden in mode `read`, visible in mode `all`, to an AGENT.md opt-in, or through a grant. The caller session reaches the imported server.
  - The gateway re-checks `exposes.tools` per entry (`checkExposedTools`): an invalid entry is skipped and logged on its own, the app's other tools stay.
  - `POST /apps/:appId/tool-call` runs a `write` or `approve` exposed tool only for a caller session with an opt-in, a grant or mode `all`; reads work as before. It applies the gateway's deny rules to every exposed tool, reads included: the caller's tool deny grants and the request's `?denyTools=` / `?allowTools=`, through the same check `/mcp` uses. `agentproto mcp-app` forwards `$AGENTPROTO_SESSION_ID` as the caller.
  - `requires.apps[].tools` (AIP-53 Requirements) lists provider tool MCP names (`bureau_navigate`). Sessions the daemon runs from the consumer's own AGENT.md files (`app_run`, or a manifest path the app declares) get them at the provider's access class. An unexposed name refuses the consumer's install; a missing or unmet provider is reported as `unmetRequires` (`not-installed`, `version-mismatch`, `tool-not-exposed`) by `app_install` and `app_list` and grants nothing. The loader refuses a non-MCP-name `tools` entry, two `apps` entries with the same id, and an unknown `requires` key.

- 8fc52f6: APP.md gains `exposes.prefix` and `exposes.tools` (`{ id, access: read|write|approve, description, inputSchema?, mcpName?, approvalArg? }`), validated at load: `read` is refused on a mutator-tagged or `mutates` tool, `approval*` ids and colliding MCP names are refused. `exposedToolName` is the single place that computes the MCP name (`<prefix>_<name>`, never `:` or `/`). `agentproto mcp-app` registers only `--access read` tools by default (`--access read,write` to opt in), with their real input schema and `readOnlyHint`/`destructiveHint`, and still forwards the original tool id to the daemon. An app without `exposes.tools` keeps the old behavior with a stderr warning. Daemon registration of these tools is not part of this change.
- 3befa19: The `cc:<id>` external row now carries `externalEntrypoint` next to `externalHostSessionId` on `GET /sessions/cc:<id>`. The `agentproto hook inbox` touch reads `entrypoint` (e.g. `claude-desktop-3p` for Claude Desktop) from the Claude registration file `~/.claude/sessions/<pid>.json` as it already reads `hostSessionId`, and `POST /sessions/:id/touch` accepts an optional `entrypoint` (`[A-Za-z0-9._-]{1,64}`). Read-only metadata under the same trust as the touch; a session studio UI can use it to link a Desktop parent back to its app.
- 65633db: Sentinel signal routing, shadow only: a `sentinel.routes` rule table (match subject/types/from, `via` providers, `fallback`, `do: deliver | forward | drop`, `target`, `mode`) resolved most-specific-first, then list order, with visible `builtin:` defaults; an explicit `provider` still wins. `sentinel_watch` and `POST /sentinels` stamp the decision as `route` on the sentinel and log one line to `~/.agentproto/sentinel-routing.jsonl`, but the provider actually used is unchanged. New read-only `sentinel_routes` MCP tool, `GET /sentinels/routes[/explain]` and `agentproto sentinel routes [list|explain <subject>]`. `sentinel.autoWatchPrs`, `sentinel.autoWatchUrgency`, `sentinel.routes` and `sentinel.routing.mode` are now registered config keys.
- 3fb2162: `harness` is the canonical name of the agent CLI a session runs, everywhere `adapter` was accepted. Additive and non-breaking: every old name still works and returns a dated warning ("`adapter` is deprecated and will be removed in the next major of @agentproto/runtime; use `harness`").

  - New MCP tools `harness_models` and `harness_install` (argument `harness`), twins of `adapter_models` / `adapter_install`, which now warn. `harness_list` returns its rows under `harnesses`, with `adapters` kept as a deprecated duplicate; `adapter_list` warns.
  - New HTTP routes `GET /harnesses` and `POST /harnesses/:slug/install`; `POST /sessions/agent` (and `/sessions/chat`) take `harness`; `GET /sessions/:id/export` and `GET /catalog/models` take `?harness=`. The `/adapters` routes and the `adapter` field keep working, with a warning.
  - `harness` is the documented field and `adapter` the deprecated alias on `agent_start` (the old inversion is fixed), `session_continue_fresh` / handoff, `app_run` (and AGENT.md `metadata.harness` first), `catalog_models`, `agent_export`, `user_preset_save`, `POST /user-presets`, `workflow_start` steps, `inbound_watcher_start`, judge gates (`judge.harness`), decision workflow `profileOptions.escalation.harness` and the egress-health probe. Resolution is `harness ?? adapter ?? preset.harness ?? preset.adapter`; a warning rides the tool result's `warnings` and, for spawns, `session:harness-warning`.
  - The session descriptor always carries `harness` when it carries `adapterSlug` (including rows persisted before the field existed, and summary/compact/tree projections); `adapterSlug` stays as a deprecated duplicate. Saved presets mirror `harness` and `adapter`.
  - Config: `defaults.harnesses.<slug>.*` and `daemon.harnessCacheRetentionDays` are read first, with the old `defaults.adapters.<slug>.*` / `daemon.adapterCacheRetentionDays` as a fallback (a field under `defaults.harnesses` wins) and a once-per-content warning. The daemon never rewrites your config file. `config_get` lists the new keys and flags the old ones with `deprecated: { replacedBy, message }`.
  - CLI: `--harness` on `cron add`, `preset add`, `auth provider set`, `sandbox egress-health`, `sessions export` / `story`, and `worktree-agent run`; `--adapter` keeps working and prints the deprecation on stderr. `auth provider set`, `install` and `mcp mount-default` now write under `defaults.harnesses`.
  - New exports: `harnessDefaultsFor`, `harnessDefaultsMap`, `adapterDeprecation`, `resolveHarnessAlias`, `ADAPTER_FIELD_DEPRECATION`, `HARNESS_ALIAS_REMOVAL` (and `harnessConfigDeprecations`, `harnessCacheRetentionDays` from `@agentproto/runtime/config`).

- c6d6c8f: Follow the AIP-36, 41 and 45 rename of `adapter` to `harness`. Manifests accept only the canonical keys, with no alias and no deprecation period.

  Major for `@agentproto/routine`, `@agentproto/harness` and `@agentproto/sandbox`, because the shape they accept breaks: a manifest that was valid before is now rejected.

  - `@agentproto/routine`: a ROUTINE.md `target.agent` requires `harness`. `target.agent.adapter` is rejected with an error that names `target.agent.harness`. `TargetAgent.agent.adapter` becomes `harness`. A failing `target` now reports the arm the author meant instead of a bare "Invalid input".
  - `@agentproto/harness`: a HARNESS.md takes the root `harness` field (required when `protocol: proprietary`). The root `adapter` is rejected with an error that names `harness`. `AgentCliDefinition.adapter` becomes `harness`.
  - `@agentproto/sandbox`: `SandboxDefinition.config` takes `installHarnesses`. `defineSandbox` and `parseSandboxManifest` reject `config.installAdapters` with an error that names `installHarnesses` (`renamedSandboxKeyError`, `INSTALL_ADAPTERS_RENAMED`).
  - `@agentproto/runtime`: a sandbox spawn installs `config.installHarnesses`. Before, a canonical spec validated and then installed nothing. A spec still carrying `config.installAdapters` now fails with `sandbox_spec_invalid` before any box boots. Routine targets reach `agent_start` with `harness`.
  - `@agentproto/cli`: the registry resolver rewrites a proprietary handle's `harness` to its resolved path.
  - `@agentproto/adapter-pi`, `@agentproto/adapter-mastra-controller`, `@agentproto/adapter-mastracode-inprocess`: their manifests declare `harness` instead of `adapter`.

- 3a7286f: feat(usage-presets): usage-named spawn presets (pr-fix/explore/implement/review/deploy)

  The caller names the WORK; the preset fixes the model, auth profile, posture, execution place (local vs OVH sandbox) and never which model to use / which place to use. Enforces the sensitive never-free rule + the 2-free-agents-local cap with sandbox redirect, and wires the new agentproto usage plan entrypoint into @agentproto/cli.

### Patch Changes

- f6036ca: Debug trail for the Claude Code session attestation: the `mcp-bridge` writes one stderr line at startup saying whether it sends `x-agentproto-claude-session` (first 8 characters of the id, or why not) and whether the URL carries `callerSessionId`; its log lines no longer print URL query values. The daemon logs one line per distinct outcome (header accepted and resolved to `cc:<id>`, header refused with the reason, header absent on a shared or anonymous connection), re-emitted at most every 10 minutes.
- d0a6811: The `claude-socket` wake now reaches Claude Code sessions in `bypassPermissions` when the user's `crossSessionInbound` setting is `accept` (read-only from `~/.claude/settings.json`). Without it the frame is still sent, the message is also parked in the inbox, and `message_send` / `message_parent` return `wake: { written: true, reason: "held-by-receiver-bypass", hint }`; the daemon logs `[socket-wake] to= written= reason= pid= rowMode=` and `daemon_health` / `/health` list one `warnings` entry per receiver. `agentproto doctor --fix` adds `"crossSessionInbound": "accept"` (backup, atomic write, other keys kept, no-op if already set) and `agentproto doctor` flags the held receiver.
- aac3b53: The stdio `mcp-bridge` now attests the real Claude Code session: when `CLAUDE_CODE_SESSION_ID` is in its environment (and well formed) it sends `x-agentproto-claude-session` on every request it proxies. The daemon resolves a call that carries that header and the shared `claude-desktop` identity (or none) to the external row `cc:<id>`, the one the hooks touch, so `agent_start` attaches children under it, `message_parent` reaches its hook inbox / socket wake, and sent messages are attributed `cc:<id>` (still unverified). A declared `agent_start.parent` equal to that row is accepted, a different one is refused.
- bccf307: chrome-live: the browser websocket gets a silent keep-alive ping (`heartbeatIntervalMs`, default 25s) so Chrome's idle reaper does not drop it; `ensure` merges the `agentproto browser install chrome-live` ledger as lowest-priority env, ignoring a ledger value that only restates the step's declared default (an accepted default is also no longer persisted) so a default port never pins an endpoint and flips a bare start to attach-first; the empty `chrome-live-ws-url` step is optional in `browser start`; `browser status` probes the adapter's declared `healthPath` instead of a hardcoded `/health`.
- f89c8df: `install-mcp --agent claude-desktop` also writes the shared Chat-tab identity into the Claude-3p profile's `claude_desktop_config.json` when that file exists. Before, only the `Claude/` profile was updated, so a Chat conversation in the other profile kept the old no-identity entry and sent as the anonymous `claude-code` sender.
- 8db9149: Claude Desktop can show pending approvals as Approve / Refuse cards. The `approval-cards` MCP surface is now cards-only: it serves just `approval_card_decide`, a model-visible `approval_pending` tool whose definition links the new `ui://agentproto/approval/pending` widget (one card per pending approval, each with its own one-time ticket, plus a "Nothing to approve" state) and the card resources, with none of the daemon's root tools and no deferral wrapper, so the Desktop entry does not repeat the tool list of the main `agentproto` entry. `agentproto mcp-bridge --surface approval-cards` dials that surface and keeps the query string of `AGENTPROTO_MCP_URL`, and `agentproto install-mcp --approvals` prints (with `--write`, backs up the Desktop config and adds only) an `agentproto-approvals` entry. `install-mcp --uninstall` does not remove that entry; delete the `agentproto-approvals` key from the Desktop config by hand.
- 37f5b4c: Fix the approval card never rendering in Claude Desktop. The card and terminal panel now send `ui/initialize` with `appInfo` and spec `appCapabilities` (they sent `clientInfo`, which Desktop drops), and the card's buttons stay disabled until the handshake succeeds while its details are in the HTML from the start. `install-mcp --approvals --write` now also writes the `agentproto-approvals` entry into the Claude-3p profile when its config exists, with a backup, using absolute node and cli script paths so a Dock-launched Desktop can start it, and reminds you to quit Claude (Cmd+Q) first.
- 6b341cb: `agentproto doctor` checks that the `agentproto hook inbox` command in `~/.claude/settings.json` resolves in your login shell PATH. When it does not, a `claude` started from that shell prints `agentproto: command not found` on every hook and gets no `cc:` row; the check warns with the fix (a PATH export, or an absolute path in the hook command). With `--fix` it prints the diff that would put the absolute path in the hook commands and does not write it.
- 4616de7: The daemon's /mcp gateway now registers the `exposes.tools` of every installed app as `<prefix>_<name>` tools, right after `app_install` and without a restart. `access: read` tools are visible to every caller; `write` and `approve` tools only to a session whose AGENT.md lists the exact MCP name in an `{ kind: mcp, server: agentproto, allow: [...] }` entry (`exposedToolOptIn`, carried across restart and continue-fresh). Exposed tools go through the same deny gate and `?denyTools` filters as the built-in ones. `defaults.apps.exposedTools` (`read` default, `off`, `all`) is the kill-switch, read per request and honored by `POST /apps/:appId/tool-call` too. `app_install` refuses a prefix already held by another app or reserved by a daemon tool family (reinstalling the same appId is allowed); `exposes` is persisted in the app registry. `approval*` ids are never exposed. The transitional rule that every exposed id must be in `ui.tools` is lifted. `mcp-app` now warns on an unknown `--access` value instead of failing, and a malformed or empty `exposes.tools` no longer silently falls back to the legacy behavior.
- bb3cc99: Add the canonical `harness_list` MCP tool. It shares `adapter_list`'s lister, compact/full projection, `{ adapters }` envelope, pagination, `fields` and truncation behaviour, and accepts `harness` (canonical) or `adapter` (legacy alias); naming both with different values is a clear validation error. `adapter_list` keeps its existing schema and payload byte-for-byte for older clients, and old daemons keep serving it. `harness_list` is classified full-only like `adapter_list` (no widening of named profiles or scoped-link tokens), while `APP_UI_DISCOVERY_TOOLS` — owned by `@agentproto/app-client` — gains `harness_list` alongside the legacy name. Consumer clients (Runner Select, Studio, VS Code) stay on `adapter_list` in this delivery.
- cd5f65c: `message_send` accepts `to: "label:<label>"`, which resolves to the single live session carrying that operator-assigned label (no live match is `no_live_session_for_label`, several is `ambiguous_label`; the permission check runs on the resolved session). It also takes `declaredSender: "cc:<session_id>"` from the shared unverified `claude-desktop` identity only, so the recipient sees `[declared sender: cc:<id>, unverified]` with a reply address; it raises no trust and a call with a session identity is refused. The inbox hook text shows the declared sender.
- 7e86016: One public-base resolver (`resolvePublicBase`) so app pages and their links no longer point at 127.0.0.1 behind a tunnel or the rendezvous. Order: `AGENTPROTO_PUBLIC_HTTP_ORIGIN` (a path prefix is now accepted), a daemon-signed `x-agentproto-public-base` header, `X-Forwarded-Host`/`X-Forwarded-Proto`, a non-loopback `Host`, loopback. An `X-Forwarded-Host` with no `X-Forwarded-Proto` now defaults to https for a DNS name (http for localhost, `*.local`, IP literals and single-label hosts), instead of http. The signed header is HMAC-keyed per process, so a client-sent copy is ignored. Pairing channels inject it with the pair page's `<fp>.<domain>/d/<fp>` base (`PairingChannelContext.daemonFingerprint`, `buildDaemonTunnelServerOptions({ publicBase })`), and link-guard now forwards `x-forwarded-proto` plus a signed base for a public Host while stripping client copies. `/mcp` builds panel html per request against that base (`mcpServerFactory` gains a ninth `requestBaseUrl` argument, `injectMcpAppBridge(html, baseUrl?)`, `makeInstalledAppUiApps(..., baseUrl?)`), and the terminal panel derives its WebSocket base from it.
- 1b8449f: npm descriptions no longer name harnesses that were never verified (goose, gemini-cli) or pin a baked CLI version (1.31.0); the README now leads with the runtime line and a quickstart tested on a clean machine.
- 644f94b: Claude Code 2.1.317 writes no permission mode to `~/.claude/sessions/<pid>.json`, so a session started in bypassPermissions was treated as wakeable and a daemon message was reported delivered over the socket without reaching it. `agentproto hook inbox` now forwards the hook input's `permission_mode` on the touch, the external row records it (`externalPermissionMode`, refreshed on every touch that carries one), and the socket wake falls back to the inbox when the registration file or the row says bypassPermissions.
- d8e7bb4: Windows `daemon install` now falls back to a per-user Startup-folder launcher when `schtasks /Create` is refused by group policy, and starts the daemon immediately. `start`, `stop`, `restart`, `status` and `uninstall` recognise the fallback mode; the docs no longer claim a scheduled task is the only no-admin path.
- 8e6e518: `agentproto worktree new` prints the resolved shared turbo cache directory (non-JSON output only), so a manual `pnpm build` in the new worktree can export the same `TURBO_CACHE_DIR` and hit the cache.
- Updated dependencies [a0ecdcb]
- Updated dependencies [f69f42b]
- Updated dependencies [900e930]
- Updated dependencies [5600477]
- Updated dependencies [bccf307]
- Updated dependencies [709ebe5]
- Updated dependencies [6a3a05e]
- Updated dependencies [42ffebb]
- Updated dependencies [bf69bc9]
- Updated dependencies [e039ae5]
- Updated dependencies [936d50e]
- Updated dependencies [6998655]
- Updated dependencies [8fc52f6]
- Updated dependencies [4616de7]
- Updated dependencies [65633db]
- Updated dependencies [3fb2162]
- Updated dependencies [bb3cc99]
- Updated dependencies [c6d6c8f]
- Updated dependencies [bb22cd4]
- Updated dependencies [4945451]
- Updated dependencies [7e86016]
- Updated dependencies [1b8449f]
- Updated dependencies [f001d73]
- Updated dependencies [3f92da0]
- Updated dependencies [3a7286f]
  - @agentproto/driver@0.4.2
  - @agentproto/auth@1.5.0
  - @agentproto/sentinel@0.6.0
  - @agentproto/model-catalog@0.15.2
  - @agentproto/adapter-browser@0.9.2
  - @agentproto/sandbox-computer@0.8.0
  - @agentproto/app@2.6.0
  - @agentproto/worktree@0.22.0
  - @agentproto/app-client@0.5.0
  - @agentproto/harness@4.0.0
  - @agentproto/pairing-host@0.4.1
  - @agentproto/sandbox-e2b@0.11.3
  - @agentproto/usage-presets@0.1.0
  - @agentproto/inference-endpoint@1.0.3
  - @agentproto/secrets@2.2.1
  - @agentproto/apps@0.27.1
  - create-agentproto-app@0.3.10
  - @agentproto/sandbox-box@0.2.41
  - @agentproto/sandbox-instabox@0.2.8
  - @agentproto/acp@0.15.0

## 1.34.0

### Minor Changes

- 88087a1: Add an opt-in `claude-socket` wake adapter for external Claude Code sessions. When `daemon.claudeSocketWake` is true, a level 2 or higher message (next-turn, steer) to a `cc:<session_id>` row is delivered directly to the idle Claude Code process over its per-session unix socket, using the two-frame auth/user wire protocol; the message is consumed rather than also parked in the inbox, so a later Stop/UserPromptSubmit hook cannot re-inject it. Level 1 (fyi), `bypassPermissions` targets, and missing, non-socket, or foreign-owned registration/socket/key all fall back to the existing inbox delivery and report the reason on the send result. The `Notification` hook now refreshes the external row's liveness (POST /sessions/:id/touch), and `hook install` registers it alongside the existing inbox hooks.
- c710e7e: Pad E2E frame plaintext to size buckets once negotiated in the hello
- ec66378: Add named MCP surface profiles (`core`, `orchestrator`, `apps`, `admin`,
  `full`) selectable per request with `?profile=` or daemon-wide with
  `defaults.mcp.profile`, plus a budget test that requires every generated
  daemon tool to be classified.
- c7cbcb5: Make pairing the default phone path and the tunnel phone link opt-in
- 98ec20f: Require operator confirmation before a new pairing is usable

### Patch Changes

- e92466f: `maintain --all` now finds worktrees placed directly at the worktrees root (`<root>/<slug>`, no repo bucket), and takes a repeatable `--worktrees-root <dir>` to scan pools outside the configured root, so repos whose worktrees live elsewhere are no longer skipped.
- 06e0ecc: New config key `worktrees.extraRoots`: extra directories `maintain --all` scans for worktrees, so scheduled maintenance routines cover pools outside the worktrees root without passing `--worktrees-root` on every run. The flag still adds to the list.
- 53f13ba: Add `agentproto pair offer --url` to print the web pair link without a QR
- Updated dependencies [057c438]
- Updated dependencies [1c3c800]
- Updated dependencies [88087a1]
- Updated dependencies [ae6751d]
- Updated dependencies [d7b0174]
- Updated dependencies [d30132f]
- Updated dependencies [c710e7e]
- Updated dependencies [e77be01]
- Updated dependencies [0fcf3f4]
- Updated dependencies [c7cbcb5]
- Updated dependencies [98ec20f]
- Updated dependencies [bfff8fa]
- Updated dependencies [c62b5de]
- Updated dependencies [898175f]
- Updated dependencies [aa778c3]
  - @agentproto/worktree@0.21.1
  - @agentproto/model-catalog@0.15.1
  - @agentproto/sentinel@0.5.0
  - @agentproto/harness@3.1.0
  - @agentproto/acp@0.15.0
  - @agentproto/sandbox-computer@0.7.1
  - @agentproto/apps@0.27.0
  - @agentproto/pairing-host@0.4.0
  - @agentproto/sandbox-box@0.2.40
  - @agentproto/sandbox-e2b@0.11.2
  - @agentproto/sandbox-instabox@0.2.7
  - @agentproto/inference-endpoint@1.0.2

## 1.33.0

### Minor Changes

- f12741f: Let an operator approve a guard-refused branch verdict without retyping it.

  - New `agentproto branch gc approve <sha|branch>... --by <name> [--note <text>] [--repo <dir>] [--dry-run] [--json]`. It copies the stored verdict for each tip and adds `operator: { by, note }`. It refuses, and records nothing, when no verdict is stored, the stored `gate.agree` is not true, no ref named in the verdict still points at its sha, or `--by` is the reviewer.
  - The approval goes through the new daemon route `POST /branches/gc/approve`. The route accepts only `Authorization: Bearer <per-boot token>` (no loopback bypass, no allowlisted Origin, no `?token=`) and refuses any request carrying a session identity (a session token or a caller-session claim). The CLI forwards `$AGENTPROTO_SESSION_ID`, so the command is refused from inside an agent session. The existing `branch_gc_verdict` session refusal is unchanged.
  - `@agentproto/worktree` exports `approveBranchVerdict`; `@agentproto/runtime` exports the `BranchGcOperatorApprover` port (`approveBranchGcVerdict` in `createGateway`).
  - The repo-maintenance `maintain` report prints one `agentproto branch gc approve <sha> --by <your name>` command per queued tip instead of a JSON template, and counts and lists the decision queue and the reviewed-reclaimed list once per tip sha, with the ref kinds on one line.

- 35a339d: branch gc: a deterministic `verified-pr` pass lets a reviewed branch past the line-coverage guard when a `superseded` verdict cites a PR (new optional `landedIn`, else `#N` in the gate) that the forge confirms merged into base, and every file with uncovered lines was touched by that PR, is a consumed `.changeset/*.md`, or is a path base deleted or moved after that PR merged. On by default; `requireOperatorBelowGuard` / `--require-operator-below-guard` turns it off. The outcome and restore log carry `guard: "verified-pr"` with the proof, refusals carry `verifiedPrRefusal`, and the maintain report lists auto-passed tips apart from the human decision queue. New `agentproto branch gc restore <restore-log>` (and the `branch_gc_restore` MCP tool) re-creates deleted refs from a restore log (commands rebuilt from validated fields, the log's repo must be the caller's), refuses to overwrite a ref at another sha, and drops the restored tips' operator approval so the next run re-judges them.
- 0664ea3: Register Claude Desktop chats as external sessions so their per-chat inbox works: runtime gains a trusted `POST /sessions/:id/touch` plus percent-encoded id decoding on the inbox/message routes, and the cli `hook inbox` registers `cc:<session_id>` before its GET while `hook install` drops the legacy `AGENTPROTO_SESSION_ID` env.
- c0dc0c8: Add egress IP health ledger and cooldown-aware slot selection
- 22759dd: `hook inbox` now reads a per-chat inbox id: `cc:<session_id>` from the Claude hook payload, so every Desktop conversation drains its own inbox instead of the one shared via the global `AGENTPROTO_SESSION_ID`. Daemon-spawned sessions (`AGENTPROTO_SESSION_ID=sess_...`) are unchanged, and the old global env is only a legacy fallback when the payload has no session id.
- 1650650: New `agentproto hook pr-stamp`: a Claude Code PostToolUse hook that appends the `@agentproto-bot` provenance footer to a PR opened with `gh pr create` by a session the daemon did not spawn (Claude desktop Code tab, plain `claude`). `agentproto hook install --host claude-desktop` now installs it (matcher `Bash`).
- 1395906: Add a derived "launched by" answer to `session_list` (`launchedBy`) and a `LAUNCHED BY` column between `AGE` and `COMMAND` in the default `agentproto sessions` table, folding the existing parent, caller, operator and origin fields into one readable line.
- 420384b: Add opt-in usage-limit turnRetry class that falls back instead of retrying. Behavior change beyond the new class: a turn that already made a side-effecting tool call no longer walks the AIP-46 fallback chain after an auth or usage-limit failure unless `retryAfterToolCalls` is set.
- 6effe4d: Structured harness questions (AIP-45 multi-field questions). With permission hold on, the ACP client advertises `elicitation.form` and turns a form `elicitation/create` (claude-code's AskUserQuestion: single choice, multiple choice, "Other" free text, several questions at once) into an `agent-prompt` with `request: "question"` and `question.fields`, parked like a permission. `respondPermission(id, { answers })` sends the answers back as the elicitation content. The runtime exposes the fields on `awaitingQuestion` (`requestId`, `fields`), and `permissions_respond`, `POST /permissions/:id` and the new `agentproto permissions answer` accept `answers`. `@agentclientprotocol/sdk` moves to 1.x in `@agentproto/acp`: 0.21.1 stripped the `_meta` and option descriptions the form relies on.
- 650fa3a: Let worktree gc reclaim integrated worktrees whose only changes carry no work (an emptied checkout, turbo's managed AGENTS.md block, or changes already on base), reported as `reclaimReason: "dirty-no-work"` with the sub-cases in `dirtyNoWork`. Anything unexplained keeps its previous class.
- 74c2942: `app_install {dir}` no longer silently re-points an app installed from a live dir into a linked git worktree: that is refused unless `repoint: true` (CLI `agentproto app install <dir> --repoint`), so `agentproto maintain` / `steward` run from a worktree build keep the installed copy. The daemon also self-heals a `dir-missing` record left by a removed worktree by re-pointing it at the main worktree's copy of the same app (fail-closed), reported as a `dir-repointed` registry issue.
- 0bc7927: Bound worktree provisioning with a stall timeout (default 2 min without setup output) and a hard cap (default 30 min). A tripped bound kills the setup process tree and fails the session with the phase, elapsed time and last output lines. Configurable per spawn (`worktree.stallTimeoutMs` / `maxMs`), via `worktrees.provisionStallTimeoutMs` / `provisionMaxMs` or env. The setup hook output now streams into the starting session's output and provisioning start, phases and failure are logged to daemon.log.
- b0d7203: Pick the hostname root of a provisioned tunnel. A provisioning service that serves several domains (the agentik tunnel service now serves `tunnel.agentik.net` and `agentproto.cloud`) assigns the hostname under the `root` the caller asks for, else under the API key's default.

  - `@agentproto/tunnel`: `CreateTunnelInput.root?: string`.
  - `@agentproto/tunnel-agentik`: `create` sends `root` in the PUT body when set.
  - `@agentproto/runtime`: `tunnel_create` and `POST /tunnels` accept `root`. Only `cloudflare-provisioned` takes it (any other provider refuses it, as does an empty value); it is normalized, stored on the descriptor (`TunnelDescriptor.root`, persisted), handed to the provider as `TunnelIdentity.root`, and sent on every PUT (start, restore on boot, hostname swaps). `ensureKeyed` treats a root change as a config change: it restarts the tunnel and, without an explicit hostname request, lets the service assign a new name under the new root.
  - `@agentproto/cli`: `agentproto tunnel create --root <domain>`; the usage text now lists `cloudflare-provisioned`.

### Patch Changes

- 8d3a80e: `branch gc --include-reviewed`: a second deterministic pass, `dep-bump`, reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every line it adds is in `pnpm-lock.yaml` or a `.changeset/*.md`, or is a `package.json` dependency spec (or `version`) that base already declares at an equal or higher semver lower bound. It is computed from git objects only. Any other line keeps the tip in the human queue, including a deleted line base still has, and `depBumpRefusal` names the first unexplained line (also shown on the maintain report's human decision queue rows). The pass is recorded as `guard: "dep-bump"` + `depBump` on the apply outcome and the restore log, and listed under "Auto-passed by dep-bump" in the maintain report. It is on by default, and `requireOperatorBelowGuard` turns it off together with verified-pr.
- 29a0599: `branch gc --include-reviewed`: a third deterministic pass, `history-covered`, runs when verified-pr and dep-bump both refuse. It reclaims a guard-refused tip with an agreeing `obsolete` or `superseded` verdict when every changed file is proven by the dep-bump per-file rules, or is a text file that deletes no line base still has and whose every uncovered added line was added to that same path (or the path base moved it to) by a commit in base's history. Lines from other paths never count. Each path's history is read once per plan, bounded at 50 files and 32 MiB of history per tip, and past the bound it refuses. The pass is recorded as `guard: "history-covered"` + `historyCovered` (files checked, lines matched, per file the oldest and newest base commit) on the plan entry, the apply outcome and the restore log; a refusal sets `historyRefusal`. The maintain report gains an "Auto-passed by history-covered" section and a "history refused" fragment on human queue rows. `requireOperatorBelowGuard` turns it off with the other two passes.
- 440acad: `branch gc restore`: entries of one restore log that map to the same target (with `--local-only`, a remote and a local entry of the same name) are resolved before anything runs, from content rather than log order, so a dry run reports exactly what the real run does. The same sha twice is restored once (the next is `already-present`); when one sha descends from the other, the descendant is restored and the ancestor gets the new `contained` result; diverged shas are both `refused-conflict`, naming each other, until `--sha` picks one. The CLI summary counts `contained`.
- c07426d: `agentproto hook inbox` accepts the `SessionStart` and `Stop` events. On a payload `session_id` it resolves and touches `cc:<session_id>` first, then reads that chat's inbox like `UserPromptSubmit`; `Stop` answers `{"decision":"block","reason":<inbox block>}` only for an unread `steer` item and when `stop_hook_active` is not true. Both stay silent on the legacy env fallback with no payload id. `hook install --host claude-desktop` also wires the `SessionStart` and `Stop` entries.
- 457da84: Remove agreed reviewed held worktrees via worktree_gc, keep the branch
- ededca4: Windows daemon: make the Task Scheduler path work under a Restricted/AllSigned PowerShell execution policy and non-ASCII user profiles. The generated `agentproto-daemon.cmd` launcher switches cmd to UTF-8 (`chcp 65001`) before any non-ASCII path, the install/start/restart hints become `agentproto.cmd ...` when the policy blocks the `.ps1` shim, and uninstall only treats a failed `schtasks /Query` as "already absent" when it reports the task is missing (normalized across English/French and OEM mojibake), so an access-denied query fails with the original error instead of claiming success.
- 6d47d90: Bump the pinned `@agentclientprotocol/codex-acp` wrapper from 1.13.1 to 2.5.0, which bundles `@openai/codex` ^0.165.0, and keep the adapter manifest, docs, and spawn/onboarding fixtures in sync. The `@agentproto/cli` update only refreshes the onboarding detection fixture to match the new wrapper pin.
- 61f0498: Host guard no longer kills work in flight: it reaps idle sessions instead.

  - `agentproto host guard` (and the thin `scripts/host-guard.mjs` cron wrapper) now closes a session through a new `POST /sessions/:id/reap` route instead of `/kill`, so the row is tagged `guard-reaped` (not `operator-stopped`) and stays lazy-resumable.
  - New `work-in-flight` and `child-alive` refusals: a dirty/unpushed/unknown worktree or a live `fix-pr*|exec-*|diag-*|fix-*` session younger than 2 h is never reaped; git probes are bounded to 2 s and any failure keeps the session.
  - The CRIT idle window now has an absolute 900 s floor.
  - `guard-reaped` is a known end reason and a deliberate end, so no automated pass (including eager resume-on-boot) revives it.

- 9a31444: Make branch gc output something an operator can act on.

  - `summarizeBranchGcPlan` adds `summary.distinct`: branch counts keyed by name across ref kinds (a local branch and its remote twin count once), next to the per-kind ref counts. `agentproto branch gc` prints it.
  - The `branch_gc` MCP reply is compact by default: the summary, the plan metadata and one page of entries (name, kind, sha, class, status, reclaimReason / mergedPr / mergedPrMatch / holdReason / lineCoverage.pct / verdictGuard when set), 100 rows per page. An apply pages its outcomes by default (pass `section: "entries"` to page the plan entries instead) and keeps the restore log and `applySummary`. `cursor` pages the same run and the same filtered slice without re-running it, keeping the `section`/`classes`/`limit` it was created with. `fields`, `classes`, `section` and `limit` shape the page, and `full: true` returns today's whole result. Callers that read full plan entries must now pass `full: true`.
  - The repo-maintenance `maintain` workflow requests `full: true` on each branch_gc call, headlines "N branches (M refs)", lists the whole human decision queue (lowest line coverage first) with the `branch_gc_verdict` operator-approval call that clears an entry, and names where the full list is for every other capped list (`review` and `verdictRecords` are now in the run output).

- a2f1257: Resume stranded app-bucket sessions on boot when no peer serves them
- Updated dependencies [bb8ae6b]
- Updated dependencies [ef716d5]
- Updated dependencies [8d3a80e]
- Updated dependencies [29a0599]
- Updated dependencies [f12741f]
- Updated dependencies [440acad]
- Updated dependencies [0d39c7f]
- Updated dependencies [7b7e06b]
- Updated dependencies [35a339d]
- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [f3511ad]
- Updated dependencies [42d1366]
- Updated dependencies [7f9ea8b]
- Updated dependencies [cbbbee8]
- Updated dependencies [c0dc0c8]
- Updated dependencies [457da84]
- Updated dependencies [e65057d]
- Updated dependencies [7f8bf00]
- Updated dependencies [6effe4d]
- Updated dependencies [6c86b8c]
- Updated dependencies [650fa3a]
- Updated dependencies [1b66f60]
- Updated dependencies [0bc7927]
- Updated dependencies [9a31444]
  - @agentproto/app@2.5.0
  - @agentproto/worktree@0.21.0
  - @agentproto/apps@0.26.0
  - @agentproto/model-catalog@0.15.0
  - @agentproto/sandbox-computer@0.7.0
  - @agentproto/pairing-host@0.3.0
  - @agentproto/sentinel@0.4.0
  - @agentproto/acp@0.14.0
  - @agentproto/sandbox-box@0.2.39
  - @agentproto/sandbox-e2b@0.11.1
  - @agentproto/sandbox-instabox@0.2.6
  - @agentproto/harness@3.0.1
  - @agentproto/inference-endpoint@1.0.1

## 1.32.0

### Minor Changes

- 68c476e: Stop per-session adapter config dirs (`~/.agentproto/adapter-config/<id>`) from growing without bound. When a spawn redirects a base dir (opencode's credential `XDG_DATA_HOME`), the tool caches known to derive from it (pnpm store, uv managed Pythons) are now symlinked to the operator's own location instead of being rebuilt per session; confined spawns keep per-session caches. The driver records each dir's disposable paths in `.agentproto-cache.json` (`credentialDataHome.disposable`; opencode lists `snapshot`, `tool-output`, `log`), and a new adapter-cache sweep deletes them once every session of the lineage is dead and quiet for `daemon.adapterCacheRetentionDays` (default 1), keeping the resume store. Runs with the periodic retention sweep, and on demand via `session_gc adapterCaches:true` and `agentproto sessions gc --adapter-caches`.
- 0e0fd10: Adopt the AIP-45 `mode-changed` stream event and typed `agent-prompt` requests (agentproto/agentproto #121).

  `@agentproto/acp`: `StreamEvent` gains the `mode-changed` variant (`modeId`, `previousModeId`, `cause: "caller" | "agent"`, `reason?`) and the `agent-prompt` event gains `request?` (`tool-permission | question | plan-approval`, absent reads as `tool-permission`) with the `question` and `planApproval` payloads (new `AgentPromptRequestKind`, `AgentPromptQuestion`, `AgentPromptPlanApproval` types). The ACP client turns a `current_mode_update` into `mode-changed`: `cause: "caller"` when it echoes the caller's own `setSessionMode`, `"agent"` otherwise, with `previousModeId` from the tracked mode. A `setSessionMode` the agent does not echo is reported once it is applied; when the agent reports another mode during the call, that report stands. No-op updates are not reported.

  `@agentproto/harness`: `capabilities` accepts `mode_events` and `typed_prompts` (booleans, the `HARNESS.schema.json` fields), and re-exports the new acp types.

  `@agentproto/adapter-mastra-controller`: a controller mode switch is a `mode-changed` event instead of the `thought` notice (`cause: "agent"`, `reason: "plan approved"` after an approved plan), and the host's own `setSessionMode` is reported with `cause: "caller"`. Prompts carry `request`, with a `question` payload (choices, or free text on the `answer` option) or a `planApproval` payload (plan text, `planRef`, target mode, approve and reject option ids). Declares `mode_events` and `typed_prompts`. Deprecated: the `_meta` keys `mastra-controller/request`, `mastra-controller/plan` and `mastra-controller/transitionsTo` (and the `META_REQUEST`, `META_PLAN`, `META_TRANSITIONS_TO` exports) are kept for one release as aliases of the typed fields.

  `@agentproto/runtime`: the pending-permission inbox (`GET /permissions`, `permissions_list`) and the session transcript carry `request`, `question` and `planApproval` unchanged; `mode-changed` is recorded in the transcript, relayed from sandbox sessions, exported, and shown as a `[mode]` output line.

  `@agentproto/cli`: `permissions ls` renders a plan from the typed `planApproval` first, falling back to the `_meta` aliases.

- ad378ee: Collapse restart/continue-fresh/`agent_start.succeeds` chains in session listing instead of showing every retired hop under the same label. `session_list`'s new `collapseLineage:true` and `GET /sessions?collapseLineage=true` hide a row whenever another row in the same result points back to it via `resumedFrom`, `continuedFrom` or `succeeds`; `agentproto sessions board` always applies it, since a glanceable one-row-per-session board was otherwise accumulating one dead row per restart for any long-lived session (a persistent brain, a PM) that gets restarted repeatedly.
- d9a8be3: Let a cron job declare `notify: "onFailure"` so a successful `kind: "command"` run reaches followers as an `fyi` inbox entry instead of waking them. A failing command still crashes and wakes. Exposed by `cron_create`, `cron_update`, `cron_list`, `POST /cron`, `PATCH /cron/:id`, and `agentproto cron add --notify`.
- 3f90a9d: Adapter discovery accepts the canonical `harness-` prefix next to `adapter-` (AIP-70): `@agentproto/harness-<slug>` and `@<scope>/agentproto-harness-<slug>` packages are discovered alongside the `adapter-` spellings, the bare `@agentproto/harness` package never matches, and the `harness-` name wins on a same-slug collision.
- 9d5ab2f: Add `agentproto hook install --host claude-desktop`: an idempotent merge of `AGENTPROTO_SESSION_ID` and the `UserPromptSubmit` / `PostToolUse` `agentproto hook inbox` hooks into a Claude Desktop settings file, with `--dry-run` to print the merged JSON. `docs/cli/verbs/hook.md` now documents the full Desktop setup (MCP URL, session id, hooks).
- df0d3cc: `agentproto maintain --max-reviews <n>` caps how many unmerged branches the run sends to a reviewer (newest tip first). It forwards the workflow's existing `maxReviews` input, which the CLI could not set before; without the flag the workflow default (40) still applies. A value that is not a positive integer exits 2 before any daemon contact.
- 3b6ef27: Keep model, billing profile and policy when restarting a session
- ad378ee: Collapse restart / continue-fresh / `agent_start.succeeds` lineage chains to their live tail in session listings. Adds the exported `collapseLineageChains` helper, an opt-in `collapseLineage:true` parameter on `session_list` and `GET /sessions`, and always-on collapsing for `agentproto sessions board` so a repeatedly restarted long-lived session no longer accumulates one dead row per restart under the same label. (Confirms/duplicates `.changeset/collapse-lineage-chains.md`, already included in this PR.)
- 467af3b: Reviewer-proposed changeset for PR #2323. The PR's own changeset covers the worktree/cli/runtime/apps changes; this file additionally bumps `agentproto-vscode` for the mirrored `skipped-stale` outcome and `reason` field in its worktree GC client types. All five packages are listed here in one frontmatter block so no changed package is missed.
- 30961a9: Projected PreCompact checkpoint hook: `defaults.nativeHooks.preCompactCheckpoint: "on"` gives a local claude-code session a synchronous PreCompact (auto) hook running `agentproto hook pre-compact`, which asks the daemon for a checkpoint and always exits 0. Adds the `agentproto hook pre-compact` CLI command, the `preCompactCommand` harness start option, and `reason` / `occurrenceId` / `trigger` on `POST /sessions/:id/checkpoint` (`reason: "native-pre-compact"` never asks the session for a handoff turn and repeats are deduped by `occurrenceId`).
- 97bbe2c: `agentproto sessions wait` now accepts several session ids and fans out concurrently, returning when all of them resolve by default or when the first one matches with `--any` (aborting the remaining waits). The `--timeout` budget is shared across the fan-out, and extra positionals in `--policy` mode now fail with a non-zero exit instead of being silently ignored.
- 3b6ef27: Keep model, billing profile, and context policy when restarting a session.

  `@agentproto/cli`: `sessions restart` gains `--model` and `--access-profile` and routes agent restarts through the daemon so spawn fields (model, wallet, policy, lineage) survive.

  `@agentproto/runtime`: the restart override accepts and validates a `contextContinuity` policy, merging it with the previous resolved policy and carrying it onto the restarted descriptor.

  `agentproto-vscode`: expose `SessionDescriptor.modelPolicy` and add `modelsForAccessProfile`, so an access-profile switch can pick a compatible model and restart with model and account applied atomically.

- 9d5ab2f: Add `agentproto hook install --host claude-desktop`: an idempotent merge of `AGENTPROTO_SESSION_ID` and the `UserPromptSubmit` / `PostToolUse` `agentproto hook inbox` hooks into a Claude settings file, with `--dry-run` to print the merged JSON. The PR already carries an equivalent `.changeset/hook-install-claude-desktop.md`; this is the reviewer's proposed copy so CI can commit it after the review gates.
- 30961a9: Checkpoint before Claude Code's own compaction: `defaults.nativeHooks.preCompactCheckpoint: "on"` projects a synchronous PreCompact (auto) hook running `agentproto hook pre-compact`, which asks the daemon for a checkpoint and always exits 0.
  `POST /sessions/:id/checkpoint` accepts `reason`, `occurrenceId` (deduped) and `trigger`; `reason: "native-pre-compact"` never asks the session for a handoff turn.
- 97bbe2c: `agentproto sessions wait` accepts several session ids and returns when all of them resolve, or on the first real match with `--any`. A single deadline is shared across the fan-out, `--any` only settles on exit 0 and remembers sibling failures, and multi-id `--json` emits one `{ results, mode }` document. Extra positionals in `--policy` mode now fail with a non-zero exit instead of being silently ignored.
- a255a13: Make `worktree gc` and `worktree archive`/`rm` safe for unmerged commits. A detached HEAD is now reclaimed by `gc` only when its sha is proven in base (ancestor, squash, patch, or a merged PR's head) and is held otherwise; proven ones are reclaimed by default, so `maintain` handles them, and `--include-detached` stays accepted. `archive`/`rm` keep the branch unless it is proven merged into base (`--force` overrides), print the decision, and record it in `MANIFEST.json`. The `worktree --help` text for `archive` now states exactly what is preserved.
- 467af3b: Follow-ups on `worktree gc`/`status` and the `maintain` workflow:

  - `worktree gc --apply` (and the daemon's `worktree_gc` apply from a precomputed plan) re-checks each entry's branch, HEAD sha and index mtime right before touching it, and skips with `skipped-stale` if anything moved since the plan was made.
  - Liveness now consults the daemon's session registry (an alive session whose cwd is the worktree, or under it, blocks reclaim) and the newest mtime among modified/untracked files, not only the index; it degrades to mtime-only and says so when the daemon is unreachable.
  - `pnpm-lock.yaml` is noise only when the worktree's `package.json` files are unchanged versus HEAD; a changed manifest keeps the lockfile as real dirt. An explicit `--noise` override still wins outright.
  - `worktree ls --status` and the gc/maintain integration state gain `closed-unmerged(#N)` for a branch whose PR was closed without merge.
  - The `maintain` reviewer input carries each candidate's PR state (open/merged/closed-unmerged/none) and a `git cherry` summary against the compare base; the maintain report prints one reason line per verdict.
  - Forge resolution normalizes `github.com-<alias>` SSH host aliases to `github.com` for the owner/repo slug, resolves the `gh` token from a neutral cwd, and both `ls --status` and `gc` print once to stderr when PR status can't be fetched instead of staying silent.
  - `worktree gc` lists and classifies worktrees with bounded concurrency instead of serially, cutting a ~40-worktree sweep from the 50s+ range down substantially (see PR body for before/after numbers).

### Patch Changes

- da71f8c: `@agentproto/adapter-mastra-controller` now answers the Mastra AgentController's requests. A tool approval, an `ask_user` question and a `submit_plan` plan approval each surface as an AIP-45 `agent-prompt` event, answered through `respondPermission`. An approved plan lets the controller switch to the mode's `transitionsTo`, reported as the existing mode-switch notice; a rejected plan stays in its mode with the feedback. The manifest's `permissions` rules pre-answer matching tools. Without `permissionHold` the client answers in place: tools are allowed, a question gets a "no user" answer, a plan is rejected. Capabilities now claim `tool_calls`. A plan's text is read only from a regular file under the session cwd (symlinks resolved), at most 256 KiB; otherwise the prompt carries "plan not readable: <reason>". A `multi_select` question is answered with a single pick.

  `@agentproto/cli` lists `mastra-controller` in the bundled adapter catalog, and `permissions ls` renders a mastra-controller plan approval's plan text.

  `@agentproto/harness`: the `respondPermission` doc no longer says only the ACP arm implements it.

- ac14e7d: branch gc: a branch whose work landed through a merged PR is now `pr-merged` (reclaim) even when its tip is not that PR's exact head. Two new deterministic matches, both read from one `git log --stdin` over every merged PR head that is present locally: `ancestor` (the tip is an ancestor of a merged PR's head, the PR kept going after the branch stopped) and `patch` (every non-merge commit of the tip has a patch-equivalent commit, same `git patch-id --stable` and same author time and email, in some merged PR's history, so a rebased branch or one whose commits landed across stacked PRs matches). Entries carry `mergedPrMatch` (`head`, `ancestor` or `patch`) next to `mergedPr`. Before, these branches sat in the review class, where the line-coverage guard refused their agreeing verdicts. The plan still never fetches: a merged PR head missing from the object database offers no match.
- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (`projectNativeMemory`, `diffNativeMemory`, `nativeToMemoryV1`, `nativeMemoryProposals`, `nativeMemoryUnavailable` and the snapshot helpers) and a `memoryProjection` start option: the claude-code driver pins `autoMemoryDirectory: <configDir>/memory` in the isolated `settings.json`, writes one `agentproto_<slug>.md` topic file per in-force item plus a bounded fenced block at the top of `MEMORY.md`, and persists a `{file: sha}` snapshot in the config dir. When auto memory is off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`, a repo `autoMemoryEnabled: false`) or the repo pins its own `autoMemoryDirectory`, it projects nothing and appends the digest to the system prompt instead. `@agentproto/runtime` routes a `native-dir` adapter's digest selection into that option and, at each turn end and session exit, diffs the dir and writes new or changed native files to the agent's store as proposals, never commits, once per content. `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's `capabilities.memory.capture`.
- 82f33b4: `@agentproto/cli` no longer fails to build in a pnpm workspace where the optional native `canvas` is installed but not compiled (for example one that sets `canvas: false` in `allowBuilds`). `canvas` is an optional peer of `linkedom`, which the bundled runtime reaches through `defuddle`; linkedom loads it inside a `try`/`catch` with a shim fallback, so it is now kept external and the guarded `require("canvas")` runs at load time instead of tsup bundling `canvas/lib/bindings.js` and stopping on the missing `canvas.node`.
- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- e7bda96: Fix the Claude Cloud CI lane losing its first `turn-end`. `sessions wait` now accepts `--since <seq>` so a spawn-then-wait caller can replay a turn that finished before the wait process started. The adapter also pre-trusts its cwd without risking the user's config (atomic write, skipped when already trusted, never overwritten on a parse failure) and re-answers a trust dialog that re-renders until it is accepted, so `claude --cloud` cannot stall on the folder-trust prompt.
- dc4f402: `agentproto hook inbox` now reads the daemon session id from `--session`, else `$AGENTPROTO_SESSION_ID`.
  It no longer falls back to `$CLAUDE_CODE_SESSION_ID` or the hook payload's `session_id`, which are the harness's own ids.
- b3225f0: Rename the keepAlive boot-resume idle cutoff to `daemon.bootResumeKeepAliveMaxIdleMinutes` with a 30-minute default (0 disables). This replaces the `daemon.bootResumeKeepAliveMaxIdleHours` key shipped in #2413. No release consumed the hours key in between, so the rename does not break any published config. Only explicitly pinned sessions remain exempt, and completed sessions drop `keepAlive`.
- 152ec6e: The daemon serves the AIP-72 memory store as MCP tools: `memory_search`, `memory_list`, `memory_read`, `memory_write` (default mode `propose`), `memory_supersede`, `memory_archive` and `memory_dismiss`. Anyone proposes; a commit, supersede, archive or dismiss needs the operator or a session spawned with the `supervisor` role, read from the role now recorded on every session's descriptor (`meta.role`); a session whose agent sets AIP-42 `memory.enabled: false` writes nothing. The default store lives at `~/.agentproto/memory` (new config key `memory.root`), and an agent's AIP-42 `memory.store` wins when it names a files root. An agent whose AGENT.md binds memory (`memory.enabled: true`, `store` or `anchors`) gets the AIP-72 section 9 digest of its in-force, in-scope items appended to its system prompt at spawn, bounded with an "items left out" line; an adapter declaring `capabilities.memory.inject: native-dir` gets none through this path. `@agentproto/cli` forwards the adapter's `capabilities.memory.inject` to the runtime. `@agentproto/agent` types the AIP-42 `memory` block's AIP-72 fields (`enabled`, `store`, `anchors`) on `MemoryConfig`.
- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.
- e7bda96: Fix `sessions wait --until turn-end` treating a freshly spawned prompted session as idle before its first turn ran. The idle short-circuit now requires at least one completed turn (or a terminal session status) before deciding there is nothing to wait for.
- f767993: Raise the autocompact absolute-threshold ceiling (`contextContinuity.autoCompactAtTokens`) from 200000 to 600000 tokens so a session on a 1M-token window can compact later than 200k. The default (150000) and `0` = disabled are unchanged.
- 72b10a2: Fix `agentproto sessions list --fields a,b` crashing with `Cannot read properties of undefined (reading 'length')` when rendering a table without `--json`. Projected rows now print as a plain table with exactly the requested columns in the requested order, using `-` for missing values.
- da71f8c: `@agentproto/adapter-mastra-controller` now answers the Mastra AgentController's requests: tool approvals, `ask_user` questions and `submit_plan` plan approvals surface as AIP-45 `agent-prompt` events answered through `respondPermission`. A suspended run keeps its turn open until the answer resumes it, and the manifest's `permissions` rules pre-answer matching tools. Capabilities now claim `tool_calls`.

  `@agentproto/cli` lists `mastra-controller` in the bundled adapter catalog.

- 152ec6e: AIP-72 daemon memory surface. `@agentproto/runtime` serves the memory store as seven `memory_*` MCP tools with a propose/commit write policy (commit, supersede, archive and dismiss require the operator or a `supervisor` session, read from `meta.role` on both the sync and async-worktree descriptors; `memory.enabled: false` sessions write nothing), resolves a per-agent `memory.store` for both the spawn digest and the tools, adds the `memory.root` config key, and appends a bounded AIP-72 section 9 digest to the system prompt at spawn. `@agentproto/agent` types the AIP-42 `memory` block's AIP-72 fields (`enabled`, `store`, `anchors`). `@agentproto/cli` forwards the adapter's `capabilities.memory.inject` to the runtime. `@agentproto/memory` documents the daemon tools and digest in its README.
- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (project/normalize/diff/snapshot helpers) and a `memoryProjection` start option that pins `autoMemoryDirectory` inside the session config dir, writes one `agentproto_<slug>.md` per in-force item plus a bounded `MEMORY.md` index block, and falls back to the system-prompt digest when auto memory is off or the repo pins its own dir. `@agentproto/runtime` routes a `native-dir` adapter's selection into that option, splits `selectMemoryItems`/`renderMemoryDigest` out of the digest builder, and diffs the projected dir at turn end and exit to write new or changed native files as proposals (never commits, once per content). `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's capture capability. `@agentproto/memory` documents the native memory behavior.
- 82f33b4: Keep the optional native `canvas` peer external in the `@agentproto/cli` bundle so a workspace where `canvas` is installed but not compiled no longer fails the build through `linkedom`'s guarded `require("canvas")`. The guarded require now resolves (or falls back to linkedom's shim) at load time instead of tsup bundling `canvas/lib/bindings.js` and failing on the missing `canvas.node`.
- c576bcd: When `defaults.nativeHooks.command` is unset, the projected `PreCompact` hook now runs the CLI that serves the daemon by absolute path (`'<node>' '<cli-entry>'`), so a launchd/systemd daemon with a minimal `PATH` still finds it; an explicit value still wins. The runtime exports `servingCliCommand` and `setServingCli`, and the CLI's `serve` command registers the serving CLI for spawned and restarted sessions.
- ac14e7d: branch gc: a branch whose work landed through a merged PR is now `pr-merged` (reclaim) even when its tip is not that PR's exact head. Two new deterministic matches read from one `git log --stdin` over every merged PR head present locally: `ancestor` (the tip is an ancestor of a merged PR's head) and `patch` (every non-merge commit of the tip has a patch-equivalent commit, same `git patch-id --stable` and same author time and email, in some merged PR's history, so a rebased branch or one whose commits landed across stacked PRs matches). Entries carry `mergedPrMatch` (`head`, `ancestor` or `patch`) next to `mergedPr`. The plan still never fetches: a merged PR head missing from the object database offers no match.
- e301b84: Move the Anthropic unified rate-limit header parser into `@agentproto/quota` and have the runtime remaining-quota reader use it. The CLI now imports the sentinel view type from `@agentproto/sentinel` instead of the runtime re-export.
- f767993: Raise the autocompact absolute-threshold ceiling (`contextContinuity.autoCompactAtTokens`) from 200000 to 600000 tokens, so a session on a 1M-token window can be configured to compact later than 200k. Default (150000) and `0` = disabled are unchanged.
- 68b863b: Stop eager-resuming keepAlive sessions idle past a configurable cutoff
- 72b10a2: Fix `agentproto sessions list --fields a,b` crashing with `Cannot read properties of undefined (reading 'length')` when printing a table. Projected rows now render as a plain table with exactly the requested columns, in the requested order (`-` for missing values).
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [b67f58e]
- Updated dependencies [0e0fd10]
- Updated dependencies [59256dd]
- Updated dependencies [ac14e7d]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [3f90a9d]
- Updated dependencies [e45c909]
- Updated dependencies [03d7c58]
- Updated dependencies [01796b2]
- Updated dependencies [8a28a15]
- Updated dependencies [e395b66]
- Updated dependencies [e301b84]
- Updated dependencies [f1dab61]
- Updated dependencies [e47f3cd]
- Updated dependencies [8c86ff8]
- Updated dependencies [dd134f4]
- Updated dependencies [e301b84]
- Updated dependencies [59256dd]
- Updated dependencies [467af3b]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [8a28a15]
- Updated dependencies [1a3b9f9]
- Updated dependencies [03d7c58]
- Updated dependencies [4a1139a]
- Updated dependencies [8c87741]
- Updated dependencies [b027bf4]
- Updated dependencies [3b505bf]
- Updated dependencies [f765a96]
- Updated dependencies [ac14e7d]
- Updated dependencies [4a1139a]
- Updated dependencies [30961a9]
- Updated dependencies [a5475aa]
- Updated dependencies [3b505bf]
- Updated dependencies [8c87741]
- Updated dependencies [4464e19]
- Updated dependencies [e301b84]
- Updated dependencies [2584203]
- Updated dependencies [9fb4e90]
- Updated dependencies [a255a13]
- Updated dependencies [467af3b]
  - @agentproto/harness@3.0.0
  - @agentproto/app@2.4.1
  - @agentproto/acp@0.13.0
  - @agentproto/worktree@0.20.0
  - @agentproto/model-catalog@0.14.1
  - @agentproto/provider-kit@0.6.0
  - @agentproto/sentinel@0.3.0
  - @agentproto/pairing-host@0.2.12
  - @agentproto/sandbox-computer@0.6.0
  - @agentproto/sandbox-e2b@0.11.0
  - @agentproto/inference-endpoint@1.0.0
  - @agentproto/apps@0.25.0
  - @agentproto/workspace@2.0.0
  - @agentproto/sandbox-box@0.2.38
  - @agentproto/sandbox-instabox@0.2.5
  - @agentproto/driver@0.4.1
  - @agentproto/adapter-browser@0.9.1
  - @agentproto/runtime-profile-standard@0.1.4

## 1.31.0

### Minor Changes

- 76003b9: Declare native hook capabilities under `capabilities.hooks`, report them from harness capability discovery, and echo a session harness's declared hooks from `session_capabilities`.
- d3d7119: Add AIP-46 session presets: `tags`, `extends`, `defaultFor`, `modelPolicy`,
  nested `config` and key-merged `options` on the user preset store; one pure
  session-config resolver shared by the spawn path and exposed as
  `agentproto preset resolve` / `user_preset_resolve`; preset model policies
  compose with the request's so both apply.
- d3d7119: Add AIP-46 session presets: `tags`, `extends`, `defaultFor`, `modelPolicy` and
  an optional nested `config` on the user preset store; one pure session-config
  resolver used by the spawn path and exposed as `agentproto preset resolve` /
  `user_preset_resolve`; preset model policies compose with the request's.

### Patch Changes

- 0c114ae: Add the opt-in brain-ingest reaction on `agentproto:session-completed`, owned per workspace via `defaults.reactions.brainIngest.workspaces`, with boot reconciliation and a gateway handle method.
- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- bcb6a8c: Keep sandbox gc off boxes a live successor or paused teardown holds
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [7a90c4b]
- Updated dependencies [52f8616]
- Updated dependencies [97a0074]
- Updated dependencies [d3ce829]
- Updated dependencies [61e6068]
- Updated dependencies [a00f77d]
- Updated dependencies [8d8c10c]
- Updated dependencies [e1fa90e]
- Updated dependencies [a68476e]
- Updated dependencies [89012c2]
- Updated dependencies [8d53429]
- Updated dependencies [84ac51b]
- Updated dependencies [d3dd524]
- Updated dependencies [76003b9]
- Updated dependencies [5ab8114]
- Updated dependencies [f41d51c]
- Updated dependencies [8d53429]
- Updated dependencies [804db17]
- Updated dependencies [e1fa90e]
- Updated dependencies [97a0074]
- Updated dependencies [5ab8114]
- Updated dependencies [d3ce829]
- Updated dependencies [0865827]
- Updated dependencies [61e6068]
- Updated dependencies [89012c2]
  - @agentproto/harness@2.16.0
  - @agentproto/workspace@1.1.0
  - @agentproto/inference-endpoint@0.12.0
  - @agentproto/app@2.4.0
  - @agentproto/apps@0.24.2
  - @agentproto/app-client@0.4.4
  - @agentproto/model-catalog@0.14.0
  - @agentproto/sandbox-computer@0.5.0
  - @agentproto/sandbox-e2b@0.10.0
  - @agentproto/worktree@0.19.1
  - @agentproto/adapter-browser@0.9.0
  - @agentproto/sandbox-box@0.2.37
  - @agentproto/sandbox-instabox@0.2.4
  - @agentproto/acp@0.12.0
  - @agentproto/auth@1.4.0
  - @agentproto/driver@0.4.0
  - @agentproto/secrets@2.2.0
  - @agentproto/provider-kit@0.5.0
  - @agentproto/runtime-profile-standard@0.1.4
  - create-agentproto-app@0.3.9
  - @agentproto/pairing-host@0.2.11
  - @agentproto/workflow-loader@0.2.10

## 1.30.0

### Minor Changes

- d732326: App services run as deterministic managed processes: replace the LLM-prompted owner session with a detached, non-PTY child process spawned and supervised by the daemon (sessions-registry registration, structured `cwd/command/args` service declarations with legacy `entry` compatibility, restart backoff + rolling-window cap, group-kill cleanup gated by PID-identity checks, per-app serialization, own `daemon.resumeServicesOnBoot` knob defaulting on, and full reconcile purging services removed from a manifest).
- a3075d4: Auth-profile switching: pick an existing profile for a session, and move every session off a profile in one command.

  The VS Code extension's session "Auth profile" picker only offered "+ add profile": the existing profiles in `~/.agentproto/auth-profiles.json` were never listed, because the picker showed only the profiles the CATALOG marked eligible for the session's route, and that set is empty whenever the route lookup misses. The picker now lists the profiles the daemon knows (name/label only, never key material) and, when one is picked, restarts the session onto it via `POST /sessions/:id/restart` with `access.profileRef`.

  The new `agentproto sessions switch-profile --from <profileRef> --to <profileRef>` does the same for a whole fleet: every session currently billing against the `from` profile is restarted onto the `to` profile in one command. Live sessions are restarted too (any in-flight turn is interrupted); use `--dry-run` to preview.

  - The restart keeps the session's POSTURE: switching the wallet never silently changes what the agent may do.
  - A restart continues the conversation under a NEW session id, so the cron jobs that targeted the old id are RE-ARMED: their target moves to the successor id (persisted with the job file), instead of failing the next tick with "session not found". Agent-label targets are resolved at fire time and need no re-arm.

- 07f5b70: Autocompact: an ABSOLUTE token threshold that compacts an idle session's context, plus the resume prompt that follows it.

  The context-continuity policy was percent-only (`warnAtPct` / `compactAtPct` / `continueFreshAtPct` / `hardStopAtPct`), which cannot fire on a large window: 558k tokens in a 1M-token context is "55% full", the warn band, so nothing ever compacted while every call re-read the whole context. The new `contextContinuity.autoCompactAtTokens` is a token COUNT, not a percentage, so it behaves the same on a 200k and on a 1M window.

  - Threshold: default 150000 tokens, clamped into `[1000, 200000]` (a value above the maximum is clamped down, never rejected), `0` disables. Configurable per session (`agent_start` → `contextContinuity.autoCompactAtTokens`), per agent/adapter default (`defaults.contextContinuity` / `defaults.adapters.<slug>.contextContinuity` in the daemon config) and from the CLI (`agentproto sessions restart --auto-compact-at-tokens <n>`, which also carries the policy across the restart).
  - Behaviour: fires at a turn boundary only on an IDLE session (turn ended, no background task outstanding), never twice while a compaction is in flight, and compacts through the same `/compact` path as the `session_compact` verb (a checkpoint is written first).
  - Resume: after the compaction a short resume prompt is injected ONLY when a mission is in progress (a non-empty `goal` section in the continuity checkpoint written just before the compaction). The prompt cites the path of the full transcript, so the session can look up anything the summary dropped.
  - `session_context_status` now reports `autoCompactAtTokens` and `autoCompactAboveThreshold`.

  Conversation resumption: two new MCP tools, `transcript_search` and `transcript_read`, that look back along a session's LINEAGE.

  After a restart (or a continue-fresh handoff) the history a session is carrying on lives in its predecessors' transcripts, not in its own: the new row starts with an empty `events.jsonl`. The two tools walk that lineage (the restart link `resumedFrom`, the continue-fresh link `continuedFrom` and the handover link `succeeds`) and return DATED EXCERPTS, never a whole transcript: a per-excerpt cap, a total character cap and a result cap, with the transcript streamed (never slurped).

  The shared logic lives in the runtime package (`transcript-search.ts`, internal: used by the MCP tools and not a public subpath export of `@agentproto/runtime`), not in the vscode package: the vscode extension's `searchTranscripts` command is a UI over the daemon's brain query (`GET /brain/query`), which needs an ingested corpus, while these tools read the transcripts directly and need none.

- c9553f7: Let a `prompt-session` cron job target an AGENT LABEL instead of a session id: `action.agent` (or the `agent:<label>` spelling in `sessionId`, from `cron_create` or `agentproto cron add --target-session agent:<label>`). The label is resolved when the job FIRES, not when it is created, so the job survives the target agent being relaunched under a new id (a restart or continue-fresh keeps the label, the id changes). Resolution picks the newest live session with that label (exact, case-insensitive), follows a retired session's successor chain, revives an ended session through the usual restart path, and otherwise fails the tick naming the label; the run result records the session id the label resolved to. Jobs that carry a plain `sessionId` keep working unchanged.
- 5af6f44: `agentproto host guard`: deterministic periodic host watchdog. On `host health` WARN it closes the oldest already-idle sessions (never busy, keepAlive, pinned, waiting, watched, or ancestor of a live session), just enough to fall back under the sessions threshold; on CRIT it sweeps harder, writes a marker that makes `agentproto workflow start|run-file` refuse to start workflows (override with `--force`) until the host recovers, and — after the cleanup pass, never before — escalates to a brain session or a fresh agent. Includes `--dry-run`, JSONL logging, and a bootstrap `scripts/host-guard.mjs` for cron use.
- a3075d4: Auth-profile switching across the fleet and in the VS Code extension.

  `agentproto sessions switch-profile --from <profileRef> --to <profileRef>` moves every session billing against one profile onto another through the daemon's restart-with-override route, with `--dry-run` and `--json` output.

  The runtime re-arms `prompt-session` cron jobs on a session restart: when the conversation continues under a new session id, jobs that named the retired id are re-pointed at the successor (persisted with the job file) instead of failing their next tick. Agent-label targets are resolved at fire time and are left alone.

  `agentproto-vscode`'s session auth-profile picker now lists every profile the daemon knows (eligible ones first, the rest flagged), and applies the pick via `restartSessionWithOverride`, so a session whose route the catalog does not know no longer offers only "+ add profile".

- 4191fe7: Finish cold-start install and provider auth in one command: share the `config.json` helpers, pin global npm installs to the CLI's prefix, enroll adapters from `agentproto install`, write adapter `api-key` defaults from `auth provider set`, and hot-reload stored provider keys in a running daemon via `POST /providers/reload`.
- fb025f0: Provider-control-plane orphan GC: `agentproto sandbox gc` and the new `sandbox_gc` MCP tool sweep a provider for boxes it still holds (and still charges RAM for) that the daemon's sandbox registry never knew and that no live session references, listing them (state, age, memory) and deleting them with `remove(..., { force: true })` only under `--apply` (dry run by default).

  A candidate must be PAST A 15-MINUTE GRACE WINDOW (`ORPHAN_GRACE_MS`) and carry NO attached session (`sessions === 0`); the new `--include-attached` CLI flag (and the MCP tool's `includeAttached`) lifts the attached-session check explicitly. A box the provider does not date can never be proven stale and is never proposed. The shared gone-detection of the ledger gc (`GONE_RE`/`isGoneError`) now also decides "already disappeared" on the provider sweep, and a sweep that never ran (no daemon, no provider configured, no `listBoxes`) is reported as `not scanned` instead of "no orphan found".

  Adds `SandboxProvider.listBoxes`/`SandboxProviderBox`, the computer provider's `GET /v1/computers` listing (`ComputerControllerClient.listComputers`), the `computerListEntrySchema`/`computerListResponseSchema` contract, and the `--provider` / `--include-attached` CLI flags. A box held by a live session is never a candidate and a failing provider is reported without stopping the sweep of the others.

- 4191fe7: Finish cold-start install and provider auth setup in one command, and let a
  hot reload rotate or retract keys the store injected earlier.

### Patch Changes

- 8f1c7e0: fix(cli): stop `agentproto mcp-bridge` from outliving its stdio host

  The bridge parked forever and ignored stdin EOF, so a killed host left one orphaned bridge per session (ppid 1, ~35 MB each) until the machine swapped (45 orphans / ~4 GB observed). It now exits when stdin closes, when the stdio transport closes, or, on POSIX, when it is reparented because its parent died — even when the stdio pipe stays open.

- a63eafb: fix(sandbox): never lose work to a box that outlives its welcome — bounded pre-deadline checkpoints, host-side rescue push on a wedged low-disk session, release dead-session boxes, capacity-free teardown

  - A session's end-of-turn checkpoint raced the provider's reaper: the box
    hit its E2B lifetime mid-turn ("sandbox not found") and the periodic
    checkpoint had pushed nothing. The deadline-near checkpoint is now
    BOUNDED to the remaining lifetime minus a safety margin (it never runs
    past the deadline), and a renewal while a turn is in flight is retried
    instead of falling through to the checkpoint branch after one failure.
  - Low disk + a wedged session (ENOSPC never settles after interrupt):
    when a forced low-disk checkpoint does not secure the box's work, the
    proxy runs a HOST-side rescue push — `git add -A` + `commit
--no-verify` + force-push to a `rescue/<session>` branch, executed via
    `sandbox exec`, and emits the rescue outcome as an agent warning.
  - A session that DIED (crashed / killed / errored) used to leave its box
    paused and RAM-held (the computer provider kept answering "capacity
    exhausted (available 511)"). The watchdog-driven death now ends with
    `close({ deathRelease: true })`: checkpoint → notify → REALLY release
    the box (kill/stop, never a memory-holding pause).
  - Teardown and `sandbox rm --box` never need capacity: `SandboxProvider`
    gains an optional `remove(sandboxId)` that destroys the box on the
    control plane WITHOUT connecting to it (which used to RESUME a
    suspended computer just to delete it, needing free RAM first).
    `sandbox gc` / reaping prefers `remove`; a periodic automatic
    `sandbox gc` runs on the daemon (1 h cadence,
    `AGENTPROTO_SANDBOX_GC_INTERVAL_MS` overrides / disables) reaping
    boxes whose origin session is dead.

- Updated dependencies [d732326]
- Updated dependencies [9bf6d95]
- Updated dependencies [c66d8bf]
- Updated dependencies [43e1fbc]
- Updated dependencies [a33bdeb]
- Updated dependencies [1b79127]
- Updated dependencies [d1e8263]
- Updated dependencies [e613028]
- Updated dependencies [42f8b1c]
- Updated dependencies [e4d1185]
- Updated dependencies [e613028]
- Updated dependencies [1b79127]
- Updated dependencies [ab53381]
- Updated dependencies [733a92a]
- Updated dependencies [43e1fbc]
- Updated dependencies [9bf6d95]
- Updated dependencies [e489439]
- Updated dependencies [d1e8263]
- Updated dependencies [c14b061]
- Updated dependencies [ab53381]
- Updated dependencies [e4d1185]
- Updated dependencies [fb025f0]
- Updated dependencies [a63eafb]
- Updated dependencies [60b0d56]
  - @agentproto/app-kit@2.3.0
  - @agentproto/model-catalog@0.13.2
  - @agentproto/apps@0.24.1
  - @agentproto/sandbox-computer@0.4.0
  - @agentproto/app-client@0.4.3
  - @agentproto/worktree@0.19.0
  - @agentproto/workspace@1.0.2
  - @agentproto/driver-agent-cli@2.15.0
  - @agentproto/sandbox-e2b@0.9.1
  - @agentproto/sandbox-box@0.2.36
  - @agentproto/sandbox-instabox@0.2.3
  - create-agentproto-app@0.3.8
  - @agentproto/llm-endpoint@0.11.15

## 1.29.0

### Minor Changes

- cc06be2: Add sandbox_checkpoint_gc daemon tool and wire it into maintain workflow
- 8b228b0: Add `AgentStep.access` / `AgentStep.route` and forward model-role auth `profile` and `route` to the maintain workflow's reviewer spawns. Add the opt-in `maintain --apply-reviewed` input, which reclaims agreed `review`-class branches subject to `branch_gc`'s line-coverage guard and reports guard refusals in the run report.
- cc06be2: Add the `sandbox_checkpoint_gc` MCP tool (plus `sandbox_checkpoint_gc_status`) for sweeping stale `agentproto-checkpoint/*` refs, a `SandboxCheckpointGcRunner` port wired through the serve gateway, and checkpoint plan/apply steps in the repo-maintenance `maintain` workflow.
- 8b228b0: Pass a model role's auth `profile` and `route` to the maintain workflow's reviewer agent steps, and add the opt-in `applyReviewed` input that reclaims agreed reviewed branches under branch_gc's line-coverage guard.

### Patch Changes

- b2593c3: Add `capabilities.deferredToolDiscovery` and wire it through the adapter resolver: a harness that cannot call a tool omitted from its last `tools/list` (opencode rejects it client-side) now gets the daemon self-mount eager, so `daemonMount` no longer hides `branch_gc_verdict` and other tools behind a `tool_search` the model cannot use.
- Updated dependencies [7bf4955]
- Updated dependencies [ed1462e]
- Updated dependencies [cc06be2]
- Updated dependencies [b2593c3]
- Updated dependencies [e2d0b48]
- Updated dependencies [b22adfe]
- Updated dependencies [7bf4955]
- Updated dependencies [8b228b0]
- Updated dependencies [cc06be2]
- Updated dependencies [ed1462e]
- Updated dependencies [4d50b9b]
- Updated dependencies [e2d0b48]
- Updated dependencies [8b228b0]
- Updated dependencies [4d50b9b]
  - @agentproto/apps@0.24.0
  - @agentproto/worktree@0.18.0
  - @agentproto/driver-agent-cli@2.14.0
  - @agentproto/sandbox-computer@0.3.1
  - @agentproto/sandbox-e2b@0.9.0
  - @agentproto/sandbox-box@0.2.35
  - @agentproto/sandbox-instabox@0.2.2

## 1.28.1

### Patch Changes

- Updated dependencies [7411ddf]
- Updated dependencies [3abaa5d]
- Updated dependencies [3abaa5d]
  - @agentproto/sandbox-computer@0.3.0

## 1.28.0

### Minor Changes

- 57ae214: `branch gc` gains two safety mechanisms. Orphan refs whose tip IS a base remote's `refs/pull/<N>/head` are classified `forge-mirror` and reclaimed without running the ladder (the forge keeps those refs forever, so the local ref is never the only copy), and their restore log re-fetches the PR head instead of `update-ref`. Separately, `includeReviewed` now refuses an agreeing verdict deterministically: the tip carries `lineCoverage` (the share of its non-trivial added lines already present verbatim in base's version of the same path), and an approval below `minLineCoverage` (default 95, configurable via `agentproto branch gc --min-line-coverage PCT`, the `branch_gc` MCP tool, and the daemon HTTP surface) leaves the ref `review` with `verdictGuard` / `refused-guard` rather than reclaiming it. The repo-maintenance reviewer prompt and review-queue builder surface `lineCoverage` so reviewers account for the missing lines.
- ca9dc5e: Add the `quota_status` MCP tool (AIP-67) and `agentproto quota status --profile <ref> [--refresh] [--json]`: live provider quota for a named auth profile, read through `@agentproto/model-intel`'s `QuotaReaderRegistry`.

### Patch Changes

- 5f3d569: Auth subcommand help: `agentproto auth <sub> --help` (and `-h`) printed usage instead of crashing with a bare `TypeError [ERR_PARSE_ARGS_UNKNOWN_OPTION]` for every subcommand (login, status, logout, provider, cred, profile, subaccounts, discover).
- 8ea3ce4: Source comments and docs now use neutral example domains (`example.com` / `example.dev`) instead of real hostnames. No behaviour change.
- 4c5f6e4: Add `agentproto sandbox checkpoint-gc` plus the underlying `@agentproto/worktree` engine (`planSandboxCheckpointGc` / `applySandboxCheckpointGc` / `reclaimOneSandboxCheckpoint`) that reaps stale remote `agentproto-checkpoint/*` refs whose rescued work is provably elsewhere (PR merged/closed, snapshot tree already in the work or base branch, or a clean snapshot whose parent landed via merge/squash/patch). Dry run is the default; `--apply` re-plans fresh before each delete. A new best-effort `SandboxCheckpointReclaimer` port is wired into the daemon so a sandboxed session's own ref is deleted at exit when superseded, never failing the session.
- b4f7590: Sync stale CLI docs with shipped behavior: `session_list` bound/filter table (`ids?`, 50-row default + `truncated`/`total`/`nextCursor`), shared-sandbox ATTACHED column and `attachedSessions` refcount, default-on `--turn-retry` semantics for executor/`--sandbox` spawns, and the daemon init-system support matrix (macOS launchd, Linux systemd `--user` with pidfile fallback, Windows Task Scheduler). Docs-only; no code changes.
- 13390f0: Ship `docs/mcp-tools` alongside the bundled `cli.mjs` so `tool_help` and `agentproto help <tool>` find long tool docs in the published CLI package. The CLI build now copies `runtime/docs/mcp-tools` into the CLI package and lists `docs` in `files`; a new bundled-layout test in the runtime package guards the resolution path.
- 2bd99f7: Test-only maintenance: skip the `zip`-shelling fetch/install tests when the `zip` binary is unavailable.
- 4c5f6e4: Sandbox checkpoint refs no longer accumulate forever. `agentproto sandbox checkpoint-gc` (dry run by default, `--apply` to delete) lists every remote `agentproto-checkpoint/*` ref with its work branch, PR state, and verdict: safe when the PR of `wt/<slug>` is merged or closed on the forge, when the snapshot's tree is already the remote work branch's or the base branch's tree, or (for a clean snapshot) when the parent's commits are merged, squash-merged or patch-merged into the base. A snapshot whose tree differs from its parent's counts as uncommitted work and can only be proven safe by the PR or tree tiers; anything else is kept. The daemon also runs the same classification best-effort at a sandboxed session's exit and deletes the session's own ref when it is superseded, logged, never failing the session.
- 13390f0: Ship `docs/mcp-tools` alongside the bundled `cli.mjs` so `tool_help` and `agentproto help <tool>` find long tool docs in the published CLI package.
- Updated dependencies [d81be85]
- Updated dependencies [bec9df2]
- Updated dependencies [305199d]
- Updated dependencies [6d8a531]
- Updated dependencies [bb2c1d4]
- Updated dependencies [9ebf51d]
- Updated dependencies [4c5f6e4]
- Updated dependencies [57ae214]
- Updated dependencies [d7f5063]
- Updated dependencies [305199d]
- Updated dependencies [d81be85]
- Updated dependencies [4c5f6e4]
- Updated dependencies [d7f5063]
  - @agentproto/app-kit@2.2.0
  - @agentproto/model-catalog@0.13.1
  - @agentproto/acp@0.11.3
  - @agentproto/sandbox-computer@0.2.1
  - @agentproto/worktree@0.17.0
  - @agentproto/apps@0.23.7
  - create-agentproto-app@0.3.7
  - @agentproto/driver-agent-cli@2.13.3
  - @agentproto/pairing-host@0.2.10
  - @agentproto/sandbox-box@0.2.34
  - @agentproto/sandbox-e2b@0.8.4
  - @agentproto/sandbox-instabox@0.2.1
  - @agentproto/llm-endpoint@0.11.14

## 1.27.0

### Minor Changes

- 8c239e1: `agentproto daemon install|uninstall|start|stop|restart|status|logs` now work on Linux. When the session has a usable systemd user manager, `install` writes `~/.config/systemd/user/agentproto.service` (ExecStart from the same `buildServeArgv` snapshot and captured/self-healed PATH as the macOS plist and Windows launcher), `daemon-reload`s and `enable --now`s it; the lifecycle verbs map to `systemctl --user start|stop|restart` and `status` shows unit + active state + `/health`. Boxes with no usable systemd user session (containers, minimal VMs, E2B sandboxes) fall back to a detached `serve` managed through `~/.agentproto/agentproto-daemon.pid`, so the verbs keep working (never exit 2). `status` names the active mode either way, and `install`/`status` note when `loginctl enable-linger` is off (they never enable it themselves). The onboarding `daemon` step (and therefore `doctor`) uses the same detection instead of "no service manager support on linux yet".
- f2205fd: Add a recent-activity guard to `worktree gc`: a worktree whose own git index mtime is younger than `--active-minutes` (default 60, `0` disables) classifies `hold` with reason `recent-activity`, at plan time and again in apply's pre-removal re-check, so an actively-edited worktree is never reclaimed or salvaged. Plumbed end-to-end through the worktree engine (`PlanGcInput`/`ApplyGcOptions`), the runtime `worktree_gc` MCP tool and `POST /worktrees/gc` body, the `agentproto worktree gc --active-minutes` CLI flag, and the VS Code daemon client (`DaemonClient.gcWorktrees`). Apply outcomes and daemon plan/outcome views now carry the hold reason.
- 239fe1f: AIP-36 amendment "shared sandbox" — ATTACH / DETACH lifecycle. A provider box can host several sessions at once (`reuse`/`attach`): the sandbox ledger is the durable refcount (`attachedSessions`, robust to a daemon restart). Session teardown is by default a DETACH — stopping session 1 of 2 never kills the box — and only the last remaining session tears the box down. Failed boots/setup of an attaching session detach instead of stopping a shared box (survivors are preserved for a paused box), and `agentproto sandbox list` shows the attached sessions.
- 8c239e1: `agentproto daemon` now supports Linux: `install`/`uninstall`/`start`/`stop`/`restart`/`status`/`logs` manage a systemd `--user` unit (falling back to a detached-serve pidfile daemon when the box has no usable systemd user session). The onboarding `daemon` step and doctor use the same backend detection instead of reporting "no service manager support on linux yet".
- f915069: Reap idle sandboxed sessions and tear their box down. New `daemon.sandboxIdleReapAfterMs` (env `AGENTPROTO_SANDBOX_IDLE_REAP_AFTER_MS`, default 15 min, `0` = off) applies a shorter idle threshold to sessions running in a provider box. A reap takes a final checkpoint, then stops the box per the lifecycle policy (kill unless the spec asked to pause), and records `reapedAt`/`reapedIdleMs`/`reapedSessionId` in the sandbox ledger. A later prompt to the reaped row cold-boots a fresh box from the checkpoint branch and delivers the prompt there. Non-sandbox sessions are unchanged.
- 629e42c: Add the InstaBox sandbox provider (`@agentproto/sandbox-instabox`, AIP-36).

  - New `SandboxQuotaError` in `@agentproto/sandbox` and a `truncated` flag on `SandboxExecResult`.
  - `instaboxSandboxProvider` boots an InstaBox VM (always `vault:false`, `onTimeout:"kill"`), installs the agentproto daemon as a systemd unit with a 0600 EnvironmentFile, publishes the daemon port through the public edge, never suspends boxes, deletes the machine on boot failure, and maps account-quota failures to `SandboxQuotaError`.
  - Registered in the runtime provider catalog and the CLI (credential env key `INSTABOX_API_KEY`).

- 239fe1f: AIP-36 amendment "shared sandbox" — ATTACH / DETACH lifecycle. A provider box can host several sessions at once (`reuse`/`attach`): the sandbox ledger is the durable refcount (`attachedSessions`, robust to a daemon restart). Session teardown is by default a DETACH — stopping session 1 of 2 never kills the box — and only the last remaining session tears the box down (policy a: nothing attached; policy b: all attached idle + `destroyable`). Failed boots/setup of an attaching session detach instead of stopping a shared box; `agentproto sandbox list` shows the attached sessions.
- f2205fd: `worktree gc` now refuses to touch a recently-active worktree. A worktree whose own git index was written within the last 60 minutes (the worktree's private index — checkout/add/commit/status all rewrite it, so a young mtime means someone is working in there regardless of what any session registry knows) classifies `hold` with hold reason `recent-activity`, never `reclaim`/`salvage`, at plan time and again in apply's pre-removal re-check; the index mtime is always read before gc's own `git status` so the sweep can't report itself as activity. Plumbed end-to-end as `activeMinutes` (engine `PlanGcInput`/`ApplyGcOptions`, the `worktree_gc` MCP tool and `POST /worktrees/gc` body, `agentproto worktree gc --active-minutes <n>`, and the VS Code daemon client) with default 60; `0` disables the guard. Apply outcomes and the daemon's plan/outcome views now carry the hold reason, and a plan entry that became recently active between plan and apply aborts as `aborted-reclassified` to hold instead of acting on the stale plan.

### Patch Changes

- 78a3983: Declare `@agentproto/sandbox-computer` as a dependency and keep it external in the bundle, so the `computer` sandbox provider resolves from a daemon started with `agentproto serve` instead of listing as "not installed".
- 784ffbd: fix(bootstrap): install.ps1 works on Windows 11 with npm 11 and a Restricted ExecutionPolicy — allow-lists node-pty (`--allow-scripts=node-pty`), always calls `agentproto.cmd` (never the blocked `.ps1` shim), and prints clear guidance when the effective policy is Restricted/AllSigned
- b324f0e: Fixed `agentproto mcp login <alias> --url <url>` always failing with `uses oauth but no keychain secret store is configured`, even right after printing the consent URL and scopes — the CLI's own `setMcpCredentialDeps` call never reached `openMcpClient`'s `createDaemonOAuthProvider`. Root cause: `@agentproto/runtime` ships `./mcp-oauth`, `./mcp-client-pool` and `./mcp-credential-deps` as separate tsup entries (`splitting: false`), so each bundles its own private copy of `mcp-credential-deps.ts`'s module state; a `setMcpCredentialDeps` call reached through one subpath is invisible to `getMcpCredentialDeps()` reached through another. `openMcpClient`'s `OpenMcpClientOptions` now accepts an explicit `oauthSecrets` override, which `mcp login`'s verify step and the daemon's `mcp-proxy.ts` both pass — the ambient singleton (kept, all three exports unchanged) is now only a same-bundle convenience fallback, never load-bearing across a subpath boundary.
- 4e16bfb: feat(doctor): report terminal sessions as unavailable (node-pty not built) as a warning instead of leaving it silent — node-pty is an optional dependency, so a missing native build only disables PTY terminals; agent sessions are unaffected. install.ps1 keeps `--allow-scripts=node-pty` as best effort.
- cf6085d: Documentation sync for already-shipped features. The browser-chrome README now documents the `createChromeLiveProvider({ cookieSource })` dedicated-Chrome cookie-injection seam and scopes the read-only cookie guarantee to the user's own attached Chrome. The CLI package README and `docs/cli` verb references now cover `agentproto sessions report`, `agentproto mcp login`/`logout` (OAuth 2.1 for remote imports), `agentproto workspace check` (AIP-34 `workspace/v2` tree verification), and the `AGENTPROTO_BROWSER_OBSERVER_*` daemon env vars.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 2d61d46: fix(sandbox): sandboxed sessions survive a daemon restart and idle reap. The boot reattach pass adopts detached sandbox rows whose workspace bucket no other live daemon serves (they were otherwise stranded as unserved), a restarted sandbox row still awaiting its first prompt gets a 60 min reap grace, a busy mid-turn row is never reapable, an idle reap pauses the box instead of stopping it when the final checkpoint did not secure the work, and the CLI prefixes daemon.log lines with an ISO-8601 timestamp when output is redirected.
- 4e16bfb: fix(bootstrap): install.ps1 works on Windows 11/Server with npm 11 under a Restricted or AllSigned ExecutionPolicy — it always invokes the `.cmd` shims (never the blocked `.ps1`), allow-lists optional `node-pty` via `--allow-scripts`, and prints effective-policy-aware next-step guidance. feat(doctor): `preflight` now reports terminal sessions as a non-blocking warning when `node-pty` is not built, since its absence only disables PTY terminals and never agent sessions.
- f1d0c95: fix(sentinel): auto-link PRs opened by sandboxed sessions and target the live successor

  A sandboxed session's cwd is a path inside its box, so the PR reconciler's branch lookup found no host checkout and every `gh` call ran in a non-existent directory — the PR was never recorded and no sentinel was created. Sandboxed sessions now resolve their PR from the box work branch (`sandboxDeliveryTarget.branch`) against the workspace's host checkout, and `gh` runs from there; `OpenPrResolver` accepts an optional `{ branch }` override. Auto-link also follows the `continuedTo` chain so a PR recorded on a row that a restart/continue superseded is watched for the live successor, without creating a duplicate sentinel.

- bdd1d3b: Add a regression test and clarifying comment documenting that the idempotent-boot reattach gate and the other-daemons bucket derivation resolve the same bucket slug for a workspace missing from the workspaces config.
- 2d61d46: fix(sandbox): sandboxed sessions survive a daemon restart and idle reap. The boot reattach pass now adopts detached sandbox rows whose workspace bucket no other live daemon serves (they were stranded as unserved), a restarted sandbox row still awaiting its first prompt gets a 60 min reap grace, and an idle reap pauses the box instead of stopping it when the final checkpoint did not secure the work.
- f1d0c95: fix(sentinel): auto-link PRs opened by sandboxed sessions, and keep the sentinel on the live session across restart

  The PR reconciler (which records a session's opened PR and so triggers sentinel auto-link) used the session's cwd to find the PR, but a sandboxed session's cwd is a path inside its box. The branch lookup found nothing, and every `gh` call ran in a directory that does not exist on the host, so the PR was never recorded and no sentinel was created. A sandboxed session's PR is now resolved from its box work branch (`sandboxDeliveryTarget.branch`), checked against the host checkout of its workspace, and `gh` runs from there. `OpenPrResolver` takes an optional `{ branch }` override for this.

  Auto-link now also targets the end of the session's `continuedTo` chain. A PR recorded on a row that a restart or continue already superseded (for example a sandboxed session moved to a fresh box under a new id) is watched for the live successor, and the successor re-recording the same PR does not create a second sentinel.

- bdd1d3b: Document and test that the boot reattach gate and the other-daemons bucket derivation resolve the same bucket slug for a workspace missing from the workspaces config.
- ef1c877: Graceful turn retry by default for executor and sandbox agent starts: a
  spawn without `turnRetry` now gets a default policy (retry on rate-limit,
  upstream-5xx and no-output-stall; 6 retries; default backoff) instead of
  letting a transient provider failure stop the turn. A free OpenCode model
  also rotates onto other free ids on every covered class by default; paid
  models never rotate by default. Explicit opt-out is `turnRetry: null`, an
  empty `on` list, or the CLI shorthand `--turn-retry off`.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [a6f7c8b]
- Updated dependencies [1d09ab0]
- Updated dependencies [7ed9762]
- Updated dependencies [e9e2cb5]
- Updated dependencies [743fa74]
- Updated dependencies [8b350d5]
- Updated dependencies [78a3983]
- Updated dependencies [629e42c]
- Updated dependencies [629e42c]
- Updated dependencies [3c30cda]
- Updated dependencies [70d533f]
- Updated dependencies [f2205fd]
- Updated dependencies [11f986f]
- Updated dependencies [a6f7c8b]
- Updated dependencies [74f982c]
- Updated dependencies [743fa74]
- Updated dependencies [629e42c]
- Updated dependencies [2760272]
- Updated dependencies [1d09ab0]
- Updated dependencies [11f986f]
- Updated dependencies [629e42c]
- Updated dependencies [3a50c3d]
- Updated dependencies [70d533f]
- Updated dependencies [74f982c]
- Updated dependencies [f2205fd]
  - @agentproto/model-catalog@0.13.0
  - @agentproto/worktree@0.16.0
  - @agentproto/adapter-browser@0.8.0
  - @agentproto/sandbox-computer@0.2.0
  - @agentproto/sandbox-instabox@0.2.0
  - @agentproto/apps@0.23.6
  - @agentproto/app-kit@2.1.0
  - @agentproto/sandbox-e2b@0.8.3
  - @agentproto/acp@0.11.2
  - @agentproto/app-client@0.4.2
  - @agentproto/auth@1.3.1
  - @agentproto/driver@0.3.3
  - @agentproto/driver-agent-cli@2.13.2
  - @agentproto/llm-endpoint@0.11.13
  - @agentproto/pairing-host@0.2.9
  - @agentproto/provider-kit@0.4.7
  - @agentproto/rendezvous@0.2.4
  - @agentproto/runtime-profile-standard@0.1.4
  - @agentproto/sandbox-box@0.2.33
  - @agentproto/secrets@2.1.1
  - @agentproto/workflow-loader@0.2.9
  - @agentproto/workspace@1.0.1
  - create-agentproto-app@0.3.6

## 1.26.0

### Minor Changes

- f1e23ad: Added an optional, empty-by-default observer seam on the browser tools (AIP-63 section 7). An operator registers an observer with `registerBrowserObserver` (or points `AGENTPROTO_BROWSER_OBSERVER_MODULE` at an absolute, user-owned, non-world-writable module that default-exports `(api) => void`) to receive `onAttach` / `onDetach` / `beforeCall` / `afterCall` for every `browser_*` call and to transform `browser_screenshot` images before they reach the caller. Observers fail open with a short time budget; only a `required` screenshot transform can fail a call (`browser:transform_failed`). Call arguments are redacted before the observer sees them: a `fill` value and an `evaluate` expression are never passed, not even their length. With no observer registered every tool behaves exactly as before.

  `onAttach` also receives an optional `capture` handle (`screenshot`, `evaluate`) for providers that implement both, so an observer can take its own frames and probe the page without a tool call. `@agentproto/runtime/browser-screencast` is now a public subpath (`encodeScreencastFramesToMp4`, `hasFfmpeg`).

- 8fee54b: Add --public flag to app tunnel, forwarded to the app_tunnel tool
- 0939143: Imported MCPs can now authenticate with OAuth 2.1 (RFC 9728 discovery, RFC 7591 dynamic client registration, PKCE), so remote MCPs that accept no API key or static header (e.g. Qonto) become usable by daemon-spawned agents. New `agentproto mcp login <alias> [--url <url>] [--scope "a b"] [--no-open]` runs the consent on a one-shot 127.0.0.1 loopback listener, prints the authorization URL and the requested scopes before the click, stores the client + tokens as one keychain item per import (never in `imported-mcps.json`), verifies with `tools/list`, and only then records `auth: { type: "oauth" }` on the import (`--url` creates a manual http import). `mcp logout` forgets the stored state. The daemon refreshes tokens on its own and never starts an interactive flow: when credentials are missing or revoked it fails with `oauth login required … run: agentproto mcp login <alias>`. Stored state is bound to the server origin, so a live-repointed entry never receives tokens. `@agentproto/runtime` adds the `./mcp-oauth`, `./mcp-client-pool` and `./mcp-credential-deps` exports and an `oauth` field on `McpConnectionConfig`.
- 6ec4039: `workspace/v2` (AIP-34 extended) reference implementation: `defineWorkspaceV2` plus `.ts ↔ .md` manifest round-trips backed by a single zod schema, the companion formats (`TYPES.md`, `agentproto.lock`, `EXPORT.md`), the cross-node `checkWorkspaceTree` verifier, and the `agentproto workspace check <dir>` CLI surface. This increment also exports pre-default input types (`TypesManifestFrontmatterInput`, `AgentprotoLockInput`, `ExportManifestFrontmatterInput`) so the `write*` helpers accept author input that omits schema-defaulted fields.
- f1e23ad: `@agentproto/runtime`: adds an optional, empty-by-default observer seam over the `browser_*` MCP tools (AIP-63 section 7). New exports `registerBrowserObserver`, `unregisterBrowserObserver`, `loadBrowserObserverModule`, and `configureBrowserObservers` let an operator observe `onAttach` / `onDetach` / `beforeCall` / `afterCall` and transform `browser_screenshot` images. Observers fail open inside a short budget; only a `required` screenshot transform can fail a call (`browser:transform_failed`). Call arguments are redacted before observers see them: a `fill` value and an `evaluate` expression are never passed, not even their length. With no observer registered every tool behaves exactly as before.

  `@agentproto/cli`: the `serve` daemon now loads an operator browser-observer module from `AGENTPROTO_BROWSER_OBSERVER_MODULE` (absolute, user-owned, non-world-writable path default-exporting `(api) => void`); `AGENTPROTO_BROWSER_OBSERVER_REQUIRED=1` makes a load failure fatal, otherwise the daemon boots without observers.

- 0939143: Imported remote (http/sse) MCPs can now authenticate with OAuth 2.1 (RFC 9728 discovery, RFC 7591 dynamic client registration, PKCE). `@agentproto/runtime` exposes the generic `McpOAuthProvider` (plus the `mcp-client-pool` and `mcp-credential-deps` subpath exports) and a new `oauth` field on `McpConnectionConfig`; `@agentproto/cli` adds `agentproto mcp login <alias> [--url <url>] [--scope "a b"] [--no-open]` and `agentproto mcp logout <alias>`, storing client + tokens as one keychain item per import. The daemon refreshes tokens silently and never starts an interactive flow, failing with `oauth login required … run: agentproto mcp login <alias>` when credentials are missing or revoked.
- 80fbfbe: Added a fleet-wide session stats report over a start-time window: `agentproto sessions report [--since 12h] [--topN 5] [--json]` and the equivalent `sessions_report` MCP tool / `GET /sessions/report` REST route. Reports session counts by harness and model, status + end-reason breakdown, total/average wall-clock duration, tokens and estimated cost (split subscription vs api-key billing when the session's resolved auth mode says so), PRs opened by in-window sessions, the top-N costliest and top-N longest-running sessions, every currently-active session, and every alive `keepAlive` "permanent" agent. Merges the live registry with cold on-disk session rows so a busy host's `HISTORY_CAP` doesn't undercount the window.
- 6ec4039: **BREAKING**: `workspace/v2` (AIP-34, tree composition) replaces `workspace/v1` outright — there is no parallel v1 schema, no v1↔v2 mixed tree, and no legacy compatibility path. `defineWorkspace`, `WorkspaceDefinition`/`WorkspaceHandle`, `workspaceFrontmatterSchema`, `parseWorkspaceManifest`/`workspaceFromManifest`/`writeWorkspaceManifest` now mean v2: `schema` is `"workspace/v2"`, and `type` (a node kind resolved against a tree's `TYPES.md`) is a new REQUIRED field. A caller constructing `{ schema: "workspace/v1", ... }` or omitting `type` now fails validation — see AIP-34 §Migrating from workspace/v1 for the (small) field-by-field rewrite note.

  One schema backs load, export, and verify: `writeWorkspaceManifest` (.ts → .md) and `parseWorkspaceManifest`/`workspaceFromManifest` (.md → object) both validate through `workspaceFrontmatterSchema`, so they can never drift from each other.

  New optional fields: `wall` (four visibility levels: shared/isolated/sealed/hard — default isolated), `includes`/`exports` (two-sided consent doors), `agents`/`routines` (declared manifests this node hosts), `secrets`/`uses_secrets` (never-inherited secret grants, pairs with a new additive `workspace:` access-entry kind on AIP-19 SECRETS.md), `apps`/`accepted_apps` (versioned app attachments — crossing to another node needs that node's explicit `accepted_apps` consent, same two-sided shape as includes/exports), `work` (AIP-20 WORK.md reference — a project's status/board, not a flat status file), and `policy.limits` budget aggregation (most-restrictive-wins down the tree). Companion formats: `TYPES.md` (node-type registry), `agentproto.lock` (tree-wide app/pack lockfile), `EXPORT.md` (sealed/hard digest) — each with its own schema + parse/write pair.

  Adds the first version of the cross-node verifier, `checkWorkspaceTree` (`@agentproto/workspace/checker`) and the CLI surface `agentproto workspace check <dir>`: validates node `type` against `TYPES.md` (allowed parents, wall floor, required files), two-sided `includes`/`exports` and `apps`/`accepted_apps` consent, `uses_secrets` grants against the provider's `SECRETS.md` (plus a no-literal-secret-values heuristic), `policy.limits` budget aggregation, and path confinement (tree-relative paths, no `..` traversal, no symlink escape — checked via realpath, not just the string) on every file reference the checker resolves.

  `@agentproto/app-kit`'s `defineApp`/`WorkspaceShorthand`/`emitApp` migrate along with it: a `WorkspaceShorthand` now accepts an optional `type` (defaulting to `"app"` — an app-kit workspace is a standalone root, not a node in anyone's `TYPES.md` tree), and `emitApp` writes `schema: "workspace/v2"` to the WORKSPACE.md it generates. A caller reading an emitted WORKSPACE.md and asserting `schema === "workspace/v1"` needs updating.

### Patch Changes

- 65c31b6: `agentproto serve` now re-ensures every installed app's `services:` owners at boot, right after the eager-resume and continue-on-boot passes. Previously `ensureAppServiceOwners` only ran from `app_install`, so an owner session killed by a daemon restart (`endedReason: "daemon-restart"`, not covered by its `crashed`/`error` restartPolicy) stayed down until the next reinstall. The boot pass force-replaces every recorded owner — signalling any pid left in its pid file first, so an orphaned child doesn't hold the port — gated by the same `daemon.resumeSessionsOnBoot` knob as the other boot-automation passes.
- cc7ba9f: Docs sync for features already shipped: the `agentproto app tunnel` verb (`@agentproto/cli` README) and the AIP-53 `services:` production-hosting block (`@agentproto/app-kit` README). README-only changes; no source behavior changed.
- 65c31b6: `agentproto serve` now re-ensures every installed app's `services:` owners at boot, after the resume and continue-on-boot passes. `ensureServices` previously ran only on the install path, so an app-service owner killed by a daemon restart (`endedReason: "daemon-restart"`, not covered by its `crashed`/`error` restartPolicy) stayed down until the next reinstall. The boot pass force-replaces every recorded owner — signalling any pid left in its pid file first so an orphaned child does not hold the port — gated by the same `daemon.resumeSessionsOnBoot` knob as the other boot-automation passes. Runtime gains the internal `reensureAppServiceOwners` / `buildAppServiceEnsurer` helpers (not re-exported from the package root); the CLI invokes and reports the new pass.
- Updated dependencies [345cf99]
- Updated dependencies [28a2949]
- Updated dependencies [350e966]
- Updated dependencies [6e75183]
- Updated dependencies [cc7ba9f]
- Updated dependencies [c265752]
- Updated dependencies [345cf99]
- Updated dependencies [350e966]
- Updated dependencies [6ec4039]
- Updated dependencies [f0a0d89]
- Updated dependencies [6ec4039]
  - @agentproto/adapter-browser@0.7.0
  - @agentproto/model-catalog@0.12.7
  - @agentproto/app-kit@2.0.0
  - @agentproto/workspace@1.0.0
  - @agentproto/apps@0.23.5
  - @agentproto/llm-endpoint@0.11.12

## 1.25.0

### Minor Changes

- a2cd821: Add `agentproto app tunnel`, the `app_tunnel` MCP tool, and the `buildSessionLink` miniapp helper
- 0d1cb7b: Add AIP-42 agent manifest authoring: the shared `renderAgentManifest` in app-kit, the `agentproto agent create|list` CLI verb, the daemon `create_agent` MCP tool, and spawn-time `agentId`/`agentPath` manifest defaults (plus `sessions start --agent`).
- a2cd821: Add `agentproto app tunnel` — create a public (private-by-default, signed-link) tunnel for an app's `ui.port` through the running daemon, optionally minting the miniapp session deep link. Adds the daemon-side `app_tunnel` MCP tool plus the exported `buildSessionLink` helper and `AppTunnelResult` type.

### Patch Changes

- Updated dependencies [0d1cb7b]
- Updated dependencies [5a1a7e0]
- Updated dependencies [5a1a7e0]
  - @agentproto/app-kit@1.10.0
  - @agentproto/apps@0.23.4
  - @agentproto/adapter-browser@0.6.1

## 1.24.0

### Minor Changes

- ebfd261: Add `agentproto tunnel login`, `POST|GET /tunnels/login` and `PUT /tunnels/providers/:slug`; refuse a public tunnel to the daemon's own port while it does not authenticate remote requests
- 98cce09: Route/account selection moves into the auth model instead of CI glue. An auth profile can now declare extra billing `routes` it serves beyond its primary `endpoint` (e.g. one OpenCode key billed on both the `opencode-go` Go route and the `opencode` Zen route); the eligibility predicate admits the profile on any declared route. `agent_start` / `SpawnAgentSessionInput.access` accepts an ordered `profileRefs: string[]` (superseding `profileRef`), and the runtime bills the FIRST profile eligible for the model's route, failing closed with the candidate list when none are. `auth profile create` gains a repeatable `--route <route>` flag. Absent `routes`/`profileRefs` behaves exactly as before.
- 98cce09: Route/account selection moves into the auth model instead of CI glue. An auth
  profile can now declare extra billing `routes` it serves beyond its primary
  `endpoint` (e.g. one OpenCode key billed on both the `opencode-go` Go route and
  the `opencode` Zen route); the eligibility predicate admits the profile on any
  declared route. `agent_start` / `SpawnAgentSessionInput.access` accepts an
  ordered `profileRefs: string[]` (superseding `profileRef`), and the runtime bills
  the FIRST profile eligible for the model's route, failing closed with the
  candidate list when none are. `auth profile create` gains a repeatable
  `--route <route>` flag. Absent `routes`/`profileRefs` behaves exactly as before.
- b0224c7: Add cloudflare-managed tunnel provider and hostname/purge commands

### Patch Changes

- 58c4eed: Forward posture to the box's agent_start for sandbox spawns and restarts, surface the box's spawnEnforcedPostures, expose spawnEnforcedPostures on adapter listings, and label spawn-enforced postures "(enforced)" in the VS Code posture picker and Configuration Lab.
- 84d3993: Preserve a session's addressable `slug` across `agentproto sessions restart`: the CLI restart body now forwards `slug ?? name` (a post-slug row never writes `name`, so forwarding only `name` silently lost the `--name <handle>`), matching the runtime's `session_restart` pty branch.
- e584cb3: Report detached sandbox rows from workspace buckets a daemon does not serve as `unserved` instead of pending forever
- 58c4eed: Carry posture through sandbox sessions and label spawn-enforced postures in
  pickers. A sandbox (box-proxied) spawn or restart now forwards `posture` to the
  box's own `agent_start`, so the box daemon applies it like a local spawn
  (native mode, isolated spawn config, or the advisory preamble). Before, the
  host dropped it outright. The box's `agent_start` response carries
  `spawnEnforcedPostures`, and the host proxy surfaces it, so a box session reports
  `spawn-config` instead of advisory. An older box that reports nothing stays
  advisory. `GET /adapters` entries carry `spawnEnforcedPostures` (claude-code,
  opencode). The VS Code posture picker and Configuration Lab label those postures
  "(enforced)", applied on restart, instead of "(advisory)".
- Updated dependencies [989828b]
- Updated dependencies [d6ccf1f]
- Updated dependencies [bb711b8]
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [179ea46]
- Updated dependencies [c6ac536]
- Updated dependencies [98cce09]
- Updated dependencies [0bc2def]
- Updated dependencies [bb711b8]
- Updated dependencies [98cce09]
- Updated dependencies [0bc2def]
- Updated dependencies [50dffe6]
  - @agentproto/model-catalog@0.12.6
  - @agentproto/adapter-browser@0.6.0
  - @agentproto/secrets@2.1.0
  - @agentproto/acp@0.11.1
  - @agentproto/driver-agent-cli@2.13.1
  - @agentproto/pairing-host@0.2.8
  - @agentproto/auth@1.3.0
  - @agentproto/app-kit@1.9.0
  - @agentproto/apps@0.23.3
  - @agentproto/worktree@0.15.2
  - @agentproto/llm-endpoint@0.11.11
  - @agentproto/sandbox-box@0.2.32
  - @agentproto/sandbox-e2b@0.8.2

## 1.23.0

### Minor Changes

- 5982c03: AIP-66 re-attach + adapter discoverability: the claude-code-cloud relay now advertises ACP `session/load` and implements it — the host hands back the vendor session id persisted on `meta.cloud.sessionId`, `session/load` ADOPTS it (repo-source validated first, an id that isn't `session_`/`cse_` fails closed), pre-marks the vendor's existing events so only the next turn's own `result` can end it, and the subsequent prompt goes through `sendPrompt` (`claude -p --cloud <id>`), never `startCloudSession` — a resumed relay can no longer start a replacement vendor session (AIP-66 §5). The learned identity is reported to the host through the `AGENTPROTO_CLOUD_SESSION_META_FILE` side file as exactly `{ vendor, sessionId, url }` (atomic temp+rename, best-effort), preserving an existing URL across a re-attach; the vendor's OAuth credential never enters it, logs or events (AIP-66 §8). The CLI lists `claude-code-cloud` in the bundled adapter catalog (`agentproto install` picker) and carries `@agentproto/adapter-claude-code-cloud` as a devDependency so the slug resolves like every other first-party adapter.

### Patch Changes

- 49661e7: fix(sandbox,cli): bound the boot re-attach pass with a per-row deadline

  Every individual re-attach step was already bounded (the e2b SDK caps a request at 60s × 3
  retries, the MCP client caps a request at 60s, the box probe at 10s), but they stacked to
  4–6+ minutes **per row** with no overall deadline — so a single wedged box left
  `pending > 0` in `/health` and made `agentproto daemon restart` hang silently for minutes
  before printing a bare "still pending".

  Runtime (`runSandboxReattachPass`): a per-row `timeoutMs` (default 30s, overridable via
  `AGENTPROTO_REATTACH_TIMEOUT_MS`) races each row's attempt. On timeout the provider's
  `probe` is consulted (bounded at 5s) — `{ alive: false }` ends the row `sandbox_gone` and
  stamps the ledger `gone`, anything else ends it `failed` with the detail
  `reattach timed out after Ns`. Cleanup only detaches (MCP + timers); it never stops,
  pauses or kills a box that may still be running. A late settle from a timed-out row just
  releases the half-open handle, so the pass always drains `pending` to 0.

  CLI (`daemon restart`): prints a `re-attaching N sandbox session(s)…` progress line up
  front and caps the wait at 60s (runtime deadline + margin) instead of 120×500ms polls.
  If the pass hasn't settled by then it notes that the pass continues in the daemon and
  points at `agentproto daemon status`, which now also renders the re-attach tally next to
  the `/health` sandbox line.

- Updated dependencies [38a1c34]
- Updated dependencies [56efb5a]
- Updated dependencies [a727b5f]
- Updated dependencies [8b4135e]
- Updated dependencies [e296593]
  - @agentproto/app-kit@1.8.0
  - @agentproto/apps@0.23.2
  - @agentproto/adapter-browser@0.5.0

## 1.22.0

### Minor Changes

- f776cd2: feat(runtime): restartPolicy can move a box session to a fresh box when its box is gone

  `restartPolicy.on` gains a third value, `"sandbox-gone"`. A box session
  (`agent_start.sandbox`) that dies WITH ITS BOX GONE — lifetime cap reached,
  provider reclaim, unrecoverable unreachability — can no longer be revived
  in place, so a policy listing `"sandbox-gone"` schedules the same fresh-box
  move `session_restart` takes (`restartAgentSession` → `spawnOnFreshBox`:
  re-clone the workspace remote, re-check the `wt/` work branch out, restore
  the last checkpoint) instead, after the same exponential backoff and under
  the same `maxRetries`/`windowMs` crash-loop cap. The replacement session is
  prompted once to continue the original task from where the pushed work
  stops; a blocked move (no workspace remote, no tarball checkpoint, provider
  missing) leaves the session dead with a single `[sandbox-gone]` notice and
  never loops.

  Box-gone detection reuses evidence the daemon already has — the reattach
  pass's `endedReason:"sandbox_gone"`, recorded proxy/provider death messages,
  the sandbox ledger's `gone` state, and one provider liveness probe — with no
  new polling loop. Off unless a session's `restartPolicy.on` lists
  `"sandbox-gone"`; classic `crashed`/`error` in-place revival is unchanged,
  and non-box sessions never consult the probe.

  New daemon config `daemon.sandboxGoneRestartDefault` (off unless set) applies
  that policy to box sessions spawned with no explicit `restartPolicy`, so an
  executor box can opt in once instead of per spawn; an explicit per-session
  policy still wins, and turning it on also arms the restart sweep at 30s when
  `daemon.restartSweepIntervalMs` is unset. Nothing changes for anyone who has
  not set it.

- 5d2f4b3: Harness freshness + safe upgrades: `agentproto harness outdated|check|upgrade`. Adapters can now declare an AIP-45 `upgrade` block (latest-version source, in-place upgrade argv, optional exact-version rollback); the six globally-installed harnesses (opencode, hermes, gemini, pi, mastracode, copilot-cli) declare one. `upgrade` re-runs an ACP smoke probe (initialize + session/new, no prompt) after every upgrade and rolls back to the recorded previous version when it fails, guarded by the `version_check.range` check and a live-daemon-session check (both bypassable with `--force`).
- e1a291b: feat(adapter-hermes): system-prompt channel via an agentproto hermes plugin — ships a bundled `agentproto-system-prompt` hermes plugin (reads `AGENTPROTO_SYSTEM_PROMPT_FILE`, registers cache-safe sections at `after_memory`, frozen at session start), `hermesSystemPromptPluginStatus`/`installHermesSystemPromptPlugin` helpers, and `agentproto adapters hermes-plugin status|install [--enable] [--json]` (enable = explicit consent via `hermes plugins enable`). Delivery budget `MAX_HERMES_SYSTEM_PROMPT_CHARS` = 7500. The driver gains the `env-file` `systemPrompt` channel (writes `<session config dir>/agentproto-system-prompt.md`, a private temp dir when none, removed on close; points the declared env var at it), and the runtime wires it end to end: the hermes resolver entry sets `supportsSystemPrompt` only while the plugin is installed AND enabled (checked per spawn), `systemPromptMaxChars`/`systemPromptUnavailable` degrade an over-limit or unavailable channel to a first-prompt prefix + a warning naming the limit or the install command (session-spawn, workflow agent host, restart, and agent projection).
- f776cd2: restartPolicy.on gains "sandbox-gone": a dead box session whose box is gone moves to a fresh box (runtime), new daemon.sandboxGoneRestartDefault wired through `serve` (cli), and the vscode RestartPolicy type accepts the new value.
- 2f4e9d1: `session_migrate` (MCP, `POST /sessions/:id/migrate`, `agentproto sessions migrate`) resumes a sandbox session on a new box: it takes a final checkpoint of the old box when it is still reachable, boots a fresh box from the workspace remote, restores the work branch and the pushed uncommitted snapshot (commits stay commits, the snapshot stays uncommitted), carries the transcript over via the context checkpoint, then stops the old box. A shared `restoreCheckpointSteps` planner now backs spawn, restart and migrate.

### Patch Changes

- 65cd742: Add typed `SessionRestartError` (with helpers and types) to the runtime, and surface the typed restart failure reason through the apps panel bridge, the CLI `describeRestartFailure` output, and the VS Code extension.
- 65cd742: Session restart failures are now typed: a restart that cannot complete throws `SessionRestartError`, carrying a stable `code` (`sandbox_gone`, `sandbox_unreachable`, `sandbox_provider_missing`, `sandbox_box_start_failed`, `no_workspace`, `no_workspace_remote`, `no_known_branch`, `adapter_not_found`, `unsupported_strategy`, `retired`, `override_invalid`), a human `reason`, and an optional `action` hint (`fix-config` / `spawn-fresh` / `spawn-on-branch`) that a client can turn into a button. Transports surface these as a nested `{ error: { code, reason, action?, message }, message }` payload, so the HTTP route, the `session_restart` MCP verb and the CLI all report _why_ a restart failed and what to do next instead of leaking provider-internal strings. The session-chat bridge rejects a typed `session_restart` failure with its `reason` sentence rather than the raw payload, and `agentproto sessions restart` prints the `reason` first with the technical detail underneath.
- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.
- 1318308: `turnRetry.action: "migrate"` follow-ups: the migrated session now inherits the `turnRetry` policy itself (so its first migration no longer drops the rule) and the migration cap is enforced across sessions; `maxMigrations` accepts `0`; a give-up after migrations says so in the `[turn-retry] gave up after` notice; a failed migration with a spent retry budget gives up instead of booking an over-budget retry. `--turn-retry` (CLI) validates and documents `action` / `maxMigrations`.
- Updated dependencies [24f1cf5]
- Updated dependencies [dc01c8b]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [dc01c8b]
- Updated dependencies [65cd742]
- Updated dependencies [65cd742]
- Updated dependencies [c1e3dfd]
  - @agentproto/secrets@2.0.2
  - @agentproto/driver-agent-cli@2.13.0
  - @agentproto/sandbox-e2b@0.8.1
  - @agentproto/apps@0.23.1
  - @agentproto/acp@0.11.0
  - @agentproto/pairing-host@0.2.7
  - @agentproto/worktree@0.15.1
  - @agentproto/sandbox-box@0.2.31

## 1.21.0

### Minor Changes

- ff572e6: Model role presets: switch the repo-maintenance reviewers between five named model sets with one key.

  - `@agentproto/runtime`: `MODEL_ROLE_PRESETS` (`opus`, `sonnet`, `haiku`, `go-free`, `free-sonnet`) and a new `modelRolePreset` config key (hot), a layer between the daemon's `models` and the built-in defaults. `model_roles` takes a per-call `preset`, reports the preset in effect and each role's required `adapter` (`opencode/…`/`opencode-go/…` → `opencode`, `claude-*` → `claude-code`, via `adapterForModelId`).
  - `@agentproto/workflow-runtime`: an `entry.mjs` agent step may pass `adapter` as a run-time selector; a selector that returns undefined keeps the agent ref's adapter.
  - `@agentproto/apps`: the `maintain` workflow takes `reviewPreset` and spawns each reviewer on the adapter its model needs, so an OpenCode Go free model runs on opencode instead of claude-code.
  - `@agentproto/cli`: `agentproto maintain --review-preset <name>`.

- 060dea8: `session_migrate` (MCP, `POST /sessions/:id/migrate`, `agentproto sessions migrate`) resumes a sandbox session on a new box: it takes a final checkpoint of the old box when it is still reachable, boots a fresh box from the workspace remote, restores the work branch and the pushed uncommitted snapshot (commits stay commits, the snapshot stays uncommitted), carries the transcript over via the context checkpoint, then stops the old box. A shared `restoreCheckpointSteps` planner now backs spawn, restart and migrate.
- 795c382: Sandbox sessions now survive a host daemon restart. Shutdown detaches provider-box sessions instead of killing them: the host closes its connection only, leaves the box and its agent session running, persists a re-attach record (`sandboxReattach`, row stays `running` with `hostDetached`), and asks the provider to extend the box lifetime to 60 minutes (`BootedSandbox.extendTimeout`, implemented for e2b via `setTimeout`; providers cap it, a rejected request leaves the existing lifetime). At boot, before eager resume, the daemon reconnects through `SandboxProvider.connect`, replays the events the box produced meanwhile from the saved transcript seq, and re-binds the same session id without re-prompting the agent. A box that no longer exists ends the row with the new `sandbox_gone` end reason and a `gone` ledger entry. `/health` and `daemon_health` gain `sandboxSessions`, and `agentproto daemon restart`/`stop` report how many sandbox sessions were detached and re-attached. Explicit kill, idle reap and cost kill still tear the box down; device-paired sandboxes and local sessions are unchanged.

### Patch Changes

- fe3c879: An AIP-42 AGENT.md now reaches every harness, not just mastra-agent. `app_run` and workflow agent refs share one projection (`projectAgentToSpawn`): body, persona, boundaries and traits become the first prompt's prefix, declared tools scope a daemon gateway mount (`allowTools`) for any adapter, declared skills reach the spawn's `skills`, and each gap the harness can't honour raises a `session:harness-warning`. `composeInstructions` moves to `@agentproto/agent`. `app_run` spawns now get the daemon `/mcp` URL, workflow host spawns deliver session skills, and the AGENT.md path goes only to adapters whose manifest declares `metadata.agentManifestOption` (mastra-agent), so antigravity's `agent` option (an `agy` agent name) is no longer handed a path.
- f422e23: Docs: sync OPENCODE.md and the CLI README with the latest release.
- 27700c4: Size presets for the e2b workstation: `config.size` (`nano`, `small`, `medium`, `large`, `x-large`, `xx-large`) boots that preset's published `agentproto-workstation-<size>` template. `config.template` still wins, and with neither set the bare `agentproto-workstation` template boots, now built at the default `large` (4 vCPU / 8 GB). An unknown size fails with the list of valid sizes; a size e2b refused to create (today `x-large` / `xx-large`, over the plan's 8 vCPU / 8192 MB cap) fails with the recorded e2b error. Exports `SIZES`, `DEFAULT_SIZE` and the `WorkstationSize` type. The workstation templates now bake the GitHub CLI (`gh`, pinned and checksum-verified).

  Sandbox agents can open PRs themselves: a spawn whose workspace has a remote token now also gets that same daemon-derived token as `GH_TOKEN`, next to `AGENTPROTO_GIT_TOKEN`, so `gh pr create` works in the box (the token needs Contents + Pull requests write). `GH_TOKEN` is reserved like `AGENTPROTO_GIT_TOKEN`: it is stripped from caller-declared `env.passthrough` / `env.auth.state.env` / `join.tokenEnv`, and it never resolves to the daemon's own `GH_TOKEN`. A caller that used to pass `GH_TOKEN` through `env.passthrough` no longer gets it in the box.

- 19c82a5: `turnRetry` can now rotate to another model instead of retrying the throttled one. `turnRetry.rotate` is an ordered list of `{ model, profileRef? }` fallbacks: on a rate-limit or no-output stall (`rotateOn`, add `upstream-5xx` to opt in) the live session is switched to the first eligible target before the continuation prompt, and the `[turn-retry]` notice and a `session:turn-retry` `rotated` event (with `fromModel`/`toModel`) record it. A daemon-wide model cooldown (Retry-After honoured, else `cooldownMs`, default 10 min) keeps every session off a throttled model and is exposed read-only as `modelCooldowns` in `daemon_health` and `/health`. Targets must pass the profile `models` allow-list and the spawn adapter/wallet checks; with none eligible the retry falls back to the same model. A free OpenCode model (`-free`, `big-pickle`) only rotates to free ids: `agent_start` rejects a paid id with `turn_retry_rotate_invalid`, as do user and harness presets. Harness presets (`harness_preset_create`) can now carry `turnRetry`. v1 rotates within the session's current profile only. The CLI `--turn-retry` JSON validates `rotate`, `rotateOn` and `cooldownMs`.
- Updated dependencies [cedd329]
- Updated dependencies [3c5c88f]
- Updated dependencies [d3549e7]
- Updated dependencies [36dac26]
- Updated dependencies [27700c4]
- Updated dependencies [2dda22e]
- Updated dependencies [3c5c88f]
- Updated dependencies [ff572e6]
- Updated dependencies [c6f1288]
- Updated dependencies [795c382]
  - @agentproto/worktree@0.15.0
  - @agentproto/adapter-browser@0.4.0
  - @agentproto/sandbox-e2b@0.8.0
  - @agentproto/apps@0.23.0
  - @agentproto/app-kit@1.7.5
  - @agentproto/sandbox-box@0.2.30

## 1.20.0

### Minor Changes

- 877bc60: `sandbox_exec` can take secrets without the caller holding them: `envProfiles: { ENV_NAME: authProfileId }` has the daemon read the profile's credential (keychain, or its sub-account provider) into the command's env. Exec errors are now cut to ~200 chars of the command (`…(N chars)`) and resolved secrets are redacted from errors, stdout and stderr; commands over 16 KB / env over 32 KB are rejected with an actionable error, and an optional `files` input uploads scripts via the new optional `BootedSandbox.writeFile` (implemented for e2b). New `agentproto sandbox exec` CLI and daemon route `POST /sandboxes/exec`, whose exit code is the box command's exit code.
- d7e24ba: Sandbox spawns can now work from a workspace's git remote. `agentproto workspace remote` (with `--token-stdin`) registers an https clone URL and a keychain credential for a workspace; `agent_start({ workspaceSlug, sandbox, worktree })` then clones it into the box, cuts `wt/<slug>` from `worktree.base`, and starts the session there with the token injected only as the `AGENTPROTO_GIT_TOKEN` env var behind a credential helper. When the box is torn down, the work branch is pushed to `origin` if it is ahead of its base, with a `git bundle` fallback saved to `~/.agentproto/sessions/<id>/delivery.bundle`, and the outcome is recorded on the session descriptor (`sandboxDelivery`). `BootedSandbox` gains an optional `readFile`, implemented for E2B.

  Behaviour changes to be aware of:

  - With `env.autoPassthrough` on a sandbox spawn that uses a Claude subscription profile (claude-code), the profile's long-lived `CLAUDE_CODE_OAUTH_TOKEN` is now resolved from the OS keychain and sent into the box. Previously it was only forwarded when it was already present in the daemon's environment, so the credential now reaches a third-party box where it did not before. Sub-account pins are unaffected.
  - `AGENTPROTO_GIT_TOKEN` is an ordinary environment variable inside the box, so the agent running there can read it (and `sandbox_exec` can print it). Register a token scoped to the one repository and revoke it when the work is done. A box booted with a workspace's token can only be reused by that same workspace.

- 54a63fb: Store listings: optional `publisherUrl` (https) next to `publisher`, carried to app-catalog/v1 entries and checked by `catalog verify`.

### Patch Changes

- 245ece0: Forward `sessionSkills` to the driver and report `deliversSessionSkills` for adapters declaring `metadata.sessionSkills`.
- 245ece0: Skill imports: a per-session skill registry + delivery, mirroring the MCP-import model.

  - `@agentproto/runtime` gains `skill-imports.ts` (`~/.agentproto/imported-skills.json`; import COPIES a `SKILL.md` folder into `~/.agentproto/skills/<id>/` with a content sha, snapshot-not-symlink), the `skill_import` / `skill_imported_list` / `skill_imported_remove` / `skill_resync` MCP tools, and spawn-time resolution (`resolveSessionSkills`) that turns the resolved `skills` list into concrete `sessionSkills` entries — non-imported ids warn (never throw) and stay in the adapter-facing list unchanged.
  - `@agentproto/driver-agent-cli` gains `AgentCliStartOptions.sessionSkills` and the adapter-manifest `metadata.sessionSkills` field (`{ dir, env? }`); before the child starts it copies each resolved skill into `<session configDir>/<dir>/<alias>/`, wiping stale entries first.
  - `@agentproto/adapter-claude-code` delivers into `$CLAUDE_CONFIG_DIR/skills/` (no env needed). `@agentproto/adapter-opencode` delivers into `<configDir>/skills/` and points `OPENCODE_CONFIG_DIR` at it — the only route that survives `lean` mode's `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, which gates opencode's auto-discovery but not its config-dir skill scan.
  - `@agentproto/cli` (`serve`) forwards `sessionSkills` to the driver and reports `deliversSessionSkills` from the adapter manifest's `metadata.sessionSkills`, so the daemon's adapter resolver no longer drops per-session skill delivery.

- Updated dependencies [877bc60]
- Updated dependencies [d7e24ba]
- Updated dependencies [245ece0]
  - @agentproto/sandbox-e2b@0.7.0
  - @agentproto/driver-agent-cli@2.12.0
  - @agentproto/sandbox-box@0.2.29

## 1.19.0

### Minor Changes

- 3f31dfb: Run adapter, capability and model discovery in an isolated short-lived worker process with caching. Add the `daemon.bootResumePolicy` option (`all` | `keepalive`), bound the session replay buffer by character count, and report `memory` in health output.

  Correct macOS process-footprint reporting without double-counting compressed
  memory. Support discovery from both bundled and source-run CLIs, with an explicit
  build/reinstall error for a missing worker.

### Patch Changes

- Updated dependencies [7609bc1]
- Updated dependencies [dee54cb]
  - @agentproto/model-catalog@0.12.5
  - @agentproto/workflow-loader@0.2.8
  - @agentproto/app-kit@1.7.4
  - @agentproto/llm-endpoint@0.11.10
  - @agentproto/apps@0.22.1

## 1.18.0

### Minor Changes

- 1255f14: Add on-disk session retention. A new pass deletes terminal session dirs (`~/.agentproto/sessions/<id>/`) past their age: review lanes (`origin: "review"` / `review:` label) after `daemon.reviewSessionRetentionDays` (default 7), every other session only when `daemon.sessionRetentionDays` is set (default off). Live, pinned, keepAlive sessions and ancestors of a live session are never deleted; registry-held rows are forgotten before their dir is removed. The daemon runs it 10 min after boot and every 6 h (async, batched); `session_gc` gains `retention`/`dryRun`/`reviewMaxAgeDays`/`maxAgeDays`, `POST /sessions/gc` accepts the same, and `agentproto sessions gc --retention [--dry-run]` exposes it. The boot index backfill is now async and batched (`backfillSessionIndexesAsync`) and no longer blocks daemon startup.
- f3665ea: session-steward is now a three-step pipeline. `agentproto steward classify` writes a persisted snapshot (rules plus the Jev typed verdict, one recommended action per session from the closed set keep, mark-complete, mark-failed, relaunch, needs-input, close-abandoned, archive). `steward analyze` (or `classify --llm`) adds an LLM pass over the relevant sessions only (reason, question, errorKind, nextStep, relaunchHint). `steward act <snapshotId|latest>` applies the snapshot as a dry run by default, with a per-session staleness re-check, origin bounds, and custom rules from `.agentproto/steward-rules.yaml` or `--rules`. Bare `steward --apply` stays the one-shot.

  `relaunch` is recommended only for work that is not superseded by a later session of the same task, not owned by a workflow/gate/review/cron run, and failed within `--relaunch-window` (default 6h, rules key `failedMinutesAgo`); the rest are `mark-failed` with the reason.

  Fixes: a rule verdict for a stuck session now applies instead of being refused as `ambiguous_needs_judge`, and refusals say why; `benchmark-harness` and other machine origins are no longer treated as user sessions. Session outcomes now carry `reason`, `question`, `errorKind`, `nextStep` and `by`, written by `act` and by `agentproto sessions stop --outcome --reason --error-kind --next-step`. The steward reads sessions through a `fields` projection with filters and pagination instead of `session_list {full:true}`, so hourly runs no longer persist the whole registry as a step output.

- 9c402bb: Add an opt-in `turnRetry` spawn option (`agent_start`, `POST /sessions/agent`, `agentproto sessions start --turn-retry`, user presets). It is off by default. When a turn fails on a transient provider error (`rate-limit` 429, `upstream-5xx`, or a `no-output-stall` where the provider silently retries), the daemon waits an exponential backoff and then sends the same live session a short continuation prompt. It never retries an interrupted turn, a killed or dead session (including the `maxCostUsd` kill), a session whose governance policy failed (e.g. `costBudget`), auth/billing errors (401/402/403), provider usage caps, or a turn that already made a side-effecting tool call (unless `retryAfterToolCalls`). The descriptor exposes the retry counter as `turnRetryAttempts`, plus `lastTurnRetryAt` and `nextTurnRetryAt`. Each transition emits a `session:turn-retry` event and a `[turn-retry]` transcript notice. The retry is marked `sent` only once the continuation prompt has passed admission: a rejected admission (concurrent prompt, kill, failed resume) is reported as a `cancelled` transition with the same `[turn-retry]` notice and costs nothing against `maxRetries`, while a retry whose timer lands on a session that moved on is cancelled with its notice in place. `session_events_poll`'s `types` filter accepts `session:turn-retry`. The CLI's `--turn-retry` parser validates the same numeric bounds as the daemon schema (positive-integer `maxRetries`, integer delays, `factor >= 1`) and fails with a clear message instead of silently dropping the policy. `session:turn-end` now also carries `interrupted` and `toolCalls`. `restartPolicy` is unchanged.

### Patch Changes

- c642dfd: Fix `agentproto app install <dir>` writing a bare `{appId, dir, dataDir}` registry record that made every `workflow_run_file` fail after a daemon restart (`Cannot read properties of undefined (reading 'some')`). The CLI now installs through the daemon's `app_install` when it is reachable and, when it is not, runs the same `performInstall` in-process (new `@agentproto/runtime/app-install-offline`), so both paths write the identical full record; an app that does not load is rejected instead of registered. The registry reader also tolerates partial or legacy records: missing `agents`/`workflows`/`unvalidatedAgentTools` are defaulted on load, unusable records (no `appId`/`dir`) are skipped, the daemon re-resolves partial records from their app dir in the background, and what was found is reported via `app_list` (`registryProblems`) and `daemon_health`/`/health` (`appRegistryIssues`) rather than thrown.
- 1195dd6: Sessions past the boot-history cap are reachable again, and review/workflow noise is grouped.

  **Cold history fallback.** `HISTORY_CAP` bounds how many sessions the registry reinflates at boot; older ones kept their `index.json` sidecar and `events.jsonl` transcript but no tool could return them. `session_list` now serves them with `includeCold: true` (and automatically when a `q` matches nothing live), `session_search` searches them the same way, `session_recap` recaps a cold id, and `conversation_read` resolves a registry miss from disk — enriched by the `conversations.jsonl` link index so the conversation-id ladder binds exactly instead of searching by cwd. Cold rows are terminal records (`pid: null`, `alive: false`, flagged `cold: true`), honour every filter exactly like live rows, are never merged into a non-empty live result, and are skipped for a subtree-scoped caller. Backed by a 30s-TTL scan cache (`session-cold-list.ts`). `session_search`'s cursor also stops returning an empty page 2: the handler no longer pre-slices the rows the `paginated` transformer pages over.

  **Noise-first eviction.** `loadHistorySnapshot` now spends `HISTORY_CAP` per lane — real sessions first, `review:*`/`wf:*` rows last — so a host that blew past the cap on gate-review traffic keeps its real history instead of silently evicting it under the flood.

  **Review grouping.** `session_tree` and the live-session widget's `app_session_tree` collapse review-lane / workflow-stage ROOTS under one synthetic parent per checkout (`{ id: 'reviews:<key>', label: 'reviews · <key>', synthetic: true, children }`, keyed by worktree basename else workspace slug). The node is flagged `synthetic: true` — not a session, never focusable — and the widget renders it as a group header. `byOrigin` is derived from the grouped tree so the companion view mirrors it.

  **Filters.** `session_list` (and `GET /sessions`) gain `label` (exact, case-insensitive) and `cwd` (boundary-aware path prefix); the CLI mirrors them as `--label` / `--cwd`.

- Updated dependencies [0c2ea34]
- Updated dependencies [0e8cd2d]
- Updated dependencies [1195dd6]
- Updated dependencies [7eea847]
- Updated dependencies [f3665ea]
- Updated dependencies [4e32602]
  - @agentproto/model-catalog@0.12.4
  - @agentproto/app-kit@1.7.3
  - @agentproto/apps@0.22.0
  - @agentproto/driver-agent-cli@2.11.0
  - @agentproto/workflow-loader@0.2.7
  - @agentproto/llm-endpoint@0.11.9

## 1.17.0

### Minor Changes

- 6dec0d4: Let Claude Desktop / `claude` CLI sessions the daemon did not spawn own an AIP-46 inbox. An authenticated `/mcp` request whose `callerSessionId` is unknown and which carries `?host=<label>` now registers an `external` session (no process; alive for `daemon.externalSessionLivenessMs`, default 30 min, after its last MCP request or inbox poll), so `sentinel_watch`, `session_follow` and workflow notifications can deliver to it. `workflow_start` / `workflow_run_file` record the calling session and post one inbox item on run succeeded, run failed and approval/input suspension. New `agentproto hook inbox` Claude Code hook injects unread inbox items as untrusted `additionalContext` and acks them.
- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831 (never published in a release); use `@agentproto/adapter-opencode` instead. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.
- c982376: opencode console workspaces (orgs) are now distinct, truthful wallets. opencode merges the active console org's provider block over every other config on start, so each spawn billed the active org whatever auth profile it named. A new source-backed api-key profile (`source: "opencode-console:<orgId>"`, no stored token) reads the console session read-only from `opencode.db`, fetches that org's provider block and injects the bearer plus block into the spawn; the new driver field `credentialDataHome` (opencode: `XDG_DATA_HOME`) runs an engaged-credential spawn in a login-less data dir, which also makes a plain api-key profile really bill its own key. An expired console session fails loud (never refreshed: the refresh token rotates). `agentproto auth profile opencode-orgs [--create] [--prefix <p>]` lists the console orgs and creates one profile per org. A `Go usage limit exceeded` failure (error event, session output, turn error) now names the wallet profile that hit it. Session usage and transcripts are read from the isolated opencode db when it exists.
- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831; it was never published (absent from 5.15.0), so use `@agentproto/adapter-opencode`. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
- Updated dependencies [d8142d1]
- Updated dependencies [35fffc9]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
- Updated dependencies [35fffc9]
- Updated dependencies [ecb70c1]
- Updated dependencies [fdb7e74]
- Updated dependencies [86f43d7]
  - @agentproto/model-catalog@0.12.3
  - @agentproto/sandbox-e2b@0.6.0
  - @agentproto/auth@1.2.0
  - @agentproto/driver-agent-cli@2.10.0
  - @agentproto/apps@0.21.2
  - @agentproto/workflow-loader@0.2.6
  - @agentproto/llm-endpoint@0.11.8
  - @agentproto/secrets@2.0.1
  - @agentproto/worktree@0.14.6
  - @agentproto/sandbox-box@0.2.28
  - @agentproto/app-kit@1.7.2
  - @agentproto/acp@0.10.0
  - @agentproto/pairing-host@0.2.6

## 1.16.0

### Minor Changes

- ab367ec: Narrow `session_list` server-side instead of reading hundreds of sessions. New optional filters, shared by the MCP tool, `GET /sessions` and `agentproto sessions [list]`: `q` (substring over id/name/label/title/cwd), `excludeNoise` (drops `review:*`/`wf:*` sessions and ended command / plain-terminal runs), `excludeLabelPrefix`, `excludeLabels`, `excludeKinds`, `rootOnly`, `parentSessionId`, `updatedSince` and `startedSince` (ISO or relative, e.g. `24h`). Rows now come back newest-activity first and the response carries `total` for the filtered set. `fields` is now honoured without `limit`, and `session_list` errors are returned as tool errors. Without any filter the response only gains `total`. `paginated` in `@agentproto/tool` gains an `includeTotal` option; the long-form help moves to `tool_help {name:"session_list"}`.

### Patch Changes

- Updated dependencies [66a2708]
- Updated dependencies [eee0a3c]
- Updated dependencies [68c5ce6]
- Updated dependencies [60a1fd2]
- Updated dependencies [60a1fd2]
  - @agentproto/model-catalog@0.12.2
  - @agentproto/apps@0.21.1
  - @agentproto/app-kit@1.7.1
  - @agentproto/driver@0.3.2
  - @agentproto/worktree@0.14.5
  - @agentproto/llm-endpoint@0.11.7
  - @agentproto/adapter-browser@0.3.2
  - @agentproto/sandbox-box@0.2.27
  - @agentproto/sandbox-e2b@0.5.17

## 1.15.0

### Minor Changes

- 19a1c97: Serve an app's bundled tools as an HTTP MCP server (`agentproto mcp-app` over HTTP, `@agentproto/runtime/app-mcp-server`). toMcpTool advertises real parameters for manifest-only (TOOL.md, JSON Schema) tools instead of an empty shape that made them uncallable.
- f26efaa: New `agentproto host health`: a verdict on whether the host can take more agents. It prints `OK`, `WARN` or `CRIT` with the reasons, then a table of checks (load per core, RAM and swap pressure, daemon reachability and uptime, live and busy sessions, orphan processes, free disk under the sessions dir), and exits 0, 1 or 2 so cron and scripts can gate on it. Thresholds are named constants (`DEFAULT_HEALTH_THRESHOLDS`) with `--warn-*` / `--crit-*` overrides such as `--warn-load` and `--crit-load`. It supports `--json`, `--watch`, `--local` and `--no-color`, reuses the `host load` sampler (daemon first, in-process fallback), and stays read-only. An unreachable daemon is CRIT but the other checks are still reported.

### Patch Changes

- 36425c9: MCP Events: Agentpush sentinel deliveries are now durable. The webhook outbox enqueue is atomic, synced and awaited before a poll ack or push 2xx; a poll batch ack covers only items that were delivered or quarantined (malformed items are quarantined, not skipped). Providers can `renew(handle, until)` and `events/subscribe` refresh renews the remote subscription, with typed handling for an already expired or deleted backing subscription. Cancellation is tracked in remote-id keyed tombstones that retry until the remote is gone, so an immediate re-subscribe cannot race a cancel. New Agentpush subscriptions reject legacy body-only sha256 signatures.
- dbf571c: Documentation updates: tunnel privacy/revoke docs, OpenRouter pricing tiers, and knowledge provider supersede/explain.
- Updated dependencies [b7ddf13]
- Updated dependencies [5b021a8]
- Updated dependencies [1645a51]
- Updated dependencies [6cf7140]
- Updated dependencies [e927cb2]
- Updated dependencies [4c9745d]
- Updated dependencies [754a694]
- Updated dependencies [6a86cd8]
- Updated dependencies [91630ea]
- Updated dependencies [2e7d918]
- Updated dependencies [ef1fb49]
  - @agentproto/app-kit@1.7.0
  - @agentproto/worktree@0.14.4
  - @agentproto/apps@0.21.0
  - @agentproto/model-catalog@0.12.1
  - @agentproto/driver-agent-cli@2.9.0
  - @agentproto/driver@0.3.1
  - @agentproto/sandbox-box@0.2.26
  - @agentproto/sandbox-e2b@0.5.16
  - @agentproto/adapter-browser@0.3.1
  - @agentproto/llm-endpoint@0.11.6

## 1.14.0

### Minor Changes

- 0ea7fe9: Store listing fields on app-catalog/v1 entries (all optional): `tagline`, `longDescription` (markdown), `screenshots` ({url, alt, width?, height?}), `categories`, `homepage`, `repository`, alongside the existing `icon` and `publisher`. Declared in an APP.md `store:` block and written by `agentproto app pack --release --entry`, which checks the media and copies them to `media/<appId>/<version>/` next to the entry (`--media-base-url` relocates them). `agentproto catalog verify` checks the listing (limits, https, alt text, image format and size); `--local-media <prefix>=<dir>` reads media from a checkout. `store/` is left out of release bundles. A relative top-level APP.md `icon` is no longer copied into a public entry.

### Patch Changes

- 9aed05d: Repo maintenance: reviewers spawn again. A workflow agent step started in a review worktree (`branch_gc_review_worktree`) now gets that worktree and its repo's git dir as read-only zones, so `reviewOne` passes the app boundary check and git can read the branch under the OS sandbox. Before, every reviewer was refused with `app_boundary_cwd_outside` and the run recorded no verdicts. A look-alike directory in the review root is still refused. The maintain report also groups one failure that hit several branches as a single reason. `agentproto workflow status` prints step labels. Compact `workflow_status` folds repeated circuit-open skips into one row and caps large run outputs.
- 5733913: Docs: update CLI app verb list, session-steward workflow rule text, and VS Code README (App Store entry point).
- 17112d0: `tunnel_create` is private by default: a signed-link access guard (random bearer token, 24h TTL by default, instant revoke, `X-Robots-Tag: noindex`, blocks `/@fs/` and source maps) now sits in front of every tunnel unless `public: true` is passed explicitly. The descriptor's new `url` field is the one to actually share — `publicUrl` alone now rejects every request without a valid token or cookie. New `tunnel_revoke` tool/route/CLI subcommand instantly invalidates the current link without stopping the tunnel.
- Updated dependencies [0ea7fe9]
- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [9aed05d]
- Updated dependencies [7c06811]
- Updated dependencies [5733913]
- Updated dependencies [dad18f3]
- Updated dependencies [70b8e9c]
  - @agentproto/app-kit@1.6.2
  - @agentproto/model-catalog@0.12.0
  - @agentproto/apps@0.20.3
  - @agentproto/llm-endpoint@0.11.5

## 1.13.1

### Patch Changes

- 8e87002: `app pack --release` also leaves out tests (root `test/` and `tests/`, `__tests__/` and `*.test.*` / `*.spec.*` anywhere), the root `README.md`, `CHANGELOG.md` and `CONTRIBUTING.md`, and repo tooling config (`.github/`, editor folders, `tsconfig*.json`, test runner and lint configs). `LICENSE` still ships.
- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. The `PAIR_WEB_URL` export is removed from secrets and pair-client (breaking). The daemon no longer trusts the cli.agentproto.sh origin by default, and `remote_enable` only returns a `phoneUrl` when `@agentik/session-chat` is installed. The session-story panel's full-panel link now opens the daemon's live-session panel.
- fdaaf7d: Remove every link to the retired cli.agentproto.sh host. `PAIR_WEB_URL` (the opt-in shared pair page on that host) is no longer exported; the default per-daemon pair page is unchanged, and a self-hosted shared page still works through `pairing.pairPage` / `--pair-page`. The daemon no longer trusts the `https://cli.agentproto.sh` origin by default. `remote_enable` only returns a `phoneUrl` when the `@agentik/session-chat` app is installed (there is no hosted panel fallback anymore; pair a phone through rendezvous with `agentproto pair offer --qr`). The session-story panel's "panneau complet" link now opens the daemon's own live-session panel for that session, and is hidden when the panel is not served by the daemon.
- 468059d: Add a built-in `session` sentinel provider (AIP-60): `sentinel_watch { subject: "session:<id>" }` now watches another session's own lifecycle — turn-end, awaiting-input, exit — and lands matching events into the caller's inbox even if the watched session never calls `message_parent`, self-expiring once it exits (`until` defaults to `subject_terminal` for this subject scheme). `agentproto sentinel watch session:<id>` and its CLI usage text gain the same capability.
- 1e758e6: `agentproto app validate` (and `catalog verify`) checks an app's `ui.tools` against the daemon's real tool surface instead of a hand-kept list of 21 names, which rejected valid apps such as session-chat. The list is `DAEMON_TOOL_NAMES`, exported as `@agentproto/runtime/daemon-tool-names`, generated from a gateway's `tools/list` with every optional surface wired (`pnpm --filter @agentproto/runtime gen:daemon-tool-names`) and kept exact by a runtime test.
- f4043fc: `agentproto app validate` (and so `catalog verify`) accepts the runtime node kinds `transform`, `pipeline` and `group` in an entry-based workflow (`entry: ./entry.mjs`), whose manifest the loader requires to mirror the code graph kind for kind. A manifest-only workflow using them is still rejected, per AIP-15.
- Updated dependencies [8e87002]
- Updated dependencies [fdaaf7d]
- Updated dependencies [fdaaf7d]
- Updated dependencies [11d503f]
- Updated dependencies [baebdce]
  - @agentproto/app-kit@1.6.1
  - @agentproto/secrets@2.0.0
  - @agentproto/apps@0.20.2
  - @agentproto/acp@0.10.0
  - @agentproto/pairing-host@0.2.5
  - @agentproto/sandbox-box@0.2.25
  - @agentproto/sandbox-e2b@0.5.15

## 1.13.0

### Minor Changes

- 1130a2d: App Store empty states and catalog verbs. `agentproto app install @scope/name` installs the daemon catalog entry's pinned source (an existing path still wins). New `agentproto app catalog`, `app uninstall`, `app update` and `app store` verbs, and `app list` points at the store when nothing is installed. The VS Code apps view offers "Browse the App Store" instead of a dead end, the session-chat launcher shows a working install command plus an absolute App Store deep link, and onboarding proposes featured catalog apps (opt-in, skipped offline).
- 1130a2d: App Store empty states and catalog verbs: `app install @scope/name`, `app catalog`, `app uninstall`, `app update`, `app store`; session-chat App Store deep link; VS Code apps view welcome state.

### Patch Changes

- Updated dependencies [1130a2d]
- Updated dependencies [1130a2d]
- Updated dependencies [9018b92]
  - @agentproto/apps@0.20.1

## 1.12.0

### Minor Changes

- 2ed619f: Publishing pipeline for agent apps: `agentproto app pack --release --entry` writes a validated catalog entry (`<slug>-<version>.entry.json`) beside the release bundle, with the bundle's sha256/size and a GitHub Releases asset URL (overridable via `--asset-url`); the new `agentproto catalog build` verb merges entry files into the deterministic published `apps.json` (base merge by appId, higher version wins, `--check` drift guard, `--emit-ts` for the embedded fallback; explicit `.json` files of any name and recursively walked directories, duplicate appId among the inputs is an error); the new `agentproto catalog verify` verb downloads an entry's bundle (https only, the same caps as `app_install`, local substitution via repeatable `--offline-file <appId>=<path.agentapp>`), checks `source.size`, unpacks and reconciles the manifest digest with `source.sha256`, checks the unpacked APP.md (id, version, no `ui.build`) and runs the `app validate` checks. The default catalog source URL is now `https://agentproto.sh/catalog/v1/apps.json`, and `pnpm --filter @agentproto/runtime catalog:first-party` re-syncs the embedded first-party catalog from it (also wired into the catalog-sync workflow).

### Patch Changes

- 6c6cbd3: Handoff and checkpoint fixes from the cold-run review. `sessions handoff --dry-run` stays read-only but now says its content is an approximate extraction (`approximate` and `approximateNote` in the response) because the real handoff interrogates the source session. The handoff question, the source session's JSON reply to it, and the daemon-composed role/AGENTS.md preamble are tagged in the transcript export (`internal`) and left out of `recentDigest`, the fallback `nextStep` and the resume prompt. `nextAction: "compact_then_continue"` is now only suggested inside the compact band (`compactAtPct` up to `continueFreshAtPct`), not at low context. The 401 `sessions_unauthorized` message names `<workspace>/.agentproto/runtime.json` as the token source and how to send it, and the CLI's fallback 401 explanation no longer says it cannot tell where the token came from.
- Updated dependencies [5f4f30d]
- Updated dependencies [3ea7d79]
- Updated dependencies [f3e06dc]
  - @agentproto/model-catalog@0.11.4
  - @agentproto/apps@0.20.0
  - @agentproto/llm-endpoint@0.11.4

## 1.11.1

### Patch Changes

- 96fca60: Docs updates: the opencode adapter descriptor now passes `--print-logs --log-level ERROR` to `opencode-ai acp` to quiet noisy stdout logs, and the daemon turn-stall docs (`turnStallAfterMs`) now describe the new `lastTurnErrorMessage: "no output since prompt — provider retrying?"` marker for turns that produced no output or usage since their prompt (e.g. a provider silently retrying after a swallowed 429).

## 1.11.0

### Minor Changes

- 1487de1: `.agentapp` packing honors an APP.md `package` block (`include` / `exclude` globs, `stripBuild`) and stages only the selected files. New `agentproto app pack --release` builds the UI first, drops dev-only files (UI sources, docs, data, scripts, logs, source maps, env files), fails when the built `ui.path` is missing, and strips `ui.build` from the packed APP.md.
- f4ac811: The daemon's default self-mount `deferredTools` now depends on the harness: an adapter declaring the new manifest capability `nativeToolSearch` (claude-code, which defers MCP tools behind its own `ToolSearch`) gets the eager `/mcp` surface instead of a second deferral layer. Precedence: `agent_start.deferredTools` > `?deferred=` > native tool search ⇒ eager > role default > `defaults.mcp.deferredTools`. No tool is removed.
- 2346c07: Stable, manually reorderable pinned order. Pinned sessions now carry a daemon-persisted `pinnedOrder`: new pins append at the end and a new message or update never reorders them. `POST /sessions/pinned/order` and the `session_reorder_pinned` MCP verb (subtree-scoped) set the order, emitting `session:pinned-reordered`; `agentproto sessions` sorts the pinned group by it. Legacy pins without an order sort after ordered ones, oldest first.
- 5cd6c9b: Verify expected sha on app_install and gate remote ui.build behind allowBuild
- be03ed4: Add sessions checkpoint/handoff HTTP routes and CLI verbs
- 41917fd: feat(review): per-lane reviewer fallback. An agent check may declare `fallbackPresets: [...]` (also on a `uses[]` entry and in `uses[].overrides.<id>`); when the lane's reviewer is unavailable — spawn failure, a turn that ends in an error, an empty turn, or a session that exits early, after the per-preset retries — the lane runs on the next preset instead of settling `skipped`. Never after a verdict (a `block` is final), a timeout, a cancel, or an OpenRouter refusal; the chain shares the lane's single `timeoutMs`. The lane records the reviewer that actually ran (`preset`/`model`/`sessionId`) plus `fallbacks: [{ preset, error }]` for each unavailable one, shown in `agentproto review` output and the review panel; an exhausted chain settles the lane `skipped` listing every error.

### Patch Changes

- 11dee43: `agentproto doctor` (and the daemon's `build.source`) no longer report an `npm i -g` install as a "workspace build". The CLI entry is now resolved through `realpathSync` (falling back to the raw path on error) before it is classified, so the global bin symlink (`/usr/local/bin/agentproto`) is classified by its real target under `node_modules/@agentproto/cli`.
- 0dd095d: Fix daemon crash when a rendezvous/tunnel/terminal-input WebSocket dial is aborted or times out while still connecting: keep a permanent `error` listener on the socket and use `terminate()` for a CONNECTING socket, so the late "closed before the connection was established" error becomes a normal dial failure instead of an unhandled `error` event that crashes the process.
- 2c212d3: `agentproto policy ls` no longer crashes with `TypeError: Cannot read properties of undefined (reading 'length')` on policies that carry only `sessionId` (no `sessionIds`). The SESSIONS column counts the fan-in group when present, else 1 for a single `sessionId`, else 0.
- 5787677: Declare own-login auth for copilot-cli, antigravity, mastracode-inprocess
- b657acc: Fix `agentproto sentinel ...` failing with `unrecognised argument(s): sentinel`: the verb was implemented and help-documented but never registered in the CLI's dispatch table.
- 205bade: `agentproto steward` goes back to the end-of-session wrap-up as its default:
  judge idle agent sessions, then close or flag them (dry run unless `--apply`).
  The attention-digest workflow (`session-attention`) and its `--wrapup` /
  `--include-children` / `--format` flags are removed from the open-source
  steward; the open-source steward keeps the minimal idle / done / errored policy
  with explicit close.
- Updated dependencies [1487de1]
- Updated dependencies [c72bbd4]
- Updated dependencies [0dd095d]
- Updated dependencies [f4ac811]
- Updated dependencies [2049adb]
- Updated dependencies [58d5a41]
- Updated dependencies [2049adb]
- Updated dependencies [530c3ec]
- Updated dependencies [38b5538]
- Updated dependencies [5787677]
- Updated dependencies [ef89993]
- Updated dependencies [41917fd]
- Updated dependencies [a18c4d7]
- Updated dependencies [205bade]
  - @agentproto/app-kit@1.6.0
  - @agentproto/pairing-host@0.2.4
  - @agentproto/driver-agent-cli@2.8.0
  - @agentproto/apps@0.19.0
  - @agentproto/secrets@1.3.0
  - @agentproto/sandbox-e2b@0.5.14
  - @agentproto/acp@0.10.0
  - @agentproto/sandbox-box@0.2.24

## 1.10.0

### Minor Changes

- a75032a: Add per-session index sidecar and `sessions find`/`recap` commands
- 53a0276: Doctor node/adapter mismatch check (F4): the daemon step now compares the Node
  binary the daemon runs under (`/health` `info.node`) against this CLI's Node
  and, when the two differ, asks each Node's global install whether it can see
  the catalog's `@agentproto/adapter-*` packages (same `createRequire` anchor
  the daemon's manifest-loader uses). Any adapter this CLI's Node resolves but
  the daemon's does not warns with the exact reinstall command
  (`npm i -g @agentproto/adapter-<slug> …`) — the failure mode where global
  adapters installed under one Node (nvm/fnm switch) are invisible to the
  daemon's Node, so `agent_start` fails `adapter "<x>" could not be resolved`
  while the packages look installed. Same Node, an older daemon without the
  `node` field, or no divergence in what resolves reports nothing.

### Patch Changes

- 20dd08f: Session-index follow-up fixes that missed the #1665 squash: capText slices by code point (no lone-surrogate split at the 500/300 boundary), backfilled `startedAt` uses the transcript's birthtime, and `sessions find --limit` is capped at 200 to match the MCP surface.
- 3959962: fix(runtime): detect a dead ACP connection instead of reporting it alive — a
  second, independent liveness axis (`adapterConnected`) so a row whose ACP
  transport died is no longer reported as running/Idle forever.
- 35e3fc6: Warn when the daemon would run from a local workspace build, not npm
- Updated dependencies [3959962]
  - @agentproto/acp@0.10.0
  - @agentproto/driver-agent-cli@2.7.1
  - @agentproto/pairing-host@0.2.3

## 1.9.0

### Minor Changes

- a878968: Add apps step to onboarding wizard
- ffb38a6: `agentproto sessions board [--json] [--watch] [--all]`: an at-a-glance
  session-status board. Every session gets one Badge — ACTIVE (running +
  busy), IDLE (running, parked, young or keepAlive), STALE (running, idle
  past the 15-min reap-risk age without keepAlive, or interrupted
  mid-turn), AWAITING (awaitingInput/awaitingPermission), BLOCKED
  (blockedOn set), ENDED (with endedReason), and with `--all` the
  `kind:"command"` execution-log rows — sorted by attention-worthiness
  behind a one-line summary header (`485 sessions — 3 blocked · 6 stale ·
5 active · 470 ended`). `--json` emits the classes plus every evidence
  field the rules read (keepAlive, interrupted, continuedFrom handoff
  edge, blockedOn, idleMs, costUsd when usage exists); `--watch` re-renders
  every 2s on a TTY (q to quit).

### Patch Changes

- Updated dependencies [a878968]
- Updated dependencies [a878968]
  - @agentproto/apps@0.18.0
  - @agentproto/driver-agent-cli@2.7.0
  - @agentproto/worktree@0.14.3
  - @agentproto/sandbox-box@0.2.23
  - @agentproto/sandbox-e2b@0.5.13

## 1.8.0

### Minor Changes

- b6c356e: Add @agentproto/adapter-copilot-cli (GitHub Copilot CLI ACP adapter)

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4
  - @agentproto/worktree@0.14.2
  - @agentproto/sandbox-box@0.2.22
  - @agentproto/sandbox-e2b@0.5.12

## 1.7.2

### Patch Changes

- 11c1e09: Controller→host-session prompt path + E2E channel flap diagnostics (BOOTSTRAP P4)

  - `runtime`: `device_prompt` MCP tool + `POST /devices/:id/sessions/:sessionId/prompt` —
    write a turn to a session on a registered HOST device (the write counterpart of
    `device_sessions`), forwarded over the host's E2E channel with `agent_prompt`'s
    queueing rules (fire-and-forget default, FIFO behind an in-flight turn,
    `interrupt`/`force`; `wait` blocks until the turn drains). The host side serves
    `POST /device-prompt/:sessionId`, self-proxying onto its own
    `POST /sessions/:id/prompt`, gated by the same two gates as `/device-spawn/*`
    (host-scoped pairing + `features.deviceSpawnAllow` — a plain remote-control
    pairing never gets it). CLI: `agentproto devices prompt <fp|name> --session <id>
--prompt <text> [--wait]`.
  - `runtime`: post-handshake E2E diagnostics in `HostRegistry.connectToHost` —
    each failed attempt logs the host name/fingerprint, attempt number, and the step
    it died at; a host that closes AFTER completing the Noise handshake now fails
    immediately with the remote close reason instead of masking it behind a 10s
    tunnel-hello timeout (the step the observed flaps break at), and the re-pair
    hint now also fires on a hello timeout.
  - `pairing-host`: the daemon's pairing accept-loop no longer swallows handshake
    failures silently — the gated log names the step (`transport closed during
handshake: <reason>` vs a hello timeout), and the channel-closed log carries the
    remote close reason.
  - `acp`: `daemonHandshakeOverSink` takes an optional `log` hook that surfaces the
    remote's POST-REPLY close reason — the exact step the observed E2E flaps break
    at (Noise OK, reply sent, controller hangs up). Wired into the pairing accept
    loop (gated, labelled with the loop key) and the join-token accept loop; the
    reason was previously captured at this layer and discarded.

- Updated dependencies [11c1e09]
- Updated dependencies [eb3d4d5]
  - @agentproto/pairing-host@0.2.2
  - @agentproto/acp@0.9.2
  - @agentproto/app-kit@1.5.0
  - @agentproto/driver-agent-cli@2.6.3
  - @agentproto/apps@0.17.2

## 1.7.1

### Patch Changes

- 6bace2a: win32 field fixes (BOOTSTRAP P3, reproduced 2026-09-30 on Windows 11 / Node 26.10.0)

  - `driver-agent-cli`: `resolveWindowsBatchSpawn` now probes for the npm shim's real
    node entry with the actual filesystem when called without injected deps. The
    shipped dist evaluated a placeholder `() => false`, so the stage-1 rewrite never
    returned and every `bin: "npx"` spawn fell to `shell: true` — where cmd.exe
    mangled the quoted `C:\Program Files\nodejs\...` path, every `agent_start`
    failed with "ACP connection closed", the VS Code terminal with "pty failed to
    spawn", and chat with HTTP 500. Regression-tested against a real fs fixture
    under a path containing a space.
  - `cli`: the scheduled-task launcher `~/.agentproto/agentproto-daemon.cmd` now
    starts with `cd /d` to the configured `daemon.workspace` (otherwise
    `%USERPROFILE%`). The task used to run from `C:\Windows\System32`, where the
    daemon died EPERM creating `.agentproto/runtime.json`. `agentproto daemon stop`
    no longer trusts `schtasks /End` alone: it probes `/health`, and when the port
    still answers kills the recorded PID tree (`taskkill /PID <pid> /T /F`) and
    re-probes — the node child used to keep listening, so a later `start` reused a
    zombie daemon and new code never loaded.
  - `runtime`: after 5 consecutive failed host dials the controller logs the
    one-line remediation "host handshake failing — the controller should re-run
    `agentproto devices add` with a fresh `pair offer --host`" (classically: a
    Windows reboot invalidated the old host registration and nothing in the log
    pointed at the fix). `agentproto doctor`'s devices check flags a host whose
    channel is failing its handshake recently and prints the same hint. No
    pairing-protocol change.

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 1.7.0

### Minor Changes

- 104347a: Add Windows daemon-as-service support (schtasks at logon) + onboarding wording pass

### Patch Changes

- 91d29b3: Windows P1 onboarding fixes (recap D7/E9/B4): the auth key store grows a Windows backend (one DPAPI-protected file per slot under `~/.agentproto/keychain-dpapi/`, .NET `ProtectedData` at `CurrentUser` scope via PowerShell — zero npm deps); `agentproto setup`/doctor gains a "Connect machines" step that prints the exact pairing commands for the chosen direction (pilot vs be piloted), and `/health` now reports the daemon's start-time PATH so the doctor's agents step can diagnose "installed in your shell but not visible to the daemon" with a `agentproto daemon restart` hint; the "no host matched" device error carries a pairing-direction hint.
- Updated dependencies [91d29b3]
  - @agentproto/auth@1.1.2
  - @agentproto/llm-endpoint@0.11.3
  - @agentproto/secrets@1.2.1
  - @agentproto/acp@0.9.1
  - @agentproto/pairing-host@0.2.1
  - @agentproto/sandbox-box@0.2.21
  - @agentproto/sandbox-e2b@0.5.11

## 1.6.0

### Minor Changes

- c892ea6: Add --options-json to cron add for agent_start spawn fields

### Patch Changes

- 3d9626a: Windows P0 fixes from the WIN11 onboarding test.

  - `agentproto setup <slug>` now auto-installs the adapter package (`npm i -g`, the package manager that owns the CLI) before failing on a missing `@agentproto/adapter-<slug>`, shared with `agentproto install`'s existing bootstrap; dry-run prints what would run and npm failures keep the original clear error.
  - Adapter launches (ACP + print arms) are win32-aware: npm `.cmd` shims are rewritten to their real `node …-cli.js` entry (staying `shell:false`), and any remaining `.cmd`/`.bat` bin spawns with `shell: true` — Node ≥ 18.20.2 refuses direct batch-file spawning with `spawn EINVAL` (CVE-2024-27980), which is what killed device-sandbox spawns onto joined Windows hosts.
  - `npm` invocations in the install verb go through cmd.exe on Windows (a shell-less npm spawn is ENOENT there — libuv resolves only `.exe` and npm global bins are `.cmd` shims).
  - `scripts/bootstrap/install.ps1` sets ExecutionPolicy (CurrentUser only) from Restricted to RemoteSigned, prints the exact command and its undo, and always invokes npm via `npm.cmd` so the script works even when group policy refuses the change.

- Updated dependencies [3d9626a]
- Updated dependencies [a68d1d6]
- Updated dependencies [c0101dd]
  - @agentproto/driver-agent-cli@2.6.1
  - @agentproto/pairing-host@0.2.0
  - @agentproto/adapter-browser@0.3.0
  - @agentproto/driver@0.3.0
  - @agentproto/secrets@1.2.0
  - @agentproto/apps@0.17.1
  - @agentproto/app-kit@1.4.1
  - @agentproto/worktree@0.14.1
  - @agentproto/acp@0.9.1
  - @agentproto/sandbox-box@0.2.20
  - @agentproto/sandbox-e2b@0.5.10

## 1.5.0

### Minor Changes

- d9cd5d7: Install apps from a git URL or a `.agentapp` and keep them in sync. `@agentproto/app-kit` now exports the AIP-53 bundle core (`packApp`, `unpackApp`, `aggregateSha256`, `collectFiles`, `isManifest`, `AgentAppPackError`), lifted out of the CLI with no behaviour change (unpack additionally refuses a manifest listing paths outside the bundle root). The runtime's `app_install` accepts exactly one of `{dir}`, `{url, ref?, subdir?}` (shallow git clone) or `{url}`/`{file}` for a `.agentapp`, installs remote sources under `<state dir>/apps/<slug>` with an atomic swap that keeps the data dir and survives a failed install, and records `InstalledApp.source` (`local` / `git` sha / `agentapp` sha256+version), surfaced by `app_list` and `app_status`. New `app_resync {appId}` compares the source (`git ls-remote` / re-downloaded bundle digest) and reinstalls when it changed. The CLI gains `agentproto app install <dir|url|file.agentapp> [--ref] [--subdir]` (URL/bundle installs are executed by the daemon) and `agentproto app resync <appId>`; `app pack`/`unpack` are now thin wrappers over app-kit.
- 2977214: feat(host): host-level load report. New `agentproto host load [--full] [--json] [--watch <s>] [--budget <ms>]` prints loadavg vs core count, CPU user/sys/idle, RAM (used/wired/compressor/free) and swap, per-disk transfers/s and MB/s, and the top 10 processes by CPU and by memory footprint (compressed pages included), each tagged with its owning session or `orphan`/`system`, plus a WARNINGS section: swap above 50%, old busy or serving orphans (ppid 1), deleted-cwd processes, filesystem-wide `find`/`bfs`/`du` scans, duplicate servers on one port, load above 4x cores. The same JSON is served by `GET /host/load` and the `host_load` MCP tool (`detail: "summary" | "full"`). macOS uses `vm_stat`, `sysctl`, `iostat`, `top`, `ps`, `lsof`; Linux reads `/proc`; no sudo. Every probe runs under a timeout so the call stays around 2 s on a saturated host, and a slow probe is named in `partial`. The collector (`getHostLoadService`, `createHostLoadService`, `collectHostSample`) is exported from `@agentproto/runtime` for schedulers that gate heavy jobs on host load.
- 7130165: Imported MCPs link to their source and keep secrets out of `imported-mcps.json` (P1). Entries gain additive optional fields (`origin`, `resolve: "live" | "snapshot"`, `secretRefs`); the file stays `version: 1`. A single `resolveImportConnection` chokepoint (shared by the proxy and the MCP-Apps host) resolves `live` entries against discovery (exact id, else same source+scope url/command+args match; missing source falls back to the snapshot and reports `stale`) and resolves `secretRefs` from the OS keychain into the same header/env key, dropping rather than leaking bound secrets when a live source re-points to a different upstream. On import (`mcp_import`, `POST /mcps/imports`) literal header/env values are stored via `storeMcpSecret` and replaced by refs (literal + warning when no store). `McpProxyRegistry` reconnects when a live source file's mtime changes; `stale`/`resolve`/secret key names surface in `mcp_imported_status`, `capabilities_inventory` and `/mcps/proxy/status`.

  New `agentproto mcp migrate-secrets [--apply]` (dry-run default) migrates existing literal-secret entries to secret refs.

  New `agentproto mcp mount-default <adapter> <importId...>` (P2) lets an adapter natively mount imported MCPs via a managed `harness-<adapter>` bundle, so the adapter spawns with those MCPs mounted by default instead of proxied.

  `capabilities_inventory` now reports `alsoNativeIn` (P3): other harness configs that already natively mount the same upstream, identified by normalized url/stdio matching (absolute-path args stripped) with no upstream url/header material leaking into the report.

  Settings bundles export secret key names only and report dangling secrets on apply.

- 428f72f: Joined CI hosts now report real liveness and are cleaned up. Every successful contact bumps `lastSeen` (persisted throttled) and `online` covers an active channel or a contact within the 2 min grace; joined hosts are probed in the background with bounded concurrency and exponential backoff (never giving up), resumed after a daemon restart, and record `lastProbeAt`/`lastError`. A joined host unreachable past a TTL (default 2 h, `AGENTPROTO_HOST_ENDED_TTL_MS`) or that says goodbye is marked `ended` and hidden from `device_list` / `GET /devices` / `devices list` unless `includeEnded` / `--include-ended`; ended hosts are deleted after a retention (default 7 d, `AGENTPROTO_HOST_ENDED_RETENTION_MS`). Manually added hosts and client devices are never ended or deleted (a manual host past the TTL only shows `stale`). The sweep runs every 60 s in `agentproto serve`.
- a48ec1f: New `session-steward` built-in app: a workflow that classifies idle agent sessions, closes rule-certain ones, judges the ambiguous ones (Jev when `JEV_API_KEY` resolves, else a one-shot agent judge), and closes or flags only confident verdicts — a dry run by default. `@agentproto/cli` adds the `agentproto steward` command over it. `@agentproto/runtime` adds the read-only `session_evidence` and `session_judge_jev` MCP tools plus the exported `jev-client` and `session-evidence` modules behind them.
- 28e1c4b: Reviewer correction: the app-build orphan-process fix adds a new exported `AppBuildOptions` interface and a new optional `buildOpts` parameter on `runAppBuild`, which is a minor (not patch) bump per repo release rules. Supersedes the patch bump in `app-build-no-orphan-child.md`.
- e00ee6d: feat(sessions): per-session process-tree resource stats. The daemon samples the host process table (ps, with a /proc fallback on Linux) and attributes RSS, %CPU, process count and top commands to each live session by descending from its adapter pid, with separate buckets for the daemon and for worktree provisioning work, and a report-only list of agentproto-looking orphan processes (never killed). New surfaces: `agentproto sessions --stats[=full] [--json]` (RAM-sorted table, totals row, host load and free memory), `GET /sessions/stats`, a `session_stats` MCP tool, and `stats: true | "full"` on `session_list` and `agent_sessions_list`.
- 78cd278: feat(worktree): throttle heavy worktree provisioning through a daemon-wide FIFO queue. `depsCmd`, `cloneGlobs` and setup hooks now run at most `worktrees.provisionConcurrency` (default 2, `0` = unlimited, env `AGENTPROTO_WORKTREES_PROVISION_CONCURRENCY`) at a time, fair across callers, with optional per-repo caps and a `provisionLoadFactor` load guard. Killing a `starting` session drops its queued provisioning or terminates a running install's whole process tree and removes the half-made worktree. Sessions report `provisioning: { state, position, phase, startedAt }` in `agent_sessions_list`, `session_list` and `agentproto sessions`, and the event bus emits `session:provisioning` events.

### Patch Changes

- 28e1c4b: `agentproto app build` no longer leaves an orphaned build tree behind. The ui project's `<pm> run build` now runs in its own process group, and the whole group is killed on abort, timeout, a fatal signal to the CLI (SIGINT/SIGTERM/SIGHUP), or the CLI exiting. `runAppBuild` accepts an optional `{ signal, timeoutMs }` for callers; the CLI behavior and output are otherwise unchanged.
- a61d514: `agentproto app build`: a parent-death watchdog now tears the detached build process group down when the CLI (or a test runner hosting it) is SIGKILLed or crashes, so the build tree is never reparented to init and left running.
- c86b801: The daemon, the `POST /sessions/browser` route and the CLI now resolve browser adapters through one shared table, `defaultBrowserAdapterResolution()`, backed by the `@agentproto/adapter-browser` facade (`camofox`, `bureau`, `chromium`). The "Available adapters" hints derive from that table instead of hardcoded copies. `start_browser`, `stop_browser`, `list_browsers`, `browser_status`, `browser_adapter_list`, `POST /sessions/browser` and every `agentproto browser` / `agentproto serve` flag keep their request and response shapes.

  New `projectBrowserTools(instance, { provider })` in `@agentproto/runtime` projects a `@agentproto/driver-browser` `BrowserInstance` onto the page-level MCP tools (`browser_navigate`, `browser_evaluate`, `browser_click`, `browser_fill`, `browser_screenshot`, `browser_get_dom`, `browser_list_requests`, `browser_get_request_body`, `browser_cdp_send`). A tool whose capability the provider lacks answers with a typed `browser:unsupported` result naming the capability (for example `cdp` for `browser_list_requests`), before any driver is attached.

- 0329a22: Harden imported-MCP connections (P0). `imported-mcps.json` is now written mode 0600 by every writer (runtime `saveImportedMcps`, plugin-local-browser register/unregister). The daemon proxy expands `${VAR}` in upstream headers (parity with the apps-host pool). A 401/403/unauthorized/forbidden failure now drops the upstream client so the next call reconnects, in both `McpProxyRegistry` and `McpClientPool`. New shared `resolveImportConnection` (`mcp-import-resolve.ts`) feeds both the proxy and the apps-host resolver. `McpCredentialDeps` gains `resolveMcpSecret` / `storeMcpSecret` seams (wired to the keychain in `serve`, unused until a later phase).
- d13db8f: Joined CI hosts stay visible after they exit: the home daemon now snapshots a joined host's sessions plus an output tail on connect and every ~15s (5s while a session runs), and serves them `stale: true` with `capturedAt` once the host is gone. A joining daemon sends a goodbye on shutdown so the home side takes a final snapshot. `online` now reflects recent successful traffic (45s grace), `lastSeen` is bumped on every successful forward (persisted throttled), and the 7-day join TTL prune also covers pre-#1542 unlabeled fingerprint-named join hosts (never `pair offer` pairings or clients).
- 7130165: Native imported-MCP mounts via default bundles (P2): `Bundle.mcpImports` may be `"*"` (expands to the current import set at spawn), the bundle expansion loop is extracted into the pure `mountImports`, `agentproto mcp mount-default <adapter> <importId…>` creates/extends bundle `harness-<adapter>` and links it into `defaults.adapters.<adapter>.bundles` (default stays empty), and `capabilities_inventory` reports per-import `reach` (`native` | `indirect` | `none`) per adapter. New `@agentproto/runtime/bundles` export.
- f058a9b: Extract the host-side pairing registry into a new `@agentproto/pairing-host` package so a non-daemon host can embed AIP-59 pairing without depending on the runtime. The package also ships a default `dialRendezvous`, `serveLoopbackHttp` (forward a paired channel to a local HTTP app with injected headers and an optional path allow-list), and an optional local-device credential (`mintLocalDevice` / `verifyDeviceBearer`, revocable like any pairing, stored as an optional `localDevices` field in `pairings.json`). `@agentproto/runtime` re-exports the registry unchanged and `@agentproto/cli` imports `dialRendezvous` from the package; daemon behaviour is identical.
- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- e9400e1: Algorithm-tag the review pack digest (agentproto-pack-digest/v1)
- 3cf99c3: **@agentproto/runtime:** Adds the `webhook` push sentinel provider (AIP-60 §5): one refcounted GitHub repo hook per repo pointing at `POST /inbound/sentinel-<hookKey>`, HMAC-gated and delivered through a new `SentinelRuntime.deliverPushed()` path that reuses the poll pipeline (seen-dedup, match, `until`). Also adds public-URL resolution (`AGENTPROTO_PUBLIC_URL` / stable-tunnel detection), an optional `readiness()` probe on `SentinelProviderHandle` surfaced by `list_sentinel_adapters`, a new exported `deliveryPreferenceFor()` helper, and provider auto-select in `createSentinelWatch` (push fields on `DeliveryPreference` are now optional).

  **@agentproto/cli:** Updates `sentinel watch` help text for the new `webhook` provider option and its auto-select default.

- 6a1bedc: App-spawned sessions (`app_run`, and workflow agent steps whose workflow carries an `appId`) now get filesystem zones: the installed app source is read-only, the run workspace and app `data/` dir are writable, everything else is denied. Enforced on the daemon's own file/command tools always; on the harness's native tools (claude-code) via `@agentproto/command-sandbox` zoned mode plus host `CLAUDE.md`/`AGENTS.md` exclusion when the adapter and OS sandbox support it. Apps opt into `boundaries: { enforce: "required" }` in `defineApp`/`APP.md` to refuse a spawn instead of silently downgrading when native enforcement isn't available.
- 439110f: `@agentproto/runtime`: new exports `projectBrowserTools` and `defaultBrowserAdapterResolution`/`defaultBrowserAdapterResolutionIds`, shared browser adapter resolution used by the CLI and MCP surface.

  `@agentproto/cli`: `serve.ts` now resolves browser adapters through `defaultBrowserAdapterResolution` instead of a local mapping.

- Updated dependencies [d9cd5d7]
- Updated dependencies [dfeebb6]
- Updated dependencies [84f5782]
- Updated dependencies [f2678e0]
- Updated dependencies [51561f3]
- Updated dependencies [b63c311]
- Updated dependencies [c86b801]
- Updated dependencies [f058a9b]
- Updated dependencies [88f2836]
- Updated dependencies [461df5e]
- Updated dependencies [14e2494]
- Updated dependencies [a48ec1f]
- Updated dependencies [6a1bedc]
- Updated dependencies [2973a57]
- Updated dependencies [2b36ea0]
- Updated dependencies [78cd278]
  - @agentproto/app-kit@1.4.0
  - @agentproto/adapter-browser@0.2.0
  - @agentproto/apps@0.17.0
  - @agentproto/pairing-host@0.1.0
  - @agentproto/app-client@0.4.1
  - @agentproto/llm-endpoint@0.11.2
  - @agentproto/provider-kit@0.4.6
  - @agentproto/sandbox-e2b@0.5.9
  - @agentproto/worktree@0.14.0
  - @agentproto/driver-agent-cli@2.6.0
  - create-agentproto-app@0.3.5
  - @agentproto/acp@0.9.1
  - @agentproto/auth@1.1.1
  - @agentproto/driver@0.2.5
  - @agentproto/secrets@1.1.1
  - @agentproto/sandbox-box@0.2.19
  - @agentproto/workflow-loader@0.2.5

## 1.4.1

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3
  - @agentproto/llm-endpoint@0.11.1

## 1.4.0

### Minor Changes

- 8c5ee51: `device` sandbox provider (DEVICES-PLAN PR-D): a paired HOST device (reverse pairing, `HostRegistry`) is now usable as an `agent_start({ sandbox: "device:<name>" })` target, spawning and proxying an agent session on that device's own daemon exactly like `sandbox: "e2b"` proxies a cloud box today — prompt/output/events/kill all work from the driving daemon, and the session shows up in `session_list` with its device.

  On the receiving device, this is opt-in and off by default: `agentproto devices allow-spawn on|off` (`features.deviceSpawnAllow`) gates a new `/device-spawn/*` route family, reachable only over a pairing the other side registered as a host (`pair offer --host` + `devices add`) — mirrors `devices share-inference`'s gate shape. A device's own filesystem is unrelated to the driving daemon's, so a spawn with no explicit `cwd` is no longer forwarded as a host-shaped path that would ENOENT remotely; the box's own `agent_start` resolves its own default instead (new `SandboxProviderHandle.omitCwdWhenImplicit` flag, additive for every other provider).

- 5ce6cdc: Join-token host visibility follow-ups (SANDBOX-VISIBILITY-JOIN, stacked on #1517/#1535): a CI-joined box's `AGENTPROTO_JOIN_PROVIDER`/`AGENTPROTO_JOIN_LABELS` env are now forwarded into the sandbox the same gated way `AGENTPROTO_JOIN` already is, and `join-token-registry.ts` synthesizes `"<token name> #<pr>"` for a box that doesn't self-report a name (it never knows the token's own name — only the home daemon does).

  A failed `addHost()` round trip (the daemon dialing back into a joined box's self-minted offer) is now recorded on the join token as `lastJoinError`/`lastJoinErrorAt` instead of only logging it — `useCount` bumping with no matching device update is no longer silent. The box's self-offer TTL widened from 60s to 3min to give that round trip more slack under real broker latency.

  `HostRegistry` now caches the last successful `GET /sessions*` response per host and serves it (`stale: true`, with a capture timestamp) when a subsequent forward to an offline host fails — wired through `device-registry.ts`'s `forwardHttp`, the `device_sessions` MCP tool, and `GET /devices/:id/sessions[/:id/output]`. A join-token-added host is now tagged (`HostRecord.addedVia`) and pruned after `joinedHostTtlMs` (default 7 days) of no `lastSeen` activity; a manually paired host (`pair offer --host` + `devices add`) is never auto-pruned.

- 21a117c: Add session inference-binding (agent_start.inference) with harness fit-check, relocate pi models sync into llm-endpoint
- de2decc: Review attestation signing and composition: `@agentproto/review` gains `canonicalJson`, `canonicalAttestationBytes`, and `attestationSha256` plus optional `Attestor.signature` and `LaneResult.composedFrom` fields. `@agentproto/runtime` adds `review-signing.ts` (SSH-keygen-based `signAttestation`/`verifySignedAttestation`, key management, `ReviewConfig`) and `review-compose.ts` (delta re-review composition). `@agentproto/cli` adds the `review key` subcommand and `verify --allowed-signers/--require-signed` (exit code 6). The review panel shows signed/unsigned badges.

### Patch Changes

- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
- Updated dependencies [904f3d4]
- Updated dependencies [21a117c]
- Updated dependencies [de2decc]
- Updated dependencies [6f53567]
- Updated dependencies [9a9a3e7]
  - @agentproto/model-catalog@0.11.2
  - @agentproto/worktree@0.13.0
  - @agentproto/llm-endpoint@0.11.0
  - @agentproto/apps@0.16.0
  - @agentproto/sandbox-box@0.2.18
  - @agentproto/sandbox-e2b@0.5.8

## 1.3.0

### Minor Changes

- 3619a5f: Device inference over pair/v2: a controller can address a paired host's local models transparently as `<endpointId>@<device>` (e.g. `ollama@work-mac/llama3.1:8b`), routed over the paired E2E channel with no open inbound port. Includes the opt-in `features.deviceInferenceShare` flag + `agentproto devices share-inference on|off` (gated by host-scoped pairings via a daemon-injected `x-agentproto-host-scope` header), the streaming `POST /devices/:id/exec-stream/<subpath>` relay, corporate-proxy support (`HTTPS_PROXY`/`NO_PROXY`) for rendezvous dials, and a `doctor` rendezvous reachability step.
- a3ec1d6: Add capability bundles (bundle_list/create/update/delete, /mcp/imported/<id> passthrough), agent_start.daemonMount, and opencode install-mcp/skills support
- 83ffc2d: Fast worktree removal (rename to same-volume `.trash` + prune + detached background delete) wired into cleanup-worktree and gc, plus `agentproto maintain --all` with repeatable `--repo` to maintain every repo owning worktrees under the worktrees root.
- b7b85d6: Join tokens (SANDBOX-VISIBILITY-JOIN): a daemon can now mint a long-lived, revocable, reusable credential (`join_token_create`/`join_token_list`/`join_token_revoke` MCP tools, `POST/GET /devices/join-tokens` + `DELETE /devices/join-tokens/:id` REST routes, `agentproto devices join-token create|list|revoke` in `@agentproto/cli`) that a box daemon reads from its `AGENTPROTO_JOIN` env var at boot to auto-register itself as a host (`HostRegistry.add`, DEVICES-PLAN PR-C) with no offer URL to relay by hand — new `createJoinTokenRegistry`/`JoinTokenRegistry` in `@agentproto/runtime`, wired into `createGateway`'s `joinTokens` option, and boot-time `AGENTPROTO_JOIN` handling in `agentproto serve`. `HostRecord`/`Device` gain optional self-reported `provider`/`sandboxId`/`labels`, set via `HostRegistry.add`'s new optional `meta` parameter. New `device_sessions` MCP tool + `GET /devices/:id/sessions[/:sessionId/output]` REST routes + `agentproto devices sessions` (and the new `DeviceRegistry.forwardHttp`/`GET /sessions/:id/output` it's built on) let one daemon read another registered host's session list and tail a session's output over the same E2E channel `/devices/:id/exec` already uses. `@agentproto/apps`'s builtin Session Chat launcher additionally allowlists `device_list`/`device_sessions` for its UI.

### Patch Changes

- Updated dependencies [3619a5f]
- Updated dependencies [83ffc2d]
- Updated dependencies [b7b85d6]
- Updated dependencies [4ecd91b]
  - @agentproto/llm-endpoint@0.10.0
  - @agentproto/worktree@0.12.0
  - @agentproto/apps@0.15.0
  - @agentproto/sandbox-box@0.2.17
  - @agentproto/sandbox-e2b@0.5.7

## 1.2.0

### Minor Changes

- 5b80cb5: AIP-60 step 3/4: add the `local-gh` sentinel provider (zero-infra PR polling over the host's authenticated `gh` CLI), sentinel auto-link (a PR opened by a session is auto-watched, gated by `config.sentinel.autoWatchPrs` and the per-spawn `agent_start.sentinel: false` opt-out), `sentinel_watch`/`sentinel_list`/`sentinel_unwatch`/`sentinel_poll_now` MCP tools, `/sentinels` daemon HTTP routes, a new `agentproto sentinel` CLI subcommand, and a `SentinelSpec.subject` → `match[]` (OR multi-clause) contract with at-least-once delivery in the sentinel runtime.

### Patch Changes

- 8277109: Combine stdout+stderr in HookError, add setup-hook log persistence and bounded retry
- Updated dependencies [eba403e]
- Updated dependencies [8277109]
- Updated dependencies [753bfc7]
- Updated dependencies [c1899d7]
- Updated dependencies [afe8324]
  - @agentproto/apps@0.14.0
  - @agentproto/worktree@0.11.0
  - @agentproto/app-kit@1.3.1
  - @agentproto/sandbox-box@0.2.16
  - @agentproto/sandbox-e2b@0.5.6

## 1.1.0

### Minor Changes

- b0b5fd5: Slim MCP tool schema descriptions into short contracts with on-demand `tool_help` pointers; add the always-on `tool_help` MCP tool and the `agentproto help <tool>` CLI verb, ship `docs/mcp-tools/` in the runtime package, and add a tool-schema budget guard test plus a measuring script.
- a2793f7: Add `agentproto settings export|import`: snapshot a machine's setup (installed adapters, harness presets, auth-profile metadata, LLM endpoints, imported-MCP pointers, sanitized config.json) into a versioned JSON bundle and apply it additively to another machine, with opt-in passphrase-sealed secret restore (`--include-secrets` / `--passphrase-env` / `--unseal-passphrase-env`) and `--dry-run` preview.
- a693944: Device registry (DEVICES-PLAN PR-A): new `createDeviceRegistry` / `registerDeviceTools` / `readPairingsSnapshot` exports and `rename`/`isOnline` on `PairingRegistry` in `@agentproto/runtime`; new `agentproto devices list|rename|revoke` CLI verb and a `devices` step in `doctor` in `@agentproto/cli`, with matching `/devices` REST routes and `device_*` MCP tools over the shared pairing registry.
- 332aebf: Reverse pairing (DEVICES-PLAN PR-C): optional `scope: "host"` on pair/v2 offer URLs in `@agentproto/secrets` (`encodeOfferUrl`/`parseOfferUrl`, additive — a plain offer's URL is unchanged); new `createHostRegistry`/`HostRegistry` in `@agentproto/runtime` (the daemon-side pair/v2 client for registering and driving another daemon as a host), merged into `createDeviceRegistry`/`device_list` as `role: "host"`, plus the `device_add` MCP tool and `/devices/add` + `/devices/:id/exec` REST routes; new `agentproto pair offer --host` and `agentproto devices add|status` in `@agentproto/cli`.
- 7e38e0a: `agentproto llm gateway status|restart` subcommands for the daemon-supervised llm-endpoint proxy sidecar, plus a new `llm-gateway` onboarding/doctor step.
- 78018d1: Add runtime connectors (LM Studio, Ollama, vLLM, llama-server, openai-compatible fallback) for probing/listing local inference endpoints, a new optional `connector` field on named endpoint config, and new `agentproto llm endpoints add/remove/detect/sync-pi` verbs plus an onboarding detect action.
- aa8c64f: New continue-interrupted feature: `session_continue_interrupted` MCP verb, `POST /sessions/continue-interrupted`, `agentproto sessions continue-interrupted`, and the opt-in `daemon.continueInterruptedOnBoot` boot pass.

### Patch Changes

- 37ca1e3: Add cache/reasoning token detail and session_usage subtree rollup
- c0fed50: Surface in-band turn errors end-to-end: a turn whose adapter stream ends after an `error` event (no explicit turn-end) is now classified `reason: "error"` instead of `"exited"`. Adds `SessionTurnEndEvent.error`, `SessionWaitResult.error`, `lastTurnErrorMessage` on the descriptor/compact list projection, and forwards `reason`/`error` on webhook payloads; `sessions wait` and `session_monitor` diagnostics fold in the captured message.
- ae64df8: Fix `agentproto app serve` injecting the bridge `<script>` inside a single-file app bundle's inlined JS when that JS contains the literal text `</head>` in a string, breaking the served page. `injectBridge` now anchors on the opening `<head>`/`<body>`/`<html>` tag instead of the first `</head>` match, matching the daemon's own `injectAfterStructuralTag` strategy.
- Updated dependencies [fa1bfdd]
- Updated dependencies [1f03bf3]
- Updated dependencies [68ffab8]
- Updated dependencies [bc332e1]
- Updated dependencies [b297612]
- Updated dependencies [332aebf]
- Updated dependencies [9a5730d]
- Updated dependencies [78018d1]
- Updated dependencies [7f50ff6]
  - @agentproto/model-catalog@0.11.1
  - @agentproto/worktree@0.10.0
  - @agentproto/llm-endpoint@0.9.0
  - @agentproto/secrets@1.1.0
  - @agentproto/driver-agent-cli@2.5.1
  - @agentproto/apps@0.13.1
  - @agentproto/acp@0.9.0
  - @agentproto/sandbox-box@0.2.15
  - @agentproto/sandbox-e2b@0.5.5

## 1.0.0

### Major Changes

- f70d919: Retire pair/v1 with a route/auth token split (pair/v2): broker-visible tokens no longer authenticate; a distinct sealed-hello auth token is checked instead. v1 offers, pairings, credentials, and wire hellos are refused with an actionable `pairing_protocol_outdated` re-pair error, and daemons answer legacy v1 hellos with a notice-only re-pair channel. Breaking: `PAIR_VERSION` 2, `ClientHandshakeParams.offerToken`→`authToken`, `PairingOffer.token`→`secret`, `verifyOfferToken`→`verifyAuthToken`, `CreatedOffer.token`→`secret`, pairing/credentials files version 2 (v1 files load flagged `legacy`), new exports `respondToLegacyHandshake`, `deriveEpochAuthToken`, `deriveEpochTokens`, `deriveOfferTokens`, `RouteAuthTokens`.

### Minor Changes

- eaa50f8: Add `branch_gc`, the sibling of `worktree_gc` for refs. It classifies local branches, the base remote's branches and orphan tracking refs (from removed remotes) as `reclaim` (provably in base: merged, squash-merged, patch-merged or content-merged), `review` or `hold` (protected, worktree plus its remote twin, open PR, PR check unavailable, too young). It's a dry run unless you pass `apply` with explicit `scopes`. Each ref is re-classified right before it's deleted, and every apply writes a restore log. `branch_gc_verdict` stores reviewer verdicts by tip sha, so `includeReviewed` can reclaim a ref once a gate has agreed. New CLI commands: `agentproto branch gc` and `agentproto branch review-queue`; new HTTP routes: `POST /branches/gc[/verdict]`. `worktree_gc` also changes: a noise allowlist (`noisePaths`, default `.opencode/package-lock.json`), status reads that take no optional locks, and clean idle worktrees whose branch content is squash/patch/content-merged now reclaim.
- 24467af: Deferred/lazy MCP tool loading: add per-mount `?deferred=1|0` query override, per-spawn/role `deferredTools` (executor defaults ON), and daemon-wide `defaults.mcp.deferredTools` config; extend the claude-code `lean` mode with native `ENABLE_TOOL_SEARCH`.
- 5c75c79: New `agentproto doctor` verb: a read-only health check of the whole install (Node, workspace, daemon, agent harnesses, auth, MCP clients, skills), with `--json`, `--only`/`--skip` step selection, actionable fix commands, and an exit code driven by required steps. Backed by a new `onboarding` step framework shared with the upcoming setup wizard.
- dc2a7c7: `remote_enable` (MCP tool and the new `POST /remote/enable` REST route) now returns a `phoneUrl` — the installed `@agentik/session-chat` app's UI, or the hosted panel fallback — with the token in a URL fragment; adds `GET/POST /remote/*` REST twins of the remote tools and a new `agentproto remote enable|disable|status [--qr]` CLI verb; `printQr` is extracted from `pair.ts` into a shared `util/qr.ts`.
- 48da1d4: Add repo-maintenance app (maintain workflow + reviewer agent) and agentproto maintain CLI shortcut
- e7a2958: Per-session headless browser: `agent_start`/HTTP/CLI spawns accept `browser: "headless"` (off by default), mounting an isolated chrome-devtools-mcp stdio server with a per-session Chrome profile that is swept on session exit; `buildHeadlessBrowserMcpEntry` gains an optional `userDataDir`.
- 235c2cd: Named OpenAI-compatible endpoints for local and LAN model servers (`~/.agentproto/llm-endpoints.json`, routed as `<id>/<model>`, live model discovery, `GET /endpoints` health); `agentproto llm endpoints` verb and a `local-models` doctor step
- ffe95b8: Add `agentproto setup` onboarding wizard; `onboard` becomes its alias; fix symlinked skill-pack install ENOTDIR
- 5a466d6: Mount daemon /mcp gateway on workflow agent steps; fix prompt sections, map scheduling, run output persistence, maintain --wait
- 5f923bb: Durable inter-session messaging inbox (AIP-46 §Session messages): new `message_send`, `message_reply`, `inbox_list`, `inbox_ack`, `inbox_wait` tools, `POST /sessions/:id/messages` / `GET /sessions/:id/inbox` / `POST /sessions/:id/inbox/ack` HTTP routes, `sessions inbox` / `sessions message` CLI commands, and a re-routed `message_parent` through `registry.sendMessage`.
- bdb5830: repo-maintenance: missing-verdict retry ladder (same-session nudge + large-model retry) via the new read-only `branch_gc_verdict_get` tool (`BranchGcVerdictReader` port); fixed the maintain report's worktree classification counts; `tool_search` option for the claude-code adapter, auto-disabled for allowlisted agent steps; `{{index}}` support in agent-step `sessionRef` for fan-out session reuse; step session descriptors now echo the pinned model/effort.
- b61405e: Worktree status now carries base divergence (`dirty`/change counts, ahead/behind vs the default branch), PR web URLs built from a GitHub `origin` (including ssh host aliases), a per-session `worktree_status { sessionId }` / `GET /worktrees?sessionId=` narrow read, and new session descriptor fields `mainRepoPath` and `commandSandbox`. Adds `computeBaseDivergence`/`BaseDivergence` and `githubPrUrlBuilder` exports; `listWorktreeStatuses` accepts a `paths` filter.
- c671e27: Add derived session outcome (L1) and `sessions show` CLI command
- 5f0f9d1: Add web-fragment pair offers, browser pair-client tunnel, and pairing revocation signalling
- ef9f57e: Widen the daemon identity fingerprint from 64 to 128 bits and default `pairing.pairPage` to the new per-daemon `{fingerprint}.agentproto.cloud` pair page (`DEFAULT_PAIR_PAGE`); offer URLs now require the 32-hex fingerprint id.
- 07e8751: Surface WHY a session ended: add a single-source `SessionEndReason` enum (`SESSION_END_REASONS`, `isKnownSessionEndReason`, `isProviderLimitError`), thread a `reason` through `SessionsRegistry.kill()` (operator-completed/operator-stopped/policy-cleanup/parent-exited/forgotten), tag cost-cap and provider-usage-limit teardowns, add an idempotent "mark as completed" outcome relabel on already-terminal rows (`termination.previousReason`), and a `sessions stop --completed` CLI flag.
- a519173: Review primitive CLI and provenance: new `agentproto review run|verify|init` verb (daemon-backed or headless runs, attestation verification, REVIEW.md + pre-push hook + Actions scaffold); attestations gain optional `requester` and `pr` provenance and agent lanes record the reviewer's model; the runner gains `supersede` and head-aware dedupe; the ledger gains a mutable PR annotations sidecar with a new `review_pr` MCP tool that links attestations to GitHub PRs via `gh` and snapshots PR status.

### Patch Changes

- 242a60d: sessions wait: pre-flight idle check avoids burning --timeout on an already-finished turn
- e412bd8: Sandbox spawn defaults cwd to the box's home, kills by default on close, and reconciles the ledger against the real provider
- a16be06: Compress + etag the app-UI shell/assets via a shared delivery module
- 476b1ca: Crypto portability refactor: `@agentproto/secrets` gains a `CryptoProvider` seam (node:crypto / WebCrypto) and a browser-safe `@agentproto/secrets/pairing/browser` entry; all public crypto APIs (`seal`/`unseal`, identity, pairing handshakes, offer URLs, pair-root/epoch-token derivation) are now async and take an optional trailing `crypto` provider — a breaking change. `@agentproto/acp` gains an `E2eAead` seam, a browser-safe `@agentproto/acp/tunnel/browser` entry, `holdFrames`, and async-derivation callbacks in the handshake-over-sink helpers, with the Node entry keeping its `Buffer`-typed `decodeData`. `@agentproto/cli` and `@agentproto/runtime` adapt call sites to the async APIs.
- 713d8bd: Add config.json zod schema + CONFIG_KEYS registry; CLI config set/unset now type-validate values (writable/secret gating stays CLI-exempt, reserved for a future config_set)
- 981916d: fix: make generic-ACP catalog adapters spawnable through the daemon — project the spec's billing provider onto minted generic handles (and each allowed model), include ready generic-ACP adapters in the catalog-models join, and declare a free-form `model` option applied over the ACP wire.
- 8dc445b: branch_gc: reclaim merged-PR-head tips without review; review queue groups by branch name
- Updated dependencies [eaa50f8]
- Updated dependencies [58e0da5]
- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
- Updated dependencies [4e398a9]
- Updated dependencies [54983df]
- Updated dependencies [cd00daa]
- Updated dependencies [d6d86b6]
- Updated dependencies [48da1d4]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [7d825ff]
- Updated dependencies [5a466d6]
- Updated dependencies [583ee19]
- Updated dependencies [ea5e30d]
- Updated dependencies [5f923bb]
- Updated dependencies [535779b]
- Updated dependencies [bdb5830]
- Updated dependencies [4612eda]
- Updated dependencies [eabdd3c]
- Updated dependencies [476b1ca]
- Updated dependencies [b61405e]
- Updated dependencies [219e8cf]
- Updated dependencies [f70d919]
- Updated dependencies [5f0f9d1]
- Updated dependencies [8de3a66]
- Updated dependencies [be22e9f]
- Updated dependencies [ef9f57e]
- Updated dependencies [c9e8318]
- Updated dependencies [8dc445b]
  - @agentproto/worktree@0.9.0
  - @agentproto/llm-endpoint@0.8.0
  - @agentproto/model-catalog@0.11.0
  - @agentproto/acp@0.9.0
  - @agentproto/apps@0.13.0
  - @agentproto/app-client@0.4.0
  - @agentproto/app-kit@1.3.0
  - @agentproto/driver@0.2.4
  - @agentproto/driver-agent-cli@2.5.0
  - @agentproto/auth@1.1.0
  - @agentproto/secrets@1.0.0
  - create-agentproto-app@0.3.4
  - @agentproto/sandbox-box@0.2.14
  - @agentproto/sandbox-e2b@0.5.4
  - @agentproto/workflow-loader@0.2.4

## 0.21.5

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 0.21.4

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2
  - @agentproto/worktree@0.8.1
  - @agentproto/sandbox-box@0.2.13
  - @agentproto/sandbox-e2b@0.5.3

## 0.21.3

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
- Updated dependencies [f30c959]
  - @agentproto/model-catalog@0.10.1
  - @agentproto/provider-kit@0.4.5

## 0.21.2

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- 42fffb9: Surface the tool-call route's human-readable `message` (not the machine `error` slug) in both UI bridge scripts on non-ok responses, and reword the `daemon_unreachable` advice so it does not assume the target is the local daemon. Exports `STANDALONE_REST_BRIDGE_SCRIPT` from `@agentproto/runtime`.
- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [bced1de]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
- Updated dependencies [6fb4a28]
  - @agentproto/model-catalog@0.10.0
  - @agentproto/auth@1.0.3
  - @agentproto/acp@0.8.2
  - @agentproto/app-client@0.3.3
  - @agentproto/app-kit@1.2.1
  - @agentproto/driver@0.2.3
  - @agentproto/driver-agent-cli@2.4.4
  - @agentproto/provider-kit@0.4.4
  - @agentproto/sandbox-e2b@0.5.2
  - @agentproto/secrets@0.2.6
  - @agentproto/workflow-loader@0.2.3
  - @agentproto/worktree@0.8.0
  - @agentproto/runtime-profile-standard@0.1.3
  - create-agentproto-app@0.3.3
  - @agentproto/sandbox-box@0.2.12

## 0.21.1

### Patch Changes

- e759d6d: Classify a prunable worktree without crashing the gc plan
- Updated dependencies [750839b]
- Updated dependencies [e759d6d]
  - @agentproto/sandbox-box@0.2.11
  - @agentproto/sandbox-e2b@0.5.1
  - @agentproto/worktree@0.7.0
  - @agentproto/driver-agent-cli@2.4.3

## 0.21.0

### Minor Changes

- 66e636b: Fix `version_check` to probe local presence (`npm ls -g` / binary `--version`) instead of the npm registry, so `install` no longer reports "already installed" on machines with nothing installed; add read-only freshness tooling: `agentproto adapters outdated` and `agentproto --version --check-updates` (new exported `registry/freshness` module).
- 5c0acd2: Reap sandboxes left behind by failed boots and add `sandbox gc`
- d3f0e0d: Expose sandbox liveness separately from session liveness: optional `SandboxProvider.probe()` with `SandboxProbeResult`, a portable `SandboxBoxGoneError` sentinel (e2b maps provider 404s to it), a `GET /sandboxes/:id/alive` runtime route, a new `"gone"` sandbox-ledger state with `sandboxAlive`/`sandboxCheckedAt` projected onto session summaries, and a LIVE column plus `--no-probe` flag for `sandbox list`.
- 79991e7: `app serve` now honours APP.md frontmatter `ui.path` when resolving the UI root (falling back to the legacy `.agentproto/ui/`), fails with a clear exit-2 error when the resolved UI root is missing, and sandbox app serves carry the in-box serve-log error text on `SessionAppServeInfo.message`. Adds exported `resolveAppUIRoot` (app-kit), `createAppServeRequestHandler` (cli), and `serveLogPath`/`extractServeError` (runtime).
- ae84459: Add `agentproto auth profile` verb set (create/list/rm/import/set-models/set-enabled) and `agentproto auth discover`, operating daemon-less via `@agentproto/auth` provisioning helpers.

  ***

  "@agentproto/runtime": minor
  ---

  Export existing credential-discovery module as new public subpath `@agentproto/runtime/credential-discovery`.

- d3b4485: Add `agentproto workflow` verb (start/run-file/status/list/cancel/resolve) over the daemon's workflow_* MCP domain
- 6f8537a: Add `agentproto task` verb (create/list/claim/update) over the daemon's /tasks routes
- 589b2d6: `sessions start` gains `--max-cost-usd` (hard turn-end spend ceiling, the CLI twin of the MCP `agent_start.maxCostUsd` kill switch) and `--cost-budget` (windowed governance cap `{maxCostUsd, window, scope}` that never kills the session, the twin of `agent_start.costBudget`), accepting both a compact `<usd>:<window>[:<scope>]` spelling and a full JSON object.

  ***

  "@agentproto/runtime": minor
  ---

  `POST /sessions/agent` (and the create-variant chat route) now forwards `maxCostUsd` and `costBudget` from the JSON body onto the spawn input via `buildSpawnSessionHttpArgs`, so HTTP spawns carry the same spend caps as MCP `agent_start`. Malformed values are dropped rather than guessed.

### Patch Changes

- 66a0b71: Fix --help crashing on install, setup, and run-swarm verbs
- 05e42a9: Document every implemented CLI flag/subverb in --help output
- 44eb515: Replace registry-query version checks (`npm view`) with local presence probes (`npm ls -g` / binary `--version`) so `install` no longer reports "already installed" on machines with nothing installed.
- Updated dependencies [264c4c7]
- Updated dependencies [d3f0e0d]
- Updated dependencies [79991e7]
  - @agentproto/app-kit@1.2.0
  - @agentproto/sandbox-e2b@0.5.0
  - @agentproto/sandbox-box@0.2.10

## 0.20.0

### Minor Changes

- d0cd06e: Add federated GET /brain/query HTTP route and agentproto brain query CLI command
- 2d87474: Add sandbox ledger + list/rm CLI and label/prefix reuse resolution

### Patch Changes

- Updated dependencies [bb3342f]
- Updated dependencies [b51f116]
- Updated dependencies [b51f116]
  - @agentproto/model-catalog@0.9.4
  - @agentproto/app-client@0.3.2
  - create-agentproto-app@0.3.2
  - @agentproto/sandbox-box@0.2.9
  - @agentproto/sandbox-e2b@0.4.2
  - @agentproto/worktree@0.6.2
  - @agentproto/app-kit@1.1.1
  - @agentproto/workflow-loader@0.2.2

## 0.19.0

### Minor Changes

- cfe6b83: Add --sandbox flag to sessions start for spawning inside a sandbox

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [66f73d9]
- Updated dependencies [81752fa]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3
  - @agentproto/app-kit@1.1.0
  - @agentproto/app-client@0.3.1
  - @agentproto/adapter-browser@0.1.2
  - @agentproto/acp@0.8.1
  - @agentproto/auth@1.0.2
  - @agentproto/driver-agent-cli@2.4.2
  - @agentproto/driver@0.2.2
  - @agentproto/provider-kit@0.4.3
  - @agentproto/rendezvous@0.2.3
  - @agentproto/runtime-profile-standard@0.1.3
  - @agentproto/sandbox-box@0.2.8
  - @agentproto/sandbox-e2b@0.4.1
  - @agentproto/secrets@0.2.5
  - @agentproto/workflow-loader@0.2.1
  - @agentproto/worktree@0.6.1
  - create-agentproto-app@0.3.1

## 0.18.0

### Minor Changes

- 3e30df8: `agentproto app init <template> [dir]` — scaffold an app from a template
  (react-ts | vanilla | book | trame) by wrapping `create-agentproto-app`'s
  `scaffoldApp`; the new `trame` template emits the minimal AIP app trame
  (one agent, one workflow with a harness-pinned agent step + gate, a
  single-file UI stage board, an example gate, the verify umbrella, the
  data-plane key dictionary, and a node:test suite).

  `agentproto app validate [dir] [--json]` — check an app against the
  loaders: `loadAppHandle`, every declared workflow via `loadWorkflow`,
  `ui.tools` entries against the known daemon tool surface (plus `app_*`),
  `data/DATA.md` presence when `data.dir` is declared, and the APP.md
  `verify.command` run argv-split (no shell) from the app dir with its exit
  code propagated.

- 4d01e5c: Add the "book contract" — optional `category` + `library.books` fields to app definitions, allowing apps to self-identify as book bundles for catalog/library substrates. Includes validation, round-trip support, and a new `--template book` option in create-agentproto-app, bundled with an `install-agentproto-app` skill for tier-1 installs.
- 0012980: feat(permissions): thread plan \_meta through the hold path and add free-text feedback on the respond path

  Adds `feedback?: string` to permission resolutions, enabling users to attach contextual information when approving or denying held tool-permission requests. The feature threads through all layers: types export `ACP_META_FEEDBACK` constant for the `_meta` key convention, ACP client carries `_meta` through to agent-prompt events, runtime forwards feedback on outcomes, and mastra-agent adapter folds feedback into suspension resumeData. CLI gains `--feedback` flag on approve/deny commands and renders plan text from suspension payloads. All changes are backward compatible.

- 2f51af5: Add support for PORT environment variable in app port resolution. New exported `resolveRequestedPort()` function enables launchers (like Claude Code's autoPort) to assign ports dynamically. Port resolution priority: explicit `--port` > `PORT` env > declared `ui.port` > auto-assign.
- 7331731: Add remote MCP server support to `app serve`: new `--remote-mcp-url`, `--remote-mcp-auth`, and `--remote-app-id` flags (with env-var fallbacks) allow serving MCP-Apps dashboards from a remote MCP server instead of a local directory. Export new public APIs: `resolveRemoteMcpTarget`, `resolveRemoteAppResourceUri`, `readRemoteAppHtml`. Extend `createDaemonMcpClientGetter` with an optional `authToken` parameter for bearer-token authentication (backward compatible).
- 0e2b30e: Add stage board feature: a dependency-free ES module served at `GET /agentproto/stageboard.js` from `app serve` and `app dev` that renders an app's state ledger as an interactive UI component. Exports `toRows(snapshot, events)` for pure fold logic (snapshot + ledger events → board rows), `unwrapToolResult(result)` for unwrapping nested MCP response shells, and `mountStageBoard(el, opts)` for mounting a live board into an element with auto-refresh, approval flow, and CSS variable theming.
- aff7794: Add `@agentproto/app-client/runner-select` — a shared harness+model selector for app UIs that discovers installed harnesses via `adapter_list` + `harness_preset_list`, eliminating per-app picker implementations. Automatically injected into every app UI alongside the McpApp bridge. Supporting changes: `adapter_list` summary mode for lightweight UI projections, harness preset profile status enrichment (disabled/missing flags), early validation of default preset profiles during spawn, and discovery tool allowlisting for all app UIs.

### Patch Changes

- d66ffe3: app-kit: Remove typed support for the book/library contract (AppLibraryDefinition, AppLibraryBook). The library.books convention now lives as untyped APP.md frontmatter — apps that need the book contract hand-write it directly without type validation.

  cli: Update comments to reflect that app-kit has no typed support for the library.books convention; CLI continues to read it directly from frontmatter.

- a16541b: Fix allowlist validation for app_tool_call meta-calls: unwrap the inner tool name before checking against ui.tools allowlist, matching the daemon's behavior.
- 7c12c00: Add workflow approval tools (workflow_escalation_resolve, workflow_status) to ui.tools allowlist for stage board support.
- f75ef5d: Add token usage tracking for OpenCode adapter sessions via readOpenCodeUsage hook. OpenCode's live ACP usage_update event only carries cost (no token fields), so the new function reads token data from OpenCode's sqlite store and is wired into the registry's turn-end path to fill in missing tokensIn/tokensOut fields, mirroring the existing hermes adapter pattern.
- Updated dependencies [3e30df8]
- Updated dependencies [692d659]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [4d01e5c]
- Updated dependencies [d66ffe3]
- Updated dependencies [0012980]
- Updated dependencies [5328e9b]
- Updated dependencies [80c837e]
- Updated dependencies [1817079]
- Updated dependencies [a48dc03]
- Updated dependencies [3c6ca11]
- Updated dependencies [db90fb3]
- Updated dependencies [b1b569c]
- Updated dependencies [49a89ba]
- Updated dependencies [aff7794]
- Updated dependencies [0deea71]
- Updated dependencies [6bfb633]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
  - create-agentproto-app@0.3.0
  - @agentproto/model-catalog@0.9.2
  - @agentproto/workflow-loader@0.2.0
  - @agentproto/app-kit@1.0.0
  - @agentproto/acp@0.8.0
  - @agentproto/sandbox-e2b@0.4.0
  - @agentproto/worktree@0.6.0
  - @agentproto/app-client@0.3.0
  - @agentproto/driver-agent-cli@2.4.1
  - @agentproto/sandbox-box@0.2.7
  - @agentproto/adapter-browser@0.1.1
  - @agentproto/auth@1.0.1
  - @agentproto/driver@0.2.1
  - @agentproto/provider-kit@0.4.2
  - @agentproto/rendezvous@0.2.2
  - @agentproto/runtime-profile-standard@0.1.2
  - @agentproto/secrets@0.2.4

## 0.17.0

### Minor Changes

- 8215419: Give installed apps a data directory distinct from their source directory. The `app_data_*` plane now anchors to `InstalledApp.dataDir` (default `<dir>/data`) rather than the app's `dir`. Custom data directories are set with `app_install {dataDir}` / `agentproto app install --data-dir`, or hinted by APP.md `data: { dir }`. Full backward compatibility: pre-dataDir files under `<appDir>` are still found via fallback; under the default layout the legacy `data/` spelling is collapsed so existing paths continue to work.

### Patch Changes

- Updated dependencies [2fc4c69]
  - @agentproto/worktree@0.5.5
  - @agentproto/sandbox-box@0.2.6
  - @agentproto/sandbox-e2b@0.3.7

## 0.16.1

### Patch Changes

- 0259d5f: Update test fixtures and CLI help text to reference skills from the new 3-layer agentproto pack structure. Changes legacy skill names (e.g., `agent-session-orchestration-agentproto`, `nested-orchestration`) to their new equivalents (`ap-spawn-agent`, `drive-agents`, `pb-supervise-parallel-mission`), ensuring examples and tests reflect the current skill-pack API.
- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 0.16.0

### Minor Changes

- 9f584c4: Rename "plugins" to "adapters" in the CLI to free up "plugin" for Agent Plugins v1.0.0 standard. This is a breaking change: `agentproto plugins` → `agentproto adapters`, config key `plugins[]` → `adapters[]`, manifest schema `agentproto/plugin/v1` → `agentproto/adapter/v1`.

  Introduce `@agentproto/pack` (AIP-52 PACK.md reference implementation) and `@agentproto/plugin` (Agent Plugins v1.0.0 reference implementation) packages.

- 4c44c61: Add app install/list commands and --app flag to app serve

### Patch Changes

- 7a96351: Fix curation drift on `mode: "allow"` auth profiles: an allowlist generated once at create/import time was a frozen snapshot of the catalog that day — new models the catalog picked up later never became usable through the profile, and retired ones lingered forever, with nothing surfacing the mismatch. Adds an explicit, opt-in re-sync: `refreshAuthProfileModels` (`@agentproto/auth`) recomputes a profile's `ids` against a caller-supplied current-catalog snapshot, exposed as the `auth_profile_refresh_models` MCP tool and the `agentproto auth profile refresh-models <id>` CLI verb. Nothing calls this automatically — a profile is only touched when refreshed by name — and it rejects a `mode: "all"` profile outright, since that mode already tracks the live catalog on every read.
- f5b462a: Add test coverage for `auth profile refresh-models` CLI command and `auth_profile_refresh_models` MCP tool. Both test suites verify the happy path (successful refresh against the current model catalog) and error handling (unknown profile id).
- f0c51a7: Weekly dependency bump: update 9 minor/patch dependencies to latest versions.
  - @anthropic-ai/claude-agent-sdk 0.3.241 → 0.3.251
  - @ast-grep/napi 0.45.2 → 0.45.3
  - @earendil-works/pi-tui 0.84.2 → 0.84.4
  - @tanstack/react-query 5.102.2 → 5.102.8
  - @testing-library/react 16.3.2 → 16.3.3
  - e2b 2.45.0 → 2.46.1
  - tsx 4.23.12 → 4.23.13
  - turbo 2.10.11 → 2.10.12
  - zod 4.4.3 → 4.5.4

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [7a96351]
- Updated dependencies [4b924c9]
- Updated dependencies [008a483]
- Updated dependencies [3496977]
- Updated dependencies [008a483]
- Updated dependencies [dfda0b1]
- Updated dependencies [f0c51a7]
- Updated dependencies [12bb9e8]
- Updated dependencies [001a2a0]
- Updated dependencies [5dcc733]
  - @agentproto/auth@1.0.1
  - @agentproto/model-catalog@0.9.0
  - @agentproto/driver-agent-cli@2.4.0
  - @agentproto/acp@0.7.3
  - @agentproto/driver@0.2.1
  - @agentproto/provider-kit@0.4.2
  - @agentproto/sandbox-e2b@0.3.6
  - @agentproto/secrets@0.2.4
  - @agentproto/worktree@0.5.4
  - @agentproto/runtime-profile-standard@0.1.2
  - @agentproto/sandbox-box@0.2.5

## 0.15.0

### Minor Changes

- fbdc28b: Centralize session watch keypress handling and add a `s` key to view a session's Story/conversation. Exposes new public helpers `isTerminalSession`, `sessionRowLabel`, `terminalKindMark`, `attachMode`, `decodeWatchKey`, and the `WatchKeyAction` type.
- 34bbf65: Extract release-check logic from VS Code into `@agentproto/runtime` for code sharing with the CLI. Add `daemon status` release indicator and VS Code update-prompt command with tarball/workspace-specific behaviors.
- d9aada2: Add CLI flags for agent spawn configuration: `--access-profile` (named billing profile), `--worktree`/`--no-worktree` (git worktree isolation), `--mode` (manifest-declared mode), and `--effort` (reasoning effort). Mirrors MCP agent_start tool fields. Includes actionable error handling for access profile failures.
- f90a383: Add queue management commands and MCP tools for prompt FIFO inspection and control.

  Introduces `agentproto sessions queue <id>` CLI command with flags `--force`, `--deliver`, `--drop` to inspect and manipulate queued prompts after enqueue. Adds four new MCP tools (`session_queue_list`, `session_queue_promote`, `session_queue_deliver`, `session_queue_drop`) with the same semantics. HTTP routes mirror the MCP surface.

  New public exports: `previewPrompt()`, `promptOriginLabel()`, `QueuedPromptView` interface from @agentproto/runtime for after-the-fact queue UI. Origin tracking distinguishes user-initiated queuing from agent/child-sourced prompts. Queue badge ("N queued") shown in CLI and VS Code session listings.

  All three operations are deliberately distinct: promote reorders without interrupting; deliver interrupts and dispatches immediately; drop removes without delivering.

- 85c0ad7: Add `--host` option and `ui.tools` allowlist enforcement to `agentproto app serve`. The `--host` option allows binding to addresses beyond loopback (default `127.0.0.1`), with a stderr warning when used. The `ui.tools` allowlist is read from APP.md frontmatter, providing a second layer of defense: when absent, all tools are allowed (backward compatible); when explicitly empty, all tools are blocked; otherwise, only listed tools are forwarded. The distinction between absent and empty allows apps to opt into explicit allowlisting while maintaining backward compatibility with apps predating this feature.

### Patch Changes

- 4ac9d37: Documentation sync: Update MCP tool naming conventions (resource_action pattern), version bumps (0.12.0 → 0.14.0), and add docs for new features (daemon status build identity, pack build subcommand, workspace-brain transcript chunking, ops-panel app).
- 11982fd: Introduce shared dashboard presence classifier (`presenceFor`) to unify session-status rendering across CLI and VS Code. Previously, the CLI sessions table and VS Code tree/webview each derived their own inconsistent status readings. The new four-state model (running/tending/attention/quiet) is driven by a pure, config-aware classifier in @agentproto/runtime, consumed identically by both clients. Fixes status divergence and adds grace-window config (`sessions.attentionDelaySec`, default 60s).
- e2314b3: Weekly dependency update: minor/patch-range bumps across the workspace.
  - @mastra/core 1.57.0 → 1.59.0
  - @mastra/memory 1.26.0 → 1.26.2
  - @mastra/libsql 1.19.0 → 1.20.0
  - turbo 2.10.9 → 2.10.10
  - unpdf 1.8.0 → 1.8.1
  - e2b 2.38.2 → 2.39.0
  - @anthropic-ai/claude-agent-sdk 0.3.226/0.3.232 → 0.3.233
  - @earendil-works/pi-tui 0.84.1 → 0.84.2
  - mastracode 0.32.6 → 0.33.1

- 7220068: Fix "restart starts a terminal but it doesn't work" bug: add origin-gate that prevents agent-cli/ACP-origin sessions from defaulting to provider-native terminal restart. ACP-origin sessions now default to agent-level resume, with explicit opt-in via `preferNativeTerminal` flag. Implement billing-auth re-resolution for pty-native path to prevent ambient credential leaks, closing #824/#490 for this codepath.
- 6372c19: Implement exit-time auto-reclaim for policy-provisioned (implicit) worktrees. When a session spawned under the `"always"` isolation policy without an explicit `worktree` request exits cleanly (merged/fresh, no uncommitted work), its worktree is automatically reclaimed using the same safety-layered classify→re-verify→remove pipeline as `worktree gc`. Caller-explicit worktrees (today's manual-cleanup behavior) are never auto-reclaimed. The feature is fire-and-forget, best-effort only, and never interrupts session teardown.
- 8a3d53d: Fix two critical bugs in `monitorSessionWait`:
  1. **Stale fast-path**: The synchronous already-in-target-state check for `turn-end` now requires `opts.since !== undefined` to fire. Without a cursor anchor, there is no way to distinguish "the turn this wait is waiting for already finished" from "some turn finished hours ago". Fresh `agentproto sessions wait` CLI processes (which have no persisted cursor) now correctly fall through to the real bus-subscribe long-poll instead of instantly succeeding against stale history.
  2. **Dropped empty/reason fields**: `SessionTurnEndEvent.empty` (zero assistant output, zero tool calls) and `.reason` (e.g. `"error"`) are now propagated through all three branches of the wait monitor (ring-replay, sync fast-path, bus long-poll) so callers can distinguish productive turns from silent no-ops (bad auth/model config) or adapter-reported errors. CLI exit code 4 is added for these cases.

  Includes a new `currentEventsCursor()` method to capture race-free cursors for prompt+wait patterns that cannot otherwise subscribe before a turn completes.

- c5016ed: Fix critical production incident (2026-08-22) where running daemon sessions' own working directories were incorrectly deleted by worktree GC. Root cause: `computeLiveness` was defaulting to the frozen legacy sessions file instead of reading per-workspace bucket files (AIP-46). Also adds `protectedPaths` mechanism as belt-and-suspenders protection, wiring the daemon's live in-memory session registry to prevent TOCTOU races between plan and apply.
- b95e23b: Weekly dependency update: bump external dependencies to latest minor/patch versions.
  - @anthropic-ai/claude-agent-sdk 0.3.233 → 0.3.241
  - @ast-grep/napi 0.45.1 → 0.45.2
  - @mastra/core 1.59.0 → 1.61.0
  - @mastra/libsql 1.20.0 → 1.21.1
  - @mastra/memory 1.26.2 → 1.27.0
  - @tanstack/react-query 5.66.0 → 5.102.2
  - @types/react-dom 19.2.4 → 19.2.5
  - @types/vscode 1.90.0 → 1.134.0
  - e2b 2.39.0 → 2.45.0
  - mastracode 0.33.1 → 0.35.0
  - turbo 2.10.10 → 2.10.11

  No code changes; pnpm-lock.yaml updated to reflect new dependency versions.

- Updated dependencies [95f7b5e]
- Updated dependencies [e826a4a]
- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
- Updated dependencies [e2314b3]
- Updated dependencies [baf8570]
- Updated dependencies [6372c19]
- Updated dependencies [8a3d53d]
- Updated dependencies [c5016ed]
- Updated dependencies [b95e23b]
- Updated dependencies [1fd4a15]
  - @agentproto/model-catalog@0.8.5
  - @agentproto/driver-agent-cli@2.3.1
  - @agentproto/secrets@0.2.3
  - @agentproto/acp@0.7.2
  - @agentproto/sandbox-e2b@0.3.5
  - @agentproto/worktree@0.5.3
  - @agentproto/sandbox-box@0.2.4

## 0.14.0

### Minor Changes

- 7c1d7f5: Add `agentproto pack build [dir]` command to centralize skill-pack build logic, eliminating per-package duplicate scripts. The command builds both a flat npm layout and a versioned bundle for the Anthropic consumer, with version sourced from the package's own package.json (aligned with changesets).
- da57681: Add build identity tracking to CLI and runtime. Captures git SHA and build timestamp at build time, and judges source (workspace vs published) at runtime. This enables operators to distinguish between workspace distributions and published tarballs of the same version via `daemon start`/`status` output and `/health` endpoint.

  New exports:
  - `renderBuild()` from `@agentproto/cli/commands/daemon`

  New optional fields:
  - `DaemonHealthInfo.build`
  - `CreateGatewayOptions.build`
  - `RuntimeHttpServerOptions.build`
  - `DaemonHealth.build` (VS Code)

### Patch Changes

- 8b75d61: Declare a model list on the kimi-cli generic-ACP spec (default kimi-k3 plus
  the moonshot allow-list) so its launch picker offers real models instead of
  only "custom".
- 7b28edf: Refresh the Mistral model catalog from the live /v1/models list (adds the
  medium tier, codestral, devstral, ministral, magistral; drops retired ids)
  and declare a model list on the mistral-vibe generic-ACP spec so its launch
  picker offers real models instead of only "custom".
- 99fb2fb: Accuracy pass on skill documentation and AGENTS.md. Fixes ~20 tool names in skill documentation to match current runtime API (agent*output, command_log_tail, file*\_, terminal\_\_, etc.). Corrects permissions_respond schema documentation. Removes diverged duplicate SKILL.md file from packages/cli/skill/ (never imported by code but shipped in npm tarball). Updates reference documentation paths and line numbers.
- 132ffe5: Documentation updates for CLI enhancements, adapter protocol changes, and provider preset expansion.
  - **@agentproto/adapter-jcode**: Updated protocol documentation to reflect NDJSON streaming support and added exit code semantics for setup requiring TTY (code 78).
  - **@agentproto/cli**: Documented new session commands (`prompt`, `pin`, `unpin`), daemon capabilities (PATH self-healing, version reporting in `/health`), file upload endpoint for `app serve`, and added grok-cli adapter reference.
  - **@agentproto/provider-presets**: Added documentation for new provider presets: OpenAI, Mistral, Groq, Nebius, Hugging Face, and DeepInfra.

- d1b4aa4: Fix phantom-PR regression where sessions at the repo root would incorrectly attribute open PRs that happen to be on the default branch. Add default-branch guard to `makeOpenPrResolver` and only record PRs when actually stamped for the first time, preventing misattribution on idempotent re-reads.
- Updated dependencies [7b28edf]
- Updated dependencies [e8d39e8]
  - @agentproto/model-catalog@0.8.4

## 0.13.0

### Minor Changes

- 2e24a7e: Enhance daemon lifecycle management with health reporting and shutdown statistics.

  **@agentproto/cli changes:**
  - New `runStop()` function exported for daemon stop command with pre-shutdown stats gathering
  - `runStart()` and `runRestart()` now accept optional `health: HealthFetchFn` and `probeAttempts` parameters for testability
  - New `DaemonHealthInfo` and `DaemonStopStats` interfaces enable rich metadata tracking
  - Lifecycle info blocks report daemon version, uptime, workspace, binary path, and activity metrics (sessions, token counts, spend estimates)
  - Enhanced `humaniseUptime()` to show nested units (e.g., `3h12m` instead of `3h`)
  - Added `formatDuration()` helper for shutdown messages

  **@agentproto/runtime changes:**
  - `/health` endpoint now reports daemon version, process ID, node executable path, and entry point
  - Added `startedAt` ISO timestamp to `/health` for debugging
  - These metadata fields enable lifecycle tooling to accurately report "what is actually running"

- c33e432: Add `@agentproto/app-client` — a typed client for the `window.McpApp` bridge with TanStack Query React hooks supporting host/bridge/standalone mode fallback.

  Add `create-agentproto-app` — a CLI scaffolder for new agentproto agent apps with Vite + React + TanStack Router/Query UI.

  Add `app build`, `app dev`, `app pack`, `app serve` CLI verbs to build, develop, package, and serve agent apps. Refactor `app-serve.ts` exports to share bridge logic with `app dev`.

- 6e9b67b: Add file upload endpoint (`/__agentproto/upload`) to `agentproto app serve`, enabling browser UIs to upload files to an `inbox/` directory. Exports new utility functions: `sanitizeUploadName()` for security-focused filename validation, `resolveInboxTarget()` for collision-resistant path resolution, and `UploadSizeTracker` class for enforcing 200 MB size limits.
- f3fa4e6: Add --template vanilla, stamp app-client version, honour ui.port in app dev
- 7083baa: Implement PATH self-healing for daemon start/restart. The daemon's plist now automatically refreshes its `EnvironmentVariables.PATH` on every `kickstart` by probing a login shell and rewriting the plist if the PATH changed, eliminating the need to manually re-run `daemon install` after installing new CLI tools (e.g., via `uv tool install`).
- cbe11c2: Fix jcode print arm: add `--ndjson` output format and move `run` subcommand to `bin_args` so composed flags land after it (not before). Add comprehensive jcode NDJSON event mapper with full test coverage. Implement fail-fast TTY handling for interactive setup steps: refuse pre-spawn when stdin is not a TTY, return distinct `EXIT_SETUP_NEEDS_TTY (78)` to surface the condition separately from real failures. Add `needsInteractiveSetup` flag to `AdapterInstallResult` and VS Code install action to offer "Open Setup Terminal" for TTY-blocked installs.
- d69e120: Add `agentproto sessions prompt` subcommand to message already-running sessions via the daemon's `POST /sessions/:id/prompt` endpoint. Supports fire-and-forget queuing (default), blocking mode (`--wait`), interrupt (`--interrupt`), and queue-jumping (`--force`).
- a0558d4: Add session pinning — a server-persisted, list-visibility-only favorite flag. Pinned sessions sort to the top of `agentproto sessions` table and the VS Code webview's dedicated "Pinned" group. Includes new CLI `pin`/`unpin` subcommands, the `session_set_pinned` MCP verb, HTTP route `POST /sessions/:id/pin`, and dedicated UI in VS Code. Deliberately orthogonal to `keepAlive`, reaper eligibility, and notifications — pin is a quiet, structural sort/display flag with zero operational side effects.
- 140874a: Add optional `provider` field to ACP agent specifications. This allows generic ACP adapters (Mistral Vibe, Google Gemini CLI, Moonshot Kimi CLI) to declare their billing endpoints, enabling clients to link the harness to that provider's wallets even when no model list is declared. The provider is projected through AdapterInfo and integrated into VSCode wallet linking logic.

### Patch Changes

- e418ec7: Documentation updates for new jcode adapter, MCP tool families, configuration enhancements, and Mastra adapter API changes.
- 8a05833: Add CORS header support to the app-serve tool-call bridge, enabling cross-origin requests from embedded viewers to reach the server.
- 27a22ca: Persistent per-session isolated adapter config directories to enable native resume after adapter respawns.

  Previously, the isolated `CLAUDE_CONFIG_DIR` was a throwaway mkdtemp recreated on every spawn. This meant the SDK's conversation store (projects/<cwd-slug>/<uuid>.jsonl) was lost on respawn, causing resumeSessionId to degrade to a digest fallback every time an adapter process was reaped and restarted.

  The fix introduces `SessionDescriptor.adapterConfigDir` to persist the config location across respawns, keyed by the first session id in a lineage (`~/.agentproto/adapter-config/<sessionId>`). The runtime threads this through all spawn paths (agent_start, session_restart, lazy resume, cron, judges, webhooks, workflow steps), and the driver preserves the SDK's own state when reusing a persistent dir while always re-asserting `mcpServers: {}` to prevent ambient leaks from mid-session `claude mcp add` commands.

  Backward compatible: legacy rows without the new field keep today's digest-fallback behavior.

- 446d313: Fix semantic accuracy of generic ACP agent status: report installed agents as 'ready' (bin on PATH, no setup/auth pending) instead of 'available' (which implies pending setup/auth). Eliminates UX bug where VS Code offered "Install" forever on already-installed CLIs.
- 100d074: Wire grok-cli adapter into the CLI package's static CATALOG and VS Code extension's icon mappings. The adapter was previously installable via `agentproto install` but invisible to adapter discovery UI (MCP adapter_list, VS Code Harnesses panel) because it was only found via workspace scan, not the bundled catalog. Adds catalog entry with xAI branding metadata, SVG icon, and adapter icon → file mapping for VS Code.
- a001a4f: Increase test timeout for all-adapters harness-capabilities test from vitest's 5s default to 30s. The test imports all installed adapters including heavy @mastra/core graph modules on a cold worker, causing it to exceed the default timeout under parallel test runs on loaded machines.
- Updated dependencies [27a22ca]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0

## 0.12.0

### Minor Changes

- b51b58e: **Support shell-based package managers (uv, pip, brew, cargo, go, pipx)** — expand adapter installation beyond npm to handle package managers commonly used in AI/ML workflows. New `parseShellHint` function parses and validates non-npm install commands; only recognized package managers are executed to prevent blind shell injection.

  **ACP adapters can now use `uv tool install`, `pip install`, etc.** — planner detects hint type (npm → shell → unsupported) and adapter install routes handle shell commands with the same safety/timeout guards as npm-global installs.

- 6fba2b9: Feature-flag the LLM Endpoint proxy sidecar behind `features.llmEndpoint` (default false). When disabled, the route is not registered, the registry is not created, and MCP tools are not exposed.
- 3d193b5: **`agentproto app pack/unpack`**: bundle and unbundle agentproto apps as self-contained `.agentapp` tar.gz archives with SHA-256 integrity verification.

  New subcommands:
  - `agentproto app pack <appDir> [--out <path.agentapp>] [--json]` — walks an app folder (must have `.agentproto/APP.md`), computes an aggregate SHA-256 over every file, writes a manifest.json, and tars the contents into a `.agentapp` bundle.
  - `agentproto app unpack <file.agentapp> [--dir <outDir>] [--json]` — extracts and verifies the bundle's SHA-256 before restoring, fails if corrupted.

  Bundles include the entire app tree (agents, workflows, optional UI, loose files). Extraction yields `manifest.json`, `.agentproto/`, and relative paths identical to the original—round-trip stable for `readAppRefs` / `app_install`.

- 3d54f15: Add `agentproto app serve` command for serving app UIs as standalone webapps with MCP connectivity. Introduces optional `ui.port` field to AppUiDefinition, implements a static HTTP server with bridge script injection, and establishes MCP client proxying through a reserved `/__agentproto/tool-call` endpoint.

### Patch Changes

- bf3407e: Fix unhandled ChildProcess 'error' events that crash the daemon on spawn failures (e.g., bad binary, missing PATH entry). Resolve "node" binary to process.execPath to sidestep PATH lookup issues in minimal launchd environments. Convert spawn errors to rejected promises instead of unhandled exceptions.
- 82ca9e6: Fix daemon crash from unhandled spawn errors and PATH-based node resolution issues:
  - Add error event listeners to spawn processes to prevent unhandled exceptions from crashing the daemon
  - Resolve `bin: "node"` in agent CLI definitions to `process.execPath` instead of relying on PATH lookup, preventing failures in launchd environments with minimal PATH
  - Fix auth method availability detection for models with `modelDerivedApiKey` by checking both `authSubscription` and `modelDerivedApiKey` for oauth-bearer eligibility
  - Improve test mocks to properly emit spawn events, enabling proper coverage of spawn failure scenarios

- 5798b49: Add AIP-45 adapter for 1jehuang/jcode — a RAM-efficient Rust coding agent with semantic memory, multi-agent swarm coordination, and multi-provider support (Claude, OpenAI, Gemini, OpenRouter, DeepSeek, Groq, Mistral, Ollama).

  Adapter uses `print` protocol (headless mode): spawns `jcode run "<prompt>"` per turn and captures stdout. No ACP mode is currently documented; swarm coordination not yet wired.

- a6b06b2: Three adapter infrastructure fixes:
  1. Codex model list expanded from 8 to ~40 models — covers GPT-5 family
     (5/5.1/5.2/5.4/5.5), GPT-5.6 (luna/sol/terra), GPT-4.1/4o, and
     o-series reasoning models (o1/o3/o4-mini).
  2. CLI `agentproto install <slug>` now drives a generic ACP agent's
     `install_hint` through the shared hint parser (new `install-hint.ts`
     module, extracted from `install-driver.ts` to break a circular dep).
     The `vendored` install step checks if the binary is already on PATH,
     runs npm/uv/pip/brew/cargo/go hints when recognized, and fails loud
     with an actionable message otherwise.
  3. `binOnPath` in `acp-generic.ts` now checks well-known package-manager
     install directories (`~/.local/bin`, `~/.cargo/bin`, `~/go/bin`,
     `/opt/homebrew/bin`, `/usr/local/bin`) as a fallback when PATH hasn't
     picked them up yet — fixes adapters installed via `uv tool install`
     not showing as "available" until the daemon restarts.

  Also: modelDerivedApiKey provider resolution for adapters like mastra-agent.

- 54d9620: Add workspace-local adapter resolution as a fallback when npm/node_modules resolution fails. Enables adapters under active development to resolve from `adapters/<slug>/dist/index.mjs` before they're added as dependencies or published to npm, improving the adapter authoring workflow.
- 873e10a: Reload newly installed CLI adapters during first-run bootstrap instead of requiring a second invocation.
- Updated dependencies [415044d]
- Updated dependencies [5f5b1bc]
- Updated dependencies [6e403f8]
- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
- Updated dependencies [c4ca23a]
- Updated dependencies [b5ec52b]
  - @agentproto/model-catalog@0.8.3
  - @agentproto/worktree@0.5.2
  - @agentproto/sandbox-e2b@0.3.4
  - @agentproto/driver-agent-cli@2.2.2
  - @agentproto/acp@0.7.1
  - @agentproto/sandbox-box@0.2.3

## 0.11.5

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.
- 69e97d9: Documentation sync: version bumps, turn-liveness watchdog config details, UI surfaces/artifacts/dev-launch config examples, and agentproto-apps-sync binary documentation.
- Updated dependencies [2b58616]
- Updated dependencies [e68c999]
- Updated dependencies [6e1fcf3]
  - @agentproto/model-catalog@0.8.2
  - @agentproto/rendezvous@0.2.2
  - @agentproto/sandbox-e2b@0.3.3

## 0.11.4

### Patch Changes

- c58b9fe: Implement turn-liveness watchdog: detect mid-turn agent-cli sessions with dead adapter streams.

  The daemon periodically sweeps every BUSY agent-cli session and, for one that is mid-turn, NOT legitimately blockedOn a subagent/command, and has had no adapter activity for longer than the configured threshold (default: 5 minutes), stamps `stalledSinceMs` on the descriptor and emits `session:stalled` — surfacing a dead adapter stream (network drop, hung child) that would otherwise sit indistinguishable from healthy long work. Detection and observability only; never auto-kills or restarts. Threshold configurable via `daemon.turnStallAfterMs` config or `AGENTPROTO_TURN_STALL_AFTER_MS` env var (DEFAULT ON, opt-in-to-disable). VS Code displays the stall flag (⚠ badge) when the daemon confirms, with a tooltip showing the silent duration.

## 0.11.3

### Patch Changes

- 671b628: Fix daemon adapter installs: strip the "install" verb before passing args to runInstall, and add --allow-unverified flag to allow TTY-less daemon/UI installs of catalog adapters.
- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 0.11.2

### Patch Changes

- 4b6bbe6: Documentation sync: update version to 0.11.1-alpha and document new spawn policies (dedupe/attach), judge gate structured verdicts, implicit session deduplication, and worktree async provisioning.
- 63b97e5: Enhance CLI daemon discovery documentation with comprehensive explanation of the layered fallback strategy (env override → home runtime.json → central registry → workspace runtime.json), PID liveness checks for stale file detection, and known limitation regarding restart handoff windows. Updates help text in `browser`, `presets`, `sessions`, and `tunnel` commands to reference the full discovery order.
- 3e187e5: Add Google Antigravity adapter and extend print-arm event mapper.
  - **New adapter: @agentproto/adapter-antigravity** — AIP-45 print/headless adapter for Google Antigravity's `agy` CLI (a multi-model coding agent supporting Gemini, Claude, GPT-OSS). Includes auth documentation (OS keyring + Google Sign-In), sandbox policy, and model/option configuration.
  - **Print-arm event mapper extension** — Added `antigravity-stream-json` event schema handler to support `agy`'s custom wire-event taxonomy (discriminated by `event` field, nested `conversation_id`, incremental `text_delta` fragments). The mapper handles text streaming, tool calls, tool errors, usage tracking, and session resumption via `--conversation <id>`. Supports single wire lines that fan out to multiple StreamEvents (e.g., a tool step's terminal DONE carries both call and result).
  - **Type safety** — Introduced `PrintEventSchema` type to union all supported event taxonomies; updated Zod schema validation to include `antigravity-stream-json`.
  - **Catalog entries** — Added antigravity to the CLI adapter catalog; also included two new ACP generic agents (Mistral Vibe, Kimi CLI) with their VS Code lettermark overrides.

- 865e84a: Add @ast-grep/napi native dependency and externalize it from the tsup bundle to prevent platform-specific .node binding resolution conflicts.
- Updated dependencies [4b6bbe6]
- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/model-catalog@0.8.1
  - @agentproto/worktree@0.5.1
  - @agentproto/driver-agent-cli@2.2.0
  - @agentproto/sandbox-box@0.2.2
  - @agentproto/sandbox-e2b@0.3.2

## 0.11.1

### Patch Changes

- 832870d: Documentation sync: daemon restart command, sessions gc garbage collection, install --allow-unverified flag, Gemini adapter shipped, pi adapter support, xai-anthropic and llm-endpoint provider presets, and launchd crash-only KeepAlive behavior.
- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- 8228d88: Add dep-bump reclaim exemption for worktree GC: safely promote clean, unpushed worktrees from `hold` to `reclaim` when all commits are mechanical dependency bumps (subject and cumulative diff validation). Addresses storage bloat from recurring automated dependency-bump worktrees piling up as permanent holds. Includes comprehensive test coverage and applies re-validation at apply time (layer 2).
- 678bc1a: Session identity environment variables: inject `AGENTPROTO_SESSION_ID` and `AGENTPROTO_WORKSPACE_SLUG` into every process spawned by the daemon on a session's behalf (agent adapters, terminals, commands, cron jobs). Each spawn gets its own freshly minted id; the variables are set last to prevent caller forgery. This enables spawned processes to report back session context, tag telemetry, and nest child sessions under parent sessions via `parentSessionId`.
- Updated dependencies [c825a12]
- Updated dependencies [c1399f3]
- Updated dependencies [8228d88]
- Updated dependencies [980276e]
- Updated dependencies [fd3e287]
  - @agentproto/model-catalog@0.8.0
  - @agentproto/provider-kit@0.4.1
  - @agentproto/sandbox-e2b@0.3.1
  - @agentproto/worktree@0.5.0
  - @agentproto/sandbox-box@0.2.1

## 0.11.0

### Minor Changes

- 6a0a60c: add daemon PR-provenance reconciler and open-PR resolver
- 8367648: rename auth 'vendor' axis to 'endpoint' in profiles and manifests. The v1
  `~/.agentproto/auth-profiles.json` disk format deliberately keeps `vendor` for
  backward compatibility; the public TypeScript API exposes only `endpoint`.
- dc5e27a: support saving adapter-native posture modes with `agentproto preset add --mode-id`
- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.
- 61b23e0: Implement adapter installation API for harnesses: add `POST /adapters/:slug/install` HTTP route and `adapter_install` MCP tool to install not-yet-ready agent CLI adapters. Supports both acp-catalog CLIs (npm-global) and first-party workspace adapters (manifest install pipeline). VS Code extension UI integration with context-aware install button for installable harnesses.
- 23a6098: Add `--allow-unverified` flag to `agentproto install` to opt-in to running unverified curl/download installers. In non-interactive contexts (agents, daemon, CI), unverified installers are refused by default as a supply-chain attack mitigation; the flag explicitly bypasses this gate. Interactive (TTY) users proceed with a warning to preserve dev UX. Implements AIP-29 § Install methods compliance. New `shouldRefuseUnverifiedInstaller` policy function exported and unit-tested.
- 5ba2032: Add rawInput field propagation through permission-hold system. The tool call's raw input (e.g. Bash command string) now flows from requestPermission RPC → agent-prompt event → PendingPermission object → HTTP/MCP APIs, surfacing in the CLI `permissions ls` table as a truncated preview for enhanced transparency in permission request review.
- 3c0ef25: Add git-worktree garbage collection surface: `POST /worktrees/gc` HTTP route and `worktree_gc` MCP tool powering the daemon's worktree management. Defaults to dry-run mode; requires explicit `apply: true` to execute. Design maintains architectural isolation from `@agentproto/worktree` via an injected runner port, mirroring the `worktree_status` pattern.
- 17b503a: Harden daemon lifecycle for idempotent startup under launchd supervision:
  - **KeepAlive crash-only restart**: Changed plist `KeepAlive` from always-restart (`<true/>`) to crash-only (`<dict><SuccessfulExit>false</SuccessfulExit></dict>`). This allows clean exit-0 to stay settled, enabling idempotent `serve` startup when a healthy daemon already owns the port.
  - **Split `daemon start` into idempotent-launch vs force-cycle**:
    - `agentproto daemon start` now uses `kickstart` (no `-k`): idempotent, leaves a healthy daemon running.
    - `agentproto daemon restart` uses `kickstart -k`: force-cycle, kills and relaunches (replaces `pnpm killport 18790`).
  - **Idempotent gateway boot**: `serve` now preflights the `/health` endpoint before binding. If a healthy daemon already owns the port, exits cleanly with exit-0. If bind races, re-probes on EADDRINUSE and defers to the winner.
  - **Rate-limited reconnect logging**: New `createReconnectLogGate` (exported from `@agentproto/runtime`) rate-limits failure logging per key. A dead peer's standing reconnect loop logs the first failure immediately, then at most one line per window with a suppressed-count suffix. Fixes log spam: one dead pairing previously buried 85% of `daemon.log`.
  - **Test coverage**: New comprehensive tests for daemon lifecycle (`daemon-lifecycle.test.ts`), idempotent boot (`serve-idempotent-boot.test.ts`), and log rate-limiting (`reconnect-log-gate.test.ts`).

- 242df33: Add `agentproto sessions gc` CLI command and `POST /sessions/gc` HTTP endpoint for bulk garbage collection of terminal-status sessions. Supports `--older-than-days` (cutoff filter), `--forget` (permanent deletion vs. reversible archival), and `--json` (scripting output).
- babc42d: Add usage rollup feature for tracking spend estimates over rolling windows.
  - New `usage_rollup` MCP tool and `GET /usage/rollup` REST route for querying spend by profile, model, and harness
  - New CLI command `agentproto usage rollup` for local-derived, provider-agnostic spend estimates
  - Pure rollup logic (`parseWindow`, `rollupUsage`) correctly handles cumulative snapshots and separates priced vs unpriced tokens
  - Supports both shorthand (`5h`, `7d`) and ISO-8601 duration formats (`P7D`, `PT5H`)

- 0b87c92: Add skill pack fetch from npm and github. `agentproto install skill/<name>` now fetches the published pack when nothing is on disk, resolving out-of-the-box with no `--pack` required. Adds `--refresh` flag to bypass cache. New exports: `parsePackSpec`, `fetchNpmPack`, `fetchGithubPack`, `fetchPack`, `PackSpec` type, `FetchOpts` and `ResolvePackOpts` interfaces. Extended `resolveSkillPackDir(pack?, { allowFetch?, refresh? })` with optional opts parameter (backwards compatible).
- f3b54ad: Implement harness capability discovery — a new layer that answers "what can this adapter actually DO on this host right now" by discovering credentials, providers, model-discovery mechanisms, endpoint compatibility, and application contracts at runtime. Each adapter optionally exports a `<camelSlug>Capabilities` strategy that parses its native config/creds stores (e.g., `~/.gemini/settings.json`, `~/.hermes/auth.json`) to report live state. Falls back gracefully to a pure manifest projection when no strategy is available or it throws. Never surfaces raw credential values — only presence, fingerprints, and last-4 chars. Exposed via the new `harness_capabilities` MCP tool and `@agentproto/cli`'s `listHarnessCapabilities` function.
- 15abbee: Add `--keep-alive` flag to `agentproto sandbox attach` for always-on rendezvous model. Keeps sandboxes indefinitely awake using provider-specific mechanisms (e.g., Box's `ttlSeconds: null` no-auto-stop) instead of letting the provider's idle/TTL auto-stop reclaim them.
- 329ef7a: add PR settlement port to resolve pr activities via forge state

### Patch Changes

- c736c02: Dissociate auth profiles from routers/gateways and harness adapters. Session descriptors now carry explicit `harness`, `model`, `route`, and `accessProfile` identity. Runtime resolver derives api-key auth from the model and gateway route, injecting `base_url` + credential env without adapter hard-coding. Add native Moonshot support to `pi`, decouple `claude-sdk` from hard-coded gateway modes, and register a local `llm-endpoint` preset.
- c064bc7: migrate Codex adapter to @agentclientprotocol/codex-acp bridge
- d10ed02: Add worktree-status query surface (MCP tool + HTTP route). Exposes git worktree status with live PR integration and session linkage via `worktree_status` MCP tool and `GET /worktrees` HTTP endpoint. The heavy join lives in `@agentproto/worktree` and is injected at the daemon's composition root, keeping the runtime free of that dependency.
- f6943f0: MCP bridge now auto-stamps the origin of `agent_start` calls from the client's announced name (`clientInfo.name` from the MCP `initialize` handshake). This enables bridge-routed hosts to appear as source nodes in the session tree with zero caller cooperation, resolving the "honest ceiling" described in #575. Only touches session-creating tools and never overrides explicitly-set origins.
- e44385b: Stamp origin field on spawns from CLI, cron scheduler, and webhook/inbound watcher to track source channel and improve session lineage visibility. Extends the origin-tracking feature introduced in PR #575.
- c292790: Fix: `agentproto sessions start` now defaults working directory to the shell's current directory instead of silently using the daemon's active workspace. Aligns with standard CLI behavior (like git/npm). An explicit `--workspace` still lets the daemon resolve its own cwd; `--cwd` takes precedence over shell default.
- 139d18b: Fix daemon discovery priority and honor explicit ~/.agentproto/runtime.json pins.

  The resolver now checks ~/.agentproto/runtime.json early (if present and live), allowing users to explicitly pin a daemon endpoint. When reading the registry, it prefers entries matching config.json's declared daemon port over transient entries, fixing the issue where short-lived ephemeral daemons would hijack every CLI call away from the long-running declared serve daemon.

- 392021a: Add config-file surface and `agent_start` MCP exposure for adapter-spawn command sandboxing (PR 6b continuation):
  - **Config-file surface**: New `.agentproto/command-sandbox.json` `adapterSpawn` key (distinct from `command_execute`'s top-level `mode`) with separate env-var escape hatch (`AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE`) to control adapter-spawn confinement persistently, justifying explicit opt-in due to larger blast radius.
  - **MCP exposure**: `commandSandbox?: "off" | "workspace" | "strict"` added to `agent_start` schema; forwarded through runtime and driver layers.
  - **Bug fix**: `serve.ts` was silently dropping `commandSandbox` from the opts destructure; fixed by including it in the spread and adding the type to `AgentAdapterResolver.startSession`.
  - **Credential access gap** (PR 6a follow-up): Added read-only paths to adapter-spawn defaults (`~/.gitconfig`, `~/.config/git`, `~/.config/gh`, `~/Library/Keychains`) fixing `git ls-remote` and `gh auth status` failures under `workspace` mode confinement.
  - **Async change**: `wrapAgentCliSpawn()` now async to support config-file loading; all callers updated.

  Backwards compatible: default behavior unchanged when no config and no explicit mode.

- 9b1736d: Add opt-in eager resume-on-boot for session survivability (PR-4). After a daemon restart, eligible agent-cli sessions are eagerly re-spawned without waiting for a prompt, restoring liveness to orchestrated fleets and completion policies. Feature is off by default (set `daemon.resumeSessionsOnBoot: true` to enable) and includes proper concurrency control and cross-process safety for multi-daemon deployments.
- 47dae30: Implement idle agent-session reaper (PR-6): periodically retire long-idle agent-cli sessions to free adapter processes and prevent resume-storms on daemon restart. New public API exports `runIdleReapPass`, `IdleReapSummary`, and `IdleReaperRegistry` for library users; opt-in via `daemon.idleReapAfterMs` config field or `AGENTPROTO_IDLE_REAP_AFTER_MS` env var.
- 7465b6c: Harden git-spawn PATH and worktree-cwd anchoring to fix two runtime bugs surfaced by worktree-gc daemon cron. Narrow inherited PATH (frozen at daemon install time) is merged with standard system bin dirs to prevent spawned tools like git from ENOENT-ing. Worktree-specific git spawns are anchored to stable repoRoot instead of per-worktree paths to prevent TOCTOU race conditions where concurrent gc reaps cause misleading "spawn git ENOENT" errors.
- fe77c62: Isolate machine-global test state to prevent race conditions when parallel worktrees run test suites concurrently. Replaces `Date.now()`-based temp directory naming and fixed port ranges with kernel-guaranteed unique resources (`mkdtemp` for directories, ephemeral ports for networking).
- 2ef3bd1: Add native `@agentproto/adapter-gemini` AIP-45 adapter for Google's Gemini CLI in ACP mode, with file-based subscription auth ("use my existing Gemini login" via ~/.gemini/oauth_creds.json). Includes comprehensive spawn and auth resolution tests, VSCode profile flow integration, and catalog entry.
- 4e8640f: Implement restart-scheduler (PR-2 of crash-detect chantier): opt-in automatic restart for agent sessions that crash unexpectedly. Introduces RestartPolicy per-session configuration with exponential backoff and rolling-window crash-loop cap. Event-driven scheduling evaluates policy on session:exited; periodic sweep executes due restarts via in-place resume. Persists state so daemon restart mid-backoff preserves schedule. Includes comprehensive test suite and proper lifecycle integration.
- d1ae65c: Refactor GitHub pack source from codeload tarball (source code) to GitHub Release asset (built pack). Changes fetch grammar from `github:owner/repo#ref` to `github:owner/repo[@version]`, targeting per-package release artifacts instead of arbitrary repo commits. Aligns with CI publishing strategy.
- e81ad25: Add `agentproto sandbox attach` — Phase 1 of AIP-36 sandbox reconnect. New CLI verb and runtime primitives (`attachSandbox`, `buildMcpConfigSnippet`, `registerSandboxAttachTool`) for connecting to already-existing sandboxes without tearing them down. Returns durable, token-gated connection descriptors for any MCP client to use directly. Extends `SandboxProvider` with optional `connect()` method for resume-after-pause workflows, and adds token capture from Box's `--private` and e2b's traffic restriction.
- 40d6a42: Implement resume-honesty fix (AIP-45 resumable capability): prevent silently presenting blank sessions as continuations. When adapters declare `capabilities.resumable: false` (e.g. hermes, mastra-agent), the restart path now gates all ACP-level resume attempts, substituting honest "fresh — resume not supported by X" labels and emitting `contextRestored: false` event flags. Lazy-revived unresumable sessions now get clear banners to prevent confusion with actual continuity.
- 42f1217: Fix routing and credential injection for gateway-routed adapters (D1-D5)
  - D1: Base URL injection gate — skip gateway baseUrl for derived-from-model adapters (hermes); fail loud when adapter can neither accept baseUrl nor derive its route
  - D2: Wire model form — generalized stripFixedNativeVendor for fixed-provider adapters (codex/openai, codex/gpt-5 not openai/gpt-5)
  - D3: Model-derived provider precedence — adapter-declared modelProviders wins over global catalog routing (pi bills kimi via moonshot, not openrouter)
  - D4: Gateway credential injection — resolveAuthSpec honors adapter-declared gatewayAuth.setEnv instead of preset keyEnv (claude-sdk reads ANTHROPIC_AUTH_TOKEN, not OPENROUTER_API_KEY)
  - D5: LLM endpoint adoption — status report never contradicts (running:false, healthy:true); adopt external healthy endpoints as owner:external with probed model list

  New exports: LlmEndpointStatusReport, stripFixedNativeVendor, routeSelection in AgentAdapterResolver.

- 4bdea9f: Add per-model provider and adapter-level route selection to support free-routing adapters. This enables adapters like claude-sdk to offer models across multiple billing gateways while preserving money-safety for fixed-provider and derived-from-model adapters. Includes catalog widening logic to emit gateway routes only for adapters that can reach them, plus UI fanout for independent route choice on launch-menu drill-down.
- 29042ca: Generate OpenCode model menu from shared provider catalog; add model-derived API key auth support and router-prefixed model ID handling across runtime and VS Code configuration UI.
- c064bc7: Migrate Codex adapter to maintained `@agentclientprotocol/codex-acp` bridge: removed fixed model defaults, switched model delivery from CLI args to ACP session config, changed model option from enum to dynamic string type. Simplified runtime to treat Codex generically (no special auth-awareness); removed `detectCodexAuthMode()` and related detection logic. Updated all test fixtures and documentation references.
- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- 4832ced: Terminal restart fidelity: route-aware launch config, native terminal resume capability, and resume honesty.
  - Extracts `buildRouteAwareLaunchConfig` so fresh spawn and restart inject `base_url` identically; derived-from-model adapters (e.g. hermes) no longer receive an unsupported `options.base_url`.
  - Adds `capabilities.nativeTerminalResume` to the agent-cli manifest schema and stamps it on session descriptors; `pty-native` restart is now an explicit capability, not implied by ACP resumability.
  - Preserves auth profile, route, model, posture, effort, and effective environment across restarts; wire model strips catalog `@route` suffixes and fixed-provider native vendor prefixes.
  - Resume-honesty fix: adapters declaring `resumable: false` degrade to a flagged fresh spawn instead of a phantom ACP resume.

- Updated dependencies [c736c02]
- Updated dependencies [8367648]
- Updated dependencies [013e7b3]
- Updated dependencies [7192faf]
- Updated dependencies [8367648]
- Updated dependencies [93e6309]
- Updated dependencies [6c35cb9]
- Updated dependencies [831d4f5]
- Updated dependencies [6ff42b4]
- Updated dependencies [645279d]
- Updated dependencies [5ba2032]
- Updated dependencies [c506d87]
- Updated dependencies [41cd652]
- Updated dependencies [392021a]
- Updated dependencies [7465b6c]
- Updated dependencies [3865de6]
- Updated dependencies [4d200a9]
- Updated dependencies [f3f5e82]
- Updated dependencies [5643cb6]
- Updated dependencies [23fa73e]
- Updated dependencies [655b4b6]
- Updated dependencies [358af0e]
- Updated dependencies [f1484a4]
- Updated dependencies [0f10338]
- Updated dependencies [9de8157]
- Updated dependencies [f3b54ad]
- Updated dependencies [e81ad25]
- Updated dependencies [7f42bc2]
- Updated dependencies [15abbee]
- Updated dependencies [ec5f64f]
- Updated dependencies [1ea7682]
- Updated dependencies [42f1217]
- Updated dependencies [4542ca3]
- Updated dependencies [cce3546]
- Updated dependencies [c064bc7]
- Updated dependencies [04aedad]
- Updated dependencies [4832ced]
- Updated dependencies [b3e1648]
- Updated dependencies [5615d80]
  - @agentproto/driver-agent-cli@2.1.0
  - @agentproto/sandbox-box@0.2.0
  - @agentproto/worktree@0.4.3
  - @agentproto/auth@1.0.0
  - @agentproto/sandbox-e2b@0.3.0
  - @agentproto/driver@0.2.0
  - @agentproto/acp@0.7.0
  - @agentproto/model-catalog@0.7.0
  - @agentproto/provider-kit@0.4.0
  - @agentproto/rendezvous@0.2.1
  - @agentproto/secrets@0.2.2
  - @agentproto/runtime-profile-standard@0.1.2

## 0.10.0

### Minor Changes

- 4632ec7: Session management feature set: terminal input routing via POST /sessions/:id/terminal/input, session renaming via PATCH /sessions/:id and session_rename MCP tool, explicit --title flag for spawn, and structured↔terminal view toggle for dual-representation sessions. Includes code-point-aware name truncation, field-independent rename operations, and comprehensive test coverage.

### Patch Changes

- f3137e3: raise timeouts on slow cli tests
- Updated dependencies [8e44bce]
- Updated dependencies [a0b94fd]
- Updated dependencies [cc00682]
  - @agentproto/sandbox-e2b@0.2.1
  - @agentproto/auth@0.2.0
  - @agentproto/driver-agent-cli@2.0.1
  - @agentproto/secrets@0.2.1
  - @agentproto/acp@0.6.0

## 0.9.0

### Minor Changes

- cc84da6: Fix claude-code project-slug encoding and add persisted conversation index + `conversation locate` verb
- b331539: Add read-only GET /catalog/models + catalog_models MCP tool (SPEC §5)

### Patch Changes

- 5c99163: Sync docs (README/manifests) with already-shipped requesty preset, catalog-sync, and permissions watch
- 57d1499: Route sandboxed agent-step spawns through spawnAgentSession; e2b installPackages boot option
- Updated dependencies [9e30ad2]
- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [57d1499]
- Updated dependencies [48c55d5]
- Updated dependencies [3d403d7]
  - @agentproto/model-catalog@0.6.0
  - @agentproto/driver-agent-cli@2.0.0
  - @agentproto/acp@0.6.0
  - @agentproto/sandbox-e2b@0.2.0
  - @agentproto/worktree@0.4.2

## 0.8.0

### Minor Changes

- c271e80: Add skill-pack packages and extract shared zip helper with path fix
- a4d091d: Add policy-driven git-worktree isolation on agent_start
- d717e01: Add `permissions watch` — rule-based auto-resolution of held permission requests

### Patch Changes

- f392877: Sync docs with latest release features (interrupt, conversation_read, WORKTREE column, llm:context-windows, duration flags)
- 719771e: Inject provider-key env aliases (google → GOOGLE_API_KEY) at serve boot
- 2f8ba2d: Stop misdirecting zero-credential agent-cli users to buy a subscription
- Updated dependencies [dd3386d]
- Updated dependencies [719771e]
- Updated dependencies [a116fd6]
- Updated dependencies [9c2cec0]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0
  - @agentproto/model-catalog@0.5.0
  - @agentproto/worktree@0.4.1
  - @agentproto/provider-kit@0.3.0

## 0.7.0

### Minor Changes

- 9cec8c5: Add structured models.allowed entries to fix gateway model mode binding in VS Code picker
- 7b80d00: Add last-known-good fallback so a rebuilding adapter isn't reported as uninstalled
- e5d55a7: Record worktreePath and worktreeId on SessionDescriptor at spawn time
- 8778b9d: Add optional sessionId filter to policy_list, GET /policies, and policy ls

### Patch Changes

- b63bd5f: Backfill docs for release #289: policy/worktree verbs, config keys, sessions story
- 1dfba23: fix(cli): wrap --prompt string into a ContentBlock before calling session.send()
- 166b42c: Validate and echo resolved duration for all CLI timeout/interval flags
- a8be39e: Fix flaky CLI subprocess tests by adding explicit vitest timeouts
- 45ee7ef: Stop test gateways persisting fake session rows into the real ~/.agentproto/
- 9bae7bb: Fix node-pty spawn-helper exec bit + enrich PTY spawn error messages
- 97e08f0: give fan-out symlink-skip test the 15s timeout its siblings have
- d285a81: Fix install-skill test timeout: align vi.setConfig with runCli's 15s spawn budget
- Updated dependencies [b531fd1]
- Updated dependencies [9cec8c5]
- Updated dependencies [98bbebf]
- Updated dependencies [8d73291]
  - @agentproto/model-catalog@0.4.0
  - @agentproto/driver-agent-cli@1.1.0
  - @agentproto/worktree@0.4.0

## 0.6.0

### Minor Changes

- 1bdc055: Add xAI provider support and session options passthrough (base-url/auth-token/options-json)
- d62aca3: Add --model / --effort flags to `agentproto run`, with friendly unknown-flag error
- 7b6c8d0: Add daemon.authToken config field and --auth-token flag for persistent gateway bearer token
- be2842e: Add --output-schema flag to run for schema-validated JSON final output
- 5ae8c13: Add agentproto.json lifecycle: setup/teardown hooks, supervised services, localhost reverse proxy, and worktree CLI verb
- 049c2fe: Add generic ACP agent support: curated catalog, config-defined agents, acp verb
- 0ea6fc1: Add cross-session permission-hold inbox: permissions ls|approve|deny, MCP tools, REST routes
- 386a573: Add deterministic auth spawn mode (subscription vs api-key) for claude-code
- c036f59: Explicit credential selection + verifiable auth mode for claude-code spawns
- 60792f1: Add E2E daemon pairing: rendezvous broker, pair CLI, daemon registry
- 6894d2e: Add named terminal presets via terminalPresets in config.json
- 2bed7e6: Add worktree status engine (tree/integration/liveness axes, squash-proof reconciliation, ForgeClient, provenance join, ls --status)
- 94daa59: Add `agentproto policy` verb (attach|status|wait|ack|ls|cancel)
- 3e99abf: Split worktree.cleanup --force into discardUntracked/discardModified flags; add rm/archive CLI verbs and salvage writer
- a63b4bc: Add worktree new verb, worktrees.root config, and provision provenance marker
- ea44602: Add sessions story subcommand and expose runtime/session-story subpath export
- 47d3251: Add `worktree gc` command: plan/apply/salvage cleanup sweep over linked worktrees

### Patch Changes

- bd57d69: Add @agentproto/adapter-pi: AIP-45 proprietary-arm adapter for earendil-works/pi
- afbf5c4: Register claude-opus-4-8, claude-sonnet-5, claude-fable-5 in pricing catalog; decouple runnable from pricing presence
- fe0d6f0: Fix sessions wait --until default timeout (15m) and timeout exit code (2)
- 58e4a83: Distinguish idle-after-turn from never-run in sessions status badge and detail pane
- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- 4f62f46: Fix worktree archive ENOENT by resolving the main repo root via --git-common-dir
- 8a4d5d5: Add opt-in E2E encryption for the serve --connect tunnel (tunnel-e2e/v1)
- d425044: Add catalog-sourced billing-credential resolver for all adapters
- 2d94149: Fix gateway auth collision, adapter cache invalidation, and proxy model alias override
- 3639abd: Default pair offer to the hosted rendezvous broker when nothing is configured
- a32bb69: Bump test timeouts on subprocess/IO-heavy tests that flake under parallel load
- 0839e5f: Fix gc salvaging dirty fresh worktrees; add recent-write hold window
- Updated dependencies [1bdc055]
- Updated dependencies [afbf5c4]
- Updated dependencies [7b53b8c]
- Updated dependencies [5ae8c13]
- Updated dependencies [049c2fe]
- Updated dependencies [0ea6fc1]
- Updated dependencies [6d4aa4b]
- Updated dependencies [386a573]
- Updated dependencies [c036f59]
- Updated dependencies [60792f1]
- Updated dependencies [4f62f46]
- Updated dependencies [76747fc]
- Updated dependencies [6db7c6a]
- Updated dependencies [8a4d5d5]
- Updated dependencies [d425044]
- Updated dependencies [2d94149]
- Updated dependencies [d924e95]
- Updated dependencies [20add88]
- Updated dependencies [e44242d]
- Updated dependencies [2bed7e6]
- Updated dependencies [234b2e6]
- Updated dependencies [3639abd]
- Updated dependencies [3e99abf]
- Updated dependencies [a63b4bc]
- Updated dependencies [47d3251]
- Updated dependencies [a32bb69]
- Updated dependencies [0839e5f]
- Updated dependencies [c8198c6]
  - @agentproto/model-catalog@0.3.0
  - @agentproto/acp@0.5.0
  - @agentproto/auth@0.1.1
  - @agentproto/driver-agent-cli@1.0.0
  - @agentproto/driver@0.1.3
  - @agentproto/provider-kit@0.2.1
  - @agentproto/runtime-profile-standard@0.1.2
  - @agentproto/secrets@0.2.0
  - @agentproto/worktree@0.3.0
  - @agentproto/adapter-browser@0.1.1
  - @agentproto/rendezvous@0.2.0

## 0.5.0

### Minor Changes

- 7142f1c: Add per-mode support status (active|noop|planned) to AIP-45 agent-CLI manifest
- 0ba77de: Add --pack fan-out install for skill CLI
- 0205f6c: Rewrite auth login onto the @agentproto/auth device-code engine (WP-5)
- 9fe8586: Add refreshOnly mode + CeremonyRequiredError; honor --no-browser; silent serve refresh
- 2f380c8: Add `agentproto auth cred set|list|rm` to seed broker credentials for child-MCP auth
- 13e118d: Add --source flag to 'pack skill' for cross-repo sourceDir override
- a28bebc: Add provider-presets catalog listing and AIP-45 presets manifest field
- b588e36: Add a `defaults` block to `~/.agentproto/config.json` — global and per-adapter `skills`/`options` auto-applied to every `agent_start` spawn. A normalized `skills: string[]` is folded into the resolved adapter's native option shape (e.g. hermes' comma-joined `--skills a,b`); adapters with no declared `skills` option are a no-op.

### Patch Changes

- 6b8b023: Add bin_args_prepend, plumb options map, and declare lean modes on agent-CLI adapters
- 81e0292: Add first-party claude-sdk adapter (headless query() over ACP, model + base_url)
- c4873a2: fix MCP Apps panels: forward resources/\* through mcp-bridge + spec-correct ui/initialize handshake
- b77a552: Rename adapter-kit → provider-kit; add adapter-kit@0.2.0 compatibility shim
- fdb8ea1: Add credentialRef + headers to AcpMcpServer for brokered child-MCP auth at spawn time
- 8a08ed6: Make manifest sourceDir optional and expand ${ENV_VAR} references before resolving
- 2d3038c: Fix run-swarm role paths, claude permission hang, and per-participant model config
- 2d6aead: Fix session_restart resuming wrong conversation via fs-probe sibling leak
- 12b9ed5: Fix install bootstrap, serve/run --help crash, and models empty-state hint
- Updated dependencies [6b8b023]
- Updated dependencies [80ca385]
- Updated dependencies [7142f1c]
- Updated dependencies [6f867e1]
- Updated dependencies [6a5c41c]
- Updated dependencies [6c83622]
- Updated dependencies [3a76562]
- Updated dependencies [c359894]
- Updated dependencies [829a6c0]
- Updated dependencies [547c796]
- Updated dependencies [b77a552]
- Updated dependencies [83ce80f]
- Updated dependencies [c69d424]
- Updated dependencies [6a0d8fe]
- Updated dependencies [e94757d]
- Updated dependencies [d993560]
- Updated dependencies [9fe8586]
- Updated dependencies [da9f77a]
- Updated dependencies [fdb8ea1]
- Updated dependencies [b65ca15]
- Updated dependencies [2d3038c]
- Updated dependencies [a28bebc]
- Updated dependencies [7f8b45a]
  - @agentproto/driver-agent-cli@0.4.0
  - @agentproto/acp@0.4.0
  - @agentproto/auth@0.1.0
  - @agentproto/provider-kit@0.2.0
  - @agentproto/runtime-profile-standard@0.1.1

## 0.4.0

### Minor Changes

- 096e8b3: Migrate chat-tui renderer from Ink/React to @earendil-works/pi-tui
- 1759ffc: Add install-mcp command for one-shot MCP registration with coding-CLI agents
- 17aff95: Add durable cron scheduler with MCP tools, REST routes, and CLI verb
- 5c207ca: Add scriptable session/policy wait — REST endpoints and CLI subcommand
- 1d78a32: sessions start: add --orchestrator, --orchestrator-json, --mcp-servers-json flags
- 1d8d9b4: Add `agentproto install skill/<slug>` command with hermes and claude-code targets
- 79a209a: Add structured per-session transcript capture and daemon-events export source
- 75ffe74: Add claude-desktop target to `install skill` with manifest upsert and backup
- be164fe: Add hermes target to install-mcp (surgical config.yaml upsert/remove)
- c61093f: feat(cli): add `agentproto onboard` first-run umbrella (register MCP + install skill pack)

### Patch Changes

- 06132bc: Implement the AIP-45 `protocol: "proprietary"` arm end to end: `createProprietaryProtocolArm` now dynamic-loads an adapter's `createAgentCliClient` factory and `createAgentCliRuntime` skips the subprocess spawn for it. Ship `@agentproto/adapter-mastracode-inprocess`, a new adapter driving Mastra Code in-process via its SDK (`createMastraCode` + `runMC`) instead of spawning the CLI, with a composite `resourceId:threadId` session id that verifiably survives a process restart. Register the new `mastracode-inprocess` slug in the CLI's adapter catalog.

  Fix `resolveAdapter` to rewrite a `protocol: "proprietary"` handle's `adapter` field to a fully-resolved absolute path before handing it off — `createProprietaryProtocolArm` re-imports that field a second time from `@agentproto/driver-agent-cli`'s own module location (which deliberately depends on no specific adapter), so a bare package-name specifier that resolved fine during discovery could fail to resolve at session-start. Applies to every proprietary adapter, not just this one.

- b6887aa: Fix chat-tui inline code rendering, prompt-echo regex, and cast consolidation
- f25d0ab: render inline code without backticks and fix prompt-echo dash match
- 2d1434a: Add mastra-jsonl print-arm schema, AgentCliPrintConfig, and adapter-mastracode
- 16d52cd: Add WorkflowRunner primitive, deferred tool gateway, structured awaiting-input, and agent_start mode wiring
- 83aa850: Add session liveness tracking: pid, lastActivityAt, processAlive on SessionDescriptor
- 872226b: Add per-turn silence watchdog to ACP client to fix hermes hang-without-turn-end
- f28c925: Surface busy/idle and stale-running (dead pid) state in sessions dashboard
- 5616041: Add session_restart MCP tool and extract shared resume decision tree
- 111a599: Add prompt-session cron action to re-prompt a live session
- 06132bc: Implement AIP-45 proprietary protocol arm; ship adapter-mastracode-inprocess
- 3ab696d: Render tool calls/results informatively instead of the generic `[tool] view` line
- 3635eb8: fix(cli): skill install no longer crashes overwriting a file/symlink dest
- Updated dependencies [06132bc]
- Updated dependencies [2d1434a]
- Updated dependencies [1bf295b]
- Updated dependencies [83aa850]
- Updated dependencies [872226b]
- Updated dependencies [78d09e6]
- Updated dependencies [559cff3]
- Updated dependencies [06132bc]
- Updated dependencies [c2b6779]
- Updated dependencies [3ab696d]
- Updated dependencies [79a209a]
- Updated dependencies [e27fc94]
- Updated dependencies [837967a]
  - @agentproto/driver-agent-cli@0.3.0
  - @agentproto/acp@0.3.0

## 0.3.0

### Minor Changes

- 4068f04: add chat-tui command — Ink TUI with markdown rendering
- 7a310ff: Add model-catalog package, provider-key store, and `agentproto models` command
- 4068f04: add chat-tui command — Ink TUI with markdown and syntax highlighting
- fd03e5c: Add live-on-setup voice overlay and fix OpenRouter cache field names

### Patch Changes

- Updated dependencies [7a310ff]
- Updated dependencies [fd03e5c]
  - @agentproto/model-catalog@0.2.0

## 0.2.0

### Minor Changes

- ea9be98: Wire the browser CLI verb into the router and register browser MCP tools (start_browser / list_adapter_browsers) in the gateway.
- fc6fd0b: Add session cost/cap, wait:true one-shot, clean output, model echo, wait_for_any cursor
- c86ec37: Add `agentproto chat` interactive multi-turn REPL and `--model` to `sessions start`
- 43f9c8a: Add central daemon registry so CLI discovers a daemon from any cwd
- 5c2063e: Thread mcpServers through spawn to ACP newSession/loadSession; add named Cloudflare tunnel provider
- 0d3b8f9: Add @agentproto/adapter-kit and migrate tunnel/browser/CLI adapter families onto it
- 7a89e37: Surface exportAgentSession via export_session MCP tool and sessions export CLI
- d30973e: add mcp-bridge stdio command — proxy daemon HTTP /mcp to stdio MCP clients
- cfbeb8f: Browser-as-adapter stack: adapter-browser, browser-process primitive, `agentproto browser` CLI

### Patch Changes

- 04c9a5a: Wire `print` protocol arm: add `"print"` to `AgentCliProtocol` + schema enum, short-circuit in `createAgentCliRuntime.start()` to call `createPrintSession` directly (the print arm spawns per-turn, not a long-lived `AgentCliClient`), export `createPrintSession`/`PrintArmOptions` from the package index, and publish the `skill/` directory from `@agentproto/cli`.
- adf4583: Add print-arm protocol driver, AIP-52 harness schema, and agentproto SKILL.md
- f2e94ab: Declare opencode/codex/openclaw adapters as workspace devDeps of CLI
- c3cd0cc: Add @agentproto/adapter-mastra-agent first-party Mastra-backed ACP agent
- c22d1fb: docs: list first-party mastra-agent adapter in README, getting-started, skill
- 250f474: Migrate tunnel providers onto a slug-keyed adapter-kit registry; ngrok now creatable end-to-end; third-party providers pluggable
- 0022b2a: Thread mcpServers through spawn to ACP newSession/loadSession (orchestrator WP1)
- 6587000: Honor model and add effort to start_agent_session for claude-code adapter
- 6738ef9: Surface adapter manifest (location/install/config) over MCP; add binPath to start_browser
- ec769ab: Extract daemon helpers, add POST /sessions/browser route, fix stop_browser return shape
- 04c9a5a: Add `print` protocol arm: new AgentCliProtocol member, createPrintSession export, skill/ publish
- Updated dependencies [e33d99a]
- Updated dependencies [04c9a5a]
- Updated dependencies [adf4583]
- Updated dependencies [c6a90e2]
- Updated dependencies [7542339]
- Updated dependencies [250f474]
- Updated dependencies [8a24b4b]
- Updated dependencies [5c2063e]
- Updated dependencies [0022b2a]
- Updated dependencies [4baab31]
- Updated dependencies [6587000]
- Updated dependencies [6738ef9]
- Updated dependencies [0d3b8f9]
- Updated dependencies [7fec1bc]
- Updated dependencies [4b2c9ec]
- Updated dependencies [04c9a5a]
- Updated dependencies [cfbeb8f]
  - @agentproto/adapter-browser@0.1.0
  - @agentproto/driver-agent-cli@0.2.0
  - @agentproto/acp@0.2.0
  - @agentproto/adapter-kit@0.1.0
  - @agentproto/driver@0.1.2

## 0.1.3

### Patch Changes

- 1fc1750: Add loadAgent, updateManifestSet, self_inspect MCP tool, and extends-chain validation
- 1fc1750: Add loadAgent, validateExtendsChain, updateManifestSet, and self_inspect MCP tool
- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/driver@0.1.1

## 0.1.2

### Patch Changes

- 44192c9: Add self_inspect MCP tool, extends-chain validation, driver MCP verb, and atomic manifest writes
- Updated dependencies [44192c9]
  - @agentproto/driver@0.1.0
