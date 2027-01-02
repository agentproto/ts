# @agentproto/mcp-server

## 0.12.0

### Minor Changes

- 30efabb: In an agentproto home, the daemon's tools now read, copy and write only what is named open. They write below `app-data/`, `app-state/`, `runs/`, `worktrees/` and the data folders of installed apps, never a run's journal or, in place, an app's ledger. They read a short list of records and folders. A symbolic link is judged by where it leads, and what a home links one of its entries to is judged as the folder of that name. An app data dir is never in `runs/` or `app-state/`, and ledgers are closed at any depth below `app-state/`, and as `state/events.jsonl` below `app-data/`. `createMcpServer` takes an `assertReadable` option for the `load_*`, `list_*` and `resolve_*` verbs. The audit of app data locations at boot does not look at protected places yet. `docs/reference/protected-files.md` says what is open and what stops working.
- abf2e9e: The daemon's tools that write at a path their caller chose (file tools, app data, data dir placement, `review_export`, `workflow_publish`, the doctype verbs) refuse the host's access records, their journal, and `config.json` with its lock, and any removal or move of a folder that contains them. `worktree_gc` keeps a worktree that holds them. `createMcpServer` takes an `assertWritable` option for the doctype verbs.

## 0.11.0

### Minor Changes

- 578aba9: Clearer tool guidance and fewer misleading error messages: `tool_help {name:"approval_decide_delegated"}` now returns a full doc for the delegate-profile tool; `task_update` documents its allowed status moves (including why direct `pending` → `done` is refused) in the schema, family doc and long doc, and the refusal explains how to go through `in_progress`/`task_claim`; `sentinel_watch`'s `types` schema and docs name the `session` provider's three event types and how unknown types are refused; `self_inspect`'s `agent_not_found` message lists the paths searched and the available agent ids; `manifest` resolve errors explain missing inline identity fields (`DoctypeSpec.identityField`, a static field or a branch-aware function — `name` for skill/role, `name`/`id` for the two collection branches, propagated by extensions) and unavailable `ref` resolution in user terms instead of `invalid id 'undefined'` / `no resolveRef provided in context`; the MCP Skills extension only announces the `skill-file` resource template when the caller has at least one servable skill (checked cheaply, never failing the MCP request), and `skill_get`'s unknown-skill error lists the visible imported skills (or says there are none) on every unknown-name path. The `agentproto` skill states the daemon's port is configurable (default 18790), says where to discover it, and points to installing the whole skill pack when sibling skills are missing.

### Patch Changes

- f2674b9: Preserve existing manifests when create targets an occupied path. Return an `already_exists` error that directs callers to the update verb.
- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/manifest@0.6.0
  - @agentproto/extension@0.3.8
  - @agentproto/agent@0.7.3
  - @agentproto/routine@1.1.2

## 0.10.1

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/agent@0.7.2
  - @agentproto/driver@0.6.2
  - @agentproto/extension@0.3.7
  - @agentproto/routine@1.1.1
  - @agentproto/tool@0.9.4
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.10.0

### Minor Changes

- d3cf1a1: `createMcpServer` takes a `wrap` option: it wraps the server before any tool is registered, and the wrapped server is the one returned. The daemon puts its tool deny gate and its reserved-act counting there, so the spec tools and `self_inspect` go through them like every other tool (they were registered before the wrapper existed). A link session verified and bound to its own app can call that app's `POST /apps/:id/tool-call` while reads are closed.

### Patch Changes

- Updated dependencies [c87d68b]
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 0.9.7

### Patch Changes

- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0

## 0.9.6

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
- Updated dependencies [7e75691]
  - @agentproto/driver@0.5.0
  - @agentproto/doctype@0.3.0
  - @agentproto/routine@1.1.0
  - @agentproto/agent@0.7.1
  - @agentproto/extension@0.3.6
  - @agentproto/manifest@0.4.1
  - @agentproto/tool@0.9.2

## 0.9.5

### Patch Changes

- Updated dependencies [878e09b]
- Updated dependencies [a11aa6f]
- Updated dependencies [c2bcc0c]
- Updated dependencies [3decd41]
  - @agentproto/driver@0.4.9
  - @agentproto/routine@1.0.5

## 0.9.4

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [30714bf]
- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/agent@0.7.0
  - @agentproto/extension@0.3.5
  - @agentproto/manifest@0.4.0
  - @agentproto/routine@1.0.4
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 0.9.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/agent@0.6.4
  - @agentproto/doctype@0.2.2
  - @agentproto/driver@0.4.7
  - @agentproto/extension@0.3.4
  - @agentproto/manifest@0.3.3
  - @agentproto/routine@1.0.3

## 0.9.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/agent@0.6.3
  - @agentproto/doctype@0.2.1
  - @agentproto/driver@0.4.6
  - @agentproto/extension@0.3.3
  - @agentproto/manifest@0.3.2
  - @agentproto/routine@1.0.2
  - @agentproto/tool@0.8.2

## 0.9.1

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/agent@0.6.2
  - @agentproto/manifest@0.3.1
  - @agentproto/driver@0.4.5
  - @agentproto/extension@0.3.2
  - @agentproto/routine@1.0.1
  - @agentproto/tool@0.8.1

## 0.9.0

### Minor Changes

- fa8ac3a: Serve the MCP Events extension (`io.modelcontextprotocol/events`): add `events/poll` (pull delivery, no prior subscribe), backed by a durable per-`(name, arguments)` journal and a shared, idle-released provider watch, with an opaque cursor, `maxAgeMs`, `maxEvents`, `hasMore`, `nextPollMs` and `truncated` (a cursor older than the journal, the retention or a watch gap reads as truncated, never an error). `server/discover` now declares the extension next to `events:{}`; `events/list` reports the delivery modes really offered per type and omits `nextCursor` on the last page; `events/unsubscribe` accepts `delivery: { url }` without `mode`; `Mcp-Name` is now required on poll, subscribe and unsubscribe (breaking for existing webhook clients that omitted the header on subscribe/unsubscribe: send `Mcp-Name` with the event name); errors use the standard codes `-32023` to `-32027` (backing-subscription failures are `-32603` with `data.kind`), with the old `-32015`/`-32016` kept in `data.legacyCode` for one release. The public events origin applies its repo allowlist to `events/poll` (`-32024`). The extension can be switched off with `mcp.eventsExtension: false`, which keeps the three webhook methods.
- b844aaf: Serve the beta MCP Skills extension (`io.modelcontextprotocol/skills`) on the 2026-07-28 era of the root `/mcp` gateway: `skills/list`, `skills/get` and `skill://<name>/<path>` reads through `resources/read`, backed by the imported-skills registry only (application skills are not served). Each skill carries its frontmatter verbatim and a manifest of files with `sha256` digests over raw bytes; a skill above 512 files / 16 MiB is not served and says why, and paths are confined to the skill folder. `server/discover` announces the extension and the `resources` capability. Switch it off with `mcp.extensions.skills=false`; the legacy 2025-11-25 path and the spawn-time skill delivery are unchanged. `@agentproto/mcp-server` exports `registerSkillsMethods`.

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4

## 0.8.0

### Minor Changes

- a98623c: A tool result over the MCP result cap (`MCP_RESULT_MAX_BYTES`) is now sent as an error result (`isError: true`) carrying the `{ truncated, totalBytes, hint }` marker, instead of a successful one. Clients that read lists leniently (`Array.isArray(r) ? r : []`, `r.items ?? []`) showed a truncated payload as an empty list; now every generic unwrapper rejects. `@agentproto/app-client` adds `McpResultTruncatedError` (a `McpToolError` subclass) and `parseTruncatedMarker`, raised for both the error form and the successful form older daemons sent. The inline app panels (config, ops-panel, session-viewer, media-viewer, mail-triage) share one `unwrapText` that throws on the marker nested in `app_tool_call`'s envelope, and the session-steward scan fails instead of silently dropping a page that came back as the marker.

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3

## 0.7.5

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

- Updated dependencies [5b792bc]
  - @agentproto/agent@0.6.1
  - @agentproto/doctype@0.2.0
  - @agentproto/driver@0.4.2
  - @agentproto/extension@0.3.1
  - @agentproto/manifest@0.3.0
  - @agentproto/routine@1.0.0
  - @agentproto/tool@0.6.1

## 0.7.4

### Patch Changes

- Updated dependencies [a0ecdcb]
- Updated dependencies [c6d6c8f]
  - @agentproto/driver@0.4.2
  - @agentproto/routine@1.0.0

## 0.7.3

### Patch Changes

- Updated dependencies [b67f58e]
- Updated dependencies [152ec6e]
- Updated dependencies [e47f3cd]
- Updated dependencies [152ec6e]
  - @agentproto/agent@0.6.0
  - @agentproto/manifest@0.3.0
  - @agentproto/driver@0.4.1
  - @agentproto/extension@0.3.1
  - @agentproto/routine@0.4.1
  - @agentproto/tool@0.6.1

## 0.7.2

### Patch Changes

- 8d8c10c: Release and doc hygiene after the AIP-70 renames: fix remaining old package
  names and dead paths, add the missing harness and doctype READMEs, document
  the `inference-endpoint` command alongside its `llm-endpoint` alias, and
  classify the AIP-70 rename shims as archived in STATUS.md.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [001368d]
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [9ae92a7]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/agent@0.5.0
  - @agentproto/doctype@0.2.0
  - @agentproto/driver@0.4.0
  - @agentproto/extension@0.3.0
  - @agentproto/routine@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/manifest@0.2.5

## 0.7.1

### Patch Changes

- Updated dependencies [1b79127]
- Updated dependencies [1b79127]
  - @agentproto/routine@0.3.3

## 0.7.0

### Minor Changes

- 3c30cda: Bound `session_list` results: an unpaged call now returns at most 50 rows plus `truncated`, `total` and `nextCursor` to page on, and a new `ids` filter reads known sessions without scanning the whole list. Any contract-layer MCP tool result over 100 KB is replaced by a `{truncated, totalBytes, hint}` marker.
- 3c30cda: fix(runtime,mcp-server): `session_list` returns at most 50 rows by default (`truncated`, `total`, `nextCursor` to page on) and accepts an `ids` filter to read known sessions; any contract-layer MCP tool result over 100 KB is replaced by `{truncated:true,totalBytes,hint}`

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/agent@0.4.1
  - @agentproto/define-doctype@0.1.4
  - @agentproto/driver@0.3.3
  - @agentproto/extension@0.2.4
  - @agentproto/manifest@0.2.4
  - @agentproto/routine@0.3.2
  - @agentproto/tool@0.5.2

## 0.6.5

### Patch Changes

- Updated dependencies [3a02a3b]
  - @agentproto/agent@0.4.0

## 0.6.4

### Patch Changes

- Updated dependencies [fe3c879]
  - @agentproto/agent@0.3.0

## 0.6.3

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2

## 0.6.2

### Patch Changes

- 19a1c97: Serve an app's bundled tools as an HTTP MCP server (`agentproto mcp-app` over HTTP, `@agentproto/runtime/app-mcp-server`). toMcpTool advertises real parameters for manifest-only (TOOL.md, JSON Schema) tools instead of an empty shape that made them uncallable.
- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.6.1

### Patch Changes

- d7986c9: Stop answering `server/discover` with the unserved 2026-07-28 protocol version. Claude Code 2.1.280 switched to the "modern" era on it, got an invalid `tools/list` and mounted 0 tools; the SDK now answers `-32601` so clients stay on 2025-11-25. `events/*` methods and the `events` capability at `initialize` are unchanged.

  `agent_start` docs: a `mcpServers` descriptor does not guarantee the child loaded any tools.

## 0.6.0

### Minor Changes

- a8d3495: Add MCP Events adapter and native events/* JSON-RPC transport

## 0.5.0

### Minor Changes

- a878968: OpenAI MCP-extensions carriage (W-B): `AgnoMcpApp` gains an optional namespaced
  `openai` descriptor (§3.2 tool/resource metadata + icons); `performInstall`
  carries the app-kit-normalized `ui.extensions.openai` through `InstalledApp.ui`
  structurally; `registerMcpApps` serializes the declared entrypoints and icons
  under the generated UI tool's `_meta["openai/ui"]` and the display
  available/preferred modes under the `ui://` resource's `_meta["openai/ui"]`;
  `registerUiResource` accepts extra namespaced `meta` refused for the canonical
  `ui` key. Apps without `ui.extensions.openai` install and serve byte-identically.

## 0.4.2

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0

## 0.4.1

### Patch Changes

- 88f2836: Weekly minor/patch dependency bumps across workspaces (@modelcontextprotocol/sdk 1.30.0 → 1.30.1, @anthropic-ai/claude-agent-sdk 0.3.282 → 0.3.283, turbo 2.10.12 → 2.11.5, @tauri-apps/* 2.12, @tanstack/react-query 5.104, e2b 2.51, @earendil-works/pi-tui 0.87, tsx 4.23.15, @types/vscode 1.138).
- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/routine@0.3.1
  - @agentproto/agent@0.2.5
  - @agentproto/driver@0.2.5
  - @agentproto/extension@0.2.3
  - @agentproto/manifest@0.2.3
  - @agentproto/tool@0.3.2

## 0.4.0

### Minor Changes

- 8dc2478: feat(mcp-server): `toMcpTool` / `buildMcpTool` gain a `ui` option (definition-level `_meta.ui.resourceUri`) and opt-in `annotations` derived from the contract; call results carry `structuredContent`; new `registerUiResource` helper and `MCP_APP_MIME_TYPE` for MCP Apps `ui://` panels.

  refactor(runtime): reuse `@agentproto/mcp-server`'s `registerUiResource` in the mcp-apps adapter instead of duplicating resource registration.

### Patch Changes

- Updated dependencies [cd00daa]
- Updated dependencies [515352b]
  - @agentproto/driver@0.2.4
  - @agentproto/routine@0.3.0

## 0.3.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/agent@0.2.4
  - @agentproto/driver@0.2.3
  - @agentproto/extension@0.2.2
  - @agentproto/routine@0.2.3
  - @agentproto/tool@0.3.1

## 0.3.0

### Minor Changes

- 20ef731: ToolTransformer composition mechanism on the AIP-14 contract layer, proven end-to-end on `session_list`:

  - `@agentproto/tool`: new `ToolTransformer` type (optional `wrapShape`, required `wrapHandler`) + optional `transformers` field on `ToolDefinition`/`ToolHandle`; concrete `paginated({ project, keyOf?, maxLimit?, itemKey? })` and `catchErrors()` transformers; the shared pagination primitives (`paginate`, `pageParamsShape`, `toolText`, cursors) moved from `@agentproto/runtime`'s `tool-envelope.ts` to `@agentproto/tool` (runtime re-exports them verbatim) so the transformer reuses the exact cursor/limit semantics.
  - `@agentproto/mcp-server`: `toMcpTool`/`buildMcpTool` apply `tool.transformers` (or a `transformers` option, which overrides) to the shape/handler at registration, composed left-to-right in declared order (first declared = outermost wrapper); transformers may terminate the pipeline with a pre-serialized MCP text result, which passes through verbatim.
  - `@agentproto/runtime`: `session_list` migrated from raw `server.tool(...)` to `defineTool` + `implementTool` + `toMcpTool` with the `paginated()` transformer (reusing `compactSessionItem` as the required compact projection). Registration-mechanism change only — observable behavior (compact default, `full:true`/`compact:false` escape hatch, `fields` allowlist, pagination envelope, legacy `{sessions:[...]}` wrapper without limit/cursor) is unchanged; the existing PR-2/PR-10 parity tests pass untouched.

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- e30094e: Add `registerBuiltinTool` to `@agentproto/mcp-server` and retrofit the daemon's migrated builtin MCP tools (agent/app/task/session/orchestration/browser/llm-endpoint/auth/tunnel lists) onto it, collapsing the repeated defineTool + implementTool + defineDriver + toMcpTool boilerplate. Pure refactor — registered tool ids, schemas, transformers, and behavior are unchanged.
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/agent@0.2.3
  - @agentproto/define-doctype@0.1.2
  - @agentproto/driver@0.2.2
  - @agentproto/extension@0.2.1
  - @agentproto/manifest@0.2.2
  - @agentproto/routine@0.2.2
  - @agentproto/tool@0.3.0

## 0.2.7

### Patch Changes

- Updated dependencies [89f6662]
  - @agentproto/extension@0.2.0
  - @agentproto/agent@0.2.2
  - @agentproto/define-doctype@0.1.1
  - @agentproto/driver@0.2.1
  - @agentproto/manifest@0.2.1
  - @agentproto/routine@0.2.1
  - @agentproto/tool@0.2.2

## 0.2.6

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
  - @agentproto/agent@0.2.2
  - @agentproto/driver@0.2.1
  - @agentproto/extension@0.1.3
  - @agentproto/routine@0.2.1
  - @agentproto/tool@0.2.2

## 0.2.5

### Patch Changes

- c1399f3: Weekly dependency update: bump @modelcontextprotocol/sdk, @mastra/core and ecosystem packages, turbo, tsx, and React types to latest patch/minor versions within semver constraints.

## 0.2.4

### Patch Changes

- 5becedc: Add `routine_reconcile` verb and HTTP route for on-demand re-scan of routine definitions. Tighten `schedule` schema from `z.any()` to validated discriminatedUnion with cron/interval/calendar/manual/event kinds, improving type safety and validation coverage.
- Updated dependencies [831d4f5]
- Updated dependencies [4d200a9]
- Updated dependencies [5becedc]
- Updated dependencies [1cbb910]
  - @agentproto/driver@0.2.0
  - @agentproto/routine@0.2.0

## 0.2.3

### Patch Changes

- e3bacf3: Add app-kit pick()/only, fix content-team tools, self_inspect discovers app-emitted agents

## 0.2.2

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- a32bb69: Bump test timeouts on subprocess/IO-heavy tests that flake under parallel load
- Updated dependencies [7b53b8c]
  - @agentproto/agent@0.2.1
  - @agentproto/define-doctype@0.1.1
  - @agentproto/driver@0.1.3
  - @agentproto/extension@0.1.2
  - @agentproto/manifest@0.2.1
  - @agentproto/routine@0.1.2
  - @agentproto/tool@0.2.1

## 0.2.1

### Patch Changes

- 2186e9e: tool: carry & validate AIP-16 `inputs`/`outputs` JSON Schema from manifests

  A manifest-only `TOOL.md` (authored in YAML, no TS zod module — e.g. by an agent
  self-constructing a tool) now keeps its declared IO contract: `inputs`/`outputs`
  (JSON Schema, AIP-16) are modelled on the frontmatter schema and `ToolHandle`,
  and carried through `parse` / `define` / `toolFromManifest` instead of being
  silently dropped. `validateInput`/`validateOutput` validate against that JSON
  Schema via `ajv` when no zod schema is present (zod stays the v0.1 path);
  compiled validators are cached per schema in a `WeakMap`. Also fixes snake_case
  meta surfacing on load (`risk_level`/`cost_class`/`timeout_ms` were lost to
  defaults).

  mcp-server: `buildMcpTool` tolerates a tool whose `inputSchema` is absent at
  runtime (manifest-only) — it yields an empty MCP input shape instead of throwing.

- Updated dependencies [78ac79e]
- Updated dependencies [dc870cf]
- Updated dependencies [2186e9e]
  - @agentproto/tool@0.2.0
  - @agentproto/driver@0.1.2

## 0.2.0

### Minor Changes

- 1fc1750: Add loadAgent, updateManifestSet, self_inspect MCP tool, and extends-chain validation
- 1fc1750: Add loadAgent, validateExtendsChain, updateManifestSet, and self_inspect MCP tool

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/agent@0.2.0
  - @agentproto/manifest@0.2.0
  - @agentproto/driver@0.1.1
  - @agentproto/extension@0.1.1
  - @agentproto/routine@0.1.1
  - @agentproto/tool@0.1.1

## 0.1.0

### Minor Changes

- 44192c9: Add self_inspect MCP tool, extends-chain validation, driver MCP verb, and atomic manifest writes

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/agent@0.1.0
  - @agentproto/driver@0.1.0
  - @agentproto/manifest@0.1.0
  - @agentproto/extension@0.1.0
  - @agentproto/routine@0.1.0
  - @agentproto/tool@0.1.0
