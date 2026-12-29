# @agentproto/knowledge-engine

## 0.4.14

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [064aca6]
- Updated dependencies [17ba0d3]
- Updated dependencies [4bb80b5]
  - @agentproto/driver-cli@0.5.0
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/driver-http@0.4.0
  - @agentproto/driver-mcp@0.2.14

## 0.4.13

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/driver-cli@0.4.1
  - @agentproto/driver-http@0.3.9
  - @agentproto/driver-mcp@0.2.13

## 0.4.12

### Patch Changes

- Updated dependencies [53d74b9]
- Updated dependencies [c87d68b]
  - @agentproto/driver-cli@0.4.0
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1
  - @agentproto/driver-http@0.3.8
  - @agentproto/driver-mcp@0.2.12

## 0.4.11

### Patch Changes

- Updated dependencies [b3dc64e]
  - @agentproto/driver@0.6.0
  - @agentproto/driver-cli@0.3.11
  - @agentproto/driver-http@0.3.7
  - @agentproto/driver-mcp@0.2.11

## 0.4.10

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/driver-cli@0.3.10
  - @agentproto/driver-http@0.3.6
  - @agentproto/driver-mcp@0.2.10
  - @agentproto/tool@0.9.2

## 0.4.9

### Patch Changes

- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9
  - @agentproto/driver-cli@0.3.9
  - @agentproto/driver-http@0.3.5
  - @agentproto/driver-mcp@0.2.9

## 0.4.8

### Patch Changes

- Updated dependencies [f60fb39]
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1
  - @agentproto/driver-cli@0.3.8
  - @agentproto/driver-http@0.3.4
  - @agentproto/driver-mcp@0.2.8

## 0.4.7

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [0223ee2]
  - @agentproto/tool@0.9.0
  - @agentproto/driver@0.4.7
  - @agentproto/driver-cli@0.3.7
  - @agentproto/driver-http@0.3.3
  - @agentproto/driver-mcp@0.2.7

## 0.4.6

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/driver-cli@0.3.6
  - @agentproto/driver-http@0.3.2
  - @agentproto/driver-mcp@0.2.6
  - @agentproto/tool@0.8.2

## 0.4.5

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/driver-cli@0.3.5
- @agentproto/driver-http@0.3.1
- @agentproto/driver-mcp@0.2.5

## 0.4.4

### Patch Changes

- Updated dependencies [8168760]
- Updated dependencies [da79225]
  - @agentproto/driver-http@0.3.0
  - @agentproto/tool@0.8.0
  - @agentproto/driver-cli@0.3.4
  - @agentproto/driver@0.4.4
  - @agentproto/driver-mcp@0.2.4

## 0.4.3

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver-cli@0.3.3
  - @agentproto/driver@0.4.3
  - @agentproto/driver-http@0.2.3
  - @agentproto/driver-mcp@0.2.3

## 0.4.2

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.
  - @agentproto/driver-cli@0.3.2
  - @agentproto/driver@0.4.2
  - @agentproto/driver-http@0.2.2
  - @agentproto/driver-mcp@0.2.2
  - @agentproto/tool@0.6.1

## 0.4.1

### Patch Changes

- Updated dependencies [a0ecdcb]
  - @agentproto/driver@0.4.2
  - @agentproto/driver-cli@0.3.2
  - @agentproto/driver-http@0.2.2
  - @agentproto/driver-mcp@0.2.2

## 0.4.0

### Minor Changes

- e56ebfe: Give the files brain an on-disk, incremental search index, and never refuse a search. With `indexPath` set and a runtime whose `node:sqlite` has FTS5 (Node 22.13+, 23.4+, 24+; 22.5 to 22.12 only with `--experimental-sqlite`), `FilesKnowledgeAdapter` keeps its BM25 index in a SQLite FTS5 file run in a worker thread: `ingest()` upserts that document's row and `deleteSource()` empties it instead of invalidating the whole brain, a stat-only scan on open (then at most every `reconcileIntervalMs`, default 5 minutes, in the background) re-indexes only changed files and drops vanished ones, and a query during the first build answers from what is indexed with `partial: true`. The index stores pre-tokenized text from the same tokenizer, and FTS5 candidates are re-scored with the package's own BM25, so rankings match the in-memory engine (exact on the captured parity fixture, 99.7% top-10 overlap on a generated corpus). The file is derived data: deleted or unreadable, it is rebuilt; a schema or tokenizer change rebuilds it. Without FTS5 (Node 20, older 22) the adapter falls back to the in-memory index, which now indexes the most recently modified `maxIndexDocs` files and flags results `partial` above the ceiling instead of throwing `FilesIndexTooLargeError` (kept, deprecated, no longer thrown). `LocalFs` gains `walkStat()`. `KnowledgeQueryResult` gains an optional `partial` flag. Workspace brains put each `files` provider's index at `<brain>/.index/fts-<id>.sqlite` (`"onDiskIndex": false` in `knowledge.json` opts out), the federated provider propagates `partial`, `GET /brain/query` reports `partial` (and `workspacesPartial` in federated mode), and the `maxIndexDocs` config help now describes it as the in-memory fallback's ceiling.

## 0.3.5

### Patch Changes

- @agentproto/driver@0.4.1
- @agentproto/tool@0.6.1
- @agentproto/driver-cli@0.3.1
- @agentproto/driver-http@0.2.1
- @agentproto/driver-mcp@0.2.1

## 0.3.4

### Patch Changes

- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
  - @agentproto/driver-cli@0.3.0
  - @agentproto/driver-http@0.2.0
  - @agentproto/driver-mcp@0.2.0
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0

## 0.3.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver@0.3.3
  - @agentproto/driver-cli@0.2.5
  - @agentproto/driver-http@0.1.13
  - @agentproto/driver-mcp@0.1.13
  - @agentproto/tool@0.5.2

## 0.3.2

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver-cli@0.2.4
  - @agentproto/driver@0.3.2
  - @agentproto/driver-http@0.1.12
  - @agentproto/driver-mcp@0.1.12

## 0.3.1

### Patch Changes

- dbf571c: Documentation updates: tunnel privacy/revoke docs, OpenRouter pricing tiers, and knowledge provider supersede/explain.
- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.
- Updated dependencies [5b021a8]
  - @agentproto/tool@0.5.0
  - @agentproto/driver-cli@0.2.3
  - @agentproto/driver@0.3.1
  - @agentproto/driver-http@0.1.11
  - @agentproto/driver-mcp@0.1.11

## 0.3.0

### Minor Changes

- badf321: `IKnowledgeProvider` gains `supersede(id, by?)` and `explain(id)`, plus the `KnowledgeProvenance` type and a typed `KnowledgeNotSupportedError`. The corpus adapter implements both for real: `supersede` flips an AIP-10 entry to `deprecated` with a `supersededBy` link and a `deprecated` attestation (CAS write, `curate` capability when a caller is set), and `explain` returns the entry's sources and attestation chain, honoring the same visibility rules as reads. gbrain-doc implements `explain` from `get_page`; files returns file-level provenance; supersede (all three) and qdrant's explain throw `KnowledgeNotSupportedError`. `FederatedKnowledgeProvider` fans `supersede` out with `Promise.allSettled`: a backend that throws `KnowledgeNotSupportedError` is skipped while another succeeds, but a genuine failure on any backend is surfaced (a partial-apply error naming the failing backends) so backends never silently diverge; it answers `explain` with the first non-null result. Existing methods are unchanged.

  Breaking for out-of-tree implementers: `supersede` and `explain` are required members of `IKnowledgeProvider`, so a custom implementation stops compiling until it adds them (throwing `KnowledgeNotSupportedError` is a valid body). This ships as a minor because `@agentproto/knowledge-engine` is pre-1.0 (0.x, where minor is the breaking-change channel); optional methods were rejected because every caller would then need `provider.supersede?.()` guards and a missing implementation would fail at runtime instead of compile time. (runtime: test stub only.)

- badf321: Add `supersede()` and `explain()` to the knowledge provider contract, with `KnowledgeNotSupportedError` and provenance types. Implemented across the corpus, files, gbrain-doc, qdrant and federated providers.

## 0.2.6

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/tool@0.4.0
  - @agentproto/driver-cli@0.2.2
  - @agentproto/driver-http@0.1.10
  - @agentproto/driver-mcp@0.1.10

## 0.2.5

### Patch Changes

- Updated dependencies [036c9df]
  - @agentproto/driver-cli@0.2.1
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2
  - @agentproto/driver-http@0.1.9
  - @agentproto/driver-mcp@0.1.9

## 0.2.4

### Patch Changes

- Updated dependencies [cd00daa]
- Updated dependencies [d6d86b6]
  - @agentproto/driver@0.2.4
  - @agentproto/driver-http@0.1.8
  - @agentproto/driver-cli@0.2.0
  - @agentproto/driver-mcp@0.1.8

## 0.2.3

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/driver@0.2.3
  - @agentproto/driver-cli@0.1.7
  - @agentproto/driver-http@0.1.7
  - @agentproto/driver-mcp@0.1.7
  - @agentproto/tool@0.3.1

## 0.2.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/driver-cli@0.1.6
  - @agentproto/driver@0.2.2
  - @agentproto/driver-http@0.1.6
  - @agentproto/driver-mcp@0.1.6
  - @agentproto/tool@0.3.0

## 0.2.1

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
  - @agentproto/driver@0.2.1
  - @agentproto/driver-cli@0.1.5
  - @agentproto/driver-http@0.1.5
  - @agentproto/driver-mcp@0.1.5
  - @agentproto/tool@0.2.2

## 0.2.0

### Minor Changes

- 4c399fa: Add IKnowledgeProvider contract and kb_query/kb_ingest tools

### Patch Changes

- Updated dependencies [831d4f5]
  - @agentproto/driver@0.2.0
  - @agentproto/driver-cli@0.1.4
  - @agentproto/driver-http@0.1.4
  - @agentproto/driver-mcp@0.1.4
