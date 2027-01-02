# @agentproto/workspace-brain

## 0.7.16

### Patch Changes

- @agentproto/adapter-knowledge-files@0.5.16
- @agentproto/adapter-knowledge-gbrain-doc@0.3.21
- @agentproto/adapter-knowledge-qdrant@0.3.21

## 0.7.15

### Patch Changes

- @agentproto/knowledge-engine@0.4.14
- @agentproto/adapter-knowledge-files@0.5.15
- @agentproto/adapter-knowledge-gbrain-doc@0.3.20
- @agentproto/adapter-knowledge-qdrant@0.3.20
- @agentproto/corpus@1.0.12

## 0.7.14

### Patch Changes

- Updated dependencies [16ee026]
  - @agentproto/corpus@1.0.11
  - @agentproto/knowledge-engine@0.4.13
  - @agentproto/adapter-knowledge-files@0.5.14
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.19
  - @agentproto/adapter-knowledge-qdrant@0.3.19

## 0.7.13

### Patch Changes

- @agentproto/knowledge-engine@0.4.12
- @agentproto/adapter-knowledge-files@0.5.13
- @agentproto/adapter-knowledge-gbrain-doc@0.3.18
- @agentproto/adapter-knowledge-qdrant@0.3.18
- @agentproto/corpus@1.0.10

## 0.7.12

### Patch Changes

- @agentproto/knowledge-engine@0.4.11
- @agentproto/adapter-knowledge-files@0.5.12
- @agentproto/adapter-knowledge-gbrain-doc@0.3.17
- @agentproto/adapter-knowledge-qdrant@0.3.17

## 0.7.11

### Patch Changes

- @agentproto/knowledge-engine@0.4.10
- @agentproto/corpus@1.0.9
- @agentproto/adapter-knowledge-files@0.5.11
- @agentproto/adapter-knowledge-gbrain-doc@0.3.16
- @agentproto/adapter-knowledge-qdrant@0.3.16

## 0.7.10

### Patch Changes

- @agentproto/knowledge-engine@0.4.9
- @agentproto/corpus@1.0.8
- @agentproto/adapter-knowledge-files@0.5.10
- @agentproto/adapter-knowledge-gbrain-doc@0.3.15
- @agentproto/adapter-knowledge-qdrant@0.3.15

## 0.7.9

### Patch Changes

- d070127: Internal: the browser, memory and host-process modules of the runtime move into `browser/`, `memory/` and `host/` folders. Files are moved, imports repointed, behaviour unchanged. The workspace-brain README points at the new runtime paths.
- Updated dependencies [f60fb39]
- Updated dependencies [9b14e0b]
  - @agentproto/corpus@1.0.7
  - @agentproto/adapter-knowledge-files@0.5.9
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.14
  - @agentproto/adapter-knowledge-qdrant@0.3.14
  - @agentproto/knowledge-engine@0.4.8

## 0.7.8

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/adapter-knowledge-files@0.5.8
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.13
  - @agentproto/adapter-knowledge-qdrant@0.3.13
  - @agentproto/corpus@1.0.6
  - @agentproto/knowledge-engine@0.4.7

## 0.7.7

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5
  - @agentproto/adapter-knowledge-files@0.5.7
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.12
  - @agentproto/adapter-knowledge-qdrant@0.3.12
  - @agentproto/knowledge-engine@0.4.6

## 0.7.6

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/adapter-knowledge-files@0.5.6
  - @agentproto/corpus@1.0.4
  - @agentproto/knowledge-engine@0.4.5
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.11
  - @agentproto/adapter-knowledge-qdrant@0.3.11

## 0.7.5

### Patch Changes

- @agentproto/knowledge-engine@0.4.4
- @agentproto/corpus@1.0.3
- @agentproto/adapter-knowledge-files@0.5.5
- @agentproto/adapter-knowledge-gbrain-doc@0.3.10
- @agentproto/adapter-knowledge-qdrant@0.3.10

## 0.7.4

### Patch Changes

- Updated dependencies [c0f5328]
  - @agentproto/adapter-knowledge-files@0.5.4

## 0.7.3

### Patch Changes

- @agentproto/adapter-knowledge-files@0.5.3
- @agentproto/adapter-knowledge-gbrain-doc@0.3.9
- @agentproto/adapter-knowledge-qdrant@0.3.9
- @agentproto/knowledge-engine@0.4.3

## 0.7.2

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/corpus@1.0.2
  - @agentproto/knowledge-engine@0.4.2
  - @agentproto/adapter-knowledge-files@0.5.2
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.8
  - @agentproto/adapter-knowledge-qdrant@0.3.8

## 0.7.1

### Patch Changes

- @agentproto/knowledge-engine@0.4.1
- @agentproto/corpus@1.0.1
- @agentproto/adapter-knowledge-files@0.5.1
- @agentproto/adapter-knowledge-gbrain-doc@0.3.7
- @agentproto/adapter-knowledge-qdrant@0.3.7

## 0.7.0

### Minor Changes

- e56ebfe: Give the files brain an on-disk, incremental search index, and never refuse a search. With `indexPath` set and a runtime whose `node:sqlite` has FTS5 (Node 22.13+, 23.4+, 24+; 22.5 to 22.12 only with `--experimental-sqlite`), `FilesKnowledgeAdapter` keeps its BM25 index in a SQLite FTS5 file run in a worker thread: `ingest()` upserts that document's row and `deleteSource()` empties it instead of invalidating the whole brain, a stat-only scan on open (then at most every `reconcileIntervalMs`, default 5 minutes, in the background) re-indexes only changed files and drops vanished ones, and a query during the first build answers from what is indexed with `partial: true`. The index stores pre-tokenized text from the same tokenizer, and FTS5 candidates are re-scored with the package's own BM25, so rankings match the in-memory engine (exact on the captured parity fixture, 99.7% top-10 overlap on a generated corpus). The file is derived data: deleted or unreadable, it is rebuilt; a schema or tokenizer change rebuilds it. Without FTS5 (Node 20, older 22) the adapter falls back to the in-memory index, which now indexes the most recently modified `maxIndexDocs` files and flags results `partial` above the ceiling instead of throwing `FilesIndexTooLargeError` (kept, deprecated, no longer thrown). `LocalFs` gains `walkStat()`. `KnowledgeQueryResult` gains an optional `partial` flag. Workspace brains put each `files` provider's index at `<brain>/.index/fts-<id>.sqlite` (`"onDiskIndex": false` in `knowledge.json` opts out), the federated provider propagates `partial`, `GET /brain/query` reports `partial` (and `workspacesPartial` in federated mode), and the `maxIndexDocs` config help now describes it as the in-memory fallback's ceiling.

### Patch Changes

- Updated dependencies [e56ebfe]
  - @agentproto/adapter-knowledge-files@0.5.0
  - @agentproto/knowledge-engine@0.4.0
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.6
  - @agentproto/adapter-knowledge-qdrant@0.3.6

## 0.6.0

### Minor Changes

- 30a58b6: Keep the workspace brain's BM25 index lean and log every build. The files engine no longer keeps each doc's text or a per-doc `tf` Map in the resident index: docs keep only id and token count, every doc's (term id, frequency) pairs live in shared packed typed arrays, and a query reads the top-K files back for their snippet and frontmatter (same ids, order, scores, spans, and snippets as before). A build reads files 50 at a time, builds are serialized across the process, and one line is logged per build (docs, bytes read, duration, heapUsed before and after), per refusal, and per query that times out while a cold build keeps going. Above `maxIndexDocs` indexable files (default 100,000; `defaults.reactions.brainIngest.maxIndexDocs`, or a `knowledge.json` files entry's own `maxIndexDocs`) the engine refuses to build and the query fails with `FilesIndexTooLargeError`, which the federated provider now surfaces instead of swallowing. The federated `GET /brain/query` queries brains one at a time. Breaking for direct BM25 users: `Bm25Index` is reshaped (`vocab` + typed arrays, `df` is a `Uint32Array`), `Bm25Doc` has no `text`/`tf`, and `score()` no longer attaches snippets (use `makeSnippet`).
- 9e6f54c: Cap what the workspace brain materializes from one session's transcript. The brain reader now refuses an `events.jsonl` larger than 32 MB before parsing and stops at 8 MB of accumulated message text while parsing; an oversized session is recorded as a durable `too-large` skip (with the measured size and ceiling) and logged once, instead of building a huge `ExportedMessage[]`. Both ceilings are configurable under `defaults.reactions.brainIngest.maxTranscriptBytes` / `maxTranscriptTextBytes`. Explicit operator exports (session transcript, conversation read/export, checkpoints) keep their uncapped behavior; only the brain reader passes ceilings. The public `@agentproto/runtime` `readSessionForBrain` signature is unchanged — the capped reader is an internal variant. In `@agentproto/workspace-brain` (pre-1.0, where a minor is the breaking-change channel) `IngestResult` / `BrainStateSkip` gain the `too-large` reason and optional size fields, `BrainConfig.readSession` may now return a `SkippedTranscript` result, and `ExportedSessionLike` exposes optional `reasoning` / `toolCalls` fields.
- 9e6f54c: Cap what the workspace brain materializes from one session's transcript. The brain reader refuses an `events.jsonl` larger than 32 MB before parsing and stops at 8 MB of accumulated message text while parsing; an oversized session is recorded as a durable `too-large` skip (with the measured size and ceiling) instead of building a huge `ExportedMessage[]`. Both ceilings are configurable under `defaults.reactions.brainIngest.maxTranscriptBytes` / `maxTranscriptTextBytes`.
- 30a58b6: Keep the workspace brain's in-process BM25 index lean: docs retain only id and token count, postings live in shared packed typed arrays, and a query reads the top-K files back for their snippet and frontmatter. Builds run one step of 50 files at a time and are serialized across the process, with one log line per build, refusal, and cold-build query timeout. A new `maxIndexDocs` ceiling (default 100,000, configurable via `defaults.reactions.brainIngest.maxIndexDocs` or a `knowledge.json` files entry) refuses to build and surfaces `FilesIndexTooLargeError`, and federated `GET /brain/query` now queries brains one at a time. Breaking for direct BM25 users (pre-1.0 minor channel): `Bm25Index`/`Bm25Doc` are reshaped and `score()` no longer attaches snippets — use `makeSnippet`.

### Patch Changes

- Updated dependencies [b67f58e]
- Updated dependencies [30a58b6]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
- Updated dependencies [30a58b6]
  - @agentproto/corpus@1.0.0
  - @agentproto/adapter-knowledge-files@0.4.0
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.5
  - @agentproto/adapter-knowledge-qdrant@0.3.5
  - @agentproto/knowledge-engine@0.3.5

## 0.5.5

### Patch Changes

- Updated dependencies [8aa0aeb]
  - @agentproto/corpus@0.9.0
  - @agentproto/adapter-knowledge-files@0.3.5
  - @agentproto/knowledge-engine@0.3.4
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.4
  - @agentproto/adapter-knowledge-qdrant@0.3.4

## 0.5.4

### Patch Changes

- @agentproto/corpus@0.8.4
- @agentproto/adapter-knowledge-files@0.3.4

## 0.5.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/adapter-knowledge-files@0.3.3
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.3
  - @agentproto/adapter-knowledge-qdrant@0.3.3
  - @agentproto/corpus@0.8.3
  - @agentproto/knowledge-engine@0.3.3

## 0.5.2

### Patch Changes

- @agentproto/adapter-knowledge-files@0.3.2
- @agentproto/adapter-knowledge-gbrain-doc@0.3.2
- @agentproto/adapter-knowledge-qdrant@0.3.2
- @agentproto/knowledge-engine@0.3.2

## 0.5.1

### Patch Changes

- Updated dependencies [dbf571c]
- Updated dependencies [e927cb2]
  - @agentproto/knowledge-engine@0.3.1
  - @agentproto/adapter-knowledge-files@0.3.1
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.1
  - @agentproto/adapter-knowledge-qdrant@0.3.1

## 0.5.0

### Minor Changes

- badf321: `IKnowledgeProvider` gains `supersede(id, by?)` and `explain(id)`, plus the `KnowledgeProvenance` type and a typed `KnowledgeNotSupportedError`. The corpus adapter implements both for real: `supersede` flips an AIP-10 entry to `deprecated` with a `supersededBy` link and a `deprecated` attestation (CAS write, `curate` capability when a caller is set), and `explain` returns the entry's sources and attestation chain, honoring the same visibility rules as reads. gbrain-doc implements `explain` from `get_page`; files returns file-level provenance; supersede (all three) and qdrant's explain throw `KnowledgeNotSupportedError`. `FederatedKnowledgeProvider` fans `supersede` out with `Promise.allSettled`: a backend that throws `KnowledgeNotSupportedError` is skipped while another succeeds, but a genuine failure on any backend is surfaced (a partial-apply error naming the failing backends) so backends never silently diverge; it answers `explain` with the first non-null result. Existing methods are unchanged.

  Breaking for out-of-tree implementers: `supersede` and `explain` are required members of `IKnowledgeProvider`, so a custom implementation stops compiling until it adds them (throwing `KnowledgeNotSupportedError` is a valid body). This ships as a minor because `@agentproto/knowledge-engine` is pre-1.0 (0.x, where minor is the breaking-change channel); optional methods were rejected because every caller would then need `provider.supersede?.()` guards and a missing implementation would fail at runtime instead of compile time. (runtime: test stub only.)

- badf321: Add `supersede()` and `explain()` to the knowledge provider contract, with `KnowledgeNotSupportedError` and provenance types. Implemented across the corpus, files, gbrain-doc, qdrant and federated providers.

### Patch Changes

- Updated dependencies [badf321]
- Updated dependencies [badf321]
  - @agentproto/knowledge-engine@0.3.0
  - @agentproto/adapter-knowledge-files@0.3.0
  - @agentproto/adapter-knowledge-qdrant@0.3.0
  - @agentproto/adapter-knowledge-gbrain-doc@0.3.0

## 0.4.10

### Patch Changes

- @agentproto/knowledge-engine@0.2.6
- @agentproto/adapter-knowledge-files@0.2.13
- @agentproto/adapter-knowledge-gbrain-doc@0.2.8
- @agentproto/adapter-knowledge-qdrant@0.2.8

## 0.4.9

### Patch Changes

- Updated dependencies [aa5e4bd]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2
  - @agentproto/adapter-knowledge-files@0.2.12
  - @agentproto/adapter-knowledge-gbrain-doc@0.2.7
  - @agentproto/adapter-knowledge-qdrant@0.2.7
  - @agentproto/knowledge-engine@0.2.5

## 0.4.8

### Patch Changes

- @agentproto/knowledge-engine@0.2.4
- @agentproto/corpus@0.8.1
- @agentproto/adapter-knowledge-files@0.2.11
- @agentproto/adapter-knowledge-gbrain-doc@0.2.6
- @agentproto/adapter-knowledge-qdrant@0.2.6

## 0.4.7

### Patch Changes

- @agentproto/adapter-knowledge-files@0.2.10
- @agentproto/adapter-knowledge-gbrain-doc@0.2.5
- @agentproto/adapter-knowledge-qdrant@0.2.5

## 0.4.6

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/adapter-knowledge-gbrain-doc@0.2.4
  - @agentproto/adapter-knowledge-qdrant@0.2.4
  - @agentproto/corpus@0.8.0
  - @agentproto/knowledge-engine@0.2.3
  - @agentproto/adapter-knowledge-files@0.2.9

## 0.4.5

### Patch Changes

- @agentproto/corpus@0.7.3
- @agentproto/adapter-knowledge-files@0.2.8

## 0.4.4

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/adapter-knowledge-files@0.2.7
  - @agentproto/adapter-knowledge-gbrain-doc@0.2.3
  - @agentproto/adapter-knowledge-qdrant@0.2.3
  - @agentproto/corpus@0.7.2
  - @agentproto/knowledge-engine@0.2.2

## 0.4.3

### Patch Changes

- Updated dependencies [f9e21fd]
  - @agentproto/corpus@0.7.1
  - @agentproto/adapter-knowledge-files@0.2.6
  - @agentproto/adapter-knowledge-gbrain-doc@0.2.2
  - @agentproto/adapter-knowledge-qdrant@0.2.2
  - @agentproto/knowledge-engine@0.2.1

## 0.4.2

### Patch Changes

- Updated dependencies [4fb28be]
  - @agentproto/corpus@0.7.0
  - @agentproto/adapter-knowledge-files@0.2.5

## 0.4.1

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

- Updated dependencies [2ac7025]
- Updated dependencies [dee9bd8]
- Updated dependencies [5864268]
- Updated dependencies [f0c51a7]
- Updated dependencies [b7d9221]
  - @agentproto/corpus@0.6.0
  - @agentproto/adapter-knowledge-gbrain-doc@0.2.2
  - @agentproto/adapter-knowledge-qdrant@0.2.2
  - @agentproto/knowledge-engine@0.2.1
  - @agentproto/adapter-knowledge-files@0.2.4

## 0.4.0

### Minor Changes

- 88134e9: Signal sources ingested with a stale pipeline version. Introduces `PIPELINE_VERSION` constant and `isStaleRecord()` helper to detect when ingested data was produced by an older version of the chunking/processing logic. When `ingestPending()` completes, it now reports `staleSources` (count of records behind the current pipeline version) and `currentPipelineVersion`. The new optional `reindexStale` parameter to `ingestPending()` forces re-ingestion of stale sources. Updated `workspace_brain_status` and `workspace_brain_ingest` tool descriptions to explain the new `staleSources` signal.

### Patch Changes

- 4ac9d37: Documentation sync: Update MCP tool naming conventions (resource_action pattern), version bumps (0.12.0 → 0.14.0), and add docs for new features (daemon status build identity, pack build subcommand, workspace-brain transcript chunking, ops-panel app).
  - @agentproto/corpus@0.5.2
  - @agentproto/adapter-knowledge-files@0.2.3

## 0.3.0

### Minor Changes

- d63cd31: Add skip-tracking to workspace brain to prevent re-ingestion of permanently-unavailable sessions. Skips are recorded in brain-state.json and excluded from pendingSessions backlog, but are not tombstones — explicit re-ingests and later successful ingests clear them automatically.
- 632b011: Introduce turn-bounded transcript chunking, harness preamble stripping, and skip tracking. Splits long conversations into right-sized knowledge sources (default 3.5KB) to improve BM25 ranking and query snippet accuracy. Strips leading system-role messages to reduce index noise. Records permanently-unavailable sessions (no-transcript, empty-transcript) so `pendingSessions` converges and never retries sessions with no recoverable transcript. Skip entries are not tombstones—explicit re-ingest or later successful ingest clears them. Backward-compatible: single-chunk sessions use the original file path, old brain directories require no migration, old state files without skips field parse as empty skips. Adds `chunkTurns`, `chunkUri`, `renderChunkMarkdown` exports, `BrainStateSkip` type export, new optional `chunkMaxBytes` config, and `skippedSessions` field to `BrainStats`.

## 0.2.1

### Patch Changes

- 545752b: Fix concurrent write race condition in brain-state.json persistence. Serialize all `record()`/`forget()` operations via an enqueue function and add per-call write counters to prevent file corruption when multiple ingests finish inside the same debounce batch.

## 0.2.0

### Minor Changes

- 4b20f1e: **Per-workspace "brain"**: a queryable index of a workspace's agent sessions for agents to recall what work the workspace has done.

  New package `@agentproto/workspace-brain` provides the pure indexing engine (BM25 via `FilesKnowledgeAdapter`, zero runtime deps). The runtime wires it up with three MCP tools (`workspace_brain_query`, `workspace_brain_status`, `workspace_brain_ingest`) and auto-ingests sessions on exit (fire-and-forget, never takes down the exit path). State is persisted atomically to `brain-state.json`; knowledge index lives in `knowledge/sources/` under a per-workspace brain dir.

  Exports from runtime: `registerBrainTools`, `createWorkspaceBrains`, `readSessionForBrain`, `createWorkspaceBrainSubscriber`.

- c3dbdc4: Multi-provider knowledge federation: introduce `FederatedKnowledgeProvider` for concurrent query/ingest across multiple knowledge backends (files, gbrain-doc, qdrant) with min-max score normalization, per-provider weighting, and graceful degradation. Add `provider-resolver.ts` for config-driven adapter instantiation with environment secret resolution and schema validation. Integrate per-workspace `knowledge.json` config loading in workspace-brains with resilient fallback to default single-provider (files) behavior.
