# @agentproto/app-kit

## 2.16.0

### Minor Changes

- 34cf8c6: Tighten app install by showing a clear trust notice and source details before an app is installed. The CLI, the app install approval card, and the store panel all show the same notice and the install source (publisher marked as declared, not verified, plus the package, file, or git address) before the install goes ahead. Updates that add new UI tools or access to other apps also report what is new.
- 9f5ae99: Add an optional app manifest link route and host link policy. The policy defaults to disabled. When enabled, Telegram owner access and existing signed-link exchanges follow the app's current route and host overrides. Requests to mint new signed app links, bearer phone links, and external approval console links direct the owner to the paired browser.

  Existing signed-link sessions also follow the current policy. An invalid policy temporarily withholds access and is preserved by daemon and extension config writes until the owner corrects it.

## 2.15.0

### Minor Changes

- 048d1b5: AIP-53 1.6.0: module slots and modules, the declarations.

  `@agentproto/app` reads, validates and writes the two declarations: `moduleSlots` on a host (places, each with a slot version, a JSON Schema for the descriptor and roles) and `moduleOf` on a module (which slot it fills, the descriptor and which of its own `exposes` entries answers each role). Both are closed objects checked by `defineApp` without I/O and by the loader, which also refuses a bundle that lacks a slot `schema` or a `descriptor` file. `AppModuleSlotRole.access` omitted on a tool role resolves to `read` and `required` omitted resolves to `false`; read them with `moduleRoleAccess` and `moduleRoleRequired`.

- 72c5211: Owner opening from a messaging client, second part (AIP-53): the owner's session key now calls the reads of the app it was issued for, through the same path and action gate as a page call. Host tools are judged for the owner's key on the written approval rules, a short list of host reads is open with fixed arguments, a closed set stays shut, at most 8 calls run at once per key, and an optional `ui.remote` block (`open`, `close`, `page`) lets an app open a few small writes, close a read, or set the landing page.

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [064aca6]
- Updated dependencies [17ba0d3]
- Updated dependencies [4bb80b5]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/driver-cli@0.5.0
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/driver-http@0.4.0
  - @agentproto/manifest@0.6.0
  - @agentproto/workflow@0.10.0
  - @agentproto/agent@0.7.3
  - @agentproto/workspace@2.0.8
  - @agentproto/workflow-loader@0.2.18
  - @agentproto/bridge@0.3.13

## 2.14.0

### Minor Changes

- addf7ad: Add `app_install_plan`: lists everything installing an app would install (the app, the apps it requires and those they require, in install order, each with its version, pinned source and catalog), plus what is already installed, what is optional and every problem that makes the plan not installable. Nothing is installed. A new extension point lets a check refuse an app before anything is installed. `app_catalog` entries now carry `dependencies`. `app pack --entry` now refuses a malformed `requires.apps` entry with the manifest loader's own message instead of leaving it out of `dependencies`; `@agentproto/app` exports `parseRequiredApps`.

### Patch Changes

- 65762ed: Opening a `.agentapp` is stricter: the archive must hold exactly the files its manifest lists, each listed once, with no link and no directory without a listed file, and the manifest's id and version must be those of the app's APP.md. The metadata files macOS may add to an archive (`._name`) are left out instead of being installed.

  A package that is not the app and version its catalog entry announces is refused, for `.agentapp` packages only (a git source is not checked). `app_install` does this check when it gets a `url`, its `sha256` and a `catalogUrl`, and that configured catalog has an entry with the same address and digest; without `sha256`, without such an entry, or with `file`, nothing is compared. `app_resync` does it for an app installed from a catalog's `.agentapp` entry. `@agentproto/runtime/app-remote-install` exports `announcedPackage` and its `AnnouncedPackage` type, and `stageAgentApp` accepts `announced`.

- 5c6e629: Documentation sync with the latest release: root/package READMEs and CLI docs aligned with the published CHANGELOG entries. No runtime change.
- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- e2a04bc: `packApp` refuses two files whose names differ only by how an accent is written (Unicode NFC and NFD), with the new code `duplicate-name`. Such a bundle could be made on Linux, and was then refused when opened.
- 470041a: Parse front matter as YAML only. `@agentproto/manifest/front-matter` is now the one reader and writer of front matter: a header in another language is refused with an error. `@agentproto/app`, `@agentproto/runtime` and `@agentproto/cli` use it instead of calling the parser directly.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/agent@0.7.2
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/workspace@2.0.7
  - @agentproto/manifest@0.5.0
  - @agentproto/workflow@0.9.1
  - @agentproto/workflow-loader@0.2.17
  - @agentproto/bridge@0.3.12
  - @agentproto/driver-cli@0.4.1
  - @agentproto/driver-http@0.3.9

## 2.13.0

### Minor Changes

- 97178ad: An app can declare the oldest agentproto release it runs on: `requires: { agentproto: "2.1.0" }` in APP.md. An older daemon refuses to install it, to update to it or to run it or its workflows, and says to update agentproto; an app that is already installed stays, with its data. `agentproto app pack --entry` copies it to the catalog entry. A daemon built from a checkout counts as the release its pending changes will become, shown by `agentproto --version` and `agentproto daemon status`.
- 659194a: A secret setup step is now typed in a page the daemon serves, never passed through a tool. For a `prompt` step of `type: secret`, `GET /apps/:appId/setup/steps/:stepId` shows the step's title, description, numbered guide and a masked field (drawn with the `@agentproto/app-shell` tokens); `POST` on the same path with a single-use, expiring token stores the value in the declared `persist.secret_slug` and nowhere else. The page is isolated from the page that frames it (CSP `sandbox` without `allow-same-origin`, `frame-ancestors` limited to the daemon, its known embedders and the app's declared `ui.csp.frameDomains`, COOP and CORP `same-origin`, no cache, no referrer) and tells its frame only whether the engine recorded the step as done. `app_setup_status` and `app_setup_run` return the page path as `needs: { type: "protected", url }` instead of `setup_unsupported_step`, refuse a secret passed in `answers` up front as bad input, and record the step `done` with `persistedTo: secret:<slug>` and no value. This host stores a Telegram bot token slot (`[<owner>/]telegram-bot-token`); any other slot stays `setup_unsupported_step`. `@agentproto/app` gains the optional `guide` field on a `prompt` step: 1 to 12 plain-text strings of at most 280 characters, no HTML tag and no markdown link.

### Patch Changes

- Updated dependencies [53d74b9]
- Updated dependencies [d5d564c]
- Updated dependencies [c87d68b]
  - @agentproto/driver-cli@0.4.0
  - @agentproto/workflow@0.9.0
  - @agentproto/tool@0.9.3
  - @agentproto/workflow-loader@0.2.16
  - @agentproto/driver@0.6.1
  - @agentproto/driver-http@0.3.8
  - @agentproto/bridge@0.3.11

## 2.12.0

### Minor Changes

- 718f0ee: An app can reserve tools to its own page with `ui.pageTools`. The page runs them through its bridge; no agent session can call them, whatever else the session is granted.

  Each entry is a tool the app bundles (a `TOOL.md` of its own), kept apart from `ui.tools`, and in no other list: `defineApp` refuses an `imported:` id, `app_tool_call`, `app_link_mint`, an approval tool, an id that is not one of the app's own tools, or an id also in `ui.tools`, `ui.renders`, `ui.toolScope` or `exposes.tools`. The field is written to APP.md, read back, kept at install and resync; `app_install` refuses a name that is one of the daemon's own tools. A daemon that does not know it sees the tool in no list and refuses every caller.

  The daemon refuses by default. Only the page's own `POST /apps/:appId/tool-call`, for a request that names no session, opens such a tool. The `app_tool_call` verb, a request that names a session, a page opened with an operator grant, a link token, a paired device, another app's page, the exposed-tool gateway and workflow steps all refuse it, with a message saying the tool is reserved to the app's own page. `app_list` leaves the field out. The reference page `docs/reference/page-only-tools.md` states the limit: a local program that posts to the page route without naming a session is not stopped by this field.

- 120985d: An app's screen can call chosen tools of another installed app. The app declares them in `ui.crossApp` (`[{ app, tools }]`, distinct from `requires.apps`), and the screen calls `callAppTool(appId, tool, args)` on `window.McpApp` (or `callAppTool` on an `@agentproto/app-client` connection). The daemon decides on every call: the calling app must declare the tool, the target must expose it in `exposes.tools`, a `write` tool must also be in the target's own `ui.tools`, an `approve` tool is refused, and a link-session or device token is always refused. The call then meets every gate a direct `POST /apps/<target>/tool-call` meets, evaluated for the target, so it never reaches more than a local page already can. The calling app is the route's app: declared by the page, not proven. The declaration gives the app's agent nothing, and each call, accepted or refused, is journaled without its arguments. In an MCP host panel and in `app serve`, `callAppTool` rejects instead of sending an unchecked call. Without a declaration nothing changes. The field is validated by `defineApp`, kept at install and resync, and documented in `docs/reference/screen-reads-another-app.md`.
- e9afe63: An app can set `ui.hidden: true` in its APP.md to stay out of the panel launcher without being uninstalled. A hidden app keeps its tools, routines and data and remains in the installed-apps list; absent, nothing changes. The field is validated by `defineApp`, written by `emit`, read by `loadAppHandle`, kept at install and resync, and skipped by the installed-panel list. A reference page also documents which screens can reach another app's exposed tools, and how.
- 1cdc7e5: An app can declare, in an optional `approvals:` block of APP.md, the category of its own approval requests (by kind or by target) and which of them are a control; the daemon checks the block at install and the approvals engine reads it. An approval raised by an app tool or an imported tool now carries a readable card (title, type, why, labelled arguments, effect, requester, control) written into the preview convention, shaped by the tool's `agentproto.approvalCard` metadata, so every card and page shows the same text and no raw JSON. One masked-preview function replaces the two copies.
- 8146de5: `requires.apps` entries accept `optional: true`. An absent optional provider no longer blocks anything: install and `app_apply` pass, `app_unapply` of the provider is not refused, and the entry is not listed in `unmetRequires`. A present optional provider grants its `tools` and `workflows` like a required one, including when it is installed after the consumer. A present optional provider outside its `version` range, or not exposing a listed tool, grants nothing and is listed in `unmetRequires` with `optional: true` (`version-mismatch` or `tool-not-exposed`); install is never refused for it.

### Patch Changes

- b3dc64e: The variables the host sets for one call of an app tool (the call token, the calling session, the approval receipt, and the calling app with its proof) are reserved: a tool, a workflow tool step or an app service gets them only from the host, for that call. A value held by the daemon's own environment, by the secret store, by a secret declared under `requires.secrets` or `auth.state.env`, or by `sandbox.env.set` never reaches them; a reserved name declared as a required secret of a tool is an error that names it and shows no value. `@agentproto/driver` exports the list as `RESERVED_HOST_ENV`. When no app called, `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED` are now absent for the provider's tools, and no longer empty.
- cc43294: `ui.build.sources` globs now follow `..` segments, so an app can rebuild its UI when a sibling workspace package changes. Such patterns used to match nothing.
- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0
  - @agentproto/driver-cli@0.3.11
  - @agentproto/driver-http@0.3.7

## 2.11.0

### Minor Changes

- 2175136: Support AIP-53 published data types and host-managed storage bindings. Validate bundled schemas and migration paths offline, and resolve storage for services and explicitly granted tool handlers.

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
- Updated dependencies [7e75691]
  - @agentproto/driver@0.5.0
  - @agentproto/agent@0.7.1
  - @agentproto/driver-cli@0.3.10
  - @agentproto/driver-http@0.3.6
  - @agentproto/tool@0.9.2
  - @agentproto/workflow@0.8.5
  - @agentproto/workspace@2.0.6
  - @agentproto/bridge@0.3.10
  - @agentproto/workflow-loader@0.2.15

## 2.10.3

### Patch Changes

- 878e09b: Resolve the secrets an installed app's bundled tools need from a stored source (the credential store, keychain by default) before the daemon environment, for `app_tool_call`, exposed tools and workflow `tool` steps. A name is read from the store only when the app lists it under `requires.secrets` and the driver asks for it through `auth.state.env`; a caller-supplied secret wins per name. A declared name with no value fails the call with an error naming the app and the slug, and an unavailable store reads as empty. Each resolution appends an audit line (app, slug, source, truncated value hash) to `logs/app-secrets-audit.jsonl`. Reading `process.env` stays on by default for compatibility, declared or not, is audited as `source: env` and warns once per app and name; `AGENTPROTO_APP_SECRETS_ENV_FALLBACK=0` turns every environment read off, including the driver wrapper's own. An installed app can name any daemon environment variable, which is why those reads are audited and can be switched off. A driver loaded from a DRIVER.md now carries its `auth` block on the handle.
- 49be9ee: Internal reorganisation: the app modules of the runtime source move into an `apps/` folder and the deep imports that pointed at them are updated. No behaviour or public export change.
- Updated dependencies [878e09b]
- Updated dependencies [a11aa6f]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/driver@0.4.9
  - @agentproto/workflow@0.8.4
  - @agentproto/workflow-loader@0.2.14
  - @agentproto/driver-cli@0.3.9
  - @agentproto/driver-http@0.3.5
  - @agentproto/bridge@0.3.9

## 2.10.2

### Patch Changes

- Updated dependencies [30714bf]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
- Updated dependencies [eac371a]
  - @agentproto/agent@0.7.0
  - @agentproto/workflow@0.8.3
  - @agentproto/workspace@2.0.5
  - @agentproto/driver@0.4.8
  - @agentproto/workflow-loader@0.2.13
  - @agentproto/bridge@0.3.8
  - @agentproto/tool@0.9.1
  - @agentproto/driver-cli@0.3.8
  - @agentproto/driver-http@0.3.4

## 2.10.1

### Patch Changes

- dcb57e2: Warn when an app declares a `data` block but none of its scripts read `AGENTPROTO_APP_DATA_DIR`.

  An app whose scripts compute their own data folder keeps writing to the old place after its data dir is relocated. `agentproto app validate` now reports a warning for it, and `app_install` adds it to the install warnings. Nothing is blocked; apps without scripts are not flagged.

## 2.10.0

### Minor Changes

- e1e85fc: AIP-53 lot A7: the `data` block and its DATA.md dictionary.

  `@agentproto/app` reads and validates the new `data` keys (`dictionary`, `config { example, file }`, `seed`, `enforce`), parses the DATA.md `entries` header (top-level `path` + `durability: durable | cache | secret`) and exposes the matching helpers. `@agentproto/runtime` refuses a NEW install whose declared `data` block has no readable dictionary (an already-installed app keeps its installation with an alert), reads the dictionary at write time (`enforce: warn` logs and reports a warning, `strict` refuses an undeclared top-level entry), never returns a `secret` entry from `app_data_read`, and copies `data.seed` into the data dir at first initialization without overwriting on replay. `@agentproto/cli` applies the same dictionary rule in `app validate`. The `create-agentproto-app` trame template ships its dictionary at `.agentproto/DATA.md` with the new `entries` header.

- a62ef71: Add app events declared in APP.md and routed onto the daemon bus
- de785dd: Add per-tool timeoutMs to an app's exposes.tools imported entries
- 6c16ee8: Add the "example followed, real config ignored" rule for an app's `data.config`, using the canonical AIP-53 `{ example, file }` pair (both required, both app-relative paths with no absolute path and no `..`). `example` is the committed example tracked in the app's code dir; `file` is the REAL config resolved in the data dir only. Installing an app whose declared example is missing from code now fails with a clear message. On first initialization the daemon seeds the real file in the data dir from the example without overwriting an existing file, and `app_list` reports `configPending: true` (with `configFile`) until the real file diverges from the shipped example, so an app that is not configured yet shows up without ever being refused. `agentproto app validate` now fails when the declared example is missing, and when the real config file (`config.file`) sits in the app's code dir without being git-ignored (it belongs in the data dir); the trame template ships `config.example.json`, declares `config: { example: config.example.json, file: config.json }`, and ignores `config.json` plus the data dir (keeping `data/DATA.md` tracked).
- ea20a28: Add app-declared routines (APP.md routines[]) and register them

  A person turns an app routine on or off with `routine_set_enabled { ref: "<appId>/<id>", enabled }` (REST: `POST /routine-defs/:ref/enabled`); the choice is kept on the installed app record, so it survives restarts and is removed with the app.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/agent@0.6.4
  - @agentproto/bridge@0.3.7
  - @agentproto/driver@0.4.7
  - @agentproto/driver-cli@0.3.7
  - @agentproto/driver-http@0.3.3
  - @agentproto/workflow@0.8.2
  - @agentproto/workflow-loader@0.2.12
  - @agentproto/workspace@2.0.4

## 2.9.0

### Minor Changes

- 87d4515: `agentproto app pack` now refuses to package internal working notes and operator-defined names. In `--release` mode a file named like working notes (`*BRIEF*.md`, `HANDOFF*.md`, `WORKLOG*`, `SCRATCH*`, `CLAUDE.md`, `.claude/`) fails the pack. A new `--deny-file <rules.json>` option (or `AGENTPROTO_PACK_DENY_FILE`) takes `{"paths": [globs], "content": [regular expressions]}`, kept outside the app, and fails the pack when a file to ship matches a path glob or when its name or text matches a content pattern; with `--entry` the catalog metadata is checked against the content patterns too. The error lists every offending file and the rule, never the matched text. `@agentproto/app` exports `readDenyRules`, `findPackDenyViolations`, `assertNoPackDenyViolations`, `RELEASE_FORBIDDEN_PATHS` and the `forbidden-content` / `invalid-deny-rules` error codes.

### Patch Changes

- 861d2c5: `agentproto app pack` refusals, review follow-ups: a text file over 8 MiB that cannot be scanned is now refused when content rules are set (fail closed; binary files are still skipped), and the built-in working-notes names match regardless of case (`task-brief.md`). The operator's own path globs keep their exact case. The `app pack --help` text documents the size limit.
- 31c4639: Use a generic example name in comments, tests and docs. No behavior change.
- 74b5f86: Run every harness adapter on the latest upstream release. claude-agent-acp 0.114.0, Copilot CLI 1.0.118, Gemini CLI 0.71.1 (spawned with `--acp`), pi 1.7.0, OpenClaw 2026.11.13, opencode 1.19.6 and mastracode 0.50.3 are now pinned (npx target or npm install) with a matching version_check guard; codex's exact guard is resynced to 2.12.1. In-process adapters move to @mastra/core 1.86.0 (memory 1.41.3, libsql 1.32.0, mastracode 0.50.3) and the ACP SDK 1.9 line. The Mastra event mapper (harness, mastra-controller, mastra-agent) now reads the id-addressed `message_update` deltas of @mastra/core 1.86 and mastracode 0.50, which streamed no text before; mastra-agent keys each controller session on the ACP session id, and mastra-controller no longer closes an aborted run as completed.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [74b5f86]
- Updated dependencies [d4fc593]
  - @agentproto/bridge@0.3.6
  - @agentproto/agent@0.6.3
  - @agentproto/driver@0.4.6
  - @agentproto/driver-cli@0.3.6
  - @agentproto/driver-http@0.3.2
  - @agentproto/tool@0.8.2
  - @agentproto/workflow@0.8.1
  - @agentproto/workflow-loader@0.2.11
  - @agentproto/workspace@2.0.3

## 2.8.1

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests
- Updated dependencies [4b307d0]
  - @agentproto/agent@0.6.2
  - @agentproto/bridge@0.3.5
  - @agentproto/workspace@2.0.2
  - @agentproto/driver@0.4.5
  - @agentproto/tool@0.8.1
  - @agentproto/driver-cli@0.3.5
  - @agentproto/driver-http@0.3.1

## 2.8.0

### Minor Changes

- 9cfd7d7: A phone app can now be connected to your agent apps with a one-time link, without holding the key to the whole daemon. The new `device_offer` tool sends a link (Telegram message with a button, or returned on request) that works once for 10 minutes; the device that opens it shows a two-digit number, and you confirm on the machine's chat channel by comparing it. The device then receives its own revocable token, limited to the apps you granted (`"*"` or a list) and optionally the session read routes. Out-of-grant use answers `grant_out_of_scope`; a revoked device answers `access_revoked`, and a device idle for 90 days loses its access.

  Such a device shows up in `agentproto devices list` (kind `app`, with its apps) and is renamed and revoked with `device_rename` / `device_revoke` and the `devices` commands; `device_pair_pending` lists requests waiting for confirmation. No tool can confirm a request, and without a confirmation channel nothing is granted. The daemon serves the link's landing page at `/pair` and the Android App Links proof from `~/.agentproto/assetlinks.json`.

  An app can opt out of being opened from another device with `access: { remote: false }` in `APP.md`. Follows AIP-59 section 9 and AIP-53 `access`.

- ad9125f: Every installed app with a UI can now be installed from the browser as a desktop app (Chrome "Install", Safari "Add to Dock"). The daemon builds a web app manifest from `APP.md` and serves it at `/apps/<id>/manifest.webmanifest`, serves the icons under `/apps/<id>/icons/<n>`, and adds the manifest, theme-color and apple-touch-icon tags to the page at `/apps/<id>/ui`. A page that already links its own manifest is left alone.

  A new optional `ui.install` block in `APP.md` refines the result: `shortName`, `themeColor`, `backgroundColor`, `display` and `icons` (paths inside the app). Without it the name comes from the app, the icon from `store.icon` if set, otherwise a generated one with the app's initials. Icons are only served from inside the app folder and only if the file really is an image. Follows AIP-53 "Installable UI".

## 2.7.0

### Minor Changes

- b693448: App sessions for an app installed inside a git repo can read that repo's root config again, read-only: `.git` (plus the git dirs a linked worktree's `.git` file points at), `.gitignore`, `.claude/`, `.codex/`, `.mcp.json`, `CLAUDE.md` and `AGENTS.md`. Fixes Claude Code steps starting with "Settings file could not be read: EPERM" and running without the project's hooks and permission rules, and `rg` / `git` failing on the hidden `.git` from the app dir.

  New `boundaries.hostReads` in APP.md / `defineApp`: paths relative to the host repo root (a sibling package's built CLI, a shared folder) that the app's sessions may read. The loader rejects absolute and `..` entries; the daemon resolves symlinks, refuses entries outside the host repo or naming the whole repo, and masks secret files inside them. Nothing in the host repo becomes writable, and the rest of its working tree stays hidden. Because `.git` is readable, committed content of the host repo is reachable through git; `.git/config` is masked when it embeds credentials (URL userinfo or `extraheader`), with a warning. The loader also rejects `.` and whitespace-padded `hostReads` entries.

### Patch Changes

- fd9d763: Allow caller-provided `driverCtx.secrets` to satisfy `DRIVER.md` `auth.state.env` before falling back to `process.env` in `loadAppBundledTools` (with snake_case fallback for `metadata.http`), forward scoped `secrets` / `resolveSecrets` through `runBundledAppTool` and `performExposedToolCall`, and invalidate the cached `internalToolServerPromise` on `app_install`, `app_resync` (when changed), `app_uninstall`, and `routine_reconcile` so newly installed or updated apps' exposed tools are immediately dispatchable without a daemon restart.
- 6b5a1a7: `boundaries.hostReads`: the loader and `defineApp` now refuse an entry holding a line terminator (`\n`, `\r`, U+2028, U+2029) anywhere, like the AIP-53 APP.schema.json pattern does. `HOST_READ_PATH_RE` is now the schema's own pattern, anchored at both ends.
- Updated dependencies [8168760]
- Updated dependencies [da79225]
  - @agentproto/driver-http@0.3.0
  - @agentproto/tool@0.8.0
  - @agentproto/driver-cli@0.3.4
  - @agentproto/driver@0.4.4
  - @agentproto/bridge@0.3.4

## 2.6.2

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver-cli@0.3.3
  - @agentproto/driver@0.4.3
  - @agentproto/driver-http@0.2.3

## 2.6.1

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
- Updated dependencies [5b792bc]
  - @agentproto/agent@0.6.1
  - @agentproto/bridge@0.3.3
  - @agentproto/workspace@2.0.1
  - @agentproto/driver-cli@0.3.2
  - @agentproto/driver@0.4.2
  - @agentproto/driver-http@0.2.2
  - @agentproto/tool@0.6.1
  - @agentproto/workflow@0.8.0
  - @agentproto/workflow-loader@0.2.10

## 2.6.0

### Minor Changes

- 42ffebb: A tool authored by `create_tool` can now be run by an agent, in the same session that created it: the new daemon verb `created_tool_call` is in every session's tool list from the start. Every call needs a human-approved, single-use `created_tool_call` approval bound to the tool id, the exact arguments and a hash of the tool's TOOL.md, DRIVER.md and every file in its bundle directory (`.agentproto/tools/<id>/`, where the driver's script must live: an argv, `cwd` or relative-path `..` pointing elsewhere is refused, and an absolute `bin` is refused inside the workspace or hashed when outside it), requested by the calling session; the TOOL.md `approval` class does not lift it. Only tools carrying the `create_tool` authoring marker run this way. `agentproto agent create --grant <action>` (repeatable) and `create_agent`'s `grants` write `actions.granted`; nothing is granted by default, and `create_agent` only lets a calling agent grant actions its own manifest holds.

  The bundle is read once, hashed, and run from a private snapshot, so a script edited after the approval is refused and cannot swap in during the run. `approval_request` for this kind ignores the caller's `title` and `preview`: the daemon builds them from the real tool id, driver command, args, files and hash, and refuses a payload whose hash is not the tool's current one.

- 936d50e: Exposed imported tools keep their result, widget link and `ui://` view on the `/mcp` gateway. An `imported:` entry of `exposes.tools` now returns the import's `CallToolResult` unchanged (image blocks, `structuredContent`, `isError`, `_meta`), carries the imported tool's `_meta.ui` on `tools/list`, and passes only the input keys its `inputSchema` declares. The new APP.md key `exposes.resources` (distinct `ui://` URIs, validated by `parseExposedTools`) is the per-app allowlist the gateway relays on `resources/read`; any other URI is answered as unknown.
- 6998655: Apps expose imported MCP tools at write and approve access, and `requires.apps[].tools` grants provider tools to the consumer's own agents.

  - `exposes.tools` accepts an `imported:<alias>/<tool>` entry at `access: write` or `approve`, with the same visibility as a bundled entry: hidden in mode `read`, visible in mode `all`, to an AGENT.md opt-in, or through a grant. The caller session reaches the imported server.
  - The gateway re-checks `exposes.tools` per entry (`checkExposedTools`): an invalid entry is skipped and logged on its own, the app's other tools stay.
  - `POST /apps/:appId/tool-call` runs a `write` or `approve` exposed tool only for a caller session with an opt-in, a grant or mode `all`; reads work as before. It applies the gateway's deny rules to every exposed tool, reads included: the caller's tool deny grants and the request's `?denyTools=` / `?allowTools=`, through the same check `/mcp` uses. `agentproto mcp-app` forwards `$AGENTPROTO_SESSION_ID` as the caller.
  - `requires.apps[].tools` (AIP-53 Requirements) lists provider tool MCP names (`bureau_navigate`). Sessions the daemon runs from the consumer's own AGENT.md files (`app_run`, or a manifest path the app declares) get them at the provider's access class. An unexposed name refuses the consumer's install; a missing or unmet provider is reported as `unmetRequires` (`not-installed`, `version-mismatch`, `tool-not-exposed`) by `app_install` and `app_list` and grants nothing. The loader refuses a non-MCP-name `tools` entry, two `apps` entries with the same id, and an unknown `requires` key.

- 8fc52f6: APP.md gains `exposes.prefix` and `exposes.tools` (`{ id, access: read|write|approve, description, inputSchema?, mcpName?, approvalArg? }`), validated at load: `read` is refused on a mutator-tagged or `mutates` tool, `approval*` ids and colliding MCP names are refused. `exposedToolName` is the single place that computes the MCP name (`<prefix>_<name>`, never `:` or `/`). `agentproto mcp-app` registers only `--access read` tools by default (`--access read,write` to opt in), with their real input schema and `readOnlyHint`/`destructiveHint`, and still forwards the original tool id to the daemon. An app without `exposes.tools` keeps the old behavior with a stderr warning. Daemon registration of these tools is not part of this change.
- 4616de7: The daemon's /mcp gateway now registers the `exposes.tools` of every installed app as `<prefix>_<name>` tools, right after `app_install` and without a restart. `access: read` tools are visible to every caller; `write` and `approve` tools only to a session whose AGENT.md lists the exact MCP name in an `{ kind: mcp, server: agentproto, allow: [...] }` entry (`exposedToolOptIn`, carried across restart and continue-fresh). Exposed tools go through the same deny gate and `?denyTools` filters as the built-in ones. `defaults.apps.exposedTools` (`read` default, `off`, `all`) is the kill-switch, read per request and honored by `POST /apps/:appId/tool-call` too. `app_install` refuses a prefix already held by another app or reserved by a daemon tool family (reinstalling the same appId is allowed); `exposes` is persisted in the app registry. `approval*` ids are never exposed. The transitional rule that every exposed id must be in `ui.tools` is lifted. `mcp-app` now warns on an unknown `--access` value instead of failing, and a malformed or empty `exposes.tools` no longer silently falls back to the legacy behavior.
- 4945451: An AIP-53 link-session token can read `GET /sessions/:id/capabilities` for its own session, next to the three existing read routes. Under a link token, `permissions_respond` is dispatched only when the permission `id` is pending for the linked session: an unknown id or one from another session is refused. `defineApp` now accepts an empty `ui.toolScope` entry only for the tools the daemon checks this way (`TOOL_SCOPE_OWNERSHIP_CHECKED_TOOLS`, `permissions_respond` today), and the daemon refuses an empty entry for any other tool under a link token.

### Patch Changes

- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2
  - @agentproto/driver-cli@0.3.2
  - @agentproto/driver-http@0.2.2
  - @agentproto/bridge@0.3.2

## 2.5.0

### Minor Changes

- bb8ae6b: AIP-53 `services[].expose`: a service declared in APP.md can ask the host for a public URL through a tunnel.

  - `@agentproto/app`: `AppService.expose?: { auth?: "guard" | "service"; hostname?: string }` (new `AppServiceExpose` type), validated by `parseServiceList`, `defineApp` and the loader, carried through `emit`. Closed object, `auth` enum, hostname a lowercase DNS label or FQDN; `expose` without `port` is rejected with `services[i].expose requires a port`.
  - `@agentproto/runtime`: one tunnel per exposed service through the daemon's `TunnelRegistry`, keyed `app.<a>.<s>.<h>` (AIP-53 Tunnel key as amended by agentproto/agentproto#152: slugged app id, service name, 8 hex of sha256 of `<appId>:<name>`, always within the provisioner key alphabet; new `TunnelRegistry.ensureKeyed` / `findByKey`, tunnels found again by their stamped owner), so a reinstall or a daemon boot gets the same tunnel back. A kept service whose spawn origin is no longer the current one is respawned with the new `AGENTPROTO_PUBLIC_URL`. The tunnel is ensured before the process spawns and the bare origin is passed as `AGENTPROTO_PUBLIC_URL`; `auth: service` is an unguarded tunnel, `auth: guard` keeps the access guard and never puts the entry link in the env. A failed tunnel never fails the install nor blocks the process. The install result and `app_status` report each exposure (publicUrl, auth, stable, state, tunnelId). Uninstall, removing the service, or dropping `expose` deletes the tunnel. The provider is host config, `defaults.apps.exposeProvider`; unset, it is `cloudflare-provisioned` when registered, else `cloudflare-managed`, else `cloudflare-quick` reported as not stable.

- ef716d5: AIP-53 `services[].activation`: a service can opt into on-demand activation instead of being kept running, so a service that is only needed occasionally no longer runs (and can no longer crash-loop or be orphaned) when nobody uses it.

  - `@agentproto/app`: `AppService.activation?: { mode: "always" | "on-demand"; idleStopMs?: number; startTimeoutMs?: number }` (new `AppServiceActivation` type, `DEFAULT_SERVICE_IDLE_STOP_MS` = 300000 and `DEFAULT_SERVICE_START_TIMEOUT_MS` = 30000), validated by `parseServiceList`, `defineApp` and the loader, carried through `emit`. Closed object; `mode` is required; `on-demand` requires `port` (`services[i].activation.mode 'on-demand' requires a port`); `idleStopMs` is an integer 1000..86400000 and `startTimeoutMs` an integer 1000..300000, both refused under `mode: always`. Omitted `activation` keeps the existing keep-alive behaviour. The vendored `APP.schema.json` gains the same field (listed in `specs/spec-drift-allowlist.json` until the upstream AIP-53 amendment merges).
  - `@agentproto/runtime`: an `on-demand` service is no longer spawned at install and boot. The daemon listens on the declared `port` (loopback, and the target of the `expose` tunnel) and starts the process on the first request with `PORT` set to a free loopback port, proxies HTTP and WebSocket upgrades to it, and stops its process group after `idleStopMs` without an open request or connection. Requests arriving during a cold start wait for it (one start serves them all, bounded by `startTimeoutMs`); a start that fails answers `503` with `Retry-After` and no detail in the body, and the restart policy's backoff (1s doubling to 60s) becomes a start circuit breaker with no give-up state. A crash while running returns the service to idle instead of restarting it. Owner records carry `activation: "on-demand"`; flipping a service between `always` and `on-demand` replaces the running owner so the port changes hands; a bind failure is reported like a failed start (`port <n> is already in use`). `app_status` reports `services.activations` (`idle`, `starting`, `running`, `stopping`, `absent`), and daemon stop stops every on-demand host and its process. `startAppServiceProcess` gains an internal single-attempt mode (`singleAttempt.onExit`: no restart loop, no entry in the supervisor registry) that the host builds on.

## 2.4.1

### Patch Changes

- b67f58e: AGENT.md `tools` accepts the AIP-42 structured item `{ kind: mcp, server, allow?, deny? }` and refuses a malformed one (missing `server`, a `/` in a name, an extra key, an unknown `kind`); the item is part of the generated agent schema and exported as `McpToolRef` / `ToolRef`. The operator `tools` item is that same schema, taken from the agent package, and still accepts the deprecated scoped form `{ id, source?, scope? }`. `projectAgentToSpawn` maps each structured item to a per-server `allowTools` / `denyTools` (`servers` on the projection) instead of dropping it with a warning; a deny wins over an allow and over any other item admitting the same tool, and a bare string joins the `agentproto` server. The spec generator gains `--inline-ref <def>` and proves disjoint closed-object `oneOf` branches, so the agent package is now covered by `check:spec-drift`. The vendored specs are re-synced, which regenerates the memory frontmatter schema line; the bridge and `refKey` in the app package take the widened `ToolRef` (a server ref keys as `mcp:<server>`).

  Narrowing: a `server` in an operator or agent `tools` item must now match `^[A-Za-z0-9_.-]+$`, so a URL such as `https://mcp.local` is refused; use a host name such as `mcp-local`. The spawn still carries a single `allowTools` list for the daemon gateway, so a filter on any other server, or a `denyTools` with no allowlist, is exposed on `servers` and reported as a harness warning ("not applied") rather than enforced. The corpus validator and the corpus-cli bundle register the AIP-42 AGENT schema they now `$ref`.

- 59256dd: Reject an absolute or `..`-containing `cwd` on an app `services[]` entry, matching AIP-53 (the service must start inside its app directory). Both were previously accepted: `/abs/dir`, `../x` and `a/../b` now fail validation with an error naming the service and the `cwd` field. `.` and plain relative paths such as `sub/dir` are unchanged. Also syncs the vendored AIP-53 `APP.schema.json` services schema to canonical.
- e47f3cd: AIP-42 `AgentEntry`, one AGENT.md renderer, and a configurable instructions composer.

  - `@agentproto/agent` exports `AgentEntry { agent, body? }` and `renderAgentMd(entry)`, the single AGENT.md renderer. `agentVerbs` (create and update) and the app emitter both go through it, so the same agent renders to the same bytes on either path. The body is trimmed on render, so an update no longer grows blank lines.
  - `defineAgent` refuses a missing or blank `model` with `model is required` (the generated schema types `model` as `any`, so a blank string used to pass).
  - `composeInstructions(handle, body, opts?)` takes `boundariesHeader` and `sectionOrder`. The default boundaries header is now `Hard rules (these MUST be followed):`, without the em dash.
  - `@agentproto/manifest`: `DoctypeSpec` gains an optional `render(handle, body)` hook that `create` and `update` use in place of the generic frontmatter renderer.
  - `@agentproto/skill` exports `SkillEntry { skill, body }`.
  - `@agentproto/app`: `renderAgentManifest` and `emitApp` delegate to `renderAgentMd`; ref comments cite AIP-54.

- 59256dd: Reject absolute and `..`-containing `cwd` values on an AIP-53 app `services[]` entry, so a service can only start inside its app directory. The vendored `specs/resources/aip-53/draft/APP.schema.json` services schema is resynced to canonical, and the now-obsolete `pending/services` draft schema is removed. This mirrors the changeset already present at `.changeset/app-services-cwd-relative.md`.
- Updated dependencies [b67f58e]
- Updated dependencies [152ec6e]
- Updated dependencies [e47f3cd]
- Updated dependencies [152ec6e]
- Updated dependencies [e301b84]
- Updated dependencies [9fb4e90]
  - @agentproto/agent@0.6.0
  - @agentproto/bridge@0.3.1
  - @agentproto/workspace@2.0.0
  - @agentproto/driver@0.4.1
  - @agentproto/tool@0.6.1
  - @agentproto/driver-cli@0.3.1
  - @agentproto/driver-http@0.2.1

## 2.4.0

### Minor Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

### Patch Changes

- f41d51c: Docs-only sync: the `@agentproto/app` README now documents the AIP-53 `services` production-hosting surface as deterministic managed child processes, including the structured `{ name, command, args?, cwd?, port? }` declaration, legacy `entry` compatibility, boot re-ensure via `daemon.resumeServicesOnBoot`, and manifest reconciliation on install/uninstall.
- Updated dependencies [001368d]
- Updated dependencies [52f8616]
- Updated dependencies [97a0074]
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [97a0074]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
  - @agentproto/agent@0.5.0
  - @agentproto/workspace@1.1.0
  - @agentproto/bridge@0.3.0
  - @agentproto/driver-cli@0.3.0
  - @agentproto/driver-http@0.2.0
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/workflow@0.8.0
  - @agentproto/workflow-loader@0.2.10

## 2.3.0

### Minor Changes

- d732326: App services run as deterministic managed processes: replace the LLM-prompted owner session with a detached, non-PTY child process spawned and supervised by the daemon (sessions-registry registration, structured `cwd/command/args` service declarations with legacy `entry` compatibility, restart backoff + rolling-window cap, group-kill cleanup gated by PID-identity checks, per-app serialization, own `daemon.resumeServicesOnBoot` knob defaulting on, and full reconcile purging services removed from a manifest).

### Patch Changes

- Updated dependencies [733a92a]
  - @agentproto/workspace@1.0.2
  - @agentproto/mastra@0.2.20

## 2.2.0

### Minor Changes

- d81be85: `setup[]` (AIP-53): apps can declare an ordered, idempotent post-install configuration pipeline. `types.ts` gains a discriminated `AppSetupStep` union on `kind` (`cmd`, `prompt`, `oauth`, `external`, `choice`, `auth-profile`, `pairing`, `check`, plus vendor `x-*` steps) mirroring the vendored `APP.schema.json` field-for-field, and `manifest-fields.ts` validates each step's per-kind shape (`when`/`skip_if`/`persist`/`options`/`check` sub-shapes included). `defineApp` enforces conformance rule 10 purely (no I/O, nothing executed): non-empty when present, unique step ids, `when.step` naming an EARLIER step, exactly one `persist` slot per declaring step, `choice.default` among its options, and no `persist.answer` on a `type: secret` prompt — every violation names the step id. `emit` writes `setup` verbatim into APP.md frontmatter only when set; `loadAppHandle` reads it back and re-validates. A host's setup engine runs the steps; app-kit only carries the declaration.
- d81be85: Add AIP-53 `setup[]` — an ordered, idempotent post-install configuration pipeline carried by an app manifest. `types.ts` exports a discriminated `AppSetupStep` union (`cmd`, `prompt`, `oauth`, `external`, `choice`, `auth-profile`, `pairing`, `check`, plus vendor `x-*`) and the supporting `AppSetupWhen`, `AppSetupSkipIf`, `AppSetupPersist`, `AppSetupOption` and `AppSetupCheck` types; `manifest-fields.ts` validates each step's per-kind shape against the vendored `APP.schema.json`; `defineApp` applies conformance rule 10 purely (non-empty, unique ids, `when.step` names an earlier step, exactly one `persist` slot, `choice.default` among its options, no `persist.answer` on a `type: secret` prompt); `emit`/`loadAppHandle` carry it verbatim.

## 2.1.0

### Minor Changes

- 70d533f: `@agentproto/app-kit` adds newly exported `parseServiceList` (and its `ServiceListResult` type) — a non-throwing wrapper around the `services:` manifest validator shared with `defineApp`/`loadAppHandle`, so callers outside the throw-based `normalizeManifestFields` flow get the same rule set.

  `@agentproto/runtime`'s `parseAppServices` now delegates to app-kit's `parseServiceList` instead of carrying its own duplicate validator, unifying the two previously-divergent `services:` rule sets. Install-time validation tightens accordingly (leading-letter names, no unknown object fields, fail-fast on the first bad entry, and an explicitly-present empty `services: []` is rejected).

- 70d533f: `@agentproto/app-kit` exports a new `parseServiceList` — a non-throwing wrapper around the `services:` manifest validator already used by `defineApp`/`loadAppHandle` — so callers outside the throw-based `normalizeManifestFields` flow get the same single rule set.

  `@agentproto/runtime`'s `parseAppServices` now delegates to `@agentproto/app-kit`'s `parseServiceList` instead of carrying its own duplicate validator, unifying the two previously-divergent `services:` rule sets. This changes install-time validation behavior: service names must now start with a letter (a digit-leading name like `0abc` is rejected, though consecutive/trailing hyphens are now allowed), unknown object fields on a service entry are now rejected, validation now fails fast on the first bad entry instead of accumulating every entry's errors, and an explicitly-present but empty `services: []` is now rejected instead of being treated as a no-op.

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [2760272]
- Updated dependencies [74f982c]
  - @agentproto/agent@0.4.1
  - @agentproto/driver@0.3.3
  - @agentproto/driver-cli@0.2.5
  - @agentproto/driver-http@0.1.13
  - @agentproto/mastra@0.2.19
  - @agentproto/tool@0.5.2
  - @agentproto/workflow@0.7.2
  - @agentproto/workflow-loader@0.2.9
  - @agentproto/workspace@1.0.1

## 2.0.0

### Major Changes

- 6ec4039: **BREAKING**: `workspace/v2` (AIP-34, tree composition) replaces `workspace/v1` outright — there is no parallel v1 schema, no v1↔v2 mixed tree, and no legacy compatibility path. `defineWorkspace`, `WorkspaceDefinition`/`WorkspaceHandle`, `workspaceFrontmatterSchema`, `parseWorkspaceManifest`/`workspaceFromManifest`/`writeWorkspaceManifest` now mean v2: `schema` is `"workspace/v2"`, and `type` (a node kind resolved against a tree's `TYPES.md`) is a new REQUIRED field. A caller constructing `{ schema: "workspace/v1", ... }` or omitting `type` now fails validation — see AIP-34 §Migrating from workspace/v1 for the (small) field-by-field rewrite note.

  One schema backs load, export, and verify: `writeWorkspaceManifest` (.ts → .md) and `parseWorkspaceManifest`/`workspaceFromManifest` (.md → object) both validate through `workspaceFrontmatterSchema`, so they can never drift from each other.

  New optional fields: `wall` (four visibility levels: shared/isolated/sealed/hard — default isolated), `includes`/`exports` (two-sided consent doors), `agents`/`routines` (declared manifests this node hosts), `secrets`/`uses_secrets` (never-inherited secret grants, pairs with a new additive `workspace:` access-entry kind on AIP-19 SECRETS.md), `apps`/`accepted_apps` (versioned app attachments — crossing to another node needs that node's explicit `accepted_apps` consent, same two-sided shape as includes/exports), `work` (AIP-20 WORK.md reference — a project's status/board, not a flat status file), and `policy.limits` budget aggregation (most-restrictive-wins down the tree). Companion formats: `TYPES.md` (node-type registry), `agentproto.lock` (tree-wide app/pack lockfile), `EXPORT.md` (sealed/hard digest) — each with its own schema + parse/write pair.

  Adds the first version of the cross-node verifier, `checkWorkspaceTree` (`@agentproto/workspace/checker`) and the CLI surface `agentproto workspace check <dir>`: validates node `type` against `TYPES.md` (allowed parents, wall floor, required files), two-sided `includes`/`exports` and `apps`/`accepted_apps` consent, `uses_secrets` grants against the provider's `SECRETS.md` (plus a no-literal-secret-values heuristic), `policy.limits` budget aggregation, and path confinement (tree-relative paths, no `..` traversal, no symlink escape — checked via realpath, not just the string) on every file reference the checker resolves.

  `@agentproto/app-kit`'s `defineApp`/`WorkspaceShorthand`/`emitApp` migrate along with it: a `WorkspaceShorthand` now accepts an optional `type` (defaulting to `"app"` — an app-kit workspace is a standalone root, not a node in anyone's `TYPES.md` tree), and `emitApp` writes `schema: "workspace/v2"` to the WORKSPACE.md it generates. A caller reading an emitted WORKSPACE.md and asserting `schema === "workspace/v1"` needs updating.

### Patch Changes

- cc7ba9f: Docs sync for features already shipped: the `agentproto app tunnel` verb (`@agentproto/cli` README) and the AIP-53 `services:` production-hosting block (`@agentproto/app-kit` README). README-only changes; no source behavior changed.
- Updated dependencies [6ec4039]
- Updated dependencies [6ec4039]
  - @agentproto/workspace@1.0.0

## 1.10.0

### Minor Changes

- 0d1cb7b: Add AIP-42 agent manifest authoring: the shared `renderAgentManifest` in app-kit, the `agentproto agent create|list` CLI verb, the daemon `create_agent` MCP tool, and spawn-time `agentId`/`agentPath` manifest defaults (plus `sessions start --agent`).
- 5a1a7e0: Add the AIP-53 `services` production-hosting field: a validated, frozen `services: [{ name, entry, port? }]` array on `AppDefinition`/`AppHandle` that `defineApp`, `emitApp` and `loadAppHandle` carry verbatim. app-kit never executes a service `entry`; the host spawns one keep-alive service-owner session per entry at install time. The `services` load error shares the `invalid services declaration` phrase with the runtime install-time launcher.
- 5a1a7e0: Add the AIP-53 `services` frontmatter field (`services: [{ name, entry, port? }]`) — an app's production hosting surface, distinct from the dev-only `dev.launch`. `defineApp`, `loadAppHandle` and `emitApp` validate it (non-empty array, unique kebab-case `name`, non-empty `entry`, optional 1..65535 `port`, no extra keys) and carry it verbatim / round-trip it. app-kit never executes a service `entry`: the host spawns one keep-alive service-owner session per entry at install time (later work item), and `dev.launch` remains validation-only.

### Patch Changes

- Updated dependencies [3a02a3b]
  - @agentproto/agent@0.4.0
  - @agentproto/mastra@0.2.18

## 1.9.0

### Minor Changes

- 0bc2def: A2 — git workspace lifecycle in the sandbox:

  - `@agentproto/runtime`: `appServe` pulls the app's declared `storage: github` `pull-push` workspace inside the box after `app_install` (new exports `readAppGithubWorkspaceSync`, `pullAppGithubWorkspace`, `boxGitRunner`, `boxSyncTree`), an opt-in close-time push rides `onBeforeTeardown` (`createGithubWorkspacePushAtClose`, `composeTeardownHooks`), token lookup via `resolveGithubWorkspaceToken`, and a failed seed clone in `app-workspace` now removes the just-created empty mount dir and warns on a failed auth scrub. New optional `exec` on `SandboxServeHost`.
  - `@agentproto/app-kit`: new `workspaceFromMarkdownText` parses `WORKSPACE.md` text without touching the filesystem (same manifest parse `loadAppHandle` runs), returning `undefined` for anything unparsable or schema-invalid.
  - `@agentproto/storage-github`: `GithubWorkspaceSyncOpts.gitRunner` now also accepts an `AsyncGitRunner`, so the sync contract can be driven over remote exec seams; `writeAuthConfig` is now async and accepts either runner shape.

- 0bc2def: A2 — git workspace lifecycle in the sandbox:

  - `app_install`'s seed-clone follow-ups in `app-workspace`: a failed seed clone now removes the just-created empty mount dir again (nothing of the user's is ever deleted — `rmdir` only succeeds when the dir is empty), and a failed persisted-auth scrub (`git config --remove-section` after a clone) is warned about instead of silently dropped, so the "no credential at rest" guarantee is self-checking.
  - `appServe` pulls the app's declared `storage: github` `pull-push` workspace INSIDE the box after `app_install` and before the UI server launches: empty/missing mount path is cloned, an existing checkout is fetched and merged `--ff-only` (a diverged local branch fails the pull, never clobbered). Git runs through the box's per-command exec seam (`boxGitRunner` is passed to `createGithubWorkspaceSync`), never the host's `spawnSync` against an in-box path. The GitHub token is resolved through the daemon's secrets broker (`resolveGithubWorkspaceTokenFromBroker`) — never ambient `process.env` — and `persistAuth: false` keeps it off the box's command line and out of `.git/config` (every git call injects it via `SandboxExecOpts.env`). `pull`'s outcome is read from a real discriminant (`PullResult.ok`), not a message substring. An invalid declaration, a missing token, or a failed pull is warned about and never breaks the serve.
  - Opt-in push at session close: a declaration carrying BOTH a non-`main` `sync.push.branch_policy` AND a non-`none` `pr_policy` opts in; the hook runs on the box proxy's `onBeforeTeardown` (the last moment the box filesystem is reachable), pushing the working tree as `agentproto/<session>` / `agentproto/turn-<id>` per the branch policy, never the base branch. It is wired on the spawn path AND on the restart/re-attach paths, so a resumed session pushes like a fresh one. Without the declaration (or with `main`), nothing pushes. Failures are warned, never block the teardown.
  - `@agentproto/app-kit` gains `workspaceFromMarkdownText`: parse WORKSPACE.md text without touching the filesystem — the same manifest parse `loadAppHandle` runs on the file, lifted to a string so a caller holding text read from a box gets the identical validated handle (returns `undefined` for anything unparsable).
  - `@agentproto/storage-github`: `GithubWorkspaceSyncOpts.gitRunner` now also accepts an async runner (per-call `await`; sync runners unchanged), a new `persistAuth` opt (default `true`) can skip persisting the auth header for remote-seam runs, and `pull` now reports `PullResult.ok` on every path. `@agentproto/storage`'s `PullResult` gains that optional `ok` discriminant (a healthy refresh is `seeded: false, ok: true`; a failed clone/fetch/merge is `ok: false`).

## 1.8.0

### Minor Changes

- 38a1c34: feat(app-kit,runtime): AIP-53 `ui.toolScope` link-token scoping, Telegram-identity-bound — closes the argument-scoping gap in `app_tool_call`/`POST /apps/:appId/tool-call` (an allowlisted UI tool like `conversation_read` could be called with ANY `sessionId`, not just the one it was shown for). `defineApp`'s `ui` gains an optional `toolScope` map (`{ toolName: { argName: "$link.<claim>" } }`), validated against `ui.tools` and carried through emit/load/install onto `InstalledApp.ui.toolScope`. A new privileged `app_link_mint` daemon tool (never placeable in `ui.tools`, refused unconditionally by `dispatchAllowlistedAppTool`) mints a short-lived, HMAC-signed link token bound to one `(appId, sessionId, telegramUserId)` — useless on its own until the opener's Telegram Mini App `initData` is verified against the daemon's stored bot token via the new `POST /apps/:appId/link-auth` (`app-link-auth.ts`), which exchanges it for a short-lived session token. `dispatchAllowlistedAppTool` runs in a fail-closed scoped mode under that session token: only tools in `ui.toolScope` are reachable, with their scoped arguments checked against the token's claims (absent → injected, mismatched → refused) — no union with `ui.tools`/`APP_UI_DISCOVERY_TOOLS`. `tunnelBearerAllowed` and the tool-call route's browser/bearer gates (http-server.ts) accept a valid session token ONLY for that one app's tool-call route and that one session's three read routes (`GET /sessions/:id`, `/events`, `/events/stream`); every other route, and the whole feature when no token is presented, is unaffected. New modules: `app-link-token.ts` (HMAC mint/verify, persisted `~/.agentproto/keys/app_link_hmac` key), `telegram-init-data.ts` (Telegram WebApp signature verification), `app-link-auth.ts` (the identity-bound exchange, single-use link tokens, audit logging), `app-link-gate.ts` (the HTTP-level predicates).

### Patch Changes

- 8b4135e: Docs: describe system-prompt channels per adapter, the sandbox-gone restart default, and the box-login bridge.

## 1.7.5

### Patch Changes

- Updated dependencies [fe3c879]
  - @agentproto/agent@0.3.0
  - @agentproto/mastra@0.2.17

## 1.7.4

### Patch Changes

- Updated dependencies [dee54cb]
  - @agentproto/workflow-loader@0.2.8

## 1.7.3

### Patch Changes

- 0e8cd2d: Serve stale app UI bundles while rebuilding; skip mtime-only rebuilds
- Updated dependencies [4e32602]
  - @agentproto/workflow-loader@0.2.7

## 1.7.2

### Patch Changes

- Updated dependencies [86f43d7]
  - @agentproto/workflow-loader@0.2.6

## 1.7.1

### Patch Changes

- 68c5ce6: Document ui.renders and terminal session list pagination.
- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver-cli@0.2.4
  - @agentproto/driver@0.3.2
  - @agentproto/driver-http@0.1.12

## 1.7.0

### Minor Changes

- b7ddf13: New optional `ui.renders`: the subset of `ui.tools` whose results the host displays in the app's UI. A server publishing the app as an MCP App links those tools to the app's `ui://` resource. `defineApp` rejects ids missing from `ui.tools` and duplicates; the field round-trips through `emit` and `loadAppHandle`.

### Patch Changes

- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver-cli@0.2.3
  - @agentproto/driver@0.3.1
  - @agentproto/driver-http@0.1.11

## 1.6.2

### Patch Changes

- 0ea7fe9: Store listing fields on app-catalog/v1 entries (all optional): `tagline`, `longDescription` (markdown), `screenshots` ({url, alt, width?, height?}), `categories`, `homepage`, `repository`, alongside the existing `icon` and `publisher`. Declared in an APP.md `store:` block and written by `agentproto app pack --release --entry`, which checks the media and copies them to `media/<appId>/<version>/` next to the entry (`--media-base-url` relocates them). `agentproto catalog verify` checks the listing (limits, https, alt text, image format and size); `--local-media <prefix>=<dir>` reads media from a checkout. `store/` is left out of release bundles. A relative top-level APP.md `icon` is no longer copied into a public entry.

## 1.6.1

### Patch Changes

- 8e87002: `app pack --release` also leaves out tests (root `test/` and `tests/`, `__tests__/` and `*.test.*` / `*.spec.*` anywhere), the root `README.md`, `CHANGELOG.md` and `CONTRIBUTING.md`, and repo tooling config (`.github/`, editor folders, `tsconfig*.json`, test runner and lint configs). `LICENSE` still ships.

## 1.6.0

### Minor Changes

- 1487de1: `.agentapp` packing honors an APP.md `package` block (`include` / `exclude` globs, `stripBuild`) and stages only the selected files. New `agentproto app pack --release` builds the UI first, drops dev-only files (UI sources, docs, data, scripts, logs, source maps, env files), fails when the built `ui.path` is missing, and strips `ui.build` from the packed APP.md.
- c72bbd4: Apps can call each other. `requires.apps` entries may now be objects
  (`{ id, version?, workflows? }`) next to bare ids, and `exposes.workflows`
  declares which workflows an app lets other apps run. A new `app_call` MCP verb
  runs an exposed workflow on behalf of an installed consumer app, checking the
  declared dependency, the workflow allowlist, the provider's exposed workflows
  and its installed version range, and returns the workflow's output with a
  distinct error code per refusal. `app_apply` also refuses an app whose declared
  dependency version range is not satisfied. The daemon is local-trust:
  `callerAppId` is a declaration check, not an authentication boundary.

### Patch Changes

- 530c3ec: Docs-only correction in the README: the `ui.build` captured-output path is now `~/.agentproto/logs/app-ui-build/<app>-<hash>.log` instead of `<appDir>/.agentproto/ui-build.log`, matching the runtime change in this PR.

## 1.5.0

### Minor Changes

- eb3d4d5: Add ui.extensions.openai v1 contract (entrypoints/icons/display/mentions) with emit/load round-trip

## 1.4.1

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0
  - @agentproto/driver-cli@0.2.2
  - @agentproto/driver-http@0.1.10

## 1.4.0

### Minor Changes

- d9cd5d7: Install apps from a git URL or a `.agentapp` and keep them in sync. `@agentproto/app-kit` now exports the AIP-53 bundle core (`packApp`, `unpackApp`, `aggregateSha256`, `collectFiles`, `isManifest`, `AgentAppPackError`), lifted out of the CLI with no behaviour change (unpack additionally refuses a manifest listing paths outside the bundle root). The runtime's `app_install` accepts exactly one of `{dir}`, `{url, ref?, subdir?}` (shallow git clone) or `{url}`/`{file}` for a `.agentapp`, installs remote sources under `<state dir>/apps/<slug>` with an atomic swap that keeps the data dir and survives a failed install, and records `InstalledApp.source` (`local` / `git` sha / `agentapp` sha256+version), surfaced by `app_list` and `app_status`. New `app_resync {appId}` compares the source (`git ls-remote` / re-downloaded bundle digest) and reinstalls when it changed. The CLI gains `agentproto app install <dir|url|file.agentapp> [--ref] [--subdir]` (URL/bundle installs are executed by the daemon) and `agentproto app resync <appId>`; `app pack`/`unpack` are now thin wrappers over app-kit.
- 6a1bedc: App-spawned sessions (`app_run`, and workflow agent steps whose workflow carries an `appId`) now get filesystem zones: the installed app source is read-only, the run workspace and app `data/` dir are writable, everything else is denied. Enforced on the daemon's own file/command tools always; on the harness's native tools (claude-code) via `@agentproto/command-sandbox` zoned mode plus host `CLAUDE.md`/`AGENTS.md` exclusion when the adapter and OS sandbox support it. Apps opt into `boundaries: { enforce: "required" }` in `defineApp`/`APP.md` to refuse a spawn instead of silently downgrading when native enforcement isn't available.

### Patch Changes

- dfeebb6: APP.md gains optional `placement`, `requires` (object form: browser/fs/gpu/secrets/apps; the flat app-id array still works), `exposes` and `accepts` keys, validated in `defineApp` and `loadAppHandle`, surfaced on `AppHandle`, and round-tripped by `emit`. Semantics only; no scheduling behavior.
- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
- Updated dependencies [461df5e]
- Updated dependencies [036c9df]
  - @agentproto/mastra@0.2.16
  - @agentproto/driver-cli@0.2.1
  - @agentproto/agent@0.2.5
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2
  - @agentproto/workflow@0.7.1
  - @agentproto/workspace@0.1.4
  - @agentproto/driver-http@0.1.9
  - @agentproto/workflow-loader@0.2.5

## 1.3.1

### Patch Changes

- afe8324: Republish: `peekAppUi`, the `loadAppHandle` re-export, and `loadAppBundledTools` were added in #1470 but never versioned, so the published `1.3.0` predates them. This broke every fresh `@agentproto/cli@1.1.0` install (`SyntaxError: ... does not provide an export named 'peekAppUi'` on `agentproto --version`, since cli's built `cli.mjs` imports it from `@agentproto/app-kit@1.3.0`). Same failure mode as the `0.3.0` republish (auth/app-kit skew, #468/#470) — no code change, version-only.

## 1.3.0

### Minor Changes

- cd00daa: Apps may now bundle their own AIP-14 `TOOL.md` contracts and AIP-30 `DRIVER.md` implementations (`kind: cli`/`http`) under `.agentproto/tools/<id>/TOOL.md` and `.agentproto/drivers/<id>/DRIVER.md`. `loadAppHandle` (app-kit) discovers and loads them; the runtime's `compileWorkflow` seam merges an app's own tools/drivers over the daemon passthrough registry for every `WORKFLOW.md` `tool` step it owns, with an app tool id winning over a daemon tool of the same id. `driver` gains `driverDefinitionFromManifest`, factored out of `driverFromManifest` so kind-specific sugars can build from a DRIVER.md manifest directly. `driver-http`'s non-2xx errors now include a body excerpt, not just the status code.
- d6d86b6: App-bundled kind:cli drivers spawn subprocesses with the app root as cwd, with metadata.cli.cwd override

### Patch Changes

- 4e398a9: Unify the display-mode toggle into `@agentproto/app-client/display-mode`: the panel bridge and the `window.McpApp` bridges now share one installer with host-aware placement (`safeAreaInsets`), theme support, an `optimistic` mode, and `mountToggle` for inline placement. Runtime exports `injectMcpAppBridge` / `MCP_APP_BRIDGE_SCRIPT`; the bridges expose `getHostContext` / `onHostContext` / `displayMode`.
- Updated dependencies [cd00daa]
- Updated dependencies [d6d86b6]
- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [502f4c9]
  - @agentproto/driver@0.2.4
  - @agentproto/driver-http@0.1.8
  - @agentproto/driver-cli@0.2.0
  - @agentproto/workflow@0.7.0
  - @agentproto/workflow-loader@0.2.4
  - @agentproto/mastra@0.2.15

## 1.2.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/agent@0.2.4
  - @agentproto/mastra@0.2.14
  - @agentproto/workflow@0.6.1
  - @agentproto/workflow-loader@0.2.3
  - @agentproto/workspace@0.1.3

## 1.2.0

### Minor Changes

- 264c4c7: Add an optional `csp.frameDomains` field to app frontmatter/UI types so apps can declare trusted embedding origins; forwarded into the installed-app UI definitions.
- 79991e7: `app serve` now honours APP.md frontmatter `ui.path` when resolving the UI root (falling back to the legacy `.agentproto/ui/`), fails with a clear exit-2 error when the resolved UI root is missing, and sandbox app serves carry the in-box serve-log error text on `SessionAppServeInfo.message`. Adds exported `resolveAppUIRoot` (app-kit), `createAppServeRequestHandler` (cli), and `serveLogPath`/`extractServeError` (runtime).

## 1.1.1

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow@0.6.0
  - @agentproto/workflow-loader@0.2.2
  - @agentproto/mastra@0.2.13

## 1.1.0

### Minor Changes

- 66f73d9: **AIP-53 rule 7**: Enforce absolute filesystem paths for `artifact.path` and `skill.path` in `defineApp`. Relative paths have no defined base at emit time and are now rejected with descriptive error messages.

  **AIP-15 × AIP-41**: Add optional `routines` field to WorkflowDefinition for declaring ROUTINE.md-driven schedules (preferred form) alongside legacy `triggers: [{ kind: schedule }]` support. Introduces new `RoutineRef` type supporting `ref`, `file`, and `inline` variants.

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [66f73d9]
- Updated dependencies [81752fa]
- Updated dependencies [2f37e7b]
  - @agentproto/workflow@0.5.0
  - @agentproto/mastra@0.2.12
  - @agentproto/agent@0.2.3
  - @agentproto/workflow-loader@0.2.1
  - @agentproto/workspace@0.1.2

## 1.0.0

### Major Changes

- d66ffe3: app-kit: Remove typed support for the book/library contract (AppLibraryDefinition, AppLibraryBook). The library.books convention now lives as untyped APP.md frontmatter — apps that need the book contract hand-write it directly without type validation.

  cli: Update comments to reflect that app-kit has no typed support for the library.books convention; CLI continues to read it directly from frontmatter.

### Minor Changes

- 4d01e5c: Add the "book contract" — optional `category` + `library.books` fields to app definitions, allowing apps to self-identify as book bundles for catalog/library substrates. Includes validation, round-trip support, and a new `--template book` option in create-agentproto-app, bundled with an `install-agentproto-app` skill for tier-1 installs.

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
  - @agentproto/workflow@0.4.0
  - @agentproto/workflow-loader@0.2.0
  - @agentproto/mastra@0.2.11
  - @agentproto/agent@0.2.2
  - @agentproto/workspace@0.1.1

## 0.8.0

### Minor Changes

- 8215419: Give installed apps a data directory distinct from their source directory. The `app_data_*` plane now anchors to `InstalledApp.dataDir` (default `<dir>/data`) rather than the app's `dir`. Custom data directories are set with `app_install {dataDir}` / `agentproto app install --data-dir`, or hinted by APP.md `data: { dir }`. Full backward compatibility: pre-dataDir files under `<appDir>` are still found via fallback; under the default layout the legacy `data/` spelling is collapsed so existing paths continue to work.
- e655351: Support UI-only apps in app-kit; move builtin daemon panels into @agentproto/apps

### Patch Changes

- @agentproto/mastra@0.2.10

## 0.7.1

### Patch Changes

- Updated dependencies [f0c51a7]
  - @agentproto/agent@0.2.2
  - @agentproto/workflow@0.3.1
  - @agentproto/workflow-loader@0.1.5
  - @agentproto/workspace@0.1.1
  - @agentproto/mastra@0.2.9

## 0.7.0

### Minor Changes

- 0097d36: Add a new opt-in, read-only external filesystem plane for installed apps: an app can declare `externalReadRoots` (a manifest field on `AppDefinition`/`AppHandle`/`AppFrontmatter`/`InstalledApp`) to be granted read access to a real host folder outside the daemon's sandbox — e.g. a user's actual `~/Downloads/applications` — without touching the existing app-data (app-owned dir) or fs-tools (workspace-root) planes.

  Each root is `~`-expanded, resolved absolute, and validated to exist as a real directory at install time (`app_install`/`app_apply` fail fast otherwise). Two new MCP tools (`app_external_list`, `app_external_read`) and a new `GET /apps/:appId/external-blob?root=&path=` HTTP route read from a granted root only when the caller's `root` argument is an exact match — no prefix/fuzzy matching. `app_external_read` serves only an allowlist of text-ish extensions under a 2MB cap; binary content (PDFs, images, …) streams through the HTTP route instead. There is no write or delete tool for these roots anywhere in the daemon.

### Patch Changes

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

- Updated dependencies [e2314b3]
- Updated dependencies [b95e23b]
- Updated dependencies [b1a8b7e]
  - @agentproto/mastra@0.2.8
  - @agentproto/workflow@0.3.0
  - @agentproto/workflow-loader@0.1.4

## 0.6.1

### Patch Changes

- e418ec7: Documentation updates for new jcode adapter, MCP tool families, configuration enhancements, and Mastra adapter API changes.

## 0.6.0

### Minor Changes

- 33e97d3: Add skill surface to defineApp/emit and app_skill_get validation
- d22fec5: Add artifact surface to defineApp/emit for Cowork artifact registration

### Patch Changes

- 3d54f15: Add `agentproto app serve` command for serving app UIs as standalone webapps with MCP connectivity. Introduces optional `ui.port` field to AppUiDefinition, implements a static HTTP server with bridge script injection, and establishes MCP client proxying through a reserved `/__agentproto/tool-call` endpoint.
- Updated dependencies [bd5faae]
  - @agentproto/mastra@0.2.7

## 0.5.1

### Patch Changes

- 69e97d9: Documentation sync: version bumps, turn-liveness watchdog config details, UI surfaces/artifacts/dev-launch config examples, and agentproto-apps-sync binary documentation.
- Updated dependencies [e68c999]
  - @agentproto/mastra@0.2.6

## 0.5.0

### Minor Changes

- 4b73e28: Add UI, artifacts, and dev-launch configuration support to app-kit. Apps can now declare HTML surfaces, artifact types, and dev-launch configurations that are carried through emit/load and integrated into the runtime app registry.
- b098b52: Add UI, artifacts, and dev-launch configuration support to app-kit. Apps can now declare HTML surfaces, artifact types, and dev-launch configurations that are carried through emit/load and integrated into the runtime app registry.

## 0.4.0

### Minor Changes

- 47ca357: Add `loadAppHandle(dir)` function to load previously emitted app bundles, and support optional app identity fields (id/name/version/description) in `defineApp`. The emit now always writes a root `APP.md` index manifest that a future daemon `app_install` can discover and consume.
- 2b379e9: Add app dependency management and scope mount tracking. Introduces `requires` field on apps to declare dependencies, new MCP tools (`app_apply`, `app_unapply`, `app_list_applied`) for managing app mounts to scopes, HTTP endpoints mirroring the tools, and AppRegistry enhancements for persistence of applied mounts with dependency validation.

### Patch Changes

- 087f0ea: Declarative agent steps for AIP-15 workflows (WP-B4): author `kind:"agent"` steps with `agent.ref` (app-scoped agent ids) that resolve at compile time to concrete adapters + spawn options. Includes app installation/lifecycle tools (`app_install`, `app_run`, `app_list`, `app_status`, `app_stop`) for managing installed-app state and running agents as live sessions. Tool-id validation now shifts from STEP-DISPATCH time to INSTALL time, listing all missing ids upfront instead of failing one-at-a-time.
- Updated dependencies [087f0ea]
  - @agentproto/workflow@0.2.0
  - @agentproto/workflow-loader@0.1.3
  - @agentproto/mastra@0.2.5

## 0.3.2

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.
- Updated dependencies [c1399f3]
  - @agentproto/mastra@0.2.4

## 0.3.1

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [23fa73e]
- Updated dependencies [04aedad]
  - @agentproto/workflow@0.1.1
  - @agentproto/mastra@0.2.3

## 0.3.0

### Minor Changes

- a0b94fd: Republish auth (eligibleProfiles export, added in #470 but never versioned)
  and app-kit (WorkspaceShorthand / optional `workspace` on AppDefinition,
  added in #468 but never versioned) to fix npm publish skew — #468 touched
  `packages/app-kit/src/types.ts`, not `@agentproto/workspace`, so app-kit is
  the stale published artifact, not workspace.

## 0.2.0

### Minor Changes

- e3bacf3: Add app-kit pick()/only, fix content-team tools, self_inspect discovers app-emitted agents
