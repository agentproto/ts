# @agentproto/adapter-opencode

## 1.15.2

### Patch Changes

- 9dfc93a: Bump the opencode adapter pin to `@opencode/cli` 2.7.0, and record that running without built-in tools was proven on that version. Re-measure the built-in agents permission table on 2.7.0 (`explore` also allows `execute`; `plan` also denies `opencode_api`) so `OPENCODE_BUILTIN_VERSION` follows the pin.
- Updated dependencies [9dfc93a]
- Updated dependencies [81e4ee5]
- Updated dependencies [8370638]
- Updated dependencies [df40741]
- Updated dependencies [ae4e156]
- Updated dependencies [efe3afa]
- Updated dependencies [f4bac7b]
- Updated dependencies [acecea5]
- Updated dependencies [b65741a]
- Updated dependencies [76a6214]
- Updated dependencies [9e39c3f]
- Updated dependencies [0af3623]
- Updated dependencies [bc5b2d8]
- Updated dependencies [4119b17]
- Updated dependencies [ad8f80d]
- Updated dependencies [4f277bd]
- Updated dependencies [7be7c77]
- Updated dependencies [415e1d1]
- Updated dependencies [820f261]
- Updated dependencies [c96b589]
- Updated dependencies [95c5305]
- Updated dependencies [61731b2]
- Updated dependencies [4e6578a]
- Updated dependencies [e22e165]
  - @agentproto/harness@4.10.0
  - @agentproto/auth@2.5.0
  - @agentproto/provider-kit@0.9.1
  - @agentproto/model-catalog@0.23.0

## 1.15.1

### Patch Changes

- 02533bd: One state per account, login and quota together: `ok`, `expiring`, `exhausted`, `probing`, `login_required` (expired, missing or rejected) or `unknown`. `account_health_list` and `agentproto accounts health` show it for every enabled auth profile, and the daemon announces each change once as an `account.state` event on `/events`.

  A stored login that cannot be read right now (a locked keychain) is `unknown`, no longer `expired`: `inspect` marks it `undetermined`. `agentproto auth connect` now recognises a daemon that has no login route and says to update it.

  The macOS keychain source of a recipe is read without blocking the process, within 15 seconds; past that it is unreadable, not absent.

- Updated dependencies [02533bd]
- Updated dependencies [ca53b80]
- Updated dependencies [86a79f0]
- Updated dependencies [657d209]
- Updated dependencies [10551af]
- Updated dependencies [ecc7b39]
- Updated dependencies [0299a1a]
- Updated dependencies [e27cbea]
- Updated dependencies [e27cbea]
  - @agentproto/auth@2.4.0
  - @agentproto/model-catalog@0.22.2
  - @agentproto/harness@4.9.0

## 1.15.0

### Minor Changes

- 632c447: OpenCode now starts in an app's session on a machine where it never ran: it gets its own cache, settings, data and state directories in the session's directory. **Behavior change:** the user's own OpenCode settings and login are no longer used by app sessions. A session that has no API key, free model or provider of its own is refused before it starts, with the command that adds a key. Sessions the user starts are not affected. Adapters declare this with the new optional `appSessionHome` field.

### Patch Changes

- Updated dependencies [85b48b6]
- Updated dependencies [79f2be7]
- Updated dependencies [fae136d]
- Updated dependencies [d900260]
- Updated dependencies [632c447]
- Updated dependencies [16ee026]
  - @agentproto/harness@4.8.0
  - @agentproto/model-catalog@0.22.1
  - @agentproto/auth@2.3.1

## 1.14.0

### Minor Changes

- dba8709: An agent card can now say that its agent has none of the coding agent's built-in tools, only the daemon tools it lists: `metadata.agentproto.nativeTools: none`, next to a `tools` list. The daemon starts Claude Code, Codex and OpenCode that way and refuses any harness, or any harness version, that cannot do it (`native_tools_unenforceable`). The setting stays with the session on a restart, a resume, a continuation and a handoff.

### Patch Changes

- 3287630: A new setting, `apps.door` (off by default, applied when the daemon restarts), gives each session of an app an access to the daemon of its own.

  - The session gets a fresh local address and a secret for each start. Both end with the session, its program or the daemon, and a restarted session gets new ones.
  - Through it the session is offered a short list of tools, and only for its own app.
  - The other network addresses of this machine are closed to the session and to the commands it runs. A session that cannot be closed this way (no sandbox for it, a harness that cannot do it such as OpenCode, which talks to a local server of its own, or a proxy or a model served on this machine, also when the daemon's own environment names it) does not start.
  - `@agentproto/command-sandbox`: zones accept `localPorts`, the only ports of this machine a confined program may reach. It needs the macOS sandbox; elsewhere the call is refused unless the network is closed.
  - With it on, the daemon does no pull request, workflow run or git status lookup for such a session.

  With the setting off, nothing changes.

- df8cc7a: A harness launched through a version-pinned `npx` command now runs the copy installed with `npm install -g` when it is that exact version, instead of downloading the package a second time. On a small machine that download could exhaust memory and outlast the start timeout of the first OpenCode session. Any other installed version, and Windows, still go through `npx`.
- Updated dependencies [dba8709]
- Updated dependencies [0a15f7c]
- Updated dependencies [3287630]
- Updated dependencies [e060aed]
- Updated dependencies [f21f816]
- Updated dependencies [053219d]
- Updated dependencies [e47c53b]
- Updated dependencies [cf7e855]
- Updated dependencies [8c234b5]
- Updated dependencies [209fea0]
- Updated dependencies [df8cc7a]
  - @agentproto/harness@4.7.0
  - @agentproto/auth@2.3.0
  - @agentproto/provider-kit@0.9.0
  - @agentproto/model-catalog@0.22.0

## 1.13.0

### Minor Changes

- 4a0f857: Report whether output token counts include reasoning for Claude Code, OpenCode, and Codex. Session usage exposes the corresponding text token count when the split is known.

### Patch Changes

- 01d9736: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- c3568c0: Bump adapter npm pins to the latest minor/patch (smoke tested on the update PR).
- Updated dependencies [237326c]
- Updated dependencies [47e0dfa]
- Updated dependencies [63da4cd]
- Updated dependencies [a86d48d]
- Updated dependencies [ee84c2d]
- Updated dependencies [1ad37c6]
- Updated dependencies [cb85f67]
- Updated dependencies [956923a]
- Updated dependencies [956923a]
- Updated dependencies [f6f924a]
- Updated dependencies [487d507]
- Updated dependencies [20706e9]
- Updated dependencies [76ee4ad]
- Updated dependencies [80acbf9]
- Updated dependencies [8c3fd6d]
- Updated dependencies [35fed47]
- Updated dependencies [0ed85a7]
- Updated dependencies [d49e43b]
- Updated dependencies [a5387e7]
- Updated dependencies [aacd032]
- Updated dependencies [e26a575]
  - @agentproto/harness@4.6.0
  - @agentproto/model-catalog@0.22.0
  - @agentproto/auth@2.2.2

## 1.12.9

### Patch Changes

- Updated dependencies [14fd16d]
- Updated dependencies [c037e3e]
- Updated dependencies [15775c0]
- Updated dependencies [92c7ad7]
  - @agentproto/model-catalog@0.21.0
  - @agentproto/auth@2.2.1
  - @agentproto/harness@4.5.6

## 1.12.8

### Patch Changes

- Updated dependencies [13bf660]
- Updated dependencies [4697000]
  - @agentproto/model-catalog@0.20.0
  - @agentproto/harness@4.5.5

## 1.12.7

### Patch Changes

- 0a6d9f8: Use `@opencode/cli@2.5.1` for OpenCode ACP and OpenCode 2 for native terminal launches. Read usage and transcripts from the OpenCode 2 session tables and retain support for OpenCode 1 transcript databases.

  Set `AGENTPROTO_OPENCODE_BIN` on the daemon host to use an existing OpenCode 2 executable for ACP.

- Updated dependencies [44f0b6c]
- Updated dependencies [1f81d2d]
- Updated dependencies [10f3c9c]
- Updated dependencies [0a6d9f8]
- Updated dependencies [1de6db6]
- Updated dependencies [3de5698]
  - @agentproto/harness@4.5.4
  - @agentproto/model-catalog@0.19.1
  - @agentproto/auth@2.2.0

## 1.12.6

### Patch Changes

- Updated dependencies [47e0e0f]
- Updated dependencies [f14cc9f]
  - @agentproto/model-catalog@0.19.0

## 1.12.5

### Patch Changes

- 9b14e0b: `@agentproto/provider-kit` exports a typed `loadModule(spec, guard)` and a single `openSqlite()` for `node:sqlite`, replacing the per-adapter copies. The shared `WebSocketLike` now accepts the `ws` library and browser sockets directly, so callers no longer cast.

  Type note: the `WebSocketLike` exported by `@agentproto/acp/tunnel` no longer declares `removeEventListener` (the adapter never called it), so a value typed as that interface can no longer call it.

- Updated dependencies [ec159f9]
- Updated dependencies [b5c61ba]
- Updated dependencies [3852d25]
- Updated dependencies [4200dbc]
- Updated dependencies [386d931]
- Updated dependencies [f2a780e]
- Updated dependencies [9b14e0b]
  - @agentproto/model-catalog@0.18.0
  - @agentproto/provider-kit@0.8.0
  - @agentproto/harness@4.5.3

## 1.12.4

### Patch Changes

- Updated dependencies [f6d0d13]
  - @agentproto/model-catalog@0.17.6

## 1.12.3

### Patch Changes

- b37c62f: Widen `check-private-names` to guard operator access-profile names and private
  app names, and neutralize the examples, tests and shipped defaults that leaked
  them. The guard's exception list now also accepts dated entries with a reason,
  for a real functional datum that cannot be renamed.
- Updated dependencies [c64c93a]
- Updated dependencies [d0dd0df]
- Updated dependencies [6feca8c]
  - @agentproto/auth@2.1.4
  - @agentproto/model-catalog@0.17.5
  - @agentproto/harness@4.5.2

## 1.12.2

### Patch Changes

- Updated dependencies [af78dae]
  - @agentproto/model-catalog@0.17.4

## 1.12.1

### Patch Changes

- Updated dependencies [a9c5361]
- Updated dependencies [5a4953d]
  - @agentproto/model-catalog@0.17.3
  - @agentproto/harness@4.5.1

## 1.12.0

### Minor Changes

- e84f1d2: Deliver a mid-turn steer to the opencode harness instead of queueing it until the turn ends. opencode's ACP server does not implement the `_session/steering` extension, but it folds a user message that arrives during a running turn into that turn at its next step: a second `session/prompt` persists the message and the running loop re-reads messages between steps, so it is picked up before the turn ends. A new `concurrentPromptSteering` option on the ACP client (declared as `capabilities.steeringViaConcurrentPrompt` in a harness manifest, opted in by the opencode adapter) makes `steer()` send that concurrent prompt when the extension is absent, and reports the session's `steeringSupported` as true so the daemon's steer path injects rather than parking the message behind the turn. The concurrent prompt is not awaited to completion because the server keeps the joined RPC open until the turn ends; its updates flow into the in-flight turn's iterator. `steer()` still waits a short ack window so a fast rejection of the concurrent prompt reports `unsupported` and the queue remains the fallback. An agent that does not advertise the extension and has not opted in keeps reporting `unsupported`.

### Patch Changes

- b245dbd: e2b sandboxes can receive host files at boot (`config.uploads`, confined to `AGENTPROTO_SANDBOX_UPLOAD_ROOT`) and restart a template-autostarted daemon (`config.restartDaemon`), which the harness conformance suite uses to run a PR's own build in the box. A shared sandbox box is no longer torn down when one of its sessions closes while others still use it (a spawn without a workspace did not join the box's refcount). The opencode `lean` mode's MCP override is now a valid typed entry, so a fresh box no longer logs "Ignoring MCP config entry without type" on every lean spawn.
- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- b609447: reauth: list only the profiles a re-logged-in opencode parent owns, and restore opencode's own active account/org after the login moves it
- Updated dependencies [d257ebc]
- Updated dependencies [0223ee2]
- Updated dependencies [e84f1d2]
- Updated dependencies [ba0bee4]
- Updated dependencies [b609447]
  - @agentproto/harness@4.5.0
  - @agentproto/auth@2.1.3
  - @agentproto/model-catalog@0.17.2

## 1.11.6

### Patch Changes

- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [7b7be14]
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/model-catalog@0.17.1
  - @agentproto/harness@4.4.2
  - @agentproto/auth@2.1.2

## 1.11.5

### Patch Changes

- Updated dependencies [4b307d0]
- Updated dependencies [42ab0c0]
  - @agentproto/auth@2.1.1
  - @agentproto/model-catalog@0.17.0
  - @agentproto/harness@4.4.1

## 1.11.4

### Patch Changes

- Updated dependencies [724c77c]
- Updated dependencies [ad0fe72]
  - @agentproto/harness@4.4.0

## 1.11.3

### Patch Changes

- Updated dependencies [f4a1f64]
  - @agentproto/auth@2.1.0
  - @agentproto/harness@4.3.0

## 1.11.2

### Patch Changes

- Updated dependencies [537e9ef]
- Updated dependencies [d33d2e4]
- Updated dependencies [468cbc4]
  - @agentproto/model-catalog@0.16.2
  - @agentproto/harness@4.2.0

## 1.11.1

### Patch Changes

- Updated dependencies [b84d691]
  - @agentproto/model-catalog@0.16.1

## 1.11.0

### Minor Changes

- fb34c1f: Native-TUI terminal sessions (`claude`, `codex`, `opencode`, `hermes` run in a PTY) now carry model, tokens and cost like agent-cli sessions. Once the PTY is linked to its provider conversation, the daemon polls that harness's own usage journal (Claude Code transcript JSONL, Codex rollout `token_count`, `opencode.db`, hermes `state.db`) and prices the tokens against the model catalog. New `billing` (`subscription` | `api-key` | `free` | `unknown`) and `paidCostUsd` fields keep `costUsd` as the value at API price and report what the account actually pays (0 on a subscription or free model). The Claude Code and OpenCode usage readers also return the session's model.

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- d1b33fa: A session can now change its own model or harness and run its own harness commands.

  - New MCP tool `session_handoff` (callable on the caller itself): hands the work to another model and/or harness. The successor takes the label, parent, children, follows and the declared succession (`succeeds`); the source is closed only after the successor is confirmed running. `context` picks what travels: `handoff-summary` (default; status plus the previous session id and a `transcript_read` pointer), `harness-compact` (native `/compact`, then the model switch) or `none` (model switch in place, no new session). Model policy and auth-profile allow-lists are enforced with an explicit `model_refused`.
  - New MCP tool `session_command_self`: queues a harness slash-command (`/compact`, `/clear`, `/model x`, ...) on the caller's own prompt queue, run when its current turn ends. Gated by an allow-list in the adapter manifest (`capabilities.selfCommands`, config `acpAgents.*.self_commands`; only the confirmed `compact`/`compress`/`model` are declared) and by the commands the harness advertises; `compactRequiresOperator` still applies.

- 069a055: Slim `session_handoff`: no `full-resume` mode, the new-session case reuses `session_continue_fresh`'s path, and every continuation prompt now points at `transcript_read` for the previous session. `harness-compact` is source-less for an operator call (honours `compactRequiresOperator`) and refuses when the harness doesn't advertise the compact command; a self-handoff reports `sourceClosePending`. Adapter manifests declare only the confirmed `selfCommands` (`compact`; hermes `compress`, `model`).
- Updated dependencies [ed6759b]
- Updated dependencies [9c1faeb]
- Updated dependencies [98a217c]
- Updated dependencies [fdb4d55]
- Updated dependencies [8fe3dd3]
- Updated dependencies [0cf4ee3]
- Updated dependencies [5b792bc]
- Updated dependencies [d1b33fa]
  - @agentproto/model-catalog@0.16.0
  - @agentproto/auth@2.0.0
  - @agentproto/harness@4.1.0

## 1.10.1

### Patch Changes

- Updated dependencies [b24f77a]
- Updated dependencies [97f8867]
  - @agentproto/model-catalog@0.15.3

## 1.10.0

### Minor Changes

- f69f42b: Re-authentication is a first-class verb, per PARENT account. `agentproto auth reauth <profile|parent> [--check] [--json]` runs the parent's own login (opencode-console fully; claude-code, codex and gemini by delegating to their CLI, or saying what to run when it cannot be automated), then verifies the result, reports side effects such as a moved active account, and says what it could not check. One reauth fixes every sub-account profile under that parent, and switching sub-account never needs a re-login. `@agentproto/auth` adds the `ReauthAdapter` registry (one small module per source), `deriveAuthState`, `profileAuthStatus` and the `AuthReauthRequiredError` / `reauthHintOf` seam. `auth profile list` and `auth status` show `expiresAt` and a derived `state` (ok | expiring | expired | unknown) read from the parent account, plus the parent id for a sub-account profile, never a token. A spawn that fails because the owning parent's session is expired or missing now names the `agentproto auth reauth ...` command in the message and in `details.reauth`, instead of a bare 403.

### Patch Changes

- 2697735: An `opencode-console` profile now always resolves with the token of the stored console login that owns its sub-account (org), never the active login's. When several logins are stored, ownership is proven from each login's `/api/orgs` (cached per login for 5 minutes, re-checked once before failing) before `/api/config` is called, so a valid login is no longer sent to an org it does not own and answered with a bare 403. New typed errors, both still `SubaccountError`: `OpencodeOrgOwnerNotFoundError` (names the profile, the sub-account and the parent account emails tried, and says the owning login is missing) and `OpencodeAccountExpiredError` (names the expired parent account by email and expiry date). Nothing is written to opencode.db and no token appears in any error.
- Updated dependencies [f69f42b]
- Updated dependencies [5600477]
- Updated dependencies [c6d6c8f]
- Updated dependencies [f001d73]
  - @agentproto/auth@1.5.0
  - @agentproto/model-catalog@0.15.2
  - @agentproto/harness@4.0.0

## 1.9.7

### Patch Changes

- Updated dependencies [1c3c800]
- Updated dependencies [ae6751d]
  - @agentproto/model-catalog@0.15.1
  - @agentproto/harness@3.1.0

## 1.9.6

### Patch Changes

- f99040c: Resolve a pinned opencode console org across every login stored in `opencode.db`, not only the active one. The active login is tried first, expired logins are skipped, a login whose `/api/orgs` call fails does not hide the org held by another, and the final error names the logins tried without their tokens. With a single usable login the behaviour is unchanged.
- c79fa57: `agentproto auth subaccounts list` for the opencode console now also lists the orgs of the other stored logins, not only the active one. A non-active login that is expired or whose `/api/orgs` call fails is skipped; an expired active login still fails the listing.
- f99040c: Resolve a pinned opencode console org across every login stored in `opencode.db`, not only the active one. The active login is tried first, expired logins are skipped, and a failed `/api/orgs` call on one login no longer hides an org held by another; the final error names the logins tried without exposing their tokens.
- Updated dependencies [2d5f4b9]
- Updated dependencies [1b66f60]
- Updated dependencies [7f8bf00]
- Updated dependencies [1b66f60]
  - @agentproto/model-catalog@0.15.0
  - @agentproto/harness@3.0.1

## 1.9.5

### Patch Changes

- 68c476e: Stop per-session adapter config dirs (`~/.agentproto/adapter-config/<id>`) from growing without bound. When a spawn redirects a base dir (opencode's credential `XDG_DATA_HOME`), the tool caches known to derive from it (pnpm store, uv managed Pythons) are now symlinked to the operator's own location instead of being rebuilt per session; confined spawns keep per-session caches. The driver records each dir's disposable paths in `.agentproto-cache.json` (`credentialDataHome.disposable`; opencode lists `snapshot`, `tool-output`, `log`), and a new adapter-cache sweep deletes them once every session of the lineage is dead and quiet for `daemon.adapterCacheRetentionDays` (default 1), keeping the resume store. Runs with the periodic retention sweep, and on demand via `session_gc adapterCaches:true` and `agentproto sessions gc --adapter-caches`.
- c53688d: Remove the `defineAgentCli` export from `@agentproto/harness` (it aliased `defineHarness`; use `defineHarness`) and the `defineAgencyV2` export from `@agentproto/agency` (it aliased `defineAgency`; use `defineAgency`). The nine deprecated re-export shim packages are deleted from the repo; use their replacements (`provider-kit`, `agency`, `app`, `doctype`, `harness`, `inference-endpoint`, `bridge`, `pairing`, `processor`). The in-repo adapters and the CLI now call `defineHarness`; no behaviour change.
- 11b18bf: AIP-72 memory follow-ups. The spawn digest now follows section 9 resolution step 3: an adapter whose `capabilities.memory.inject` is `none`, or that declares no memory capability, gets no digest; only `system-prompt` (with a usable channel) and the `native-dir` fallback carry it. codex, hermes, opencode and pi, which have a system-prompt channel, now declare `memory: { inject: "system-prompt", capture: "none" }` so they keep the digest. `session_restart` now carries the spawn role (`meta.role`), so the memory commit gate gives the same answer before and after a restart. `@agentproto/memory` documents the unfilled `tags` default in `validateMemory` and scopes the `renderMemory` status-rewrite note to files it wrote.
- Updated dependencies [68c476e]
- Updated dependencies [da71f8c]
- Updated dependencies [0e0fd10]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [c53688d]
- Updated dependencies [f1dab61]
- Updated dependencies [dd134f4]
- Updated dependencies [18584b5]
- Updated dependencies [c350f3a]
- Updated dependencies [30961a9]
- Updated dependencies [dd134f4]
- Updated dependencies [30961a9]
  - @agentproto/harness@3.0.0
  - @agentproto/model-catalog@0.14.1

## 1.9.4

### Patch Changes

- 7a90c4b: AIP-45 step 2 of 2: the runner formerly published as `@agentproto/driver-agent-cli` now ships as `@agentproto/harness` (on npm since 2.15.0). It gains `defineHarness`, an alias of `defineAgentCli` registered as the AIP-70 `harness/v1` entry, and `SPEC_NAME` is `harness/v1`.

  Users of the old session presets move to `@agentproto/session-presets`; users of `@agentproto/driver-agent-cli` move to `@agentproto/harness` (same API, `defineHarness` added). `@agentproto/driver-agent-cli` stays published as a deprecated shim that re-exports the harness package unchanged, so existing installs keep working.

  The switched dependents only rename their dependency and import specifiers, hence the patch bumps.

- eec7251: Give confined opencode spawns a writable state home so the MCP mount stays alive
- eec7251: Give confined opencode spawns a writable state home (`XDG_STATE_HOME` pointed at the per-session config dir) so the MCP client's state store can be created under an app boundary and the daemon MCP mount stays alive.
- Updated dependencies [7a90c4b]
- Updated dependencies [d3ce829]
- Updated dependencies [8d8c10c]
- Updated dependencies [8d53429]
- Updated dependencies [84ac51b]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [8d53429]
- Updated dependencies [5ab8114]
- Updated dependencies [d3ce829]
  - @agentproto/harness@2.16.0
  - @agentproto/model-catalog@0.14.0
  - @agentproto/auth@1.4.0

## 1.9.3

### Patch Changes

- c14b061: Grant opencode read access to its global config under an app-boundary sandbox, and include the spawned child's stderr tail in agent spawn failures.
- Updated dependencies [9bf6d95]
- Updated dependencies [e613028]
- Updated dependencies [e613028]
- Updated dependencies [9bf6d95]
- Updated dependencies [c14b061]
  - @agentproto/model-catalog@0.13.2
  - @agentproto/driver-agent-cli@2.15.0

## 1.9.2

### Patch Changes

- b2593c3: Add `capabilities.deferredToolDiscovery` and wire it through the adapter resolver: a harness that cannot call a tool omitted from its last `tools/list` (opencode rejects it client-side) now gets the daemon self-mount eager, so `daemonMount` no longer hides `branch_gc_verdict` and other tools behind a `tool_search` the model cannot use.
- Updated dependencies [b2593c3]
  - @agentproto/driver-agent-cli@2.14.0

## 1.9.1

### Patch Changes

- Updated dependencies [bec9df2]
  - @agentproto/model-catalog@0.13.1
  - @agentproto/driver-agent-cli@2.13.3

## 1.9.0

### Minor Changes

- a6f7c8b: chore(adapters): default Anthropic model is claude-sonnet-5-5
- a6f7c8b: Introduce `DEFAULT_ANTHROPIC_MODEL` (`claude-sonnet-5-5`) in `@agentproto/model-catalog` as the single source of truth for the platform-wide Anthropic default, and repoint the jcode, mastracode, mastracode-inprocess, opencode, and pi adapter manifests' `models.default` (and, where present, the default menu entry) at it. `adapter-mastracode-inprocess` additionally declares its new `@agentproto/model-catalog` workspace dependency.

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [a6f7c8b]
- Updated dependencies [7ed9762]
- Updated dependencies [a6f7c8b]
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/model-catalog@0.13.0
  - @agentproto/auth@1.3.1
  - @agentproto/driver-agent-cli@2.13.2

## 1.8.6

### Patch Changes

- Updated dependencies [28a2949]
  - @agentproto/model-catalog@0.12.7

## 1.8.5

### Patch Changes

- Updated dependencies [989828b]
- Updated dependencies [a21b38b]
- Updated dependencies [6796022]
- Updated dependencies [c6ac536]
- Updated dependencies [98cce09]
- Updated dependencies [98cce09]
  - @agentproto/model-catalog@0.12.6
  - @agentproto/driver-agent-cli@2.13.1
  - @agentproto/auth@1.3.0

## 1.8.4

### Patch Changes

- 24f1cf5: Codex and opencode logins are now file-based: the login JSON stored in the secrets store is copied into the box at boot and re-copied on restart, then refreshed in place with a throttle and a digest gate so an unchanged file is never re-uploaded, and the auth block carries a `loginFile` marker pointing at the copied file instead of embedding a token so no credential lands in the session record — when the secret is missing or unreadable the session degrades fail-loud with an error naming the missing key instead of silently starting an unauthenticated agent.
- 5d2f4b3: Harness freshness + safe upgrades: `agentproto harness outdated|check|upgrade`. Adapters can now declare an AIP-45 `upgrade` block (latest-version source, in-place upgrade argv, optional exact-version rollback); the six globally-installed harnesses (opencode, hermes, gemini, pi, mastracode, copilot-cli) declare one. `upgrade` re-runs an ACP smoke probe (initialize + session/new, no prompt) after every upgrade and rolls back to the recorded previous version when it fails, guarded by the `version_check.range` check and a live-daemon-session check (both bypassable with `--force`).
- c1e3dfd: Harness-neutral system-prompt channel for AIP-42 AGENT.md projection. An adapter whose manifest declares `systemPrompt` now receives the projected AGENT.md text through that channel instead of as a first-prompt prefix, and no `session:harness-warning` is raised for it. Three `via` channels: `acp-meta` (claude-code — ACP `_meta.systemPrompt.append` on `session/new` and `session/load`), `inline-config` (opencode `instructions` file path and codex `developer_instructions`, layered into the CLI's inline JSON config env var) and `argv` (pi's `--append-system-prompt`, on every spawn including resume). Every other adapter keeps today's prefix + warning behaviour, and a sandbox spawn still warns — the box owns its own adapter configuration.
- Updated dependencies [24f1cf5]
- Updated dependencies [5d2f4b3]
- Updated dependencies [e1a291b]
- Updated dependencies [c1e3dfd]
  - @agentproto/driver-agent-cli@2.13.0

## 1.8.3

### Patch Changes

- f422e23: Docs: sync OPENCODE.md and the CLI README with the latest release.

## 1.8.2

### Patch Changes

- 245ece0: Skill imports: a per-session skill registry + delivery, mirroring the MCP-import model.

  - `@agentproto/runtime` gains `skill-imports.ts` (`~/.agentproto/imported-skills.json`; import COPIES a `SKILL.md` folder into `~/.agentproto/skills/<id>/` with a content sha, snapshot-not-symlink), the `skill_import` / `skill_imported_list` / `skill_imported_remove` / `skill_resync` MCP tools, and spawn-time resolution (`resolveSessionSkills`) that turns the resolved `skills` list into concrete `sessionSkills` entries — non-imported ids warn (never throw) and stay in the adapter-facing list unchanged.
  - `@agentproto/driver-agent-cli` gains `AgentCliStartOptions.sessionSkills` and the adapter-manifest `metadata.sessionSkills` field (`{ dir, env? }`); before the child starts it copies each resolved skill into `<session configDir>/<dir>/<alias>/`, wiping stale entries first.
  - `@agentproto/adapter-claude-code` delivers into `$CLAUDE_CONFIG_DIR/skills/` (no env needed). `@agentproto/adapter-opencode` delivers into `<configDir>/skills/` and points `OPENCODE_CONFIG_DIR` at it — the only route that survives `lean` mode's `OPENCODE_DISABLE_EXTERNAL_SKILLS=1`, which gates opencode's auto-discovery but not its config-dir skill scan.
  - `@agentproto/cli` (`serve`) forwards `sessionSkills` to the driver and reports `deliversSessionSkills` from the adapter manifest's `metadata.sessionSkills`, so the daemon's adapter resolver no longer drops per-session skill delivery.

- Updated dependencies [245ece0]
  - @agentproto/driver-agent-cli@2.12.0

## 1.8.1

### Patch Changes

- 86f96a9: Document the `small_model` pin in OPENCODE.md.
- Updated dependencies [7609bc1]
  - @agentproto/model-catalog@0.12.5

## 1.8.0

### Minor Changes

- 7eea847: opencode: pin `small_model` (session titles, summaries) to the session's own model. Without it opencode picked its own small model, GPT-5.4 Nano on OpenCode Zen, a paid model, so every `-free` session logged a rejected paid call per title. The pin goes into `OPENCODE_CONFIG_CONTENT` and is skipped when the inline config or the user's opencode config already sets `small_model`. The new `small_model` spawn option overrides it. Driver: new declarative `smallModel` adapter field.

### Patch Changes

- Updated dependencies [0c2ea34]
- Updated dependencies [7eea847]
  - @agentproto/model-catalog@0.12.4
  - @agentproto/driver-agent-cli@2.11.0

## 1.7.0

### Minor Changes

- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831 (never published in a release); use `@agentproto/adapter-opencode` instead. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.
- c982376: opencode console workspaces (orgs) are now distinct, truthful wallets. opencode merges the active console org's provider block over every other config on start, so each spawn billed the active org whatever auth profile it named. A new source-backed api-key profile (`source: "opencode-console:<orgId>"`, no stored token) reads the console session read-only from `opencode.db`, fetches that org's provider block and injects the bearer plus block into the spawn; the new driver field `credentialDataHome` (opencode: `XDG_DATA_HOME`) runs an engaged-credential spawn in a login-less data dir, which also makes a plain api-key profile really bill its own key. An expired console session fails loud (never refreshed: the refresh token rotates). `agentproto auth profile opencode-orgs [--create] [--prefix <p>]` lists the console orgs and creates one profile per org. A `Go usage limit exceeded` failure (error event, session output, turn error) now names the wallet profile that hit it. Session usage and transcripts are read from the isolated opencode db when it exists.
- 927b257: opencode executors now start lean by default. A first request for "reply OK" was ~140k input tokens (the global `agentproto` MCP bridge's ~280 tool schemas, the skills list and the repo's `AGENTS.md`); the new `lean` context mode on the opencode adapter disables external skills, project config / `AGENTS.md` autoload and that bridge, bringing it to opencode's own ~8k floor. `defaults.adapters.opencode.contextProfile` (and `contextProfile` per spawn) opts out or in.
- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831; it was never published (absent from 5.15.0), so use `@agentproto/adapter-opencode`. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.

### Patch Changes

- Updated dependencies [5c1b40d]
- Updated dependencies [120cbbc]
- Updated dependencies [00fed67]
- Updated dependencies [c982376]
- Updated dependencies [00fed67]
  - @agentproto/model-catalog@0.12.3
  - @agentproto/auth@1.2.0
  - @agentproto/driver-agent-cli@2.10.0

## 1.6.8

### Patch Changes

- Updated dependencies [66a2708]
  - @agentproto/model-catalog@0.12.2

## 1.6.7

### Patch Changes

- Updated dependencies [e927cb2]
- Updated dependencies [4c9745d]
- Updated dependencies [91630ea]
  - @agentproto/model-catalog@0.12.1
  - @agentproto/driver-agent-cli@2.9.0

## 1.6.6

### Patch Changes

- Updated dependencies [796e0f3]
- Updated dependencies [a5050a6]
- Updated dependencies [3e46f5a]
- Updated dependencies [7c06811]
  - @agentproto/model-catalog@0.12.0

## 1.6.5

### Patch Changes

- Updated dependencies [5f4f30d]
  - @agentproto/model-catalog@0.11.4

## 1.6.4

### Patch Changes

- 96fca60: Docs updates: the opencode adapter descriptor now passes `--print-logs --log-level ERROR` to `opencode-ai acp` to quiet noisy stdout logs, and the daemon turn-stall docs (`turnStallAfterMs`) now describe the new `lastTurnErrorMessage: "no output since prompt — provider retrying?"` marker for turns that produced no output or usage since their prompt (e.g. a provider silently retrying after a swallowed 429).

## 1.6.3

### Patch Changes

- 58d5a41: Surface silent provider stream errors as turn errors. `@agentproto/driver-agent-cli` adds a stderr logfmt parser (`parseStderrStreamError`, `_onStderrLine` push subscription) so opencode's silent 429/usage-cap retry loop surfaces as a turn error instead of a hung session, and the opencode adapter spawns with `--print-logs --log-level ERROR`. `@agentproto/runtime` exports `NO_OUTPUT_STALL_TURN_ERROR` (new export ⇒ minor) and attaches it via the stall watchdog for zero-output turns. `@agentproto/apps` (session-steward) gains the `session-steward` skill, a session snapshot script, and APP.md skill wiring.
- Updated dependencies [f4ac811]
- Updated dependencies [58d5a41]
  - @agentproto/driver-agent-cli@2.8.0

## 1.6.2

### Patch Changes

- @agentproto/driver-agent-cli@2.7.1

## 1.6.1

### Patch Changes

- Updated dependencies [a878968]
  - @agentproto/driver-agent-cli@2.7.0

## 1.6.0

### Minor Changes

- 149dc06: Add a spawn-time `effort` option to the opencode adapter. It fixes
  `agent_start({ effort })` / any generic model+effort passthrough dying with
  `[unknown_option at config.options.effort] Option 'effort' is not declared by
manifest 'opencode'`. Declared as a free-form string (the accepted vocabulary is
  model-dependent) and applied via ACP `session/set_config_option(configId:
"effort")` after the session is created — opencode's ACP server advertises an
  `effort` config option only for models with a reasoning axis, and rejects an
  unsupported label best-effort (never fatal).

### Patch Changes

- Updated dependencies [85051ab]
  - @agentproto/driver-agent-cli@2.6.4

## 1.5.6

### Patch Changes

- @agentproto/driver-agent-cli@2.6.3

## 1.5.5

### Patch Changes

- Updated dependencies [6bace2a]
  - @agentproto/driver-agent-cli@2.6.2

## 1.5.4

### Patch Changes

- Updated dependencies [3d9626a]
  - @agentproto/driver-agent-cli@2.6.1

## 1.5.3

### Patch Changes

- Updated dependencies [6a1bedc]
  - @agentproto/driver-agent-cli@2.6.0

## 1.5.2

### Patch Changes

- Updated dependencies [d2df24b]
  - @agentproto/model-catalog@0.11.3

## 1.5.1

### Patch Changes

- Updated dependencies [d4ac86e]
- Updated dependencies [d000369]
- Updated dependencies [d4ac86e]
  - @agentproto/model-catalog@0.11.2

## 1.5.0

### Minor Changes

- a3ec1d6: Add capability bundles (bundle_list/create/update/delete, /mcp/imported/<id> passthrough), agent_start.daemonMount, and opencode install-mcp/skills support

## 1.4.0

### Minor Changes

- 37ca1e3: Add cache/reasoning token detail and session_usage subtree rollup

### Patch Changes

- Updated dependencies [fa1bfdd]
- Updated dependencies [68ffab8]
- Updated dependencies [b297612]
- Updated dependencies [9a5730d]
  - @agentproto/model-catalog@0.11.1
  - @agentproto/driver-agent-cli@2.5.1

## 1.3.4

### Patch Changes

- Updated dependencies [ab7970c]
- Updated dependencies [0179144]
- Updated dependencies [65777ee]
- Updated dependencies [8c74864]
- Updated dependencies [dc87d79]
- Updated dependencies [583ee19]
- Updated dependencies [c9e8318]
  - @agentproto/model-catalog@0.11.0
  - @agentproto/driver-agent-cli@2.5.0

## 1.3.3

### Patch Changes

- Updated dependencies [c5b9e2b]
  - @agentproto/model-catalog@0.10.3

## 1.3.2

### Patch Changes

- Updated dependencies [2aadecc]
- Updated dependencies [cbb8743]
  - @agentproto/model-catalog@0.10.2

## 1.3.1

### Patch Changes

- Updated dependencies [5aad102]
- Updated dependencies [e3054e1]
  - @agentproto/model-catalog@0.10.1

## 1.3.0

### Minor Changes

- ea6757f: Add OpenCode's two hosted endpoints as first-class billing providers: `opencode-go` (OpenCode Go, the flat subscription, 36 models) and `opencode` (OpenCode Zen, pay-as-you-go, 102 models). Two new catalog-sync generators (`llm:opencode-go`, `llm:opencode-zen`) source both from models.dev and emit `OPENCODE_GO_ROUTES` / `OPENCODE_ZEN_ROUTES`, each with a pruned per-provider snapshot rather than the 4.6 MB whole-ecosystem payload. Prices are used verbatim (models.dev already publishes USD per 1M tokens); zero-priced `-free` variants are kept, and cache multipliers are omitted where the base input price is 0.

  Route tables are keyed `<provider>/<bare-id>` (`opencode-go/glm-5.3`) — opencode's own config spelling, and the same string the runtime derives the billing endpoint from — so `resolveLlmModelRoute` resolves the OpenCode branch ahead of the direct-vendor branch. Neither table is spread into `LLM_PRICING_CATALOG`, so a bare `claude-sonnet-5` keeps meaning direct Anthropic rather than Zen pricing.

  Two Anthropic gateway presets (`opencode-go`, `opencode`) put each endpoint's Anthropic-surface models behind claude-code / claude-sdk — Zen's subset is the whole Claude family. Preset ids deliberately match the catalog route ids, since `resolveAuthSpec` resolves a spawn's base URL by route id. The opencode adapter now offers both endpoints in full in its generated model menu.

  Fixes two spillovers found along the way: `serviceableModelRoutes` no longer reports a spurious direct-vendor route for a self-routed id (`opencode/claude-sonnet-4-6` had picked up `anthropic` via `resolvePricing`'s substring fallback, loosening the money-safety guard and mis-routing the Configuration Lab), and `injectProviderKeysIntoEnv` now visits providers in sorted order so two providers sharing one env name (both OpenCode endpoints read `OPENCODE_API_KEY`) resolve deterministically instead of by `providers.json` write order.

### Patch Changes

- 4ade388: Refresh ledger and provider snapshots from pinned sources (opencode-go/zen, openrouter sync). Relax exact roster pins in the claude-code curated-models, claude-sdk gateway-modes, and opencode endpoint-menu tests to membership/bounds checks so catalog-synced roster growth doesn't redden the weekly sync.
- 6ea5679: Relax curated-models / gateway-modes / endpoint-menu test assertions from exact literal id lists and pinned counts to membership and bounds checks, keeping the catalog-derived equality assertions as the exact-shape guard (de-flakes weekly catalog syncs, cf. #1324/#1328/#1309/#1331).
- Updated dependencies [9c31c86]
- Updated dependencies [4ade388]
- Updated dependencies [f89414a]
- Updated dependencies [ea6757f]
- Updated dependencies [c27f0b8]
- Updated dependencies [9c31c86]
  - @agentproto/model-catalog@0.10.0
  - @agentproto/driver-agent-cli@2.4.4

## 1.2.4

### Patch Changes

- @agentproto/driver-agent-cli@2.4.3

## 1.2.3

### Patch Changes

- 44eb515: Replace registry-query version checks (`npm view`) with local presence probes (`npm ls -g` / binary `--version`) so `install` no longer reports "already installed" on machines with nothing installed.
- 66e636b: Fix `version_check` to probe local presence (`npm ls -g` / binary `--version`) instead of the npm registry, so `install` no longer reports "already installed" on machines with nothing installed; add read-only freshness tooling: `agentproto adapters outdated` and `agentproto --version --check-updates` (new exported `registry/freshness` module).

## 1.2.2

### Patch Changes

- Updated dependencies [bb3342f]
  - @agentproto/model-catalog@0.9.4

## 1.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [b70149b]
- Updated dependencies [2f37e7b]
  - @agentproto/model-catalog@0.9.3
  - @agentproto/driver-agent-cli@2.4.2

## 1.2.0

### Minor Changes

- f75ef5d: Add token usage tracking for OpenCode adapter sessions via readOpenCodeUsage hook. OpenCode's live ACP usage_update event only carries cost (no token fields), so the new function reads token data from OpenCode's sqlite store and is wired into the registry's turn-end path to fill in missing tokensIn/tokensOut fields, mirroring the existing hermes adapter pattern.

### Patch Changes

- Updated dependencies [692d659]
- Updated dependencies [6bfb633]
  - @agentproto/model-catalog@0.9.2
  - @agentproto/driver-agent-cli@2.4.1

## 1.1.10

### Patch Changes

- Updated dependencies [139c198]
  - @agentproto/model-catalog@0.9.1

## 1.1.9

### Patch Changes

- Updated dependencies [4b924c9]
- Updated dependencies [008a483]
- Updated dependencies [3496977]
- Updated dependencies [008a483]
- Updated dependencies [dfda0b1]
- Updated dependencies [f0c51a7]
- Updated dependencies [12bb9e8]
- Updated dependencies [001a2a0]
- Updated dependencies [5dcc733]
  - @agentproto/model-catalog@0.9.0
  - @agentproto/driver-agent-cli@2.4.0

## 1.1.8

### Patch Changes

- 76f2c78: Multi-surface external subscriptions — one adapter can now declare BOTH a Claude and a ChatGPT native OAuth login, so mastracode/opencode's subscription eligibility no longer forces an anthropic-or-openai choice. `authSubscription` accepts a single surface (unchanged) OR an array of surfaces, one per billing provider; two entries claiming the same provider scope (or two unscoped entries) are rejected at manifest-validation time rather than resolved arbitrarily at spawn time. The runtime's old `subscriptionAppliesTo` boolean predicate is replaced by `subscriptionSurfaceFor`, which resolves the MATCHING surface for a spawn's resolved provider — used by `resolveAuthSpec` and the three mirrored direct-methods projections (`session-spawn.ts`, `session-restart-core.ts`, `catalog-models.ts`) so they stay in lockstep. `verifyLocalLoginPresent` now takes an optional provision-recipe `methodId` (convention `<provider>-oauth`) so a multi-surface spawn verifies the RIGHT login file instead of always checking the recipe's default method. mastracode declares both `{external: true, provider: "anthropic"}` and `{external: true, provider: "openai"}` — its ChatGPT login (`openaiCodexOAuthProvider`) is stored in its own auth.json under the key `openai-codex`, verified live. opencode declares the same pair: its ChatGPT OAuth login was reverse-engineered from the shipped binary (no OSS source available for this build) and is keyed under the SAME `openai` provider id its API-key flow already uses — there is no separate "chatgpt" key, confirmed by tracing the binary's generic `Cli.providers.login` → `Auth.set(provider.id, …)` write path. Both adapters' provision recipes gained an `openai-oauth` method alongside the existing `anthropic-oauth` one.
- 64088e0: Refuse to run a derived-from-model adapter on its default model when the requested model was not applied. Launching opencode with an id its server can't resolve (e.g. a claude-code-style `…@openrouter` suffix) used to warn on the daemon's stderr and silently run — and bill — the server's default `anthropic/claude-sonnet-4-5` instead; hermes had the same hole one strategy over (its spawn-time `/model <id>` control turn's result was ignored), and jcode a protocol over (its CLI silently falls back to its own default on an unknown `--model` id — observed live: `--model totally-bogus-xyz` → started on `gpt-5.6-sol`/OpenAI). Three guards now share one contract for `routeSelection:"derived-from-model"` adapters: the ACP client records a connect-time model rejection structurally (`AcpClientSession.modelApplyRejection`) and the driver refuses the spawn on a rejected `set_config_option` (opencode-style `apply:"config"`) or an unacknowledged/failed `/model` control turn (hermes-style `apply:"command"`); the print arm aborts a turn whose jcode-ndjson `start` line reports a model contradicting the requested one (basename compare, `@route`-suffix/`provider/`-prefix tolerant). Every refusal names the requested id and the concrete reason. Free/fixed-routing adapters keep the agentproto#186 warn-and-continue behavior unchanged; pi errors properly on its own (`Model not found`) and needs no guard.
- e3ad769: Claude subscription on pi/opencode/mastracode — each through the door that actually exists — and honest subscription eligibility everywhere. The runtime assumed "Anthropic OATs work as API keys" for every model-derived adapter and silently injected the subscription OAuth token into `ANTHROPIC_API_KEY`, where Anthropic's edge rejects it as an invalid key after the session is live (observed on opencode: "Internal error: API key is invalid"). Subscription support now requires an explicit, provider-matching `authSubscription` surface, shared across all four eligibility/resolution sites via one `subscriptionAppliesTo` predicate. pi declares its documented bearer env (`ANTHROPIC_OAUTH_TOKEN`, scoped `provider: "anthropic"`) so a Claude subscription profile runs pi's anthropic models natively. opencode and mastracode declare `external` anthropic-scoped subscriptions — each CLI's OWN Claude Pro/Max OAuth login (`opencode auth login`; mastracode's `/login`), backed by new `opencode`/`mastracode` provision recipes pointing at each CLI's auth store: the runtime verifies the login is present (fail-loud), injects nothing, and scrubs the api-key vars so a leftover key can't override it. Adapters/models with no matching surface fail fast at spawn with an actionable message instead of failing opaquely upstream, and the catalog stops advertising subscription profiles as runnable on them.
- Updated dependencies [95f7b5e]
- Updated dependencies [e826a4a]
- Updated dependencies [76f2c78]
- Updated dependencies [64088e0]
- Updated dependencies [e3ad769]
- Updated dependencies [1fd4a15]
  - @agentproto/model-catalog@0.8.5
  - @agentproto/driver-agent-cli@2.3.1

## 1.1.7

### Patch Changes

- Updated dependencies [7b28edf]
- Updated dependencies [e8d39e8]
  - @agentproto/model-catalog@0.8.4

## 1.1.6

### Patch Changes

- Updated dependencies [27a22ca]
- Updated dependencies [ce7cbb7]
- Updated dependencies [cbe11c2]
  - @agentproto/driver-agent-cli@2.3.0

## 1.1.5

### Patch Changes

- Updated dependencies [415044d]
- Updated dependencies [bf3407e]
- Updated dependencies [82ca9e6]
  - @agentproto/model-catalog@0.8.3
  - @agentproto/driver-agent-cli@2.2.2

## 1.1.4

### Patch Changes

- Updated dependencies [2b58616]
- Updated dependencies [6e1fcf3]
  - @agentproto/model-catalog@0.8.2

## 1.1.3

### Patch Changes

- Updated dependencies [08bcd4a]
  - @agentproto/driver-agent-cli@2.2.1

## 1.1.2

### Patch Changes

- Updated dependencies [4b6bbe6]
- Updated dependencies [3e187e5]
- Updated dependencies [492240c]
  - @agentproto/model-catalog@0.8.1
  - @agentproto/driver-agent-cli@2.2.0

## 1.1.1

### Patch Changes

- Updated dependencies [c825a12]
- Updated dependencies [980276e]
  - @agentproto/model-catalog@0.8.0

## 1.1.0

### Minor Changes

- 831d4f5: Implement route-selection axis for AIP-45 launch-menu drill-down (WP1): add declarative `routeSelection` field to adapter manifests (distinguishes "free" vs. "derived-from-model"), project it through resolve/runtime layers, enrich catalog with per-route `multiModel` flags and flat routes index for tier-pinning logic.

### Patch Changes

- 29042ca: Generate OpenCode model menu from shared provider catalog; add model-derived API key auth support and router-prefixed model ID handling across runtime and VS Code configuration UI.
- Updated dependencies [c736c02]
- Updated dependencies [8367648]
- Updated dependencies [93e6309]
- Updated dependencies [c506d87]
- Updated dependencies [392021a]
- Updated dependencies [3865de6]
- Updated dependencies [5643cb6]
- Updated dependencies [358af0e]
- Updated dependencies [f1484a4]
- Updated dependencies [0f10338]
- Updated dependencies [ec5f64f]
- Updated dependencies [1ea7682]
- Updated dependencies [42f1217]
- Updated dependencies [4542ca3]
- Updated dependencies [c064bc7]
- Updated dependencies [4832ced]
  - @agentproto/driver-agent-cli@2.1.0
  - @agentproto/model-catalog@0.7.0

## 1.0.1

### Patch Changes

- Updated dependencies [cc00682]
  - @agentproto/driver-agent-cli@2.0.1

## 1.0.0

### Major Changes

- 92c1c51: Narrow AgentCliMode.kind to "context"; drop posture/route modes from claude-code, codex, opencode

### Patch Changes

- b16bb83: Add SessionConfig axes type + decomposeMode/composeMode shim (SPEC §3.1)
- Updated dependencies [1411e36]
- Updated dependencies [b16bb83]
- Updated dependencies [a021138]
- Updated dependencies [9fab1ad]
- Updated dependencies [92c1c51]
- Updated dependencies [48c55d5]
  - @agentproto/driver-agent-cli@2.0.0

## 0.1.5

### Patch Changes

- Updated dependencies [dd3386d]
- Updated dependencies [2f8ba2d]
- Updated dependencies [68d3093]
  - @agentproto/driver-agent-cli@1.2.0

## 0.1.4

### Patch Changes

- 9cec8c5: Add structured models.allowed entries to fix gateway model mode binding in VS Code picker
- Updated dependencies [9cec8c5]
- Updated dependencies [8d73291]
  - @agentproto/driver-agent-cli@1.1.0

## 0.1.3

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [049c2fe]
- Updated dependencies [0ea6fc1]
- Updated dependencies [386a573]
- Updated dependencies [c036f59]
- Updated dependencies [76747fc]
- Updated dependencies [d425044]
- Updated dependencies [2d94149]
  - @agentproto/driver-agent-cli@1.0.0

## 0.1.2

### Patch Changes

- 4c88fe1: Stop advertising Anthropic models in adapter model menus
- b65ca15: Fix opencode adapter crash when mode/model set via ACP config, not CLI flags
- Updated dependencies [6b8b023]
- Updated dependencies [7142f1c]
- Updated dependencies [6f867e1]
- Updated dependencies [6c83622]
- Updated dependencies [3a76562]
- Updated dependencies [b65ca15]
- Updated dependencies [a28bebc]
- Updated dependencies [7f8b45a]
  - @agentproto/driver-agent-cli@0.4.0

## 0.1.1

### Patch Changes

- Updated dependencies [06132bc]
- Updated dependencies [2d1434a]
- Updated dependencies [1bf295b]
- Updated dependencies [83aa850]
- Updated dependencies [872226b]
- Updated dependencies [78d09e6]
- Updated dependencies [559cff3]
- Updated dependencies [06132bc]
- Updated dependencies [c2b6779]
- Updated dependencies [e27fc94]
- Updated dependencies [837967a]
  - @agentproto/driver-agent-cli@0.3.0

## 0.1.0

### Patch Changes

- Updated dependencies [04c9a5a]
- Updated dependencies [adf4583]
- Updated dependencies [c6a90e2]
- Updated dependencies [7542339]
- Updated dependencies [5c2063e]
- Updated dependencies [0022b2a]
- Updated dependencies [6587000]
- Updated dependencies [04c9a5a]
  - @agentproto/driver-agent-cli@0.2.0
