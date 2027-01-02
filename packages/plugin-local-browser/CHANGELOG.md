# @agentproto/plugin-local-browser

## 0.3.20

### Patch Changes

- a0784fe: A program launched for a newly imported stdio MCP server, including one registered by the local browser plugin, gets a basic set (PATH, HOME, locale, temporary folder), the daemon home and the variables its entry declares, not the daemon's whole environment. The daemon home is the daemon's own: a declared `AGENTPROTO_HOME` is ignored and logged. The launch card says which environment the program receives. A yes to a launch now also covers the environment the card announces, and a yes for the daemon's whole environment covers the basic one. It is not started when its entry refers to a variable that is not set, and the error names the variable. `agentproto mcp add` starts a stdio server under the same rule. Imports accepted before keep the whole environment and log a warning that names variables only. For MCP import proposals, a consented value holding a `${NAME}` placeholder is refused, and the cards sent over an hour are bounded.
- e22e165: Keep sandboxed sessions off the macOS Chrome app. The daemon's Seatbelt profile now refuses to exec the Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium) with "Operation not permitted" instead of letting them abort in `_RegisterApplication` and pop a crash dialog. Adapters that confine their own commands (`ownSandbox`, set for codex) now also get the headless-shell env vars and a short instruction naming the binary to use (run outside the sandbox, since codex's own profile kills even the headless shell), and a warning is logged when no `chrome-headless-shell` is installed.

  A confined headless-browser session on macOS now mounts `chrome-headless-shell` instead of system Chrome, which the profile refuses.
  - @agentproto/browser-profiles@0.2.18

## 0.3.19

### Patch Changes

- @agentproto/browser-profiles@0.2.17

## 0.3.18

### Patch Changes

- @agentproto/browser-profiles@0.2.16

## 0.3.17

### Patch Changes

- @agentproto/browser-profiles@0.2.15

## 0.3.16

### Patch Changes

- @agentproto/browser-profiles@0.2.14

## 0.3.15

### Patch Changes

- @agentproto/browser-profiles@0.2.13

## 0.3.14

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/browser-profiles@0.2.12

## 0.3.13

### Patch Changes

- 5feac1d: Isolate MCP import fixtures from the user registry, back up entries before removal, and require confirmation when an active session mounts a removed import. Run imported stdio servers from their configured or registered workspace directory.
  The local browser plugin follows the same registry path and backs it up before reducing the import list.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/browser-profiles@0.2.11

## 0.3.12

### Patch Changes

- @agentproto/browser-profiles@0.2.10

## 0.3.11

### Patch Changes

- @agentproto/browser-profiles@0.2.9

## 0.3.10

### Patch Changes

- @agentproto/browser-profiles@0.2.8

## 0.3.9

### Patch Changes

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).
- Updated dependencies [5b792bc]
  - @agentproto/browser-profiles@0.2.7

## 0.3.8

### Patch Changes

- @agentproto/browser-profiles@0.2.6

## 0.3.7

### Patch Changes

- @agentproto/browser-profiles@0.2.5

## 0.3.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/browser-profiles@0.2.4

## 0.3.5

### Patch Changes

- @agentproto/browser-profiles@0.2.3

## 0.3.4

### Patch Changes

- @agentproto/browser-profiles@0.2.2

## 0.3.3

### Patch Changes

- @agentproto/browser-profiles@0.2.1

## 0.3.2

### Patch Changes

- Updated dependencies [a68d1d6]
  - @agentproto/browser-profiles@0.2.0

## 0.3.1

### Patch Changes

- 439110f: Add consent, grants and a ledger to `@agentproto/browser-profiles`. Cookie import now needs explicit registrable domains (wildcards, bare TLDs, leading dots and empty lists throw typed errors), per-domain consent through an injected `prompt`, and a sink acknowledgement for remote sinks. Grants are scoped per paired device. Every grant, revoke, sink acknowledgement and agent denial is appended to a hash-chained `consent.jsonl` (file 0600, directory 0700) that never holds a cookie value. Revoke deletes the derived cookies and session state. `runDoctor` classifies a blocked Cookies db as missing Full Disk Access and names the binary, and only touches the Keychain on request. An agent surface can refresh and revoke but not grant, add a domain or change profile.

  `@agentproto/driver-browser`: `--full-profile` unlocks only with an active recorded full-profile grant (`FullProfileGrantProof`), and still never targets the default user-data-dir. `@agentproto/adapter-browser-chrome` and `@agentproto/adapter-browser-chromium` pass the proof through, and the chromium provider accepts a grant-backed `cookieSource`. `@agentproto/plugin-local-browser`: the profile clone now runs only after an explicit full-profile grant (`setup --full-profile`, plus `--yes` when non-interactive) and `revoke` deletes the clone.

- a09c448: Add `@agentproto/browser-profiles`: the public half of the browser session and profile model. Saveable session descriptors with zod schemas (descriptors written by earlier code load unchanged), Chrome `Local State` parsing and profile discovery, in-memory cookie reads from a synthetic or local Chrome user-data-dir, camofox tab reuse per `userId`, and three typed injection seams: `AuthSignalRegistry` (per-site "signed in" detectors, none built in), an optional `accountSwitcher` hook (default none), and a `SessionSource` registry (register, list, resolve by kind; an unknown kind throws `SessionSourceUnknownError`). Launching Chrome against a default profile stays refused by the kit (`browser:profile-refused`). `@agentproto/plugin-local-browser` now imports its `Local State` parsing from this package instead of keeping a second copy.
- 0329a22: Harden imported-MCP connections (P0). `imported-mcps.json` is now written mode 0600 by every writer (runtime `saveImportedMcps`, plugin-local-browser register/unregister). The daemon proxy expands `${VAR}` in upstream headers (parity with the apps-host pool). A 401/403/unauthorized/forbidden failure now drops the upstream client so the next call reconnects, in both `McpProxyRegistry` and `McpClientPool`. New shared `resolveImportConnection` (`mcp-import-resolve.ts`) feeds both the proxy and the apps-host resolver. `McpCredentialDeps` gains `resolveMcpSecret` / `storeMcpSecret` seams (wired to the keychain in `serve`, unused until a later phase).
- 7130165: Imported MCPs link to their source and keep secrets out of `imported-mcps.json` (P1). Entries gain additive optional fields (`origin`, `resolve: "live" | "snapshot"`, `secretRefs`); the file stays `version: 1`. A single `resolveImportConnection` chokepoint (shared by the proxy and the MCP-Apps host) resolves `live` entries against discovery (exact id, else same source+scope url/command+args match; missing source falls back to the snapshot and reports `stale`) and resolves `secretRefs` from the OS keychain into the same header/env key, dropping rather than leaking bound secrets when a live source re-points to a different upstream. On import (`mcp_import`, `POST /mcps/imports`) literal header/env values are stored via `storeMcpSecret` and replaced by refs (literal + warning when no store). `McpProxyRegistry` reconnects when a live source file's mtime changes; `stale`/`resolve`/secret key names surface in `mcp_imported_status`, `capabilities_inventory` and `/mcps/proxy/status`.

  New `agentproto mcp migrate-secrets [--apply]` (dry-run default) migrates existing literal-secret entries to secret refs.

  New `agentproto mcp mount-default <adapter> <importId...>` (P2) lets an adapter natively mount imported MCPs via a managed `harness-<adapter>` bundle, so the adapter spawns with those MCPs mounted by default instead of proxied.

  `capabilities_inventory` now reports `alsoNativeIn` (P3): other harness configs that already natively mount the same upstream, identified by normalized url/stdio matching (absolute-path args stripped) with no upstream url/header material leaking into the report.

  Settings bundles export secret key names only and report dangling secrets on apply.

- Updated dependencies [439110f]
- Updated dependencies [a09c448]
  - @agentproto/browser-profiles@0.1.0

## 0.3.0

### Minor Changes

- 8c74864: stdio MCP-server entries now carry `args` and `env` end to end: the ACP schema, runtime tool/HTTP parsing, spawn and restart mount builders, the file-based config converter, and the VS Code client type all forward them instead of silently dropping them. The local-browser plugin additionally exports headless per-session browser helpers (`ensureChromeDevtoolsMcp`, `resolveChrome`, `buildHeadlessBrowserMcpEntry`, …) and `installChromeMcp` gains generic `pkg`/`binName` options.
- e7a2958: Per-session headless browser: `agent_start`/HTTP/CLI spawns accept `browser: "headless"` (off by default), mounting an isolated chrome-devtools-mcp stdio server with a per-session Chrome profile that is swept on session exit; `buildHeadlessBrowserMcpEntry` gains an optional `userDataDir`.

## 0.2.1

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.2.0

### Minor Changes

- 5284213: Relocate local-browser skill into skill-pack-bureau. Consolidates skill distribution into the dedicated skill pack; plugin functionality and TypeScript API remain unchanged. Users should install the skill via `agentproto install skill/local-browser --pack bureau-plugin` instead of from the plugin package.

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
