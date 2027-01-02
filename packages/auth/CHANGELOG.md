# @agentproto/auth

## 2.5.0

### Minor Changes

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

- 7be7c77: A home other than the default one now keeps its credentials in slots of its own, and creating a profile no longer replaces a credential already stored at its slot.

  - With `AGENTPROTO_HOME` set to another directory, the macOS Keychain and the Linux Secret Service entries it writes, tests and deletes carry a stable suffix derived from that directory's real path. The default home keeps the names it has always used. A slot a profile already records in another home still resolves for reading.
  - `createAuthProfile` fails with a clear error when the slot is occupied, for a derived slot and for an explicit `credentialRef`. Pass `overwriteExisting` (`--overwrite-credential` on `agentproto auth profile create`) to replace it on purpose. Updating a stored key and signing in again are unchanged.

  A profile's recorded slot is still read from the shared store when the home's own slot is empty; plain reads, checks and deletes only see the home's own slot.

  Upgrade note for a home other than the default one that already holds secrets: app secrets, imported MCP secrets and connections, and workspace git tokens saved before this change sit in the shared slot, which that home no longer reads. When one is missing and an entry of that name exists in the shared slot, the error says so (existence only, never the value): store the secret again, or sign in again for an MCP connection. Nothing is copied automatically, so a single-use refresh token is never shared between two homes. Deleting a profile whose key only exists in the shared slot leaves that entry alone and says it is still there. A read that fails on the home's own slot (timeout, locked keychain) is an error and never falls through to the shared one.

  A workspace remote's git token is likewise read only from the home's own slot, so a token stored in the default home must be stored again from another home (the error says so). The daemon HTTP `POST /auth/profiles` route and the `auth_profile_create` tool accept `overwriteExisting`.

### Patch Changes

- ae4e156: One invalid entry in `auth-profiles.json` no longer empties the profile list, and the next write no longer drops every other profile.

  - An entry that cannot be read is skipped with a warning naming the profile and the fields, and is written back unchanged. `auth_profile_create` does not replace it, and the credential slot it points at is neither deleted nor re-keyed.
  - A file that cannot be read at all is never rewritten: writes fail with the reason, and the file is copied aside.
  - Writes replace the file by rename, with mode 0600.

- 61731b2: Isolate test runs from the developer's own `~/.agentproto` (temp HOME per test file, fs guard, run-scoped temp root).

## 2.4.0

### Minor Changes

- 02533bd: One state per account, login and quota together: `ok`, `expiring`, `exhausted`, `probing`, `login_required` (expired, missing or rejected) or `unknown`. `account_health_list` and `agentproto accounts health` show it for every enabled auth profile, and the daemon announces each change once as an `account.state` event on `/events`.

  A stored login that cannot be read right now (a locked keychain) is `unknown`, no longer `expired`: `inspect` marks it `undetermined`. `agentproto auth connect` now recognises a daemon that has no login route and says to update it.

  The macOS keychain source of a recipe is read without blocking the process, within 15 seconds; past that it is unreadable, not absent.

- 86a79f0: Claude Code sessions use Claude Code's own login instead of a short-lived token read out of it, so a long session no longer ends up signed out when that token expires. A session confined by the filesystem policy, a sandbox box and an explicitly configured token keep the injected token. `agentproto auth connect start claude` logs Claude in without a terminal: open the link, then hand the code the page shows to `agentproto auth connect input <id>` (or `POST /auth/logins/:id/input`). `auth` now shows the Claude account and the real end of its login. A stored Claude login that cannot be read (locked keychain, file without permission) and an API key kept by Claude Code are no longer taken for an absence: they are left alone unless replacing them is asked for.
- 657d209: A login waiting for its code now starts the program again after a transient network failure, waiting longer after each failure in a row and until its own time is up, instead of failing; the login view carries a notice that the earlier code no longer works. An account first seen already spent or logged out is announced once, and the last announced state of each account is kept on disk so a change made while the daemon was stopped is announced at the next start, without repeating states already announced.
- 10551af: Log an account in without a terminal. `agentproto auth connect start codex` and `POST /auth/logins` make the daemon run `codex login --device-auth` and expose it as an operation: link and code, waiting, then succeeded, expired, cancelled or failed with a reason, never a token. Anything already stored is only replaced on request, and only once the new login is checked: `codex login` runs in a directory of its own, so a login that is cancelled or fails keeps the previous one. Also, each ChatGPT workspace can have its own Codex home, and a profile that pins a workspace refuses a login for another one. `agentproto auth reauth codex` picks the device code by itself over SSH and on Linux without a display (`--headless` / `--browser` to choose).
- ecc7b39: OAuth return page shared in `@agentproto/auth`: `renderAuthReturnPage` is a pure function that renders a success or error page, HTML-escapes every provider-supplied string, and sends `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and a `default-src 'none'; frame-ancestors 'none'` CSP. The MCP login listener uses it for every answer (success, denial, invalid response, failed code exchange); a failed exchange never shows a success page.
- e27cbea: Register the `agentproto reach` CLI verb in the skill coverage manifest (as an exception pointing to `docs/cli/verbs/reach.md`), alongside the local REACH connect workflow and `agentproto reach connect|status|test`.
- e27cbea: Add the local REACH connect workflow and `agentproto reach connect|status|test`: the `connect/v1` descriptor contract in `@agentproto/reach`, the Telegram descriptor (getMe and getWebhookInfo check, polling with persisted cursor, private-chat pairing code, test card with required message-id binding and callback acknowledgement), the runtime orchestrator and `/reach` loopback routes (explicit consent before generating a code on the Linux plaintext file fallback, the announced storage backend frozen for the pairing write with refusal on change, journal recording the backend used so cleanup targets it, exclusive store lock using a complete temp file and atomic hard link with stale-lock and pid-reuse checks, unreadable-index suspension, pending staging cleanup retried until confirmed, cursor and test result persisted before announcing, bounded secret-store calls, bounded stop with deferred lock release after in-flight writes or live guard contention, and retry of timely test answers after transient save failures, one poller per bot, restart-safe status and test results), and the CLI verb with the masked credential prompt and plaintext-storage question or dedicated flag. `@agentproto/auth` tightens the Linux file fallback write (0600 temp file renamed into place, 0700 directory), adds forced-backend Linux operations, bounds Keychain / secret-tool calls with a timeout and abort signal, and refuses the macOS Keychain command-argument fallback on request.

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 2.3.1

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 2.3.0

### Minor Changes

- 0a15f7c: New command `agentproto app secret set|rm|list <appId> [<NAME>]`: store, remove and list the secrets an installed app declares under `requires.secrets`, on macOS, Windows and Linux. The value comes from a hidden prompt, a pipe or `--from-file`, is never printed, and never replaces a stored one without `--replace`. On macOS and Windows, a credential written to the key store no longer appears in the process list or in an error message; on macOS, one longer than about 4,000 characters is still passed as an argument, and a write that the Keychain did not keep is now an error. A stored value with accents or other non-ASCII characters now reads back unchanged on both systems.

  A Hermes key followed by a comment on the same line is now read without the comment. For a Hermes key, `planCredentialImport` returns `copy` next to `link` again, deprecated and with the same content, so callers written before the link keep working.

- 8c234b5: Discovering, importing and reading an API key from the Hermes config now looks where Hermes keeps it: `config.yaml` in `$HERMES_HOME` when that variable is set (a leading `~` and variables are expanded, as Hermes does), and in `%LOCALAPPDATA%\hermes` on Windows. Before, only `~/.hermes/config.yaml` was read. `@agentproto/auth` exports `hermesHomeDir`.

  `agentproto auth profile import … --replace-copy` can now be run again when the old copy could not be removed: the error says that the profile is already linked, `agentproto doctor` keeps listing it, and the next run finishes. A credential that the key store refuses to delete is now an error; before, the failure was silent. `auth profile rm` then keeps the profile, so it can be run again.

  For a Hermes key, `planCredentialImport` returns `copy` next to `link`, deprecated and with the same content, so callers written before the link keep working.

- 209fea0: Importing an API key from the Hermes config no longer copies it. The profile links to the key, which is read from `~/.hermes/config.yaml` each time it is used. A profile imported earlier keeps working and keeps its copy until you run `agentproto auth profile import hermes-config <endpoint> --id <id> --replace-copy`, which links it and removes the copy; `agentproto doctor` lists those profiles. The bootstrap script's `--uninstall --purge-data` now also deletes the data when an earlier `--uninstall` had kept it. For a Hermes key, `planCredentialImport` now returns `link` instead of `copy`.

## 2.2.2

### Patch Changes

- a5387e7: Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

  `@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.

## 2.2.1

### Patch Changes

- 15775c0: Unwrap keychain credential envelopes even when the stored kind label is not in the historical set (e.g. `api-key`), so profile-backed spawns receive the secret value instead of the raw JSON envelope.

## 2.2.0

### Minor Changes

- 10f3c9c: Add a Linux secret store: libsecret via `secret-tool` when a Secret Service is reachable, with a 0600 file fallback under `~/.agentproto/keychain-file/` for headless hosts (plus a one-time notice). `activeSecretBackend()` reports the resolved backend and `agentproto doctor` surfaces it in preflight.

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0

## 2.1.4

### Patch Changes

- c64c93a: A daemon started with its own `AGENTPROTO_HOME` (a test daemon, a second install) no longer reads or writes the default `~/.agentproto`. Every state path (sessions, sandbox ledger, workspaces and their `RULES.md`, brain ingestion inputs, config, credentials stores, worktree state, the `~/.agentproto/...` defaults of `memory.root`, `sessions.eventsDir`, `apps.dataRoot`...) now derives from one resolved home (`agentprotoHome()`, exported as `@agentproto/runtime/agentproto-home`). The deliberate sharing of other tools' own config and credentials under the user's home (`~/.claude`, `~/.codex`...) stays read-only and is listed explicitly in the isolation test.

## 2.1.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- b609447: reauth: list only the profiles a re-logged-in opencode parent owns, and restore opencode's own active account/org after the login moves it
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2

## 2.1.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1

## 2.1.1

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests

## 2.1.0

### Minor Changes

- f4a1f64: Use two ChatGPT/Codex subscriptions (one per workspace), the same way two Claude profiles work. A Codex profile (`source: "codex"`) can now carry `codexHome`, the directory holding its own `auth.json`, and a `workspace` pin (`subaccount: { kind: "workspace", id }`, the login's account id). A ChatGPT login is bound to one workspace, so use one home per workspace: `CODEX_HOME=<dir> codex login`, then `agentproto auth profile create codex-solo openai --method oauth-bearer --source codex --codex-home <dir> --subaccount workspace:<account id>`.

  - Spawn: the home becomes the session's `CODEX_HOME` (also for a confined session and after a resume); the login in it, and its workspace against the pin, are checked before the spawn, fail-loud. A profile without these fields behaves exactly as before.
  - `auth reauth`, `auth discover` / `auth profile import`, the box-login bridge and `auth_profile_create` / `auth_profile_update` / `auth_profile_list` (which lists the workspace titles of the login, never a token) all follow the profile's home.
  - `quota_status` now reads Codex subscriptions: the 5 h and 7 d windows from the ChatGPT usage endpoint (`probe` basis, undocumented response, parsed defensively).

## 2.0.0

### Major Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

### Patch Changes

- @agentproto/doctype@0.2.0

## 1.5.0

### Minor Changes

- f69f42b: Re-authentication is a first-class verb, per PARENT account. `agentproto auth reauth <profile|parent> [--check] [--json]` runs the parent's own login (opencode-console fully; claude-code, codex and gemini by delegating to their CLI, or saying what to run when it cannot be automated), then verifies the result, reports side effects such as a moved active account, and says what it could not check. One reauth fixes every sub-account profile under that parent, and switching sub-account never needs a re-login. `@agentproto/auth` adds the `ReauthAdapter` registry (one small module per source), `deriveAuthState`, `profileAuthStatus` and the `AuthReauthRequiredError` / `reauthHintOf` seam. `auth profile list` and `auth status` show `expiresAt` and a derived `state` (ok | expiring | expired | unknown) read from the parent account, plus the parent id for a sub-account profile, never a token. A spawn that fails because the owning parent's session is expired or missing now names the `agentproto auth reauth ...` command in the message and in `details.reauth`, instead of a bare 403.

## 1.4.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0

## 1.3.1

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4

## 1.3.0

### Minor Changes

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

## 1.2.0

### Minor Changes

- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831 (never published in a release); use `@agentproto/adapter-opencode` instead. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.
- c982376: opencode console workspaces (orgs) are now distinct, truthful wallets. opencode merges the active console org's provider block over every other config on start, so each spawn billed the active org whatever auth profile it named. A new source-backed api-key profile (`source: "opencode-console:<orgId>"`, no stored token) reads the console session read-only from `opencode.db`, fetches that org's provider block and injects the bearer plus block into the spawn; the new driver field `credentialDataHome` (opencode: `XDG_DATA_HOME`) runs an engaged-credential spawn in a login-less data dir, which also makes a plain api-key profile really bill its own key. An expired console session fails loud (never refreshed: the refresh token rotates). `agentproto auth profile opencode-orgs [--create] [--prefix <p>]` lists the console orgs and creates one profile per org. A `Go usage limit exceeded` failure (error event, session output, turn error) now names the wallet profile that hit it. Session usage and transcripts are read from the isolated opencode db when it exists.
- 00fed67: Generalize opencode console workspaces into provider-agnostic sub-accounts. An auth profile can pin `subaccount: { kind, id, name? }` (an org / workspace / project of its account); a registry in `@agentproto/auth` (`registerSubaccountProvider`, `SubaccountProvider` with `list(account)` / `resolve(profile)`) applies the pin at spawn, so the runtime and auth packages no longer name any vendor. The opencode console implementation moved from `@agentproto/runtime` to `@agentproto/adapter-opencode` and is registered by the CLI at start-up. New `agentproto auth subaccounts list <profile|account> [--create [--prefix]]` and `auth profile create --subaccount <kind>:<id>`; `auth profile opencode-orgs` stays as a deprecated alias and legacy `source: "opencode-console:<orgId>"` profiles are migrated on read. Usage-limit failures name the profile and sub-account. `@agentproto/runtime` drops the `./opencode-console-source` export added by #1831; it was never published (absent from 5.15.0), so use `@agentproto/adapter-opencode`. Consumers of `@agentproto/auth` outside the CLI must call `registerSubaccountProvider` before resolving or validating sub-account profiles (including legacy `opencode-console:` sources). `@agentproto/driver-agent-cli` honours `isolateDataHome: false` from a provider.

## 1.1.2

### Patch Changes

- 91d29b3: Windows P1 onboarding fixes (recap D7/E9/B4): the auth key store grows a Windows backend (one DPAPI-protected file per slot under `~/.agentproto/keychain-dpapi/`, .NET `ProtectedData` at `CurrentUser` scope via PowerShell — zero npm deps); `agentproto setup`/doctor gains a "Connect machines" step that prints the exact pairing commands for the chosen direction (pilot vs be piloted), and `/health` now reports the daemon's start-time PATH so the doctor's agents step can diagnose "installed in your shell but not visible to the daemon" with a `agentproto daemon restart` hint; the "no host matched" device error carries a pairing-direction hint.

## 1.1.1

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3

## 1.1.0

### Minor Changes

- 4612eda: Add `updateAuthProfile` (metadata-only patch for `label`/`costBudget`) to @agentproto/auth, exposed as the `auth_profile_update` MCP tool and a `PATCH /auth/profiles/:id` HTTP route in @agentproto/runtime. Tri-state per field: omit to leave, `null` to clear. Never touches credentials or `credentialRef`.

## 1.0.3

### Patch Changes

- bced1de: Document the full model-identity match set for `mode: "allow"` curation in `AuthProfile.models` JSDoc.
- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 1.0.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2

## 1.0.1

### Patch Changes

- 7a96351: Fix curation drift on `mode: "allow"` auth profiles: an allowlist generated once at create/import time was a frozen snapshot of the catalog that day — new models the catalog picked up later never became usable through the profile, and retired ones lingered forever, with nothing surfacing the mismatch. Adds an explicit, opt-in re-sync: `refreshAuthProfileModels` (`@agentproto/auth`) recomputes a profile's `ids` against a caller-supplied current-catalog snapshot, exposed as the `auth_profile_refresh_models` MCP tool and the `agentproto auth profile refresh-models <id>` CLI verb. Nothing calls this automatically — a profile is only touched when refreshed by name — and it rejects a `mode: "all"` profile outright, since that mode already tracks the live catalog on every read.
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

## 1.0.0

### Major Changes

- 8367648: rename auth 'vendor' axis to 'endpoint' in profiles and manifests. The v1
  `~/.agentproto/auth-profiles.json` disk format deliberately keeps `vendor` for
  backward compatibility; the public TypeScript API exposes only `endpoint`.

### Minor Changes

- 6ff42b4: feat(auth,runtime): auth-profile create/delete flow. Provision named subscription and api-key auth profiles from the daemon via the `auth_profile_create` / `auth_profile_delete` MCP verbs, backed by a `profile-provision` helper that writes the profile descriptor and stores the credential in the OS keychain. Surfaced in VS Code as a create/delete UI on the auth-profiles tree.
- 645279d: Add support for source-backed auth profiles — named profiles that resolve credentials fresh from self-refreshing sources (e.g. `claude-code-oauth`) instead of storing a static secret. Session spawn resolves source-backed profiles via Mode 3 credential resolution on every spawn; session restart explicitly rejects them (out of scope for restart, follow-up planned).
  - `AuthProfile.credentialRef` now optional, new mutually-exclusive `source` field
  - `validateCreateInput` enforces exactly one of `credential`/`source` for oauth-bearer, requires `credential` for api-key
  - Session spawn: source-backed profiles resolve fresh credential each time via `resolveSubscriptionCredential`
  - Session restart: source-backed profiles fail loud with `RestartOverrideError`
  - New tests: profile provisioning with source, session spawn with source, restart rejection of source

- f3f5e82: Add profile enable/disable (WS2), per-model curation (WS3), and server-side credential identity display (WS5) features.

  **WS2 — Whole-profile disable**: New `disabled?: boolean` field on `AuthProfile` and `setAuthProfileEnabled()` function enable/disable a profile entirely, dropping all its models to non-runnable. The `eligibleProfiles()` predicate skips disabled profiles at the endpoint/method gate.

  **WS3 — Per-model curation**: New `models?: ModelCuration` field on `AuthProfile` and `setAuthProfileModels()` function restrict a profile to specific models via an allow-list. Curated profiles stay endpoint-eligible but only their chosen refs become runnable. The curation filter is applied downstream in the catalog join.

  **WS5 — Credential identity**: New `credentialIdentity()` function computes a read-only identity (fingerprint + last4 tail) server-side from the keychain, never exposing the secret. `auth_profile_list` MCP tool output now includes key status (`stored` / `self-refreshing` / `unavailable`) and identity for stored secrets. VS Code UI displays the tail and fingerprint in the profile row.

  All changes maintain backward compatibility: absent `disabled` means enabled; absent `models` means mode "all". Profiles without these fields parse and round-trip byte-identically to pre-feature versions.

- 655b4b6: Add windowed cost-budget caps and opt-in live remaining-quota enrichment for usage rollup

## 0.2.0

### Minor Changes

- a0b94fd: Republish auth (eligibleProfiles export, added in #470 but never versioned)
  and app-kit (WorkspaceShorthand / optional `workspace` on AppDefinition,
  added in #468 but never versioned) to fix npm publish skew — #468 touched
  `packages/app-kit/src/types.ts`, not `@agentproto/workspace`, so app-kit is
  the stale published artifact, not workspace.

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1

## 0.1.0

### Minor Changes

- c359894: Add pluggable CredentialStore (Keychain/Memory/File) and CredentialBroker.resolveHeaders
- 83ce80f: Add device-code RFC 8628 flow engine with daemon credential persistence
- c69d424: Add optional audience scoping to auth providers and CredentialBroker
- d993560: Add openBrowser opt-out to FlowRunOptions; dedupe legacyRef via resolveStoreRefs
- 9fe8586: Add refreshOnly mode + CeremonyRequiredError; honor --no-browser; silent serve refresh

### Patch Changes

- 829a6c0: Document credential store, broker resolveHeaders, and mcp-header exposure
- 547c796: Extract shared RFC 8628 device-grant poll primitive into internal flow-engines/device-grant.ts
- e94757d: Add broker-resolved provision auth headers; export resolveProvisionHeaders and main
- da9f77a: Add auth skill doc and include skill/ dir in package files
