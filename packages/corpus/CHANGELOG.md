# @agentproto/corpus

## 1.0.12

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/manifest@0.6.0
  - @agentproto/collection@0.3.7
  - @agentproto/workflow@0.10.0
  - @agentproto/knowledge@0.2.6
  - @agentproto/operator@1.2.3
  - @agentproto/playbook@0.2.6
  - @agentproto/routine@1.1.2

## 1.0.11

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/collection@0.3.6
  - @agentproto/knowledge@0.2.5
  - @agentproto/playbook@0.2.5
  - @agentproto/routine@1.1.1
  - @agentproto/manifest@0.5.0
  - @agentproto/operator@1.2.2
  - @agentproto/workflow@0.9.1

## 1.0.10

### Patch Changes

- Updated dependencies [d5d564c]
  - @agentproto/workflow@0.9.0

## 1.0.9

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/routine@1.1.0
  - @agentproto/operator@1.2.1
  - @agentproto/collection@0.3.5
  - @agentproto/knowledge@0.2.4
  - @agentproto/playbook@0.2.4
  - @agentproto/workflow@0.8.5

## 1.0.8

### Patch Changes

- Updated dependencies [a11aa6f]
- Updated dependencies [c2bcc0c]
- Updated dependencies [3decd41]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/routine@1.0.5
  - @agentproto/workflow@0.8.4

## 1.0.7

### Patch Changes

- f60fb39: Remove stale `eslint-disable` comments. No linter is configured in this repo; behaviour is unchanged.
- Updated dependencies [30714bf]
- Updated dependencies [386d931]
  - @agentproto/operator@1.2.0
  - @agentproto/collection@0.3.4
  - @agentproto/knowledge@0.2.3
  - @agentproto/playbook@0.2.3
  - @agentproto/routine@1.0.4
  - @agentproto/workflow@0.8.3

## 1.0.6

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/collection@0.3.3
  - @agentproto/knowledge@0.2.2
  - @agentproto/operator@1.1.4
  - @agentproto/playbook@0.2.2
  - @agentproto/registry@0.2.2
  - @agentproto/routine@1.0.3
  - @agentproto/workflow@0.8.2

## 1.0.5

### Patch Changes

- 6693b03: Published source maps no longer carry absolute build paths. Source maps embed the full text of each bundled source file (`sourcesContent`), so absolute local paths written in comments of `@agentproto/runtime` and `@agentproto/corpus` sources ended up inside the `@agentproto/cli` maps. Those comments now use generic placeholder paths. A new `scripts/check-published-paths.mjs` check, run in CI and before `changeset publish`, fails when any published file or source map contains an absolute local path or the build user's name.
- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [31c4639]
- Updated dependencies [d4fc593]
  - @agentproto/operator@1.1.3
  - @agentproto/collection@0.3.2
  - @agentproto/knowledge@0.2.1
  - @agentproto/playbook@0.2.1
  - @agentproto/registry@0.2.1
  - @agentproto/routine@1.0.2
  - @agentproto/workflow@0.8.1

## 1.0.4

### Patch Changes

- @agentproto/operator@1.1.2
- @agentproto/collection@0.3.1
- @agentproto/routine@1.0.1

## 1.0.3

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/collection@0.3.0

## 1.0.2

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/operator@1.1.1
  - @agentproto/collection@0.2.0
  - @agentproto/knowledge@0.2.0
  - @agentproto/playbook@0.2.0
  - @agentproto/registry@0.2.0
  - @agentproto/routine@1.0.0
  - @agentproto/workflow@0.8.0

## 1.0.1

### Patch Changes

- Updated dependencies [4616de7]
- Updated dependencies [c6d6c8f]
  - @agentproto/operator@1.1.0
  - @agentproto/routine@1.0.0

## 1.0.0

### Major Changes

- e301b84: Remove the pre-AIP-70 leftovers: deprecated `SPEC_NAME` exports, the `definePack`/`Pack` model-routing aliases, the runtime re-exports of symbols owned by extracted packages, and the `inference-endpoint` compatibility bin. Import those symbols from their owning packages and use `defineRoutingPack`/`RoutingPack` for model-routing packs.
- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.

### Patch Changes

- b67f58e: AGENT.md `tools` accepts the AIP-42 structured item `{ kind: mcp, server, allow?, deny? }` and refuses a malformed one (missing `server`, a `/` in a name, an extra key, an unknown `kind`); the item is part of the generated agent schema and exported as `McpToolRef` / `ToolRef`. The operator `tools` item is that same schema, taken from the agent package, and still accepts the deprecated scoped form `{ id, source?, scope? }`. `projectAgentToSpawn` maps each structured item to a per-server `allowTools` / `denyTools` (`servers` on the projection) instead of dropping it with a warning; a deny wins over an allow and over any other item admitting the same tool, and a bare string joins the `agentproto` server. The spec generator gains `--inline-ref <def>` and proves disjoint closed-object `oneOf` branches, so the agent package is now covered by `check:spec-drift`. The vendored specs are re-synced, which regenerates the memory frontmatter schema line; the bridge and `refKey` in the app package take the widened `ToolRef` (a server ref keys as `mcp:<server>`).

  Narrowing: a `server` in an operator or agent `tools` item must now match `^[A-Za-z0-9_.-]+$`, so a URL such as `https://mcp.local` is refused; use a host name such as `mcp-local`. The spawn still carries a single `allowTools` list for the daemon gateway, so a filter on any other server, or a `denyTools` with no allowlist, is exposed on `servers` and reported as a harness warning ("not applied") rather than enforced. The corpus validator and the corpus-cli bundle register the AIP-42 AGENT schema they now `$ref`.

- Updated dependencies [b67f58e]
- Updated dependencies [6991cfa]
- Updated dependencies [ec3a660]
- Updated dependencies [812c17c]
- Updated dependencies [ec3a660]
  - @agentproto/operator@1.0.0
  - @agentproto/routine@0.4.1

## 0.9.0

### Minor Changes

- 8aa0aeb: Add an internal data-format id (`CATALOG_FORMAT`, `CORPUS_FORMAT`, `EVAL_FORMAT`), removing the packages' claims to be AIP registry specs. The legacy `SPEC_NAME` export is retained for compatibility and is now deprecated; it remains a legitimate pending registry-name deviation until it is removed.

### Patch Changes

- Updated dependencies [6b78431]
- Updated dependencies [52f8616]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
- Updated dependencies [9ae92a7]
  - @agentproto/operator@0.2.0
  - @agentproto/playbook@0.2.0
  - @agentproto/collection@0.2.0
  - @agentproto/knowledge@0.2.0
  - @agentproto/registry@0.2.0
  - @agentproto/routine@0.4.0
  - @agentproto/workflow@0.8.0

## 0.8.4

### Patch Changes

- Updated dependencies [1b79127]
- Updated dependencies [1b79127]
  - @agentproto/routine@0.3.3

## 0.8.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [4bab543]
- Updated dependencies [74f982c]
- Updated dependencies [4bab543]
- Updated dependencies [74f982c]
  - @agentproto/knowledge@0.1.5
  - @agentproto/collection@0.1.5
  - @agentproto/operator@0.1.5
  - @agentproto/playbook@0.1.5
  - @agentproto/registry@0.1.2
  - @agentproto/routine@0.3.2
  - @agentproto/workflow@0.7.2

## 0.8.2

### Patch Changes

- aa5e4bd: fix(knowledge): make defineKnowledge accept valid AIP-10 entries/sources — cross-AIP `description`/id-length defaults and unquoted YAML timestamps were rejecting every valid `knowledge.entry/v1` and `knowledge.source/v1` definition. Un-skips the corpus conformance tests for the AIP-10 knowledge and AIP-12 playbook manifests.
- e8fc640: fix(collection): make the AIP-18 schema satisfiable so defineCollection accepts valid docs
- Updated dependencies [bc6e7af]
- Updated dependencies [aa5e4bd]
- Updated dependencies [444efc5]
- Updated dependencies [e8fc640]
- Updated dependencies [461df5e]
  - @agentproto/collection@0.1.4
  - @agentproto/knowledge@0.1.4
  - @agentproto/operator@0.1.4
  - @agentproto/routine@0.3.1
  - @agentproto/playbook@0.1.4
  - @agentproto/workflow@0.7.1

## 0.8.1

### Patch Changes

- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [515352b]
- Updated dependencies [502f4c9]
  - @agentproto/workflow@0.7.0
  - @agentproto/routine@0.3.0

## 0.8.0

### Minor Changes

- f94b632: Declare an optional `sha` content address on knowledge `SourceRef`, so corpus entries whose origins are not fetchable pages can still carry a stable resolution key.

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/collection@0.1.3
  - @agentproto/knowledge@0.1.3
  - @agentproto/operator@0.1.3
  - @agentproto/playbook@0.1.3
  - @agentproto/routine@0.2.3
  - @agentproto/workflow@0.6.1

## 0.7.3

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow@0.6.0

## 0.7.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [66f73d9]
- Updated dependencies [2f37e7b]
  - @agentproto/workflow@0.5.0
  - @agentproto/collection@0.1.2
  - @agentproto/knowledge@0.1.2
  - @agentproto/operator@0.1.2
  - @agentproto/playbook@0.1.2
  - @agentproto/registry@0.1.1
  - @agentproto/routine@0.2.2

## 0.7.1

### Patch Changes

- f9e21fd: AIP-15 P2: `harness.knowledge[]` on `kind: "agent"` steps. A selector pins an AIP-10 corpus workspace (relative paths resolve against the WORKFLOW.md dir at load time; a missing workspace fails the load), `anyOf`/`allOf` tag filters, refined `kinds`, a `maxEntries` cap (default 50, slug-ascending deterministic order) and v1 `mode: "files"`. Before an agent step's spawn, the runtime resolves each selector with the corpus `resolveKnowledge`, writes the matched raw entries to `<stepCwd>/.knowledge/<workspaceBasename>/<slug>.md` plus a deterministic `INDEX.md`, prepends a prompt note pointing at the index, and records `knowledgeApplied: { workspace, matched, written }[]` on the step's run record. An empty match is not an error — it is recorded and emitted as a `session:harness-warning` (`knowledge-empty`). `resolveKnowledge`'s signature is unchanged; the new `filterEntriesByAllOf` helper beside it provides the AND-semantics post-filter.
- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [ece3cae]
  - @agentproto/workflow@0.4.0
  - @agentproto/collection@0.1.1
  - @agentproto/knowledge@0.1.1
  - @agentproto/operator@0.1.1
  - @agentproto/playbook@0.1.1
  - @agentproto/registry@0.1.0
  - @agentproto/routine@0.2.1

## 0.7.0

### Minor Changes

- 4fb28be: Introduce `@agentproto/batch` — a unified batch-inference contract over provider Batch APIs (Anthropic Message Batches, OpenRouter Batch) plus a local-queue emulation for providers without native batch support. Supports submit, status polling, result collection, and cancellation with a driver-agnostic `BatchDriver` interface; includes durable filesystem store with resumption after crashes.

  Add optional `DistillBatchPort` capability to `@agentproto/corpus` for multi-item distillation in a single call, and implement batch distiller in `@agentproto/corpus-cli` with new `anthropic-batch` and `openrouter-batch` engines for the `corpus distill` command. Both existing `DistillPort` single-item and new batch paths are fully supported and tested.

## 0.6.0

### Minor Changes

- 2ac7025: Add optional book publishing features to report engine: `injectAnchors` parameter for HTML anchor injection, `outline` parameter for cross-chapter references in prompts, new schema fields for artifacts (`artifact`), cover body text (`body`), and print/ebook configuration (`bundleRepo`, `pageSize`, `pageBleed`, `epub`). All changes are backward compatible.
- 5864268: Improve applyEdits edit safety: check each edit individually and surface pre-existing defects.

  Previously, if any edit failed post-check (introducing an out-of-range cite or breaking the heading), the entire batch would be reverted silently. Now:
  - Each edit is post-checked individually: a bad edit reverts itself, not the whole chapter
  - Pre-existing defects (e.g., a writer-introduced stray `[0]` citation) no longer block valid edits from landing
  - Contextual checking: replacements are checked both in isolation and in context (composing with surrounding text)
  - New field in stats: `preExistingOutOfRange` surfaces defects that pre-existed the edits

  This enables better resilience: valid edits always land even when the chapter carries pre-existing citation defects, and the draft defects are surfaced in the report rather than silently reverted.

- b7d9221: Add bibliography content-SHA verification to prevent citations from silently mismatching when packs are regenerated mid-run. New exports: `bibliographySha`, `bibShaMarker`, `recordedBibSha`, `stripBibShaMarker`. New optional parameters: `bibSha` in `AssembleOptions`, `bibSha` and `checkBibSha` in `ApplyEditsOptions`/`CollectSectionsOptions`. Enhanced CLI output and error handling.

### Patch Changes

- dee9bd8: Fix citation parsing to safely ignore array indexing in code blocks and inline code; add support for anchor-prefixed chapters from `assembleChapters({ injectAnchors: true })`; improve post-check failure tracking with new `postCheckFailed` stats field.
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
  - @agentproto/collection@0.1.1
  - @agentproto/knowledge@0.1.1
  - @agentproto/operator@0.1.1
  - @agentproto/playbook@0.1.1
  - @agentproto/routine@0.2.1
  - @agentproto/workflow@0.3.1

## 0.5.2

### Patch Changes

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow@0.3.0

## 0.5.1

### Patch Changes

- Updated dependencies [087f0ea]
  - @agentproto/workflow@0.2.0

## 0.5.0

### Minor Changes

- bdba3a5: Add PDF fetcher: browser-free extraction with `unpdf` as tier-3 in the import-web fetcher chain. Preserves page breaks, extracts document metadata (page count, sha256, title/author/dates), and fails loudly on encryption/missing text layer. Type-safe integration with backward-compatible additions to `FetchedSource` interface.

## 0.4.0

### Minor Changes

- c4f2908: Adds `pr-review` corpus importer to transform GitHub pull requests into AIP-10 sources. Includes PrReviewImporter (pure, forge-agnostic), GhPrSourceAdapter (GitHub CLI backend), and import-prs CLI command. Sources marked as secondary authority (derived commentary). Supports --dry-run hermetic mode, per-PR error resilience, content-hash deduplication, and diff summaries.
- 8a4fed0: Add CodeImporter — new corpus importer that transforms source code trees into knowledge sources. Maintains strict notes-only seam: no symbol graphs, call graphs, or cross-source ref edges (deferred per AIP-27). Supports file or module granularity, include globs, symbol extraction, and content-hash deduplication. Includes comprehensive test coverage and safe CLI dry-run mode.

### Patch Changes

- 04aedad: Weekly dependency bump with semver-safe minor/patch updates across 18 packages. Includes Mastra ecosystem update (1.31-1.48.x → 1.52.1), Claude SDK patch (0.3.200 → 0.3.220), build tool updates (turbo, tsx), and general dependency maintenance (yaml, ws, react, etc.). All changes verified to pass build, test, and type checks.
- Updated dependencies [4d200a9]
- Updated dependencies [5becedc]
- Updated dependencies [23fa73e]
- Updated dependencies [1cbb910]
  - @agentproto/routine@0.2.0
  - @agentproto/workflow@0.1.1

## 0.3.0

### Minor Changes

- a59c2d8: Add corpus verify command and lintReportConfig for report-config key hygiene
- e4d9087: Wire chapter.cover and rulesText through to write/review model prompts
- 67aabc9: Add readDistillSources helper — shared frontmatter-id source scan for distill

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- d89f0ad: Fix discover merge-across-runs, validator declared-schema dispatch, social lane test
- Updated dependencies [7b53b8c]
  - @agentproto/collection@0.1.0
  - @agentproto/knowledge@0.1.0
  - @agentproto/operator@0.1.0
  - @agentproto/playbook@0.1.0
  - @agentproto/registry@0.1.0
  - @agentproto/routine@0.1.2
  - @agentproto/workflow@0.1.0

## 0.2.1

### Patch Changes

- 9ab5473: Add YtDlpCaptionsFetcher caption-first video ingestion to import-web

## 0.2.0

### Minor Changes

- 7d1b98c: Add corpus discover command, distill --lang flag, and hermes engine
- a16968b: Add CorpusHost, assembleDimensions, overlay processor factory, and query knowledge tool

### Patch Changes

- a5b12cf: Add domain-agnostic research preset to corpus-presets

## 0.1.1

### Patch Changes

- @agentproto/routine@0.1.1

## 0.1.0

### Patch Changes

- 44192c9: Add self_inspect MCP tool, extends-chain validation, driver MCP verb, and atomic manifest writes
  - @agentproto/routine@0.1.0
