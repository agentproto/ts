# @agentproto/command-sandbox

## 0.7.1

### Patch Changes

- e22e165: Keep sandboxed sessions off the macOS Chrome app. The daemon's Seatbelt profile now refuses to exec the Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium) with "Operation not permitted" instead of letting them abort in `_RegisterApplication` and pop a crash dialog. Adapters that confine their own commands (`ownSandbox`, set for codex) now also get the headless-shell env vars and a short instruction naming the binary to use (run outside the sandbox, since codex's own profile kills even the headless shell), and a warning is logged when no `chrome-headless-shell` is installed.

  A confined headless-browser session on macOS now mounts `chrome-headless-shell` instead of system Chrome, which the profile refuses.

## 0.7.0

### Minor Changes

- 85b48b6: App sessions, and the commands they ask the daemon to run, no longer receive the daemon's whole environment. They get a short list of system and network variables, and what the launch sets: an agent keeps the credential chosen for it, or the key of its model's provider when none was chosen. The user's SSH agent is not passed to them. This holds on every machine, also where the operating system offers no confinement. **Behavior change for apps:** an app's agent, or a command it asks for, that relied on another key of the daemon's environment no longer finds it. git runs without the user's global settings in these commands, as in the agent. With `apps.door` on, a session is refused for a local address among what it is given or inherits, not for one elsewhere in the daemon's environment. An app's tools, services and workflow command steps are not affected, nor are the sessions the user starts outside an app.

## 0.6.0

### Minor Changes

- 3287630: A new setting, `apps.door` (off by default, applied when the daemon restarts), gives each session of an app an access to the daemon of its own.

  - The session gets a fresh local address and a secret for each start. Both end with the session, its program or the daemon, and a restarted session gets new ones.
  - Through it the session is offered a short list of tools, and only for its own app.
  - The other network addresses of this machine are closed to the session and to the commands it runs. A session that cannot be closed this way (no sandbox for it, a harness that cannot do it such as OpenCode, which talks to a local server of its own, or a proxy or a model served on this machine, also when the daemon's own environment names it) does not start.
  - `@agentproto/command-sandbox`: zones accept `localPorts`, the only ports of this machine a confined program may reach. It needs the macOS sandbox; elsewhere the call is refused unless the network is closed.
  - With it on, the daemon does no pull request, workflow run or git status lookup for such a session.

  With the setting off, nothing changes.

### Patch Changes

- 7243309: On macOS, a session of an app can no longer ask the system to open a file, a page or an application (`open`), nor send messages to other applications (AppleScript). An agent that needs the user to see a page gives its address instead. The checkpoint of such a session has no git status. Sessions that belong to no app are unchanged.
- 09f76cb: A session of an app can no longer ask the daemon for what would act outside the app. The daemon judges each call from the session itself; sessions that belong to no app are unchanged.

  - Refused: `config_set`; installing, updating or removing an app (`app_install`, `app_apply`, `app_resync`, `app_unapply`, `app_uninstall`, `app_data_purge`, `app_data_relocate`) or a harness; `mcp_import` and `skill_import`; what runs a command or starts an agent outside the app (`sandbox_exec`, `review_run`, `decision_run_review`, `decision_stage_escalate`, `policy_attach`, `policy_ack`, `llm_endpoint_start`, `inbound_watcher_start`, `terminal_start`, `terminal_input`, `created_tool_call`); `mcp_app_tool_call`; `session_migrate` and `session_continue_interrupted`; what opens the daemon to someone else (`remote_enable`, `tunnel_create`, `app_tunnel`, `pair_offer`, `pair_confirm`, `join_token_create`, `device_offer`, `app_link_mint`); `conversation_export` and `conversation_locate`; the `desktop_conversation_*` tools; the `*_driver` tools; and `maintain_run` (except for the maintenance app shipped with the daemon: a copy installed from another directory is refused too).
  - `workflow_run_file` runs only the workflows the app declares in its manifest. A run started by a session of an app belongs to that app, and every tool that takes a `runId` (and `workflow_list`) only reaches that app's runs. A run of an app that is no longer installed cannot be retried.
  - Cron jobs made by a session of an app cannot run a command, and the agents they start are held in the app's directories. They cannot start a workflow: such a job must be replaced by one that starts an agent. Such a session only sees, changes, fires or deletes its own app's jobs. This also applies to jobs that already exist. The app is recorded on the job, so it holds after the session's record is erased; a job made earlier by a session whose record is gone no longer runs and must be created again.
  - `app_run` only runs the session's own app, and `app_status` and `app_stop` only reach that app's runs. `app_run`, `workflow_start` and `workflow_run_file` accept only a `cwd` the session can read, `workflow_start` only an `appRunId` of the app, and `workflow_publish` only a destination it can write.
  - `agent_start`, called by the session or by one of its cron jobs, accepts only sessions of the app where it names one (`parentSessionId`, `succeeds`, `resumeSessionId`, `resumeFrom`, `attach`), by their id. An agent started by a cron job always has the app recorded on the job.
  - The tools that run a conversation between agents (`conversation_open`, `conversation_run`, `conversation_turn`, `conversation_status`, `conversation_cancel`, `conversation_close`) only reach the ones sessions of the app started. One started before this version is reached by the user's own sessions only.
  - `session_rename`, `session_set_pinned`, `session_unarchive`, `session_mark_completed`, `session_queue_promote`, `session_role_refresh`, `session_role_watch`, `session_artifact_add` and `session_artifact_pin` only change sessions of the app, named by their id.
  - `fetch_page` reads public addresses only for these sessions, redirects included.
  - The daemon's own directory is closed to these sessions wherever it is, also when it, or a directory in it, is a link to another disk. Only the programs and settings an agent needs to start are read there, and the session's own directories.
  - A workflow run records the app of the session that started it (`RunLauncher.appBoundary`), so its tool steps stay judged for that app for as long as the run lives.

  The page of an app still calls the tools its `ui.tools` lists.

  The other session tools, `conversation_read` included, are not scoped by this change.

  A workflow run started from a file belongs to the app that declares that file, also when two installed apps have a workflow of the same id: its agents are then held in that app's directories, and its default `cwd` is the app's.

  An A2A task whose session ended without finishing a turn is now reported failed, not completed.

  The address check of outgoing webhooks is stricter.

## 0.5.0

### Minor Changes

- 956923a: `agent_start` takes `commandSandboxUnreadable`, a list of absolute (or `~/`) paths a confined session may neither read nor write.

  By default a confined session can read `~/Library/Keychains` and `~/.config/gh` (the built-in toolchain reads that let a push use the machine's git and GitHub credentials). The new field closes any paths, those two included, as the last rule of the profile, so no default grant, `extraReadPaths` or `extraWritePaths` re-opens them. A path and its symlink target are both closed; a path that does not exist at launch is denied by path on macOS (a file created there later is denied too), while on Linux a missing path is simply not mounted over. Off by default.

  It follows the same rules as `commandSandboxWrites`: a launch request only (no config-file twin the session could rewrite), refused rather than ignored with `commandSandbox: "off"`, with no effective mode, with `sandbox` or `cloud`, or for an adapter that cannot apply it, carried by `session_restart`, `session_continue_fresh` and lazy resume, and echoed as `commandSandboxUnreadable` on the session descriptor only when it was applied. `@agentproto/command-sandbox` also gains `SandboxPolicy.unreadable`, the same mechanism as `zones.unreadable` without zones.

- 956923a: A confined process can no longer rewrite the sandbox config, and a launch can now limit its writes to the workspace.

  Config protection, always on in `workspace` and `strict`: the Seatbelt profile ends with rules that deny modifying, creating, deleting, renaming, chmod-ing or hard-linking `<workspace>/.agentproto/command-sandbox.json`, and deleting or renaming `.agentproto`, the workspace directory and its parents. No `extraWritePaths` grant re-opens them, and the rest of the workspace (including other files in `.agentproto`) stays writable. A workspace whose `.agentproto` or `command-sandbox.json` is a symbolic link that leads nowhere is refused at launch (`SandboxConfigError`) rather than half-protected; with bubblewrap any such link is refused, since a mount cannot protect the link itself. This holds for `command_execute` and for the adapter-spawn confinement, since both read that file. On Linux (bubblewrap) the config directory is bound onto itself with the file read-only on top; for a workspace with no `.agentproto` yet, the launch first creates the empty directory and binds it read-only, so the config file cannot be created there either (the session cannot write other files in that `.agentproto`).

  Write scope, off by default: `agent_start` takes `commandSandboxWrites: "workspace"`. On macOS, `commandSandbox: "workspace"` only closed `$HOME`, so a confined process could still write to another volume or a checkout elsewhere; with the scope, writes are limited to the workspace, the paths the daemon grants the adapter (toolchain caches, its isolated config dir) and the OS temp dirs. Reads are unchanged. Real paths are resolved for the workspace and every grant, so a cache that is a symlink to another volume still works, and a symlink the session creates afterwards does not open anything. The field is a launch request only, with no config-file twin the session could rewrite. It is refused (never ignored) with `commandSandbox: "off"`, with no effective mode, or with `sandbox` / `cloud`, and an unknown value is rejected. The daemon refuses an adapter that cannot apply it. It is echoed as `commandSandboxWrites` on the session descriptor, so a caller can tell it was applied (an older daemon leaves it absent), and it is carried across `session_restart`, `session_continue_fresh` and lazy resume.

## 0.4.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.4.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.4.0

### Minor Changes

- f001d73: The operator can now grant an installed app READ-ONLY access to paths outside its folder with `apps.readGrants` (`{ "<appId>": ["/abs/path"] }`) in `~/.agentproto/config.json`. The grant is hand-edit only (`config_set` refuses it), read at daemon boot, validated (existing absolute path; `/`, `$HOME`, `~/.ssh`, `~/.aws`, `~/.config`, keychains, `.env` files and the daemon workspace are refused) and logged; `app_list` shows `operatorReadGrants`. It is never read from the app manifest, so an app cannot grant itself anything. Secret files inside a granted tree are masked through a new `SandboxZones.unreadable` zone (Seatbelt deny emitted last, bubblewrap `/dev/null` or tmpfs overlay). With no grant, behavior is unchanged.

## 0.3.2

### Patch Changes

- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.

## 0.3.1

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.3.0

### Minor Changes

- 6a1bedc: App-spawned sessions (`app_run`, and workflow agent steps whose workflow carries an `appId`) now get filesystem zones: the installed app source is read-only, the run workspace and app `data/` dir are writable, everything else is denied. Enforced on the daemon's own file/command tools always; on the harness's native tools (claude-code) via `@agentproto/command-sandbox` zoned mode plus host `CLAUDE.md`/`AGENTS.md` exclusion when the adapter and OS sandbox support it. Apps opt into `boundaries: { enforce: "required" }` in `defineApp`/`APP.md` to refuse a spawn instead of silently downgrading when native enforcement isn't available.

## 0.2.2

### Patch Changes

- fee0522: Test-only: add runtime capability probes (Seatbelt nesting, loopback bind) so environment-dependent suites skip with a clear reason instead of failing in confined environments.

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.2.0

### Minor Changes

- c506d87: Extract OS-level process confinement (macOS Seatbelt / Linux bubblewrap) into shared `@agentproto/command-sandbox` package to resolve circular dependency, enabling both `command_execute` tool and adapter child processes to use identical backends. Add `extraWritePaths` support for write-capable directories (e.g., toolchain self-managed installs), and empirically-validated metadata-only `$HOME` allow for npm/npx compatibility. Apply confinement to agent-cli spawns in both ACP/MCP and print-protocol arms.
- 392021a: Add config-file surface and `agent_start` MCP exposure for adapter-spawn command sandboxing (PR 6b continuation):
  - **Config-file surface**: New `.agentproto/command-sandbox.json` `adapterSpawn` key (distinct from `command_execute`'s top-level `mode`) with separate env-var escape hatch (`AGENTPROTO_ADAPTER_COMMAND_SANDBOX_MODE`) to control adapter-spawn confinement persistently, justifying explicit opt-in due to larger blast radius.
  - **MCP exposure**: `commandSandbox?: "off" | "workspace" | "strict"` added to `agent_start` schema; forwarded through runtime and driver layers.
  - **Bug fix**: `serve.ts` was silently dropping `commandSandbox` from the opts destructure; fixed by including it in the spread and adding the type to `AgentAdapterResolver.startSession`.
  - **Credential access gap** (PR 6a follow-up): Added read-only paths to adapter-spawn defaults (`~/.gitconfig`, `~/.config/git`, `~/.config/gh`, `~/Library/Keychains`) fixing `git ls-remote` and `gh auth status` failures under `workspace` mode confinement.
  - **Async change**: `wrapAgentCliSpawn()` now async to support config-file loading; all callers updated.

  Backwards compatible: default behavior unchanged when no config and no explicit mode.
