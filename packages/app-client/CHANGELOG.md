# @agentproto/app-client

## 0.10.1

### Patch Changes

- 084dd94: An app page now gets the daemon tool's real answer: `callTool` opens the second MCP envelope the daemon's app tool route puts around it, so the dashboard finds the session it started. The generated react-ts dashboard shows the agent's answer alone (not the raw log or the priming prompt), its next-steps text says to run `agentproto daemon install` (registers and starts the daemon; safe to repeat) then `agentproto doctor`, and `agentproto app install` prints the app's address.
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

## 0.10.0

### Minor Changes

- 80199d3: `ToolError` is exported: an error with a `code`, a `retryable` flag and an optional HTTP `status`, so every client branches on the same shape. `parseToolResult` now throws it for an `isError` result, with the `error.code` and `error.message` of the tool (code `"tool_error"` when absent), and `retryable: false`. `isRetryableStatus(status)` tells REST transports which statuses are worth retrying (>= 500, 401, 408, 429).

  `McpToolError` (thrown by `callTool`) now extends `ToolError`, so one `instanceof ToolError` catches both entry points. Its name, message, `toolName`, `mode` and `detail` are unchanged; `code` comes from a JSON `{error:{code}}` detail, else `"tool_error"`.

  `code`, `message` and `retryable` are read from the nested `{error:{code,message,retryable}}` and from the flat daemon forms (`{error, message}`, `{error, code}`, `{error, errorCode}`). A bridge HTTP failure sets `status` and `retryable` (`isRetryableStatus`) on the `McpToolError`.

### Patch Changes

- e100062: A page that calls a tool through the HTTP bridge can no longer make the tool run twice when the browser re-sends a request whose connection dropped before the reply. Each `callTool` of the injected bridges (`POST /apps/:appId/tool-call` and `app serve` / `app dev`'s `POST /__agentproto/tool-call`, plus `@agentproto/app-client`'s bridge fetch) now mints one `requestId`, outside the tool's arguments, before the first send. The daemon runs a call once per (caller, `requestId`): a second request with the same id waits for the running call or gets the kept reply (an error reply included); the same id with another tool or other arguments is refused with `409 request_id_reused` and nothing runs; an id is never answered to another caller. An unusable id is a `400`. A request without `requestId` behaves as before.

  The kept state is in memory only, bounded to 256 calls, 8 MiB in total, 1 MiB per reply and 120 s after a call finishes; a daemon restart forgets it. A call with an id is no longer cancelled the moment its client disconnects, only when no client has been attached for 5 s. `@agentproto/runtime/tool-call-dedupe` exports the store.

## 0.9.0

### Minor Changes

- 0f2665a: `parseToolResult(result)` turns an MCP `tools/call` result into the tool's value, with its behaviour written in its TSDoc: `isError` throws an `Error` whose message comes from the text or a nested JSON error, `structuredContent` wins, else the first text block is parsed as JSON (raw text when it is not JSON), and an empty result is returned unchanged.

## 0.8.0

### Minor Changes

- f120a34: `@agentproto/app-client/poll` adds `poll(fn, { intervalMs, pauseWhenHidden, signal, backoff, immediate })`, which runs `fn` on a repeating, non-overlapping schedule and returns `stop()`. While the document is hidden it stops polling the daemon, and it runs `fn` again as soon as the page is visible. The work-board and review panels now use it, so a hidden panel no longer polls.
- 120985d: An app's screen can call chosen tools of another installed app. The app declares them in `ui.crossApp` (`[{ app, tools }]`, distinct from `requires.apps`), and the screen calls `callAppTool(appId, tool, args)` on `window.McpApp` (or `callAppTool` on an `@agentproto/app-client` connection). The daemon decides on every call: the calling app must declare the tool, the target must expose it in `exposes.tools`, a `write` tool must also be in the target's own `ui.tools`, an `approve` tool is refused, and a link-session or device token is always refused. The call then meets every gate a direct `POST /apps/<target>/tool-call` meets, evaluated for the target, so it never reaches more than a local page already can. The calling app is the route's app: declared by the page, not proven. The declaration gives the app's agent nothing, and each call, accepted or refused, is journaled without its arguments. In an MCP host panel and in `app serve`, `callAppTool` rejects instead of sending an unchecked call. Without a declaration nothing changes. The field is validated by `defineApp`, kept at install and resync, and documented in `docs/reference/screen-reads-another-app.md`.

## 0.7.3

### Patch Changes

- 49be9ee: Internal reorganisation: the app modules of the runtime source move into an `apps/` folder and the deep imports that pointed at them are updated. No behaviour or public export change.

## 0.7.2

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.

## 0.7.1

### Patch Changes

- 0994a9b: Sync stale documentation with the latest release: claude-code default model `claude-sonnet-5-5`, the `jury` CLI verb and MCP tools, `conversation_*` tools, `app_run` bundles, and the app-client `sendMessage` / `canDraftMessage` API.

## 0.7.0

### Minor Changes

- af50e41: `connectMcpApp()` connections gain `sendMessage(text, { preferDraft })` (`ui/message`) and `canDraftMessage()`. The call resolves with the mode really used, `"draft"` (text left in the composer, on hosts that advertise `openai/message.draft`) or `"send"`, and rejects with `McpMessageError` for empty or over-limit text (default 8000 UTF-16 code units, `maxMessageLength` option) or when no host can receive it. The bridge type gains optional `sendMessage` and `getHostCapabilities`. The `window.McpApp` bridge the runtime injects now forwards `_meta` on `ui/message` and exposes `getHostCapabilities()` (the `ui/initialize` result's `hostCapabilities`).

### Patch Changes

- e24c060: Weekly dependency refresh (minor-patch).

## 0.6.2

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.6.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.6.0

### Minor Changes

- a98623c: A tool result over the MCP result cap (`MCP_RESULT_MAX_BYTES`) is now sent as an error result (`isError: true`) carrying the `{ truncated, totalBytes, hint }` marker, instead of a successful one. Clients that read lists leniently (`Array.isArray(r) ? r : []`, `r.items ?? []`) showed a truncated payload as an empty list; now every generic unwrapper rejects. `@agentproto/app-client` adds `McpResultTruncatedError` (a `McpToolError` subclass) and `parseTruncatedMarker`, raised for both the error form and the successful form older daemons sent. The inline app panels (config, ops-panel, session-viewer, media-viewer, mail-triage) share one `unwrapText` that throws on the marker nested in `app_tool_call`'s envelope, and the session-steward scan fails instead of silently dropping a page that came back as the marker.
- 7bbbeee: List readers that called a daemon list tool unpaged now read every row through one shared helper, `pageAll` (`@agentproto/app-client`, also the `./page-all` subpath): it walks `nextCursor`, halves a page that hits the MCP result cap, and throws instead of resolving an empty list. Used by the config app (Models catalog, wallet model curation, imported MCP tools), the Store, the work board, the ops panel and session viewer (`session_list` pages), the mail-triage run history, the panel bridge's `callToolPaged`, and the runner selector (`adapter_list`, `harness_preset_list`). The session steward reads installed app ids with a bounded, projected `app_list`. `task_list` pages now carry `boardId` like the unpaged body.

### Patch Changes

- 8e61d2f: Weekly dependency refresh (minor-patch).

## 0.5.1

### Patch Changes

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

## 0.5.0

### Minor Changes

- bb3cc99: Add the canonical `harness_list` MCP tool. It shares `adapter_list`'s lister, compact/full projection, `{ adapters }` envelope, pagination, `fields` and truncation behaviour, and accepts `harness` (canonical) or `adapter` (legacy alias); naming both with different values is a clear validation error. `adapter_list` keeps its existing schema and payload byte-for-byte for older clients, and old daemons keep serving it. `harness_list` is classified full-only like `adapter_list` (no widening of named profiles or scoped-link tokens), while `APP_UI_DISCOVERY_TOOLS` — owned by `@agentproto/app-client` — gains `harness_list` alongside the legacy name. Consumer clients (Runner Select, Studio, VS Code) stay on `adapter_list` in this delivery.

## 0.4.4

### Patch Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.

- 0865827: Bump the `happy-dom` test-environment devDependency from 20.x to 21.0.4 and tighten the workspace override accordingly, plus add `@modelcontextprotocol/server` and `body-parser` security overrides. Development-only dependency bump; no published API changes.

## 0.4.3

### Patch Changes

- a33bdeb: **Output change (backwards-compatible shape, different default fields):** `adapter_list`'s COMPACT default projection no longer includes the `models` id array — it now emits `installed` (package presence: only status `supported` reports false; `available` and `unresolvable` still count as installed) and `modelCount` instead, because the model arrays pushed the whole listing past the daemon's 100 KB MCP result cap and produced a `{ truncated: true }` stub callers misread as an empty list. Consumers needing model ids must pass `full: true` (page it with `limit`/`cursor`). `AdapterListEntry` gains the optional `status` the merged listing already carries.

  `@agentproto/app-client`'s runner picker walks `limit`/`cursor` pages of the compact rows (no `fields` filter — that bypasses the compact projection and would re-ship the unbounded model arrays), filters not-installed catalog rows out of the dropdown, and surfaces a truncated stub as an error instead of an empty list.

  `agentproto-vscode`'s `DaemonClient.listAdapters()` page-walks full detail with `limit`/`cursor` (typed `McpInvalidParamsError` fallback for daemons predating the pagination params, `McpResultTruncatedError` instead of an empty list); `sessionConfig`, the harnesses tree, the Harnesses webview, the auth/model mind map, the auth explorer and the Configuration Lab surface a failed listing as an error instead of "no adapters installed".

## 0.4.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.4.1

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).

## 0.4.0

### Minor Changes

- 4e398a9: Unify the display-mode toggle into `@agentproto/app-client/display-mode`: the panel bridge and the `window.McpApp` bridges now share one installer with host-aware placement (`safeAreaInsets`), theme support, an `optimistic` mode, and `mountToggle` for inline placement. Runtime exports `injectMcpAppBridge` / `MCP_APP_BRIDGE_SCRIPT`; the bridges expose `getHostContext` / `onHostContext` / `displayMode`.

## 0.3.3

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.3.2

### Patch Changes

- b51f116: Bump happy-dom devDependency to ^20.0.0 for pnpm audit security fix
- b51f116: Bump `happy-dom` devDependency from `^15.11.7` to `^20.0.0` to pick up security fixes; no export or behavior change.

## 0.3.1

### Patch Changes

- 81752fa: Update upstream dependencies for improved compatibility and stability: @anthropic-ai/claude-agent-sdk (0.3.263), @mastra/core (1.64.0), @mastra/memory (1.28.2), @types/react-dom (19.2.7), and @tauri-apps/plugin-opener (2.5.5).
- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.3.0

### Minor Changes

- aff7794: Add `@agentproto/app-client/runner-select` — a shared harness+model selector for app UIs that discovers installed harnesses via `adapter_list` + `harness_preset_list`, eliminating per-app picker implementations. Automatically injected into every app UI alongside the McpApp bridge. Supporting changes: `adapter_list` summary mode for lightweight UI projections, harness preset profile status enrichment (disabled/missing flags), early validation of default preset profiles during spawn, and discovery tool allowlisting for all app UIs.

## 0.2.2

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

## 0.2.1

### Patch Changes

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

## 0.2.0

### Minor Changes

- c33e432: Add `@agentproto/app-client` — a typed client for the `window.McpApp` bridge with TanStack Query React hooks supporting host/bridge/standalone mode fallback.

  Add `create-agentproto-app` — a CLI scaffolder for new agentproto agent apps with Vite + React + TanStack Router/Query UI.

  Add `app build`, `app dev`, `app pack`, `app serve` CLI verbs to build, develop, package, and serve agent apps. Refactor `app-serve.ts` exports to share bridge logic with `app dev`.
