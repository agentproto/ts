# @agentproto/harness

## 4.10.0

### Minor Changes

- 81e4ee5: The agent env filter now also covers the commands a session runs (`sessions.spawn`, `sessions.spawnPty`) and the local sandbox daemon: they inherit the ordinary variables, the worktree session env and the declared env, and no other secret-looking name, following the same `on` / `observe` / `off` setting. The daemon reports, over its authenticated `/daemon/env-status`, how many secret-looking variables its own environment holds (names and the filter mode, never values), and `agentproto doctor` shows that count instead of its own shell's.
- 8370638: An agent started by the daemon no longer inherits every secret-looking variable of the daemon's environment: it keeps the ordinary variables and the key of its own model route, and what a session needs on top is declared (`agent_start` secrets, project settings). The filter has three modes, `on`, `observe` (logs the names it would remove, removes nothing) and `off`, set with `AGENTPROTO_AGENT_ENV_FILTER` or `~/.agentproto/agent-env-filter.json`; a fresh install starts in `on`, an install that already ran sessions in `observe`. Only names are ever logged. `agentproto doctor` reports how many unneeded keys the environment would carry to an agent.
- efe3afa: Refuse Chrome launches in sandboxed sessions instead of letting them abort.

  On macOS a session whose commands run under an OS sandbox cannot start Chrome:
  the launch aborts inside the sandbox and the machine shows the operator a crash
  dialog. The command guard's shim directory now also holds `google-chrome`,
  `google-chrome-stable`, `chrome`, `chromium`, `chromium-browser`,
  `chrome-headless-shell` and `open`, and a spawn that says its sandbox cannot
  start Chrome (`AGENTPROTO_CHROME_BLOCKED`, set by the harness from the
  adapter's own confinement) makes each of them answer one line naming the
  daemon tool to call instead — `page_render` — and exit 75. The journal records
  the name alone, never the arguments, and the refusal holds in `observe` mode
  too: no wait, no slot, no operator exception.

  `app` (a spawn the daemon confines) refuses the Chrome app bundles and leaves
  the downloaded `chrome-headless-shell` runnable; `all` (an adapter that
  confines its own commands) refuses the headless shell too and points
  `AGENTPROTO_CHROME_PATH`, `CHROME_PATH`, `PUPPETEER_EXECUTABLE_PATH` and
  `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` at the guard's refusing shim, so a
  browser driver gets that message instead of a process that dies.

  Every other session gets the real binary, with no journal line: a session that
  can start Chrome and the browser the operator opens are untouched, and no
  Chrome shim is installed off macOS. A full path typed by hand, a driver's
  "installed Chrome" channel and a Chromium browser under another name are not
  seen by a PATH shim; those still abort at launch inside a sandbox.

- acecea5: A claude-code session on your own Claude login now runs the `claude` program you installed, not the copy bundled with the Agent SDK (`CLAUDE_CODE_EXECUTABLE`). If it is missing or older than 2.1.327, the start fails and says what to run. API keys, stored tokens, gateways, confined sessions, remote boxes and sessions without built-in tools keep the bundled copy. The session descriptor's new `program` field says which one runs, and why.

  Adapter manifests can declare this with `userProgram`.

- 4f277bd: Handoff drops MCP servers the target harness cannot carry.

  - Declare supported MCP transports in harness capabilities (`mcpTransports`); `codex` declares `stdio` and `http` (no `sse`).
  - Before handoff, filter mounted and carried native MCP servers whose transport the target harness does not support, list them as warnings, and refuse only when `strictMcp` is requested.
  - Expose `--strict-mcp` on `agentproto sessions handoff`.

- c96b589: Agent cards can declare `metadata.agentproto.nativeTools: web-search`, keeping web search as the session's only built-in tool. Claude Code starts with `tools: ["WebSearch"]` (not `WebFetch`, files, shell or sub-agents), allows `WebSearch` in its settings so no permission prompt stops an unattended session, and keeps `strictMcpConfig: true`; every other harness refuses the mode with `native_tools_unenforceable`. The restriction stays with the session across restart, resume, continuation and handoff, and a child of a `none` session stays `none`. Older daemons refuse the new value as `agent_native_tools_invalid`.
- e22e165: Keep sandboxed sessions off the macOS Chrome app. The daemon's Seatbelt profile now refuses to exec the Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium) with "Operation not permitted" instead of letting them abort in `_RegisterApplication` and pop a crash dialog. Adapters that confine their own commands (`ownSandbox`, set for codex) now also get the headless-shell env vars and a short instruction naming the binary to use (run outside the sandbox, since codex's own profile kills even the headless shell), and a warning is logged when no `chrome-headless-shell` is installed.

  A confined headless-browser session on macOS now mounts `chrome-headless-shell` instead of system Chrome, which the profile refuses.

### Patch Changes

- 9dfc93a: Bump the opencode adapter pin to `@opencode/cli` 2.7.0, and record that running without built-in tools was proven on that version. Re-measure the built-in agents permission table on 2.7.0 (`explore` also allows `execute`; `plan` also denies `opencode_api`) so `OPENCODE_BUILTIN_VERSION` follows the pin.
- f4bac7b: Send a macOS session that sandboxes its own commands to `page_render`, in one
  sentence, instead of handing it a browser path and a flag list.

  The guidance such a session was given named the headless shell and the flags of
  a screenshot or a PDF, and told the agent to run the command outside its
  sandbox. Nothing called Chrome runs there, and the command guard now refuses
  the launch with the same instruction, so the prompt and the refusal pointed in
  opposite directions: the prompt described a launch the shell rejects.

  The `ownSandbox` branch now states the ban (never launch Chrome or any Chrome
  app bundle, by name or by path) and sends the session to the daemon tool
  `page_render`, with its `source`, `format` and `out` arguments. It names no
  binary, no path and no flag, and it presents the tool as a condition the agent
  checks against its own tool list — "if it is in your tool list" — with "if it
  is not, or it answers `render:unavailable`, say so and stop". The harness
  cannot see that session's tool surface, so the instruction never claims a
  capability the session may not have.

  The branch for a spawn the daemon confines is unchanged: the headless shell it
  exports does run inside that profile, so it keeps its path and flags.

- bc5b2d8: Doctor now falls back to the shell's `AGENTPROTO_AGENT_ENV_FILTER` value when a daemon reports agent env status without a `forced` field, so the suggested fix still points at the right place for older daemons. `applyAgentEnvFilter` also documents that filter mode resolution follows `processEnv`, not the ambient record being filtered.
- 820f261: A permission request the daemon refuses without asking (claude-code in `auto` mode) no longer reads to the agent as "User refused permission to run tool". The answer is a JSON-RPC error whose message says that nobody was asked, whether the auto mode classifier or another permission check raised the request, and what to do next; the call still does not run. Each refusal writes one line to the daemon's log with its cause, tool and session, never the call's input. `refusePermission` of `createAcpClient` now returns that text, or `undefined` to let the request through, instead of a boolean.
- 4e6578a: A claude-code session in `auto` mode no longer gets an automatic "yes". Claude Code hands a call over as a permission request once its classifier has refused three in a row, or when it cannot check it, and the daemon approved it, undoing the refusal. Such a request is now refused at once, with no card and no wait, and so is a request raised by an `ask` setting of your own. The mode is read when the request comes, and an unknown or absent mode counts as `auto`.

  Unchanged: requests a permission rule speaks about, sessions that hold their requests, other modes, other adapters, and the requests outside a rule on a tool for which the daemon had to write an `ask` line on the whole tool (only those Claude Code raises with no reason of its own). `createAcpClient` takes a new `refusePermission` option.

- Updated dependencies [7e04f12]
- Updated dependencies [329aa6a]
- Updated dependencies [af618fc]
- Updated dependencies [820f261]
- Updated dependencies [4e6578a]
- Updated dependencies [e22e165]
  - @agentproto/acp@0.19.0
  - @agentproto/command-sandbox@0.7.1

## 4.9.0

### Minor Changes

- 86a79f0: Claude Code sessions use Claude Code's own login instead of a short-lived token read out of it, so a long session no longer ends up signed out when that token expires. A session confined by the filesystem policy, a sandbox box and an explicitly configured token keep the injected token. `agentproto auth connect start claude` logs Claude in without a terminal: open the link, then hand the code the page shows to `agentproto auth connect input <id>` (or `POST /auth/logins/:id/input`). `auth` now shows the Claude account and the real end of its login. A stored Claude login that cannot be read (locked keychain, file without permission) and an API key kept by Claude Code are no longer taken for an absence: they are left alone unless replacing them is asked for.

### Patch Changes

- 0299a1a: The `read-only` posture of an OpenCode session now refuses everything by default and allows only `read`, `glob`, `grep` and `list`. It used to name only `edit` and `bash`, which left OpenCode's `execute` tool free to call an MCP server's tools and write a file.
- Updated dependencies [52a1d43]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/acp@0.18.2
  - @agentproto/manifest@0.6.0

## 4.8.0

### Minor Changes

- 85b48b6: App sessions, and the commands they ask the daemon to run, no longer receive the daemon's whole environment. They get a short list of system and network variables, and what the launch sets: an agent keeps the credential chosen for it, or the key of its model's provider when none was chosen. The user's SSH agent is not passed to them. This holds on every machine, also where the operating system offers no confinement. **Behavior change for apps:** an app's agent, or a command it asks for, that relied on another key of the daemon's environment no longer finds it. git runs without the user's global settings in these commands, as in the agent. With `apps.door` on, a session is refused for a local address among what it is given or inherits, not for one elsewhere in the daemon's environment. An app's tools, services and workflow command steps are not affected, nor are the sessions the user starts outside an app.
- d900260: AIP-72 recall. A feedback item can carry `recall`: it is shown again, in a
  bounded block, at the moments it lists, and each hand-over is journalled in
  the store. New `memory_recall` tool; `memory_list` and `memory_read` take
  `stats: true`. An item with `recall` is committed, superseded or archived only
  by the operator calling directly. A native memory
  capture no longer proposes a change that would drop an item's `recall`.
- 632c447: OpenCode now starts in an app's session on a machine where it never ran: it gets its own cache, settings, data and state directories in the session's directory. **Behavior change:** the user's own OpenCode settings and login are no longer used by app sessions. A session that has no API key, free model or provider of its own is refused before it starts, with the command that adds a key. Sessions the user starts are not affected. Adapters declare this with the new optional `appSessionHome` field.

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [1c0c88a]
- Updated dependencies [85b48b6]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/memory@0.2.0
  - @agentproto/command-sandbox@0.7.0
  - @agentproto/acp@0.18.1
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 4.7.0

### Minor Changes

- dba8709: An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.
- 3287630: A new setting, `apps.door` (off by default, applied when the daemon restarts), gives each session of an app an access to the daemon of its own.

  - The session gets a fresh local address and a secret for each start. Both end with the session, its program or the daemon, and a restarted session gets new ones.
  - Through it the session is offered a short list of tools, and only for its own app.
  - The other network addresses of this machine are closed to the session and to the commands it runs. A session that cannot be closed this way (no sandbox for it, a harness that cannot do it such as OpenCode, which talks to a local server of its own, or a proxy or a model served on this machine, also when the daemon's own environment names it) does not start.
  - `@agentproto/command-sandbox`: zones accept `localPorts`, the only ports of this machine a confined program may reach. It needs the macOS sandbox; elsewhere the call is refused unless the network is closed.
  - With it on, the daemon does no pull request, workflow run or git status lookup for such a session.

  With the setting off, nothing changes.

- e060aed: App sessions no longer receive the user's shared toolchain and credential files. An app's agent now runs from its installed package: when that package is missing, the session is refused with the `agentproto install` command to run (on Windows, where no confinement exists, it still starts through `npx`). **Behavior change for apps that use git, gh or npm:** git no longer sees the user's global settings, so a commit needs an author set by the app, and a push, a `gh` command or a private npm package that relied on the user's login fails. Sessions the user starts are not affected. `agentproto install` now looks for the exact npm package an agent runs, as an app does: another version, or a copy from another installer, no longer counts as installed, and a package whose program does not start is installed again. It now fails when, once the steps have run, the package is still missing or does not start. An agent package that gives one file two command names, as OpenCode does, is now recognised when it is installed.
- cf7e855: A session started without naming a model no longer fails when the harness does not serve its declared default (for example OpenCode with no Anthropic key): it starts on the harness's own default, and the session and a warning name the model that runs. A session started in a sandbox without naming a model now also records the model its box runs. A requested model that is unavailable is still refused, and so is the default when a credential, an access profile, a route or a model policy was given. The model catalog now marks OpenCode's free models as runnable without a credential, so pickers can list them.

### Patch Changes

- f21f816: An app's session no longer loads the project's local (personal) Claude Code settings, `.claude/settings.local.json`. An app installed from a linked git worktree now starts on Claude Code: it used to be refused because that file belongs to the main checkout, which the session cannot read. Other sessions are unchanged.
- e47c53b: An app's agent now starts on a machine whose Node is installed in the user's home, which is where the bootstrap installer puts it. The confinement of an app's agent closes the home, so `npx` and the agent's own package could not be read and the session ended before the protocol handshake. The launched Node binary, the `lib/node_modules` of its prefix, and `bin` and `lib/node_modules` of `~/.agentproto/npm` when the launch uses them, are now readable; nothing there is writable, and the rest of `~/.agentproto` stays closed.
- df8cc7a: A harness launched through a version-pinned `npx` command now runs the copy installed with `npm install -g` when it is that exact version, instead of downloading the package a second time. On a small machine that download could exhaust memory and outlast the start timeout of the first OpenCode session. Any other installed version, and Windows, still go through `npx`.
- Updated dependencies [3287630]
- Updated dependencies [7243309]
- Updated dependencies [09f76cb]
  - @agentproto/command-sandbox@0.6.0
  - @agentproto/acp@0.18.0

## 4.6.0

### Minor Changes

- 237326c: Let an agent CLI declare read+write state directories (`confinedWritePaths`) granted on a sandbox-confined spawn, and declare the Antigravity state directory there so its language server can start under the Seatbelt profile.
- a86d48d: A Claude Code session now starts with the `ask` lines its written rules call for, and the daemon judges the questions those lines raise.

  At each start of a Claude Code session (launch, restart, resume, reattach at boot) the daemon reads the written rules and the identities of the session, turns them into native `ask` lines and sends them in `_meta.claudeCode.options.settings` of `session/new` / `session/load` (new `nativeSettings` option of the harness, new `NativeSettings` export). A rule that speaks about a tool, a command or a path makes Claude Code ask about the calls it recognises as matching; rules that cannot be read, or whose seal is missing, make it ask about everything (the start says so in one log line). A rule no line can spell (a category, for instance) writes no line and does not make the harness ask about everything: the session still sends the question to the daemon when the harness asks it, and the start says so in one log line. When no written rule touches the agent, nothing is sent and the session starts exactly as before.

  The question a line raises reaches the daemon through a new `rulesLook` option of the ACP client and the harness: it tells which permission requests the rules speak about (those are held and judged by the rules read at that moment, like a `permissionHold` session) and which they do not (those keep the answer they always had). A request whose tool name was not established is held, and a look that fails holds the request. A rule never makes a session more permissive than it is: when a rule speaks about a request, the permission handler is consulted once, and its refusal (in plan mode: writes, commands, plan exit, an MCP tool nobody granted) is the answer; the handler is called at most once per request. The identity the lines are computed under is the one the launch gives (operator, proof, launcher), since the session has no descriptor yet when its adapter starts. An operator's `permissionHold` keeps priority: the lines are added, the look is not.

  The lines are computed once per start: a rule written afterwards reaches the session at its next start. The runtime change is one wrapper around the adapter resolver, so every path that starts a Claude Code session gets the same lines. The translator now also keeps a rule's own precise line when a launcher of the chain has no operator (reason `launcher_not_identified`), instead of widening it.

  Limit: a session whose adapter runs in a sandbox or on a remote machine does not go through the daemon's adapter resolver on this host, so it gets no lines here.

- cb85f67: The command guard now covers the commands of Codex sessions and the terminals the daemon opens.

  Codex runs each command in a login shell, which put the real tools back ahead of the guard's PATH shims. A guarded Codex session now also gets the daemon's PATH through `shell_environment_policy.set.PATH` in its `CODEX_CONFIG`; the user's Codex config file is only read, its other variables still apply, and a `PATH` it sets stays behind the shims. Codex sessions follow the host's configured guard mode, like other agents.

  Terminals (`terminal_start`, the terminal panel, a restart into a terminal) get the installed shims first on PATH, with the caller `terminal` in the journal and in `observe` mode unless their caller or the daemon's env sets `AGENTPROTO_COMMAND_GUARD`: they are journaled, never blocked.

  `@agentproto/sdk` now declares `smol-toml`, which the bundled harness imports.

- 956923a: `agent_start` takes `commandSandboxUnreadable`, a list of absolute (or `~/`) paths a confined session may neither read nor write.

  By default a confined session can read `~/Library/Keychains` and `~/.config/gh` (the built-in toolchain reads that let a push use the machine's git and GitHub credentials). The new field closes any paths, those two included, as the last rule of the profile, so no default grant, `extraReadPaths` or `extraWritePaths` re-opens them. A path and its symlink target are both closed; a path that does not exist at launch is denied by path on macOS (a file created there later is denied too), while on Linux a missing path is simply not mounted over. Off by default.

  It follows the same rules as `commandSandboxWrites`: a launch request only (no config-file twin the session could rewrite), refused rather than ignored with `commandSandbox: "off"`, with no effective mode, with `sandbox` or `cloud`, or for an adapter that cannot apply it, carried by `session_restart`, `session_continue_fresh` and lazy resume, and echoed as `commandSandboxUnreadable` on the session descriptor only when it was applied. `@agentproto/command-sandbox` also gains `SandboxPolicy.unreadable`, the same mechanism as `zones.unreadable` without zones.

- 956923a: A confined process can no longer rewrite the sandbox config, and a launch can now limit its writes to the workspace.

  Config protection, always on in `workspace` and `strict`: the Seatbelt profile ends with rules that deny modifying, creating, deleting, renaming, chmod-ing or hard-linking `<workspace>/.agentproto/command-sandbox.json`, and deleting or renaming `.agentproto`, the workspace directory and its parents. No `extraWritePaths` grant re-opens them, and the rest of the workspace (including other files in `.agentproto`) stays writable. A workspace whose `.agentproto` or `command-sandbox.json` is a symbolic link that leads nowhere is refused at launch (`SandboxConfigError`) rather than half-protected; with bubblewrap any such link is refused, since a mount cannot protect the link itself. This holds for `command_execute` and for the adapter-spawn confinement, since both read that file. On Linux (bubblewrap) the config directory is bound onto itself with the file read-only on top; for a workspace with no `.agentproto` yet, the launch first creates the empty directory and binds it read-only, so the config file cannot be created there either (the session cannot write other files in that `.agentproto`).

  Write scope, off by default: `agent_start` takes `commandSandboxWrites: "workspace"`. On macOS, `commandSandbox: "workspace"` only closed `$HOME`, so a confined process could still write to another volume or a checkout elsewhere; with the scope, writes are limited to the workspace, the paths the daemon grants the adapter (toolchain caches, its isolated config dir) and the OS temp dirs. Reads are unchanged. Real paths are resolved for the workspace and every grant, so a cache that is a symlink to another volume still works, and a symlink the session creates afterwards does not open anything. The field is a launch request only, with no config-file twin the session could rewrite. It is refused (never ignored) with `commandSandbox: "off"`, with no effective mode, or with `sandbox` / `cloud`, and an unknown value is rejected. The daemon refuses an adapter that cannot apply it. It is echoed as `commandSandboxWrites` on the session descriptor, so a caller can tell it was applied (an older daemon leaves it absent), and it is carried across `session_restart`, `session_continue_fresh` and lazy resume.

- f6f924a: A read-only (plan) claude-code session now honours the tools granted by exact name (`permissions.allow`) when the permission request carries no tool name. claude-agent-acp fills `toolCall._meta.claudeCode.toolName` in the request only when the MCP server is known or the call comes from a sub-agent, so a granted tool was refused anyway. The name is now also taken from the `tool_call` announcement of the same `toolCallId` on the same session and connection (never from a title or any displayed text). A request with no announcement, an announcement from another session, a request and an announcement that name different tools, or a call id announced under two names is still refused; Write, Edit, Bash, the plan exit and tools not granted stay refused, and the server-wide grant keeps its meaning. The memory is bounded (an entry goes when its call ends, plus a cap). `resolvePermissionToolName` is the one function that says which tool a permission request is about.
- 487d507: A local harness that hangs while it starts no longer blocks its caller forever. `start()` now has one time limit covering the protocol handshake and the `/model` control turn of `models.apply: "command"` adapters: 5 minutes by default, set per harness with `session.start_timeout_ms` in the manifest or per call with `startTimeoutMs`. When it expires the whole process tree is stopped, the state home is released, and `start()` rejects with a `HarnessStartTimeoutError` (as the `cause` when stderr is attached) naming the harness, the delay and the last stderr lines. Every other failed start now stops the whole process tree too, instead of only the direct child.
- 76ee4ad: Commands run by a guarded hermes session go through the command guard again. Hermes takes its terminal PATH from a login shell, whose startup files put the real tools ahead of the guard's shims: the session's own `config.yaml` now adds a last `terminal.shell_init_files` entry that puts the shims back first, after the operator's list or the profiles hermes reads by default. The session's `gateway` settings are also written as a plain mapping when the operator's config has no `gateway` section, instead of a form hermes loads as a list. `@agentproto/harness` exports `GUARDED_SESSION_ENV`. Commands hermes runs in its background mode do not read that list and are not covered.
- 80acbf9: Support Hermes Agent 1.x (0.13+ still works). Since 1.x one background gateway per `HERMES_HOME` runs every session with the env of the first client, so two sessions on `~/.hermes` could share a system prompt and an API key. Each hermes session now gets its own private `HERMES_HOME` (its adapter config dir), and its gateway stops with it, or 60 to 90 s later if agentproto died.

  Logins, `SOUL.md`, memories, skills and installed plugins stay shared with `~/.hermes`. What changes: settings, cron jobs and plugins made from inside a session stay in that session, a session no longer connects to your messaging platforms, and `hermes sessions list` does not show it unless `HERMES_HOME` points at its home. The `lean` mode no longer passes `--ignore-user-config`, a measured no-op that 1.x refuses over ACP.

  `session_restart` and a prompt after a daemon restart now bring back a hermes session's real conversation, not a summary. A session started before this version is not loaded natively any more: prompting or restarting it starts a fresh one with its transcript handed over, and `agent_start` with its id fails with a clear message. A restart that changes the system prompt now takes effect on 1.x, which otherwise keeps the first one.

  `AgentCliStateHome` gains `isolate: "always"`, `shareReadOnly`, `disposable`, and the code-only hooks `prepare` and `release`.

- 8c3fd6d: A fetch OpenCode makes inside `execute` that is held by a `webfetch` address rule has no address to read, so it opens an ordinary question whose card says the address is not known, for an ask rule and a deny rule alike: never a refusal on an unknown address, and never a right beyond that call.

  A session started with `permissionHold` now releases a question that only our line raised. The adapter reports, for each key it wrote, whether the config (files, inline value, agent blocks, read as OpenCode reads them) already asked or held a pattern for it; a question on a key that nothing asked before, with no rule speaking about the call, goes to the mode's usual answer and leaves no card. With any markdown agent file present nothing is released, since its own questions are not read (`adapter.releaseHeldByMarkdownAgents`). In doubt (the key was asked before, `read`, `*`, an `execute`, no name, a config that could not be read) the question stays held. A rule of the session's `hooks.json` that may apply to the call, whatever its action, keeps the question on the held path: a rule is left out only when it surely does not (another tool name, case apart and by family; a command that is read and does not match; arguments that are read and do not match), so a `pathGlob` or `argv` rule, or one written `Bash`, still holds it. The file is read at each request; a file that cannot be read (any error but a missing file), or a folder that is not known, holds. `apply_patch` is released through the same family table the lines are written with as `write`/`edit`.

- 35fed47: An OpenCode session now gets the daemon's ask lines, so a rule that asks or refuses a tool makes OpenCode ask about it and the daemon judge the question. The runtime's native lines are no longer only Claude Code's: the same wrapper computes them for OpenCode, spelled by OpenCode's own names (`shell`, `write`, `edit`, `webfetch`, `read`, `glob`, `grep`, `websearch`, each verified on 2.6.7). A rule on a command, a path or an address asks its whole tool, because an OpenCode pattern does not see a command behind a wrapper such as `timeout`; any other tool name, or a server's tools, asks every tool. A session that holds only what a rule speaks about now reads the rules with the name the request declares: a rule on `git push` holds `git push` and lets `ls` go alone, and a tool no rule names keeps the answer of its mode (plan mode still refuses a write by its own handler).

  The config files are folded in OpenCode's own order (measured on 2.6.7: the global config, then the project files from the farthest directory down to the working directory, the nearest winning), and a `deny` seen in any layer holds its key even when another layer covers it with an `allow`: the entries of the family and of `*` are folded in order into one list of patterns (a simple value, or a pattern `*`, starts it again; another pattern is put back last), inside a layer and across layers (`bash: allow` then `*: deny` denies), and a key is refused when one layer alone or the layers together leave a `deny`. A permission key is read as a glob (measured: `sh*` and `?hell` deny `shell`; `ba*` does not, `bash` being only an alias), and after a `*` line a denied glob is followed, in OpenCode's order, by the later entries that may overlap it, so what it allowed stays allowed. The inline value decides alone when its own entries start the list again. The places are ordered as measured: the global files, `OPENCODE_CONFIG_DIR/opencode.json(c)`, `OPENCODE_CONFIG`, the project files from the farthest directory to the working directory, then the `.opencode/` files in the same order; two global files that both speak about a tool we write (by name or alias, by glob, in an agent's block, or by any shared key under a `*` line; one matching function decides whether two keys meet: the same family, a glob that matches the other's name, or two globs) leave an order that could not be established, so no line is written and the limit says so. A key a layer denies and another covers keeps the value OpenCode applies to its whole family after a `*` line, never the raw last value. A line may then be missing where the `deny` is only in one layer and a stronger one does not apply it: the tool is not refused, OpenCode's own question is not asked, and the session's capabilities say so (`adapter.notAskedLayerDeny`) (a `*` line keeps the effective value of such a key, never a `deny` the harness would not apply). A line written only in an agent's own block shows as such (`adapter.onlyInAgentBlocks`), and the `adapter` block is kept under the operator's `permissionHold` too.

  The harness writes the lines into the session's own `OPENCODE_CONFIG_CONTENT`, last, and leaves that value byte for byte when there is no line. It reads the effective config first (the config files as strict JSON, the inline value, and each `agent.<name>.permission` block): a key the operator's own OpenCode config denies is never softened, and a deny holds the whole family OpenCode answers as one permission (`shell` and `bash`; `write`, `edit` and `apply_patch`), in a pattern or by `*` too, and an agent whose block would answer after ours gets the same line. When a config file cannot be read as strict JSON (a comment or a trailing comma), no line is written and the session's capabilities say so, naming the file: its rules then apply only when OpenCode asks. Agents defined as markdown files, and permissions added by a tool or plugin, are not read; the capabilities say that too, and that `execute`, `worktree_*` and `automation.*` go through no rule. An `allow` rule still does not apply to OpenCode (its tool names are not proved).

  A fetch made inside OpenCode's `execute` arrives named `execute` with the program as input: it is judged as a `webfetch`, its card says the address is not known, and a refusal of it reminds the model of nothing. A session that holds only what a rule speaks about holds an `execute` only when a rule, read at that moment, speaks about `webfetch` (by its name, a prefix that reaches it, or every tool of the harness), whatever the address; otherwise it goes alone. Limit: in a session started with `permissionHold`, every call of a tool a line was written for waits for a person, even when no rule speaks about it (the lines are asked about before the daemon looks at the rules; a follow-up lets the daemon release a question that only our line raised). A person who writes to a session through the HTTP route (`/prompt` and `/chat`), the CLI or a panel now starts the count of refusal reminders again: `session:turn-start` says whether the turn has a prompt source (`unattributed`, or `promptSource`), `session:prompt` is unchanged. Only a known human source starts the count again (no source, `user`, `http:chat`, and the inbound providers classified as a person next to the list of providers; a provider added without being classified fails a test; a channel added by configuration alone routes its messages with no source, which already counts): any other source, a daemon-written one or one nobody listed, never does; `isAutomatedPromptSource` itself is unchanged. An internal resend that records no source looks the same, so it starts the count again too; the policy gate's nudge is bounded by its own retry cap (2 by default).

  A `hooks.json` rule that holds or refuses is now read on the name the request declares as well as on its title, and an `execute` fetch also on `webfetch`, the name it is judged under (a rule on an address cannot match it, the address being unknown: it neither refuses nor approves it); a rule that approves keeps today's reading (title, or the proved name), so a name that is not proved gets no approval. The declared name is also shown on the held request (`declaredToolName` on `permissions_list`, the pending permission and the permission events), described as declared, not proved: an approval never matches it.

  `agentproto permissions` knows the new `declaredToolName` field of a held request (shown in `ls --json`; approvals and `--allow-tool` still match `resolvedToolName` only).

  OpenCode's own agents refuse some tools before any config is read (the explore sub-agent refuses everything but a few tools, plan refuses `edit` outside its plan folder, summary and title refuse everything, general refuses `question`), and a general line of ours came after that and softened it: with `edit: ask`, an explore sub-agent's `edit` reached the handler and the file changed. After the general lines, the harness now writes the refusal back in `agent.<name>.permission`, with the value the agent had (an exception such as the plan folder stays a pattern, its allow asked like every other write, so a rule on `edit` or `write` plays there too; an `allow` of a key our lines ask is written nowhere), read with the same effective-value function as an operator's block, and only when nothing the operator wrote allowed it first (an allowance of the operator keeps its allowance, asked like any other). The list of those agents is a table measured on OpenCode 2.6.7 (running `opencode debug agents` at session start was measured and left: it starts a background service that keeps the first launch's config, and what it prints already holds the operator's layers); the plan folder follows the session's own HOME. With another version, none pinned, a HOME that is not an absolute path or on Windows, no line is written and `adapter.limit` says so. A block is never written for an agent that does not exist, for one the operator disabled (a block would bring it back), or for one a markdown file defines (`adapter.agentsNotWritten`); when such a file carries the name of a built-in agent that has a refusal to put back, no line is written at all and `adapter.limit` (`builtin-agent-overridden`) names the files; `adapter.restoredInAgents` lists what was put back.

- 0ed85a7: OpenCode names the tool of a permission request in `name` of the request and of its `tool_call` announcement, not in `_meta`. The held request now carries that name apart, as `declaredToolName`, never in `resolvedToolName` (which other readers take for a proof). A held OpenCode prompt is judged under it: a rule written for `harness:opencode/shell`, `write`, `edit`, `webfetch` or `<server>_<tool>` now asks or refuses, and the command of `shell` and the address of `webfetch` are read by those rules, where before the title (the command itself) was all there was. Every other harness is read exactly as before.

  An `allow` does NOT yet apply to an OpenCode call, on purpose. A name is proved only when the daemon knows every tool name the session can have, and it does not: OpenCode lets a custom tool or a plugin replace a built-in tool under the same name, a plugin names its tools `<namespace>_<tool>`, and a server can come from OpenCode's own configuration. An agent that can write in the project could otherwise give a tool of its own the name of one a rule allows. So a declared name can make a rule ask or refuse, and grants nothing: no allow, no exception used up, no daemon tool answered for the daemon; OpenCode keeps asking its own question. A yes given on the card of an `ask` is still handed to OpenCode for that call, once.

  OpenCode ends the whole turn when a tool call is refused and gives the model no reason. When the daemon answers "no" to such a call (a rule refused it, or a person declined its request) and the turn then ends cancelled without the daemon having interrupted it, the daemon now sends the agent one notice through the ordinary message queue with the reason: the refused calls, quoted as data (one line, secrets masked, bounded), never as an instruction. It goes in front of a message that is already waiting (as a turn of its own when that message is a plain prompt), is lost with the session or the daemon (memory only), and is sent at most twice in a row until the operator or the session's parent prompts it (`agent_prompt`) or a person or a parent sends it a message. A turn that starts with no prompt source (a person writing through the HTTP route, the CLI or a panel) starts the count again too: `session:turn-start` now says so (`unattributed`, or the `promptSource`), and `session:prompt` is unchanged. Limit: an internal resend that records no source (the policy gate's nudge) looks the same, so it starts the count again; it is bounded by the nudge's own retry cap (2 by default per policy run), and the reminder is itself a sourced message turn that never starts the count again. A request that lapses or is withdrawn leaves the prompt held (no "no" is sent), so it gets no notice. Claude Code already hands the reason to the model and is unchanged.

### Patch Changes

- ee84c2d: Resuming a codex session right after its previous process stopped no longer fails. Codex keeps the thread reserved for a few seconds and refuses `session/load` with `data.reason: "thread_active_writer"`; the ACP arm now repeats that request for up to 20 seconds, then reports that the session is still open in another client. Other errors are not retried. The `native-resume` continuation strategy keeps the stored session id on that refusal instead of forgetting it and starting a blank session.
- 1ad37c6: Guard variables written in the user's Codex config (`[shell_environment_policy.set]`), for the Codex app for instance, no longer change the Codex sessions the daemon guards. Those sessions keep the guard settings the daemon gave them, or the host's.
- 20706e9: A held Claude Code permission prompt is now judged under the tool's own name, not under its title.

  The ACP permission request carries a title for a person to read ("Write new.txt", the command itself, "srv: ok"), and the call gate built its target from that title (`harness:claude-code/Write new.txt`), so a written rule for `Write`, `Bash` or `mcp__<server>__<tool>` never matched a real Claude Code prompt. The ACP client now accepts a `permissionToolName` resolver and puts its answer on the held prompt event as `resolvedToolName` (the title stays in `toolName` for display). The harness arm resolves it from the request's own `_meta` or from the `tool_call` announcement of the same call, never from the title. The call gate, the sealed payload, the daemon-served tool check and the hooks rules read that name. When the name cannot be established, the title can still make a rule ask or refuse, but it never gives a right: no `allow` is applied, no approval is used up, and no daemon tool is answered for.

  A `match.tool` of `.agentproto/hooks.json` now compares with the tool's own name too, where it compared with the title before: a hook rule written for a displayed title (such as `Write new.txt`) no longer matches, and one written for `Write` now matches the prompt titled "Write new.txt".

- a5387e7: Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

  `@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.

- aacd032: Values inserted into a setup persist command and into an adapter's spawn arguments and environment are kept as they are, whatever characters they hold.
- e26a575: Point Seatbelt-confined adapter spawns at chrome-headless-shell instead of the system Chrome bundle, preventing Chrome crash dialogs in sandboxed sessions.
- Updated dependencies [42217df]
- Updated dependencies [19d11ce]
- Updated dependencies [a86d48d]
- Updated dependencies [956923a]
- Updated dependencies [956923a]
- Updated dependencies [20706e9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [0ed85a7]
- Updated dependencies [1ede049]
  - @agentproto/acp@0.18.0
  - @agentproto/command-sandbox@0.5.0

## 4.5.6

### Patch Changes

- Updated dependencies [aa12bb3]
- Updated dependencies [eee4912]
  - @agentproto/acp@0.17.5

## 4.5.5

### Patch Changes

- Updated dependencies [53436a9]
  - @agentproto/acp@0.17.4

## 4.5.4

### Patch Changes

- 44f0b6c: Grant a confined adapter spawn's isolated config dir as a writable sandbox path so an `app_run` harness can read and write its own adapter config under the app boundary.
- 0a6d9f8: Use `@opencode/cli@2.5.1` for OpenCode ACP and OpenCode 2 for native terminal launches. Read usage and transcripts from the OpenCode 2 session tables and retain support for OpenCode 1 transcript databases.

  Set `AGENTPROTO_OPENCODE_BIN` on the daemon host to use an existing OpenCode 2 executable for ACP.

- 3de5698: Hide console windows for background ACP and print-mode agent processes on Windows.
- Updated dependencies [5afa66e]
- Updated dependencies [7e75691]
  - @agentproto/acp@0.17.3
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1
  - @agentproto/memory@0.1.5

## 4.5.3

### Patch Changes

- 4200dbc: A legacy permission id passed as `mode` is honoured again. `agent_start({ mode: "bypass-permissions" })` used to spawn with no posture (the harness dropped the id as a no-op), and the harness spelling `mode: "bypassPermissions"` failed with `unknown_mode`. Legacy route/posture ids now match regardless of case and separators (`canonicalLegacyModeId`, exported from `@agentproto/harness`), and the spawn path lifts a legacy permission mode onto `posture` when the caller gave none; an explicit `posture` still wins. The claude-code manifest doc now lists only the `lean` mode, like the live manifest, and documents `posture` for permissions.
- 386d931: New `fromFrontmatter(schema, define)` helper in `@agentproto/manifest` (root export and the dependency-free `@agentproto/manifest/from-frontmatter` subpath). The doctype packages build their handle from a parsed manifest through it instead of repeating `manifest.frontmatter as unknown as <Definition>`, and `scaffold-aip` generates new packages the same way. No runtime change: the helper calls `define(manifest.frontmatter)` exactly as before.
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
- Updated dependencies [9b14e0b]
  - @agentproto/acp@0.17.2
  - @agentproto/manifest@0.4.0

## 4.5.2

### Patch Changes

- 6feca8c: A claude-code session in plan or read-only posture can use an MCP tool the operator granted by name in `defaults.permissionGrants` (an `mcp__<server>__<tool>` or `mcp__<server>` rule). Since the plan handler rejects every non-read request, such a tool, whose ACP kind is `other`, was refused even when granted, so a read-only agent could not call its own mounted tools. A Bash, Write or Edit rule never approves a request in plan.
- Updated dependencies [b56dc35]
  - @agentproto/acp@0.17.1

## 4.5.1

### Patch Changes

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

## 4.5.0

### Minor Changes

- d257ebc: Survive benign socket errors and reap spawned children on daemon exit and restart
- e84f1d2: Deliver a mid-turn steer to the opencode harness instead of queueing it until the turn ends. opencode's ACP server does not implement the `_session/steering` extension, but it folds a user message that arrives during a running turn into that turn at its next step: a second `session/prompt` persists the message and the running loop re-reads messages between steps, so it is picked up before the turn ends. A new `concurrentPromptSteering` option on the ACP client (declared as `capabilities.steeringViaConcurrentPrompt` in a harness manifest, opted in by the opencode adapter) makes `steer()` send that concurrent prompt when the extension is absent, and reports the session's `steeringSupported` as true so the daemon's steer path injects rather than parking the message behind the turn. The concurrent prompt is not awaited to completion because the server keeps the joined RPC open until the turn ends; its updates flow into the in-flight turn's iterator. `steer()` still waits a short ack window so a fast rejection of the concurrent prompt reports `unsupported` and the queue remains the fallback. An agent that does not advertise the extension and has not opted in keeps reporting `unsupported`.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- ba0bee4: Fix a claude-code session started with `posture: "plan"` (or `read-only`) still writing files. Claude Code asks for permission on a Write, Edit or Bash call even in plan mode, and the plan-aware permission handler approved every request except the plan-exit one, so the write went through. The handler now approves only read-only requests (read, search, fetch, think) and rejects the rest, and the arm uses it whenever the canonical posture resolves to plan, not only for the legacy `config.mode`.
- Updated dependencies [19030aa]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
  - @agentproto/acp@0.17.0
  - @agentproto/command-sandbox@0.4.2
  - @agentproto/doctype@0.2.2
  - @agentproto/memory@0.1.4

## 4.4.2

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/acp@0.16.3
  - @agentproto/command-sandbox@0.4.1
  - @agentproto/doctype@0.2.1
  - @agentproto/memory@0.1.3

## 4.4.1

### Patch Changes

- Updated dependencies [23b2dcc]
- Updated dependencies [3b1890d]
  - @agentproto/memory@0.1.2
  - @agentproto/acp@0.16.2

## 4.4.0

### Minor Changes

- ad0fe72: Harness manifests gain an optional `deprecated: { replacedBy, message }` field. A spawn of a deprecated harness still runs and returns a warning naming the replacement. The `gemini` harness declares it, pointing to `antigravity`: only the Gemini CLI harness is deprecated, and Gemini models stay available through antigravity.

### Patch Changes

- 724c77c: The codex adapter gets two options: `service_tier` (`fast` or `flex`) and `reasoning_effort` (`none` to `xhigh`). They set codex's own `service_tier` and `model_reasoning_effort` config keys through the wrapper's `CODEX_CONFIG`, and set nothing when omitted. `fast` is the lower-latency priority tier: on a decision benchmark it took 3.7 s per decision against 10.8 s on the default tier.

  The harness now deep-merges JSON-object env values when two options write the same env key (here `CODEX_CONFIG`), instead of the last option replacing the first.

## 4.3.0

### Minor Changes

- f4a1f64: Use two ChatGPT/Codex subscriptions (one per workspace), the same way two Claude profiles work. A Codex profile (`source: "codex"`) can now carry `codexHome`, the directory holding its own `auth.json`, and a `workspace` pin (`subaccount: { kind: "workspace", id }`, the login's account id). A ChatGPT login is bound to one workspace, so use one home per workspace: `CODEX_HOME=<dir> codex login`, then `agentproto auth profile create codex-solo openai --method oauth-bearer --source codex --codex-home <dir> --subaccount workspace:<account id>`.

  - Spawn: the home becomes the session's `CODEX_HOME` (also for a confined session and after a resume); the login in it, and its workspace against the pin, are checked before the spawn, fail-loud. A profile without these fields behaves exactly as before.
  - `auth reauth`, `auth discover` / `auth profile import`, the box-login bridge and `auth_profile_create` / `auth_profile_update` / `auth_profile_list` (which lists the workspace titles of the login, never a token) all follow the profile's home.
  - `quota_status` now reads Codex subscriptions: the 5 h and 7 d windows from the ChatGPT usage endpoint (`probe` basis, undocumented response, parsed defensively).

### Patch Changes

- Updated dependencies [325c582]
  - @agentproto/acp@0.16.1

## 4.2.0

### Minor Changes

- d33d2e4: Stop ONE process that saturates the host, through a narrow daemon-checked right.

  - **`agentproto host stop-process <pid> --reason <text>`** (`POST /host/processes/:pid/stop`) stops a process only when it descends from a live daemon session. It refuses the daemon, its ancestors, a session's own adapter process, another user's process, and anything outside every session. SIGTERM first; SIGKILL after `--grace` only if the pid still runs the same command. Every attempt is logged with the caller and the reason (`~/.agentproto/host-stop-process.log`), and the owning session gets a system notice.
  - **`agentproto host guard`** escalates a whole-disk scan (`find`/`bfs`/`fd`/`du` rooted at `/`, the home dir, `/Volumes`) at once, whatever the host level, once per pid. The escalation names the owning session and the exact stop command. Scan detection now also reads a root that follows an option taking an argument (`bfs -S dfs /`, `-j 8`, `-D`, `-O`, BSD `find -f`), and `/System/Volumes/Data`.
  - **`defaults.permissionGrants`** (operator-only) adds Claude Code `permissions.allow` rules per session label, written into the isolated settings at spawn, restart and resume. The built-in default lets `host-guard-escalation` run `Bash(agentproto host stop-process:*)` and nothing else; `{}` removes every grant. The harness gains `permissionAllow` on `start()`.

- 468cbc4: Add `memory.harnessAutoMemory` (`keep` by default, `off` opt-in). With `off`, a claude-code session that binds no AIP-72 memory gets `autoMemoryEnabled: false` in its isolated settings, so a lesson the harness would file in a private dir that dies with the session goes through the shared `memory_write` tool instead. Sessions with a native-dir projection are unchanged. Applied at spawn and at restart.

## 4.1.0

### Minor Changes

- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [2727165]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/acp@0.16.0
  - @agentproto/memory@0.1.1
  - @agentproto/command-sandbox@0.4.0
  - @agentproto/doctype@0.2.0

## 4.0.0

### Major Changes

- c6d6c8f: Follow the AIP-36, 41 and 45 rename of `adapter` to `harness`. Manifests accept only the canonical keys, with no alias and no deprecation period.

  Major for `@agentproto/routine`, `@agentproto/harness` and `@agentproto/sandbox`, because the shape they accept breaks: a manifest that was valid before is now rejected.

  - `@agentproto/routine`: a ROUTINE.md `target.agent` requires `harness`. `target.agent.adapter` is rejected with an error that names `target.agent.harness`. `TargetAgent.agent.adapter` becomes `harness`. A failing `target` now reports the arm the author meant instead of a bare "Invalid input".
  - `@agentproto/harness`: a HARNESS.md takes the root `harness` field (required when `protocol: proprietary`). The root `adapter` is rejected with an error that names `harness`. `AgentCliDefinition.adapter` becomes `harness`.
  - `@agentproto/sandbox`: `SandboxDefinition.config` takes `installHarnesses`. `defineSandbox` and `parseSandboxManifest` reject `config.installAdapters` with an error that names `installHarnesses` (`renamedSandboxKeyError`, `INSTALL_ADAPTERS_RENAMED`).
  - `@agentproto/runtime`: a sandbox spawn installs `config.installHarnesses`. Before, a canonical spec validated and then installed nothing. A spec still carrying `config.installAdapters` now fails with `sandbox_spec_invalid` before any box boots. Routine targets reach `agent_start` with `harness`.
  - `@agentproto/cli`: the registry resolver rewrites a proprietary handle's `harness` to its resolved path.
  - `@agentproto/adapter-pi`, `@agentproto/adapter-mastra-controller`, `@agentproto/adapter-mastracode-inprocess`: their manifests declare `harness` instead of `adapter`.

### Patch Changes

- f001d73: The operator can now grant an installed app READ-ONLY access to paths outside its folder with `apps.readGrants` (`{ "<appId>": ["/abs/path"] }`) in `~/.agentproto/config.json`. The grant is hand-edit only (`config_set` refuses it), read at daemon boot, validated (existing absolute path; `/`, `$HOME`, `~/.ssh`, `~/.aws`, `~/.config`, keychains, `.env` files and the daemon workspace are refused) and logged; `app_list` shows `operatorReadGrants`. It is never read from the app manifest, so an app cannot grant itself anything. Secret files inside a granted tree are masked through a new `SandboxZones.unreadable` zone (Seatbelt deny emitted last, bubblewrap `/dev/null` or tmpfs overlay). With no grant, behavior is unchanged.
- Updated dependencies [f001d73]
  - @agentproto/command-sandbox@0.4.0
  - @agentproto/acp@0.15.0

## 3.1.0

### Minor Changes

- ae6751d: Surface codex `request_user_input` as an AIP-45 structured question under permission hold. A new `permissionHoldConfig` manifest field lets an agent-cli definition deep-merge inline JSON config into its config env var only for a `permissionHold` session; adapter-codex uses it to enable codex's `default_mode_request_user_input` feature through `CODEX_CONFIG`, keeping `developer_instructions`. The ACP elicitation mapping now reads codex-acp's form shape: the question from `title`, the header from `description`, and the `<id>_note` property (`_meta.codex.role: "user_note"`) as the free-text companion instead of a separate field.

### Patch Changes

- Updated dependencies [ae6751d]
- Updated dependencies [c710e7e]
- Updated dependencies [aa778c3]
  - @agentproto/acp@0.15.0

## 3.0.1

### Patch Changes

- Updated dependencies [6effe4d]
  - @agentproto/acp@0.14.0

## 3.0.0

### Major Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.

### Minor Changes

- 68c476e: Stop per-session adapter config dirs (`~/.agentproto/adapter-config/<id>`) from growing without bound. When a spawn redirects a base dir (opencode's credential `XDG_DATA_HOME`), the tool caches known to derive from it (pnpm store, uv managed Pythons) are now symlinked to the operator's own location instead of being rebuilt per session; confined spawns keep per-session caches. The driver records each dir's disposable paths in `.agentproto-cache.json` (`credentialDataHome.disposable`; opencode lists `snapshot`, `tool-output`, `log`), and a new adapter-cache sweep deletes them once every session of the lineage is dead and quiet for `daemon.adapterCacheRetentionDays` (default 1), keeping the resume store. Runs with the periodic retention sweep, and on demand via `session_gc adapterCaches:true` and `agentproto sessions gc --adapter-caches`.
- 0e0fd10: Adopt the AIP-45 `mode-changed` stream event and typed `agent-prompt` requests (agentproto/agentproto #121).

  `@agentproto/acp`: `StreamEvent` gains the `mode-changed` variant (`modeId`, `previousModeId`, `cause: "caller" | "agent"`, `reason?`) and the `agent-prompt` event gains `request?` (`tool-permission | question | plan-approval`, absent reads as `tool-permission`) with the `question` and `planApproval` payloads (new `AgentPromptRequestKind`, `AgentPromptQuestion`, `AgentPromptPlanApproval` types). The ACP client turns a `current_mode_update` into `mode-changed`: `cause: "caller"` when it echoes the caller's own `setSessionMode`, `"agent"` otherwise, with `previousModeId` from the tracked mode. A `setSessionMode` the agent does not echo is reported once it is applied; when the agent reports another mode during the call, that report stands. No-op updates are not reported.

  `@agentproto/harness`: `capabilities` accepts `mode_events` and `typed_prompts` (booleans, the `HARNESS.schema.json` fields), and re-exports the new acp types.

  `@agentproto/adapter-mastra-controller`: a controller mode switch is a `mode-changed` event instead of the `thought` notice (`cause: "agent"`, `reason: "plan approved"` after an approved plan), and the host's own `setSessionMode` is reported with `cause: "caller"`. Prompts carry `request`, with a `question` payload (choices, or free text on the `answer` option) or a `planApproval` payload (plan text, `planRef`, target mode, approve and reject option ids). Declares `mode_events` and `typed_prompts`. Deprecated: the `_meta` keys `mastra-controller/request`, `mastra-controller/plan` and `mastra-controller/transitionsTo` (and the `META_REQUEST`, `META_PLAN`, `META_TRANSITIONS_TO` exports) are kept for one release as aliases of the typed fields.

  `@agentproto/runtime`: the pending-permission inbox (`GET /permissions`, `permissions_list`) and the session transcript carry `request`, `question` and `planApproval` unchanged; `mode-changed` is recorded in the transcript, relayed from sandbox sessions, exported, and shown as a `[mode]` output line.

  `@agentproto/cli`: `permissions ls` renders a plan from the typed `planApproval` first, falling back to the `_meta` aliases.

- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (`projectNativeMemory`, `diffNativeMemory`, `nativeToMemoryV1`, `nativeMemoryProposals`, `nativeMemoryUnavailable` and the snapshot helpers) and a `memoryProjection` start option: the claude-code driver pins `autoMemoryDirectory: <configDir>/memory` in the isolated `settings.json`, writes one `agentproto_<slug>.md` topic file per in-force item plus a bounded fenced block at the top of `MEMORY.md`, and persists a `{file: sha}` snapshot in the config dir. When auto memory is off (`CLAUDE_CODE_DISABLE_AUTO_MEMORY`, a repo `autoMemoryEnabled: false`) or the repo pins its own `autoMemoryDirectory`, it projects nothing and appends the digest to the system prompt instead. `@agentproto/runtime` routes a `native-dir` adapter's digest selection into that option and, at each turn end and session exit, diffs the dir and writes new or changed native files to the agent's store as proposals, never commits, once per content. `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's `capabilities.memory.capture`.
- dd134f4: Retry transient model re-assert on resume and enforce profile allowlists
- c350f3a: AIP-72 section 9 native-dir projection and native-dir-diff capture for claude-code. `@agentproto/harness` adds `native-memory.ts` (project/normalize/diff/snapshot helpers) and a `memoryProjection` start option that pins `autoMemoryDirectory` inside the session config dir, writes one `agentproto_<slug>.md` per in-force item plus a bounded `MEMORY.md` index block, and falls back to the system-prompt digest when auto memory is off or the repo pins its own dir. `@agentproto/runtime` routes a `native-dir` adapter's selection into that option, splits `selectMemoryItems`/`renderMemoryDigest` out of the digest builder, and diffs the projected dir at turn end and exit to write new or changed native files as proposals (never commits, once per content). `@agentproto/adapter-claude-code` declares `capabilities.memory { inject: "native-dir", capture: "native-dir-diff" }`. `@agentproto/cli` forwards the projection and the adapter's capture capability. `@agentproto/memory` documents the native memory behavior.
- 30961a9: Projected PreCompact checkpoint hook: `defaults.nativeHooks.preCompactCheckpoint: "on"` gives a local claude-code session a synchronous PreCompact (auto) hook running `agentproto hook pre-compact`, which asks the daemon for a checkpoint and always exits 0. Adds the `agentproto hook pre-compact` CLI command, the `preCompactCommand` harness start option, and `reason` / `occurrenceId` / `trigger` on `POST /sessions/:id/checkpoint` (`reason: "native-pre-compact"` never asks the session for a handoff turn and repeats are deduped by `occurrenceId`).
- dd134f4: Retry transient model re-assert on resume and enforce profile allow-lists.

  - `@agentproto/acp`: add optional `AcpClientOptions.modelApplyRetry` to bound the re-assert retry after a connect-time model-apply failure, retrying only transient (429/rate-limit) rejections.
  - `@agentproto/harness`: expose `AgentCliRuntimeSession.modelApplyRejection` so hosts can see a rejected model apply instead of assuming the requested model.
  - `@agentproto/runtime`: fold per-profile model curation into spawn eligibility (ordered `profileRefs` fall through to the next model-eligible profile), share one canonical identity rule between the catalog read path and the spawn/live `set_model` write paths, and stop the descriptor from claiming a rejected/unknown model.

- 30961a9: Checkpoint before Claude Code's own compaction: `defaults.nativeHooks.preCompactCheckpoint: "on"` projects a synchronous PreCompact (auto) hook running `agentproto hook pre-compact`, which asks the daemon for a checkpoint and always exits 0.
  `POST /sessions/:id/checkpoint` accepts `reason`, `occurrenceId` (deduped) and `trigger`; `reason: "native-pre-compact"` never asks the session for a handoff turn.

### Patch Changes

- da71f8c: `@agentproto/adapter-mastra-controller` now answers the Mastra AgentController's requests. A tool approval, an `ask_user` question and a `submit_plan` plan approval each surface as an AIP-45 `agent-prompt` event, answered through `respondPermission`. An approved plan lets the controller switch to the mode's `transitionsTo`, reported as the existing mode-switch notice; a rejected plan stays in its mode with the feedback. The manifest's `permissions` rules pre-answer matching tools. Without `permissionHold` the client answers in place: tools are allowed, a question gets a "no user" answer, a plan is rejected. Capabilities now claim `tool_calls`. A plan's text is read only from a regular file under the session cwd (symlinks resolved), at most 256 KiB; otherwise the prompt carries "plan not readable: <reason>". A `multi_select` question is answered with a single pick.

  `@agentproto/cli` lists `mastra-controller` in the bundled adapter catalog, and `permissions ls` renders a mastra-controller plan approval's plan text.

  `@agentproto/harness`: the `respondPermission` doc no longer says only the ACP arm implements it.

- f1dab61: `@agentproto/memory` adds the AIP-72 section 8 store: the `MemoryStore` port (alias `IMemoryStore`), its typed errors (`MemoryConflictError`, `MemoryNotFoundError`, `MemoryTransitionError`, `MemorySlugTakenError`), and `FilesMemoryStore`, a store over the reference layout (`items/<type>/<id>.md`, `proposals/<sha256>.md`) with SHA-256 compare-and-set revisions, status-only supersede and archive, no hard delete, and a keyword search that can merge an AIP-10 knowledge provider's hits. `@agentproto/harness` accepts the AIP-72 `capabilities.memory` projection declaration (`inject`, `capture`) in a harness manifest.
- Updated dependencies [b67f58e]
- Updated dependencies [0e0fd10]
- Updated dependencies [c53688d]
- Updated dependencies [03d7c58]
- Updated dependencies [11b18bf]
- Updated dependencies [4ed9796]
- Updated dependencies [cda5782]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [152ec6e]
- Updated dependencies [c350f3a]
- Updated dependencies [4ed9796]
- Updated dependencies [dd134f4]
- Updated dependencies [03d7c58]
  - @agentproto/memory@0.1.0
  - @agentproto/acp@0.13.0
  - @agentproto/command-sandbox@0.3.2

## 2.16.0

### Minor Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- 84ac51b: Move the typed session presets from `@agentproto/harness` to `@agentproto/session-presets`. This is step 1 of 2 for AIP-45: the presets moved to `@agentproto/session-presets`, and the name `@agentproto/harness` now carries the AIP-45 runner (see the aip-45 changeset). `@agentproto/worktree` now imports the new package. The sandbox providers only update a doc comment that names the package, so they take a patch bump to satisfy the changeset coverage gate.

### Patch Changes

- 8d8c10c: Release and doc hygiene after the AIP-70 renames: fix remaining old package
  names and dead paths, add the missing harness and doctype READMEs, document
  the `inference-endpoint` command alongside its `llm-endpoint` alias, and
  classify the AIP-70 rename shims as archived in STATUS.md.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/acp@0.12.0

## 2.15.0

### Minor Changes

- c14b061: Grant opencode read access to its global config under an app-boundary sandbox, and include the spawned child's stderr tail in agent spawn failures.

## 2.14.0

### Minor Changes

- b2593c3: Add `capabilities.deferredToolDiscovery` and wire it through the adapter resolver: a harness that cannot call a tool omitted from its last `tools/list` (opencode rejects it client-side) now gets the daemon self-mount eager, so `daemonMount` no longer hides `branch_gc_verdict` and other tools behind a `tool_search` the model cannot use.

## 2.13.3

### Patch Changes

- Updated dependencies [305199d]
- Updated dependencies [305199d]
  - @agentproto/acp@0.11.3

## 2.13.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/acp@0.11.2
  - @agentproto/command-sandbox@0.3.1
  - @agentproto/define-doctype@0.1.4

## 2.13.1

### Patch Changes

- a21b38b: Read opencode's native session modes from the `category:"mode"` config option
  it actually advertises (opencode 1.19 leaves the ACP `modes` field undefined), so
  `availableModes` is no longer empty: canonical postures now resolve to a real
  native mode (`default`→`build`, `plan`→`plan`) and switch live via
  `session/set_mode`, instead of silently degrading to an advisory
  prompt-injection preamble. Also re-assert the requested model/effort/mode on
  `loadSession` (native-resume): a restarted opencode session used to drop the
  requested model and run its own default `opencode/big-pickle` (a per-IP
  rate-limited free id) while agentproto still reported the requested model and
  route. The existing derived-from-model spawn guard now covers resumes too, since
  `loadSession` records `modelApplyRejection`.
- 6796022: Enforce the canonical posture on opencode sessions instead of only announcing
  it. opencode advertises no native `bypass`/`accept-edits`/`read-only` mode, so
  those postures reached an opencode session as an advisory system-prompt
  preamble only, and `posture: "bypass"` still showed opencode's own permission
  prompts. The driver now layers a `permission` block into the session's own
  `OPENCODE_CONFIG_CONTENT` at spawn/restart (the user's opencode config files are
  never touched): `bypass` allows every permission, `accept-edits` sets
  `edit: "allow"`, `read-only` sets `edit: "deny"` and `bash: "deny"`. `plan` keeps
  opencode's native `plan` agent, and the preamble fallback for harnesses with no
  mapping is unchanged. An inline config that is not a JSON object now refuses the
  spawn rather than silently dropping the boundary.
- c6ac536: Report how a posture is actually enforced instead of calling every
  non-native posture advisory. The driver now exposes `spawnEnforcedPostures`
  (exported helper, and stamped on each started session) — the canonical
  postures an adapter enforces through its isolated spawn config: claude-code's
  `permissions.defaultMode` and opencode's per-session `permission` block. The
  runtime classifies a posture with the new pure `postureEnforcement` helper as
  `native`, `spawn-config`, `prompt-advisory`, `none` or `unavailable`, and
  surfaces it additively: a read-time `spawnEnforcedPostures` echo on the session
  descriptor (never persisted), `postureEnforcement` and
  `canonicalPostureEnforcement` on `session_capabilities` /
  `GET /sessions/:id/capabilities`, an `enforcement` field on `setPosture` /
  `agent_set_posture` results (so a `requires-restart` for opencode `bypass` says
  the restart lands a real boundary), and `spawn-config` in a read-only decision
  escalation's `toolControls.enforced.posture` where it used to say
  `prompt-advisory`.
- Updated dependencies [a21b38b]
  - @agentproto/acp@0.11.1

## 2.13.0

### Minor Changes

- 5d2f4b3: Harness freshness + safe upgrades: `agentproto harness outdated|check|upgrade`. Adapters can now declare an AIP-45 `upgrade` block (latest-version source, in-place upgrade argv, optional exact-version rollback); the six globally-installed harnesses (opencode, hermes, gemini, pi, mastracode, copilot-cli) declare one. `upgrade` re-runs an ACP smoke probe (initialize + session/new, no prompt) after every upgrade and rolls back to the recorded previous version when it fails, guarded by the `version_check.range` check and a live-daemon-session check (both bypassable with `--force`).
- e1a291b: feat(adapter-hermes): system-prompt channel via an agentproto hermes plugin — ships a bundled `agentproto-system-prompt` hermes plugin (reads `AGENTPROTO_SYSTEM_PROMPT_FILE`, registers cache-safe sections at `after_memory`, frozen at session start), `hermesSystemPromptPluginStatus`/`installHermesSystemPromptPlugin` helpers, and `agentproto adapters hermes-plugin status|install [--enable] [--json]` (enable = explicit consent via `hermes plugins enable`). Delivery budget `MAX_HERMES_SYSTEM_PROMPT_CHARS` = 7500. The driver gains the `env-file` `systemPrompt` channel (writes `<session config dir>/agentproto-system-prompt.md`, a private temp dir when none, removed on close; points the declared env var at it), and the runtime wires it end to end: the hermes resolver entry sets `supportsSystemPrompt` only while the plugin is installed AND enabled (checked per spawn), `systemPromptMaxChars`/`systemPromptUnavailable` degrade an over-limit or unavailable channel to a first-prompt prefix + a warning naming the limit or the install command (session-spawn, workflow agent host, restart, and agent projection).
- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.

### Patch Changes

- 24f1cf5: Codex and opencode logins are now file-based: the login JSON stored in the secrets store is copied into the box at boot and re-copied on restart, then refreshed in place with a throttle and a digest gate so an unchanged file is never re-uploaded, and the auth block carries a `loginFile` marker pointing at the copied file instead of embedding a token so no credential lands in the session record — when the secret is missing or unreadable the session degrades fail-loud with an error naming the missing key instead of silently starting an unauthenticated agent.
- Updated dependencies [c1e3dfd]
  - @agentproto/acp@0.11.0

## 2.12.0

### Minor Changes

- 245ece0: Skill imports: a per-session skill registry + delivery, mirroring the MCP-import model.

  - `@agentproto/runtime` gains `skill-imports.ts` (`~/.agentproto/imported-skills.json`; import COPIES a `SKILL.md` folder into `~/.agentproto/skills/<id>/` with a content sha, snapshot-not-symlink), the `skill_import` / `skill_imported_list` / `skill_imported_remove` / `skill_resync` MCP tools, and spawn-time resolution (`resolveSessionSkills`) that turns the resolved `skills` list into concrete `sessionSkills` entries — non-imported ids warn (never throw) and stay in the adapter-facing list unchanged.
  - `@agentproto/driver-agent-cli` gains `AgentCliStartOptions.sessionSkills` and the adapter-manifest `metadata.sessionSkills` field (`{ dir, env? }`); before the child starts it copies each resolved skill into `<session configDir>/<dir>/<alias>/`, wiping stale entries first.
  - `@agentproto/adapter-claude-code` delivers into `$CLAUDE_CONFIG_DIR/skills/` (no env needed). `@agentproto/adapter-opencode` delivers into `<configDir>/skills/` and points `OPENCODE_CONFIG_DIR` at it — the only route that survives `lean` mode's `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, which gates opencode's auto-discovery but not its config-dir skill scan.
  - `@agentproto/cli` (`serve`) forwards `sessionSkills` to the driver and reports `deliversSessionSkills` from the adapter manifest's `metadata.sessionSkills`, so the daemon's adapter resolver no longer drops per-session skill delivery.

## 2.11.0

### Minor Changes

- 7eea847: opencode: pin `small_model` (session titles, summaries) to the session's own model. Without it opencode picked its own small model, GPT-5.4 Nano on OpenCode Zen, a paid model, so every `-free` session logged a rejected paid call per title. The pin goes into `OPENCODE_CONFIG_CONTENT` and is skipped when the inline config or the user's opencode config already sets `small_model`. The new `small_model` spawn option overrides it. Driver: new declarative `smallModel` adapter field.

## 2.10.0

### Minor Changes

- c982376: opencode console workspaces (orgs) are now distinct, truthful wallets. opencode merges the active console org's provider block over every other config on start, so each spawn billed the active org whatever auth profile it named. A new source-backed api-key profile (`source: "opencode-console:<orgId>"`, no stored token) reads the console session read-only from `opencode.db`, fetches that org's provider block and injects the bearer plus block into the spawn; the new driver field `credentialDataHome` (opencode: `XDG_DATA_HOME`) runs an engaged-credential spawn in a login-less data dir, which also makes a plain api-key profile really bill its own key. An expired console session fails loud (never refreshed: the refresh token rotates). `agentproto auth profile opencode-orgs [--create] [--prefix <p>]` lists the console orgs and creates one profile per org. A `Go usage limit exceeded` failure (error event, session output, turn error) now names the wallet profile that hit it. Session usage and transcripts are read from the isolated opencode db when it exists.

### Patch Changes

- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831 (never published in a release); use `@agentproto/adapter-opencode` instead. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.
- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831; it was never published (absent from 5.15.0), so use `@agentproto/adapter-opencode`. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.
  - @agentproto/acp@0.10.0

## 2.9.0

### Minor Changes

- 4c9745d: Add optional `stateHome.seed` (name → content) to the agent-cli driver, written into the isolated per-session home on confined spawns. The codex adapter uses it to ship `project_root_markers = []`. Runtime change is test-only.

### Patch Changes

- 91630ea: Codex now starts inside an app boundary. Adapters can declare a `stateHome`; an OS-confined spawn gets an isolated per-session home (the session's adapter config dir) with only the declared login files linked back from the real one. Codex declares `CODEX_HOME` / `.codex` sharing `auth.json`, and the codex transcript exporter reads a confined session's rollouts from its own home.

## 2.8.0

### Minor Changes

- f4ac811: The daemon's default self-mount `deferredTools` now depends on the harness: an adapter declaring the new manifest capability `nativeToolSearch` (claude-code, which defers MCP tools behind its own `ToolSearch`) gets the eager `/mcp` surface instead of a second deferral layer. Precedence: `agent_start.deferredTools` > `?deferred=` > native tool search ⇒ eager > role default > `defaults.mcp.deferredTools`. No tool is removed.

### Patch Changes

- 58d5a41: Surface silent provider stream errors as turn errors. `@agentproto/driver-agent-cli` adds a stderr logfmt parser (`parseStderrStreamError`, `_onStderrLine` push subscription) so opencode's silent 429/usage-cap retry loop surfaces as a turn error instead of a hung session, and the opencode adapter spawns with `--print-logs --log-level ERROR`. `@agentproto/runtime` exports `NO_OUTPUT_STALL_TURN_ERROR` (new export ⇒ minor) and attaches it via the stall watchdog for zero-output turns. `@agentproto/apps` (session-steward) gains the `session-steward` skill, a session snapshot script, and APP.md skill wiring.
  - @agentproto/acp@0.10.0

## 2.7.1

### Patch Changes

- Updated dependencies [3959962]
  - @agentproto/acp@0.10.0

## 2.7.0

### Minor Changes

- a878968: Slash-command dispatch decision util (AIP-44 available_commands groundwork):
  pure `slash-dispatch` module — `parseSlashInvocation`, `matchSlashCommand`,
  `classifySlashPrompt`, `asSlashPromptBlocks` — that classifies a leading
  `/name` prompt against the adapter's own `available_commands_update` list
  (hermes `SlashCommandsMixin`, claude-agent-acp `sendAvailableCommandsUpdate`,
  opencode ACP directory snapshot) and pins the transport contract: dispatch is
  adapter-side on the verbatim first text block, so host-side prepends
  (reasoning digests, fyi inbox digests, resume-context digests) keep slash
  commands from ever reaching the adapter's dispatcher.

## 2.6.4

### Patch Changes

- 85051ab: Windows fixes for the pi stack from the WIN11 #1637 field test (agentproto 1.7.1):

  - driver-agent-cli proprietary arm: a dynamic `import()` of an ABSOLUTE filesystem path
    (the fully-resolved adapter produced by `withResolvedProprietaryAdapter`) failed on
    win32 with `ERR_UNSUPPORTED_ESM_URL_SCHEME` / `Received protocol 'c:'`. Absolute paths
    are now rewritten via `pathToFileURL()` before `import()`; bare npm specifiers import
    as before. POSIX behavior is unchanged.
  - adapter-pi: `spawn pi ENOENT` on win32 — the installed binary is a `.cmd` shim
    (`pi.cmd` on PATH, wrapper reapps of `%USERPROFILE%\.pi\agent\bin` or the npm global
    prefix) and Node's spawn without `shell` does no PATHEXT resolution. pi session spawns
    now resolve the binary through PATH; a `.cmd`/`.bat` shim is rewritten to its package
    entry JS (`node <…>/pi-coding-agent/dist/bundle/cli.js`) when a sibling exists, else
    spawned with `shell: true` (args are internal constants only).

## 2.6.3

### Patch Changes

- Updated dependencies [11c1e09]
  - @agentproto/acp@0.9.2

## 2.6.2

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

## 2.6.1

### Patch Changes

- 3d9626a: Windows P0 fixes from the WIN11 onboarding test.

  - `agentproto setup <slug>` now auto-installs the adapter package (`npm i -g`, the package manager that owns the CLI) before failing on a missing `@agentproto/adapter-<slug>`, shared with `agentproto install`'s existing bootstrap; dry-run prints what would run and npm failures keep the original clear error.
  - Adapter launches (ACP + print arms) are win32-aware: npm `.cmd` shims are rewritten to their real `node …-cli.js` entry (staying `shell:false`), and any remaining `.cmd`/`.bat` bin spawns with `shell: true` — Node ≥ 18.20.2 refuses direct batch-file spawning with `spawn EINVAL` (CVE-2024-27980), which is what killed device-sandbox spawns onto joined Windows hosts.
  - `npm` invocations in the install verb go through cmd.exe on Windows (a shell-less npm spawn is ENOENT there — libuv resolves only `.exe` and npm global bins are `.cmd` shims).
  - `scripts/bootstrap/install.ps1` sets ExecutionPolicy (CurrentUser only) from Restricted to RemoteSigned, prints the exact command and its undo, and always invokes npm via `npm.cmd` so the script works even when group policy refuses the change.
  - @agentproto/acp@0.9.1

## 2.6.0

### Minor Changes

- 6a1bedc: App-spawned sessions (`app_run`, and workflow agent steps whose workflow carries an `appId`) now get filesystem zones: the installed app source is read-only, the run workspace and app `data/` dir are writable, everything else is denied. Enforced on the daemon's own file/command tools always; on the harness's native tools (claude-code) via `@agentproto/command-sandbox` zoned mode plus host `CLAUDE.md`/`AGENTS.md` exclusion when the adapter and OS sandbox support it. Apps opt into `boundaries: { enforce: "required" }` in `defineApp`/`APP.md` to refuse a spawn instead of silently downgrading when native enforcement isn't available.

### Patch Changes

- Updated dependencies [461df5e]
- Updated dependencies [6a1bedc]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/command-sandbox@0.3.0
  - @agentproto/acp@0.9.1

## 2.5.1

### Patch Changes

- 9a5730d: `agent_prompt`/`agent_start` (MCP) now accept the same content-block prompt shape the HTTP `POST /sessions/:id/prompt` route already did (new shared `promptInputSchema`). Print-arm adapters (`@agentproto/driver-agent-cli`) fail loudly with a turn error on non-text blocks instead of silently dropping them. `transcript-writer` materializes inline-bytes blocks (pasted images) into a content-addressed attachment store, and a new `GET /sessions/:id/attachments/:filename` route reads one back (new `AttachmentEntry`/`mimeTypeForExtension`/`sessionAttachmentsDir` exports).
  - @agentproto/acp@0.9.0

## 2.5.0

### Minor Changes

- dc87d79: Track claude-code's background-task wake instead of dropping it
- 583ee19: Live-session teardown fixes: `DELETE /sessions/:id` (and `registry.forget`) now tears a still-running session down through the full kill teardown (adapter close, PTY/child SIGTERM, `session:exited` emit) before dropping the row, returning an additive `killed` field; adapter closes in the agent CLI now terminate the whole child process tree (SIGTERM → grace period → SIGKILL) so `npx` wrappers, MCP servers, and headless Chrome can no longer outlive the session.

### Patch Changes

- 8c74864: stdio MCP-server entries now carry `args` and `env` end to end: the ACP schema, runtime tool/HTTP parsing, spawn and restart mount builders, the file-based config converter, and the VS Code client type all forward them instead of silently dropping them. The local-browser plugin additionally exports headless per-session browser helpers (`ensureChromeDevtoolsMcp`, `resolveChrome`, `buildHeadlessBrowserMcpEntry`, …) and `installChromeMcp` gains generic `pkg`/`binName` options.
- c9e8318: F34b: exec a pinned `npx -y pkg@x.y.z` adapter's cached bin directly instead of paying `npm exec`'s tree scans and locks (fail-closed to a plain npx spawn otherwise), and mark a running workflow agent step whose session is still booting as `phase: "spawning"` in `workflow_status` until its session id attaches.
- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [7d825ff]
- Updated dependencies [535779b]
- Updated dependencies [476b1ca]
- Updated dependencies [5f0f9d1]
  - @agentproto/acp@0.9.0

## 2.4.4

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/acp@0.8.2

## 2.4.3

### Patch Changes

- Updated dependencies [fee0522]
  - @agentproto/command-sandbox@0.2.2

## 2.4.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/acp@0.8.1
  - @agentproto/command-sandbox@0.2.1
  - @agentproto/define-doctype@0.1.2

## 2.4.1

### Patch Changes

- Updated dependencies [0012980]
  - @agentproto/acp@0.8.0
  - @agentproto/command-sandbox@0.2.0
  - @agentproto/define-doctype@0.1.1

## 2.4.0

### Minor Changes

- dfda0b1: Fix spawn ENOENT on launchd daemons: resolve npx/npm to sibling binaries, ensure exec dir on child PATH, and disambiguate missing cwd from missing binary in error messages.
- 12bb9e8: Add support for tracking model switches sent as ordinary prompts. Introduces an optional `activeModel` field to `SessionDescriptor` that captures the model believed to be running after a live switch, distinct from `model` (the requested/spawn-time value). The daemon learns switches from two paths: (1) a successful `setModel` call (verified, mirrors `model`), or (2) a `/model <id>` command sent as a plain conversational prompt followed by an adapter acknowledgement (unverified, advisory only — for UI display, never billing). Exports `isModelSwitchAcknowledgement()` and `parseModelSwitchCommand()` from agent-cli for reuse across both paths. VS Code's composer chip now renders "requested → active" when they diverge.

### Patch Changes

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

- Updated dependencies [f0c51a7]
  - @agentproto/acp@0.7.3

## 2.3.1

### Patch Changes

- 76f2c78: Multi-surface external subscriptions — one adapter can now declare BOTH a Claude and a ChatGPT native OAuth login, so mastracode/opencode's subscription eligibility no longer forces an anthropic-or-openai choice. `authSubscription` accepts a single surface (unchanged) OR an array of surfaces, one per billing provider; two entries claiming the same provider scope (or two unscoped entries) are rejected at manifest-validation time rather than resolved arbitrarily at spawn time. The runtime's old `subscriptionAppliesTo` boolean predicate is replaced by `subscriptionSurfaceFor`, which resolves the MATCHING surface for a spawn's resolved provider — used by `resolveAuthSpec` and the three mirrored direct-methods projections (`session-spawn.ts`, `session-restart-core.ts`, `catalog-models.ts`) so they stay in lockstep. `verifyLocalLoginPresent` now takes an optional provision-recipe `methodId` (convention `<provider>-oauth`) so a multi-surface spawn verifies the RIGHT login file instead of always checking the recipe's default method. mastracode declares both `{external: true, provider: "anthropic"}` and `{external: true, provider: "openai"}` — its ChatGPT login (`openaiCodexOAuthProvider`) is stored in its own auth.json under the key `openai-codex`, verified live. opencode declares the same pair: its ChatGPT OAuth login was reverse-engineered from the shipped binary (no OSS source available for this build) and is keyed under the SAME `openai` provider id its API-key flow already uses — there is no separate "chatgpt" key, confirmed by tracing the binary's generic `Cli.providers.login` → `Auth.set(provider.id, …)` write path. Both adapters' provision recipes gained an `openai-oauth` method alongside the existing `anthropic-oauth` one.
- 64088e0: Refuse to run a derived-from-model adapter on its default model when the requested model was not applied. Launching opencode with an id its server can't resolve (e.g. a claude-code-style `…@openrouter` suffix) used to warn on the daemon's stderr and silently run — and bill — the server's default `anthropic/claude-sonnet-4-5` instead; hermes had the same hole one strategy over (its spawn-time `/model <id>` control turn's result was ignored), and jcode a protocol over (its CLI silently falls back to its own default on an unknown `--model` id — observed live: `--model totally-bogus-xyz` → started on `gpt-5.6-sol`/OpenAI). Three guards now share one contract for `routeSelection:"derived-from-model"` adapters: the ACP client records a connect-time model rejection structurally (`AcpClientSession.modelApplyRejection`) and the driver refuses the spawn on a rejected `set_config_option` (opencode-style `apply:"config"`) or an unacknowledged/failed `/model` control turn (hermes-style `apply:"command"`); the print arm aborts a turn whose jcode-ndjson `start` line reports a model contradicting the requested one (basename compare, `@route`-suffix/`provider/`-prefix tolerant). Every refusal names the requested id and the concrete reason. Free/fixed-routing adapters keep the agentproto#186 warn-and-continue behavior unchanged; pi errors properly on its own (`Model not found`) and needs no guard.
- e3ad769: Claude subscription on pi/opencode/mastracode — each through the door that actually exists — and honest subscription eligibility everywhere. The runtime assumed "Anthropic OATs work as API keys" for every model-derived adapter and silently injected the subscription OAuth token into `ANTHROPIC_API_KEY`, where Anthropic's edge rejects it as an invalid key after the session is live (observed on opencode: "Internal error: API key is invalid"). Subscription support now requires an explicit, provider-matching `authSubscription` surface, shared across all four eligibility/resolution sites via one `subscriptionAppliesTo` predicate. pi declares its documented bearer env (`ANTHROPIC_OAUTH_TOKEN`, scoped `provider: "anthropic"`) so a Claude subscription profile runs pi's anthropic models natively. opencode and mastracode declare `external` anthropic-scoped subscriptions — each CLI's OWN Claude Pro/Max OAuth login (`opencode auth login`; mastracode's `/login`), backed by new `opencode`/`mastracode` provision recipes pointing at each CLI's auth store: the runtime verifies the login is present (fail-loud), injects nothing, and scrubs the api-key vars so a leftover key can't override it. Adapters/models with no matching surface fail fast at spawn with an actionable message instead of failing opaquely upstream, and the catalog stops advertising subscription profiles as runnable on them.
- Updated dependencies [64088e0]
- Updated dependencies [baf8570]
  - @agentproto/acp@0.7.2

## 2.3.0

### Minor Changes

- 27a22ca: Persistent per-session isolated adapter config directories to enable native resume after adapter respawns.

  Previously, the isolated `CLAUDE_CONFIG_DIR` was a throwaway mkdtemp recreated on every spawn. This meant the SDK's conversation store (projects/<cwd-slug>/<uuid>.jsonl) was lost on respawn, causing resumeSessionId to degrade to a digest fallback every time an adapter process was reaped and restarted.

  The fix introduces `SessionDescriptor.adapterConfigDir` to persist the config location across respawns, keyed by the first session id in a lineage (`~/.agentproto/adapter-config/<sessionId>`). The runtime threads this through all spawn paths (agent_start, session_restart, lazy resume, cron, judges, webhooks, workflow steps), and the driver preserves the SDK's own state when reusing a persistent dir while always re-asserting `mcpServers: {}` to prevent ambient leaks from mid-session `claude mcp add` commands.

  Backward compatible: legacy rows without the new field keep today's digest-fallback behavior.

- cbe11c2: Fix jcode print arm: add `--ndjson` output format and move `run` subcommand to `bin_args` so composed flags land after it (not before). Add comprehensive jcode NDJSON event mapper with full test coverage. Implement fail-fast TTY handling for interactive setup steps: refuse pre-spawn when stdin is not a TTY, return distinct `EXIT_SETUP_NEEDS_TTY (78)` to surface the condition separately from real failures. Add `needsInteractiveSetup` flag to `AdapterInstallResult` and VS Code install action to offer "Open Setup Terminal" for TTY-blocked installs.

### Patch Changes

- ce7cbb7: Append actionable PATH hint when spawn fails with ENOENT, helping users diagnose daemon environment issues.

## 2.2.2

### Patch Changes

- bf3407e: Fix unhandled ChildProcess 'error' events that crash the daemon on spawn failures (e.g., bad binary, missing PATH entry). Resolve "node" binary to process.execPath to sidestep PATH lookup issues in minimal launchd environments. Convert spawn errors to rejected promises instead of unhandled exceptions.
- 82ca9e6: Fix daemon crash from unhandled spawn errors and PATH-based node resolution issues:
  - Add error event listeners to spawn processes to prevent unhandled exceptions from crashing the daemon
  - Resolve `bin: "node"` in agent CLI definitions to `process.execPath` instead of relying on PATH lookup, preventing failures in launchd environments with minimal PATH
  - Fix auth method availability detection for models with `modelDerivedApiKey` by checking both `authSubscription` and `modelDerivedApiKey` for oauth-bearer eligibility
  - Improve test mocks to properly emit spawn events, enabling proper coverage of spawn failure scenarios

- Updated dependencies [b5ec52b]
  - @agentproto/acp@0.7.1

## 2.2.1

### Patch Changes

- 08bcd4a: Fix: Always suppress attribution (PR footer / commit trailer) in isolated agent-cli spawns, preventing settings leakage from operator's global configuration. Isolated processes now receive an explicit empty `attribution` configuration to close the ambient-leak surface.

## 2.2.0

### Minor Changes

- 3e187e5: Add Google Antigravity adapter and extend print-arm event mapper.
  - **New adapter: @agentproto/adapter-antigravity** — AIP-45 print/headless adapter for Google Antigravity's `agy` CLI (a multi-model coding agent supporting Gemini, Claude, GPT-OSS). Includes auth documentation (OS keyring + Google Sign-In), sandbox policy, and model/option configuration.
  - **Print-arm event mapper extension** — Added `antigravity-stream-json` event schema handler to support `agy`'s custom wire-event taxonomy (discriminated by `event` field, nested `conversation_id`, incremental `text_delta` fragments). The mapper handles text streaming, tool calls, tool errors, usage tracking, and session resumption via `--conversation <id>`. Supports single wire lines that fan out to multiple StreamEvents (e.g., a tool step's terminal DONE carries both call and result).
  - **Type safety** — Introduced `PrintEventSchema` type to union all supported event taxonomies; updated Zod schema validation to include `antigravity-stream-json`.
  - **Catalog entries** — Added antigravity to the CLI adapter catalog; also included two new ACP generic agents (Mistral Vibe, Kimi CLI) with their VS Code lettermark overrides.

### Patch Changes

- 492240c: Fix: unconditionally isolate CLAUDE_CONFIG_DIR for all claude-code spawns to prevent inheritance of ambient global MCP server configuration. Previously only isolated when a permission mode was explicitly requested, leading to production incidents where unscoped workers could self-spawn uncontrolled child sessions through circular MCP references. Now every claude-code spawn gets an isolated temporary config directory with explicit empty mcpServers, preventing the SDK from loading real ~/.claude.json. The permission-mode settings.json file write remains conditional on whether a mode was requested.

## 2.1.0

### Minor Changes

- c506d87: Extract OS-level process confinement (macOS Seatbelt / Linux bubblewrap) into shared `@agentproto/command-sandbox` package to resolve circular dependency, enabling both `command_execute` tool and adapter child processes to use identical backends. Add `extraWritePaths` support for write-capable directories (e.g., toolchain self-managed installs), and empirically-validated metadata-only `$HOME` allow for npm/npx compatibility. Apply confinement to agent-cli spawns in both ACP/MCP and print-protocol arms.
- 392021a: Add config-file surface and `agent_start` MCP exposure for adapter-spawn command sandboxing (PR 6b continuation):
  - **Config-file surface**: New `.agentproto/command-sandbox.json` `adapterSpawn` key (distinct from `command_execute`'s top-level `mode`) with separate env-var escape hatch (`AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE`) to control adapter-spawn confinement persistently, justifying explicit opt-in due to larger blast radius.
  - **MCP exposure**: `commandSandbox?: "off" | "workspace" | "strict"` added to `agent_start` schema; forwarded through runtime and driver layers.
  - **Bug fix**: `serve.ts` was silently dropping `commandSandbox` from the opts destructure; fixed by including it in the spread and adding the type to `AgentAdapterResolver.startSession`.
  - **Credential access gap** (PR 6a follow-up): Added read-only paths to adapter-spawn defaults (`~/.gitconfig`, `~/.config/git`, `~/.config/gh`, `~/Library/Keychains`) fixing `git ls-remote` and `gh auth status` failures under `workspace` mode confinement.
  - **Async change**: `wrapAgentCliSpawn()` now async to support config-file loading; all callers updated.

  Backwards compatible: default behavior unchanged when no config and no explicit mode.

- 3865de6: Add file-based ("external") subscription login support for Codex and future adapters (Gemini). File-based subscriptions have the CLI read its own login file (~/.codex/auth.json), so the daemon injects NOTHING and only scrubs conflicting api-key environment variables, maintaining the money-safety invariant that no OAuth bearer is ever written to an api-key channel.

  Includes:
  - New `authSubscription: { external: true }` shape in adapter manifests for CLI-resident login files
  - `verifyLocalLoginPresent()` function to fail-loud on missing external login before spawn
  - Comprehensive test coverage for both profile-based and config-based spawn paths
  - VSCode UI integration for "Use my existing Codex login" option
  - Documentation explaining both bearer-injection (Claude Code) and file-based (Codex/Gemini) shapes

- 5643cb6: Export `createArmSessionControls` to enable hosts that build their own `AgentCliRuntimeSession` over alternative transports (e.g., e2b sandbox, remote daemon) to reuse the live-session control surface and capability read-surface members without hand-copying and drifting on future interface changes.
- 42f1217: Fix routing and credential injection for gateway-routed adapters (D1-D5)
  - D1: Base URL injection gate — skip gateway baseUrl for derived-from-model adapters (hermes); fail loud when adapter can neither accept baseUrl nor derive its route
  - D2: Wire model form — generalized stripFixedNativeVendor for fixed-provider adapters (codex/openai, codex/gpt-5 not openai/gpt-5)
  - D3: Model-derived provider precedence — adapter-declared modelProviders wins over global catalog routing (pi bills kimi via moonshot, not openrouter)
  - D4: Gateway credential injection — resolveAuthSpec honors adapter-declared gatewayAuth.setEnv instead of preset keyEnv (claude-sdk reads ANTHROPIC_AUTH_TOKEN, not OPENROUTER_API_KEY)
  - D5: LLM endpoint adoption — status report never contradicts (running:false, healthy:true); adopt external healthy endpoints as owner:external with probed model list

  New exports: LlmEndpointStatusReport, stripFixedNativeVendor, routeSelection in AgentAdapterResolver.

### Patch Changes

- c736c02: Dissociate auth profiles from routers/gateways and harness adapters. Session descriptors now carry explicit `harness`, `model`, `route`, and `accessProfile` identity. Runtime resolver derives api-key auth from the model and gateway route, injecting `base_url` + credential env without adapter hard-coding. Add native Moonshot support to `pi`, decouple `claude-sdk` from hard-coded gateway modes, and register a local `llm-endpoint` preset.
- 8367648: apply decomposed posture and context-profile axes at agent spawn
- 93e6309: Declare MastraCode's model-derived api-key auth contract and enforce it in catalog/session eligibility.
  - `@agentproto/adapter-mastracode`: adds `modelDerivedApiKey: true` so the runtime knows its direct-route API keys derive from the chosen model; the capability strategy now reports each provider's wire protocol (`apiMode`) and never claims subscription support.
  - `@agentproto/driver-agent-cli`: accepts `modelDerivedApiKey` in the AIP-45 manifest schema.
  - `@agentproto/runtime`: `buildCatalogModels` now includes api-key profiles for adapters that declare `modelDerivedApiKey`, matching `spawnEligibilityManifest`.
  - `agentproto-vscode`: Configuration Lab surfaces the corrected MastraCode eligibility (api-key profiles only; no Anthropic subscription defaults).

- 4542ca3: Curate OpenAI gpt-5.6 series (luna, sol) into claude-code and claude-sdk with `@openrouter` suffix, allowing Anthropic-native adapters to spawn these models via OpenRouter gateway. Refine auth-engagement logic to detect resolver-coupled gateway routes via `baseUrl` field in `ResolvedAuthSpec`, ensuring credentials are injected for runtime-resolved routes while protecting against native-credential leaks on manually-configured base_urls. Add comprehensive P0 test validating credential injection, base_url preservation, and scrubbing of conflicting provider vars.
- c064bc7: Migrate Codex adapter to maintained `@agentclientprotocol/codex-acp` bridge: removed fixed model defaults, switched model delivery from CLI args to ACP session config, changed model option from enum to dynamic string type. Simplified runtime to treat Codex generically (no special auth-awareness); removed `detectCodexAuthMode()` and related detection logic. Updated all test fixtures and documentation references.
- 4832ced: Terminal restart fidelity: route-aware launch config, native terminal resume capability, and resume honesty.
  - Extracts `buildRouteAwareLaunchConfig` so fresh spawn and restart inject `base_url` identically; derived-from-model adapters (e.g. hermes) no longer receive an unsupported `options.base_url`.
  - Adds `capabilities.nativeTerminalResume` to the agent-cli manifest schema and stamps it on session descriptors; `pty-native` restart is now an explicit capability, not implied by ACP resumability.
  - Preserves auth profile, route, model, posture, effort, and effective environment across restarts; wire model strips catalog `@route` suffixes and fixed-provider native vendor prefixes.
  - Resume-honesty fix: adapters declaring `resumable: false` degrade to a flagged fresh spawn instead of a phantom ACP resume.

- Updated dependencies [5ba2032]
- Updated dependencies [c506d87]
- Updated dependencies [392021a]
- Updated dependencies [b3e1648]
  - @agentproto/acp@0.7.0
  - @agentproto/command-sandbox@0.2.0

## 2.0.1

### Patch Changes

- cc00682: Skip codex -c model= override on ChatGPT-account auth
  - @agentproto/acp@0.6.0

## 2.0.0

### Major Changes

- 92c1c51: Narrow AgentCliMode.kind to "context"; drop posture/route modes from claude-code, codex, opencode

### Minor Changes

- b16bb83: Add SessionConfig axes type + decomposeMode/composeMode shim (SPEC §3.1)
- a021138: Add ACP capability read-surface (configOptions/modes) and live setSessionMode
- 48c55d5: Add live effort + live posture verbs and a model↔route switch guard

### Patch Changes

- 1411e36: Don't engage native Anthropic billing-auth when a gateway base_url is set without an auth_token
- 9fab1ad: Fix mastracode print-arm text extraction for {format,parts} content shape
- Updated dependencies [a021138]
  - @agentproto/acp@0.6.0

## 1.2.0

### Minor Changes

- 68d3093: Add models.apply:"arg" for CLI-argument model selection; fix codex-acp model spawn crash

### Patch Changes

- dd3386d: Fix session.cancel() to delegate to arm.cancel(turnId) instead of aborting the connection-level controller
- 2f8ba2d: Stop misdirecting zero-credential agent-cli users to buy a subscription

## 1.1.0

### Minor Changes

- 9cec8c5: Add structured models.allowed entries to fix gateway model mode binding in VS Code picker

### Patch Changes

- 8d73291: Fix permission-mode test env leak by isolating CLAUDE_CONFIG_DIR in beforeEach/afterEach

## 1.0.0

### Major Changes

- c036f59: Explicit credential selection + verifiable auth mode for claude-code spawns

### Minor Changes

- 049c2fe: Add generic ACP agent support: curated catalog, config-defined agents, acp verb
- 0ea6fc1: Add cross-session permission-hold inbox: permissions ls|approve|deny, MCP tools, REST routes
- 386a573: Add deterministic auth spawn mode (subscription vs api-key) for claude-code
- d425044: Add catalog-sourced billing-credential resolver for all adapters

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- 76747fc: fix(claude-code): subscription auth injects CLAUDE_CODE_OAUTH_TOKEN, not ANTHROPIC_AUTH_TOKEN
- 2d94149: Fix gateway auth collision, adapter cache invalidation, and proxy model alias override
- Updated dependencies [7b53b8c]
- Updated dependencies [0ea6fc1]
- Updated dependencies [6d4aa4b]
- Updated dependencies [60792f1]
- Updated dependencies [8a4d5d5]
- Updated dependencies [a32bb69]
- Updated dependencies [c8198c6]
  - @agentproto/acp@0.5.0
  - @agentproto/define-doctype@0.1.1

## 0.4.0

### Minor Changes

- 6b8b023: Add bin_args_prepend, plumb options map, and declare lean modes on agent-CLI adapters
- 7142f1c: Add per-mode support status (active|noop|planned) to AIP-45 agent-CLI manifest
- 3a76562: Add models.deny to agent-CLI manifest; reserve Anthropic for claude-code
- a28bebc: Add provider-presets catalog listing and AIP-45 presets manifest field

### Patch Changes

- 6f867e1: Fix print-arm ENOBUFS crash by draining stdout independently of downstream
- 6c83622: Emit usage_update transcript events for hermes and mastracode adapters
- b65ca15: Fix opencode adapter crash when mode/model set via ACP config, not CLI flags
- 7f8b45a: Export missing AgentCliPresetDeclaration type from package index
- Updated dependencies [80ca385]
- Updated dependencies [6a5c41c]
- Updated dependencies [fdb8ea1]
- Updated dependencies [b65ca15]
  - @agentproto/acp@0.4.0

## 0.3.0

### Minor Changes

- 06132bc: Implement the AIP-45 `protocol: "proprietary"` arm end to end: `createProprietaryProtocolArm` now dynamic-loads an adapter's `createAgentCliClient` factory and `createAgentCliRuntime` skips the subprocess spawn for it. Ship `@agentproto/adapter-mastracode-inprocess`, a new adapter driving Mastra Code in-process via its SDK (`createMastraCode` + `runMC`) instead of spawning the CLI, with a composite `resourceId:threadId` session id that verifiably survives a process restart. Register the new `mastracode-inprocess` slug in the CLI's adapter catalog.

  Fix `resolveAdapter` to rewrite a `protocol: "proprietary"` handle's `adapter` field to a fully-resolved absolute path before handing it off — `createProprietaryProtocolArm` re-imports that field a second time from `@agentproto/driver-agent-cli`'s own module location (which deliberately depends on no specific adapter), so a bare package-name specifier that resolved fine during discovery could fail to resolve at session-start. Applies to every proprietary adapter, not just this one.

- 2d1434a: Add mastra-jsonl print-arm schema, AgentCliPrintConfig, and adapter-mastracode
- 83aa850: Add session liveness tracking: pid, lastActivityAt, processAlive on SessionDescriptor
- 872226b: Add per-turn silence watchdog to ACP client to fix hermes hang-without-turn-end
- 06132bc: Implement AIP-45 proprietary protocol arm; ship adapter-mastracode-inprocess

### Patch Changes

- 1bf295b: Fix claude-code plan/accept-edits/bypass-permissions modes via CLAUDE_CONFIG_DIR override
- 78d09e6: Fix plan-mode sessions silently auto-approving their own exit-plan-mode escalation
- 559cff3: Fix mastracode print arm: wrong flag, fragile thread capture, mismarked resume
- c2b6779: Fix mcpServers/orchestrator mounting silently no-op'ing on mastracode and mastracode-inprocess adapters
- e27fc94: Add GET /sessions/:id/events for incremental polling; fix mastra tool_start args
- 837967a: Fix transcript-writer stripping newlines from text-delta/thought events
- Updated dependencies [83aa850]
- Updated dependencies [872226b]
- Updated dependencies [3ab696d]
- Updated dependencies [79a209a]
  - @agentproto/acp@0.3.0

## 0.2.0

### Minor Changes

- adf4583: Add print-arm protocol driver, AIP-52 harness schema, and agentproto SKILL.md
- 5c2063e: Thread mcpServers through spawn to ACP newSession/loadSession; add named Cloudflare tunnel provider
- 0022b2a: Thread mcpServers through spawn to ACP newSession/loadSession (orchestrator WP1)
- 6587000: Honor model and add effort to start_agent_session for claude-code adapter
- 04c9a5a: Add `print` protocol arm: new AgentCliProtocol member, createPrintSession export, skill/ publish

### Patch Changes

- 04c9a5a: Wire `print` protocol arm: add `"print"` to `AgentCliProtocol` + schema enum, short-circuit in `createAgentCliRuntime.start()` to call `createPrintSession` directly (the print arm spawns per-turn, not a long-lived `AgentCliClient`), export `createPrintSession`/`PrintArmOptions` from the package index, and publish the `skill/` directory from `@agentproto/cli`.
- c6a90e2: Fix effort set_config_option rejection swallowed so spawn never fails
- 7542339: Fix hermes model selection (apply:"command") + wait_for_any fast-turn race
- Updated dependencies [c6a90e2]
- Updated dependencies [4baab31]
- Updated dependencies [6587000]
  - @agentproto/acp@0.2.0
