# @agentproto/tool

## 0.9.5

### Patch Changes

- 39bc96b: A tool call served by a CLI driver is now bounded by a deadline the driver owns,
  and a call that reaches it says so.

  A bundled tool runs through its DRIVER.md's CLI driver, which had no deadline of
  its own: `runTool` aborted the signal at the tool contract's `timeout_ms` (30 s
  by default) and the driver answered with the stopped child's exit code, so the
  caller read `exit code 1` — not the tool, not the delay, not the child's last
  words. A provider that never watched its signal could hold its caller forever,
  since `runTool` awaited the dispatch without racing the abort.

  - `@agentproto/driver-cli`: new `DEFAULT_CLI_CALL_TIMEOUT_MS`, the documented
    default AIP-53's "Call timeout" asks a host to have. It sits at 30 minutes
    rather than at the spec's minute floor because the driver cannot see the work
    behind a call nobody bounded: bundled tools, tools `create_tool` generates and
    third-party tools all arrive with no `timeout_ms`, a bundled id may not declare
    one in its APP.md (AIP-53 reserves that field for `imported:` ids), and
    `timeout_override_ms` may only narrow (AIP-30). A shorter default would cut an
    install, a build, a download or an index whose author had no way to ask for
    more; a tool that knows its own duration narrows or widens it with `timeout_ms`,
    and that declaration wins. One call gets one deadline — the one `runTool`
    computes and hands over as `deadlineMs`, or the driver's own
    `timeoutOverrideMs`, or the constant. At the deadline the whole process group is
    stopped (SIGTERM, then SIGKILL for a survivor) and the call rejects with a
    `CliDriverError` of code `timeout` naming the tool, the delay, the child's last
    few lines of output, and the declaration that lifts the ceiling.
  - `@agentproto/driver`: `runTool` enforces the ceiling itself instead of
    trusting the provider to honour its abort — a provider that ignores the signal
    still answers its caller with `tool '<id>' timed out after <ms> ms`. **A ceiling
    applies only when one is declared** (contract, implementation, driver, or the
    host's per-call `timeoutMs`); an undeclared one is not a bound, so a provider
    whose work legitimately runs long — a search, a download, a provision, a card
    waiting on a person — is not cut by a default nobody asked for. New optional
    `timeoutMs` on `runTool` and `deadlineMs` on `ExecuteArgs`.
    `timeout_override_ms` now narrows the contract ceiling instead of replacing it,
    as AIP-30 states.
  - `@agentproto/tool`: `defineTool` no longer invents a 30 s ceiling;
    `ToolHandle.timeoutMs` is `undefined` unless the author declared one. The
    field's meaning is unchanged for contracts that do declare it.
  - `@agentproto/runtime`: an app's bundled tool call that may detach into a
    background job keeps the raised ceiling a detachable call gets everywhere else,
    instead of being cut at its contract's `timeout_ms` once nobody waits on it.
  - `@agentproto/worktree`: `worktree.provision`, `worktree.run-gate`,
    `worktree.run-script` and `worktree.start-service` now declare a 30-minute
    ceiling instead of inheriting the tool contract's 30-second default, which a
    provisioning that waits five minutes in the scheduler queue and then installs
    could never meet once `runTool` enforced its own ceiling.
  - `@agentproto/apps`: `mailtriage.rules.get` and `mailtriage.run.list` — the two
    reads a screen waits on — declare a 30-second ceiling instead of taking the
    driver's long default, so a stuck read answers quickly while the default stays
    permissive for work nobody described.

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 0.9.4

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0

## 0.9.3

### Patch Changes

- c87d68b: Fix the first-run experience for new users. The `@agentproto/sdk` README example now declares the tool with `defineTool` and gives it a body through a driver (`implementTool` + `defineDriver` + `runTool`), instead of passing `execute` to `defineTool`, which throws. `create-agentproto-app` lists the `trame` template in `--help`, prints next steps that match what `trame` generates (no `pnpm install`: it has no `package.json`), and says where the `agentproto` command comes from (`npm i -g @agentproto/cli`).

  The `@agentproto/tool` README shows the same fix: a contract-only `defineTool`, a body bound with `implementTool` + `defineDriver` and called through `runTool`, and a corrected description of what `runTool` does (the handle has no `execute` method).

## 0.9.2

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/manifest@0.4.1

## 0.9.1

### Patch Changes

- Updated dependencies [386d931]
- Updated dependencies [f60fb39]
  - @agentproto/manifest@0.4.0

## 0.9.0

### Minor Changes

- 6bdfb6f: First-party providers and `ToolError` keep working when their code is bundled into another package instead of installed next to it.

  - `@agentproto/runtime`: `registerFirstPartyModules` / `importProviderModule` give every first-party provider a literal `import()` that a bundler can inline. The shared probe cache (sandbox, remote, sentinel and tunnel registries) and the voice and billing registries use a registered loader before falling back to `import(name)`, which stays the path for third-party packages. The runtime registers `@agentproto/sandbox-computer` and `@agentproto/sandbox-e2b`.
  - `@agentproto/cli`: registers `@agentproto/sandbox-box` and `@agentproto/sandbox-instabox` at startup.
  - `@agentproto/tool`: `ToolError` carries a `Symbol.for("agentproto.tool.ToolError")` brand, and `instanceof ToolError` checks it (new `isToolError`, `TOOL_ERROR_BRAND`), so a tool error thrown through another copy of the package keeps its code instead of being re-wrapped as `internal`. `toToolResult` reads the error's fields instead of calling `toJSON()`.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2
  - @agentproto/manifest@0.3.3

## 0.8.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1
  - @agentproto/manifest@0.3.2

## 0.8.1

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/manifest@0.3.1

## 0.8.0

### Minor Changes

- da79225: Add `collectionSpec` / `collectionVerbs` to `@agentproto/collection`, add `toFrontmatter` to `toolSpec` in `@agentproto/tool` so snake_case frontmatter keys and Zod IO schemas survive round-trips, and introduce `@agentproto/metric-source` with `defineMetricSource` and a bijective TypeScript <-> Markdown manifest converter verified against all four real AIP parsers.

## 0.7.0

### Minor Changes

- 48a0e38: `paginated()` gains `defaultBody` (shape the unpaged answer: a bare array, or fields beside the rows) and `pageExtra` (fields merged into every page), and passes a non-array handler output (a tool's own error result) through untouched. The four local `paginatedLegacyList` copies in the runtime (`app_list`, `app_list_applied`, `task_list`, `app_data_list`, `app_external_list`) now use it, so `fields` is honoured on the unpaged call too (`app_list { full: true, fields: ["appId"] }` no longer ships every full record). The `defaultLimit` first page now flags itself `partial: true`; `truncated: true` stays on it as a deprecated alias, so "first page of many" is no longer only spelled like the MCP result-cap marker. `paginated()` refuses a `maxLimit` above `PAGE_LIMIT_MAX` (200, the most the page schema accepts); `harness_models`/`adapter_models` declared an unreachable 500. `app_list` ships each app's latest 20 runs plus `runCount` (the registry never prunes runs, so the history grew every record without bound); `task_list` pages carry `boardId`. The Store shows "last N of runCount".

## 0.6.1

### Patch Changes

- Updated dependencies [e47f3cd]
  - @agentproto/manifest@0.3.0

## 0.6.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/manifest@0.2.5

## 0.5.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4
  - @agentproto/manifest@0.2.4

## 0.5.1

### Patch Changes

- ab367ec: Narrow `session_list` server-side instead of reading hundreds of sessions. New optional filters, shared by the MCP tool, `GET /sessions` and `agentproto sessions [list]`: `q` (substring over id/name/label/title/cwd), `excludeNoise` (drops `review:*`/`wf:*` sessions and ended command / plain-terminal runs), `excludeLabelPrefix`, `excludeLabels`, `excludeKinds`, `rootOnly`, `parentSessionId`, `updatedSince` and `startedSince` (ISO or relative, e.g. `24h`). Rows now come back newest-activity first and the response carries `total` for the filtered set. `fields` is now honoured without `limit`, and `session_list` errors are returned as tool errors. Without any filter the response only gains `total`. `paginated` in `@agentproto/tool` gains an `includeTotal` option; the long-form help moves to `tool_help {name:"session_list"}`.

## 0.5.0

### Minor Changes

- 5b021a8: `branch_gc` / `worktree_gc` daemon tools: smaller, truthful responses and a faster plan. `branch_gc_status` takes `classes`, `scopes`, `section`, `results`, `limit` and `cursor`, and `full: true` now returns one filtered page (default 100 rows, with `page.nextCursor`) instead of the whole 65k+ character result. An apply result carries a top-level `status` and an `applySummary` (deleted / skipped / failed per scope, plus the restore log path). A running job no longer announces a `resultPath` that does not exist yet. `terminal_sessions_list` called without `limit` is capped at 50 rows with `total` / `truncated` / `nextCursor`; `paginated()` gains a `defaultLimit` option for this. The branch gc ladder computes `git patch-id`s once per commit and reuses merge-bases instead of running `git cherry` per tip (about 2.5x faster on a 374-ref repo, identical classification).

## 0.4.0

### Minor Changes

- 4243c75: Wire AIP-38 policy block into storage; add AIP-16 IO schema well-formedness checks to tool manifests

## 0.3.2

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/manifest@0.2.3

## 0.3.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.3.0

### Minor Changes

- 20ef731: ToolTransformer composition mechanism on the AIP-14 contract layer, proven end-to-end on `session_list`:

  - `@agentproto/tool`: new `ToolTransformer` type (optional `wrapShape`, required `wrapHandler`) + optional `transformers` field on `ToolDefinition`/`ToolHandle`; concrete `paginated({ project, keyOf?, maxLimit?, itemKey? })` and `catchErrors()` transformers; the shared pagination primitives (`paginate`, `pageParamsShape`, `toolText`, cursors) moved from `@agentproto/runtime`'s `tool-envelope.ts` to `@agentproto/tool` (runtime re-exports them verbatim) so the transformer reuses the exact cursor/limit semantics.
  - `@agentproto/mcp-server`: `toMcpTool`/`buildMcpTool` apply `tool.transformers` (or a `transformers` option, which overrides) to the shape/handler at registration, composed left-to-right in declared order (first declared = outermost wrapper); transformers may terminate the pipeline with a pre-serialized MCP text result, which passes through verbatim.
  - `@agentproto/runtime`: `session_list` migrated from raw `server.tool(...)` to `defineTool` + `implementTool` + `toMcpTool` with the `paginated()` transformer (reusing `compactSessionItem` as the required compact projection). Registration-mechanism change only — observable behavior (compact default, `full:true`/`compact:false` escape hatch, `fields` allowlist, pagination envelope, legacy `{sessions:[...]}` wrapper without limit/cursor) is unchanged; the existing PR-2/PR-10 parity tests pass untouched.

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/define-doctype@0.1.2
  - @agentproto/manifest@0.2.2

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

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/define-doctype@0.1.1
  - @agentproto/manifest@0.2.1

## 0.2.0

### Minor Changes

- dc870cf: tool: toolFromManifestOnly + optional inputSchema/outputSchema; runtime: session lifecycle events on bus + completion-policy supervisor MVP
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

### Patch Changes

- 78ac79e: fix(tool): convert camelCase ToolDefinition params to snake_case before YAML serialization

## 0.1.1

### Patch Changes

- Updated dependencies [1fc1750]
- Updated dependencies [1fc1750]
  - @agentproto/manifest@0.2.0

## 0.1.0

### Patch Changes

- Updated dependencies [44192c9]
  - @agentproto/manifest@0.1.0
