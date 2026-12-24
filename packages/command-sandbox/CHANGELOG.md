# @agentproto/command-sandbox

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
