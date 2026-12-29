# @agentproto/corpus-cli

## 0.12.3

### Patch Changes

- Updated dependencies [912dc41]
- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/batch@0.3.1
  - @agentproto/manifest@0.6.0
  - @agentproto/corpus@1.0.12
  - @agentproto/corpus-presets@0.2.30

## 0.12.2

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/corpus@1.0.11
  - @agentproto/manifest@0.5.0
  - @agentproto/corpus-presets@0.2.29

## 0.12.1

### Patch Changes

- @agentproto/corpus@1.0.10
- @agentproto/corpus-presets@0.2.28

## 0.12.0

### Minor Changes

- a5387e7: Remove the Gemini CLI harness (`gemini`, and the generic `gemini-cli` ACP entry), deprecated in favour of `antigravity`. Starting, restarting, resuming, scheduling or installing either slug now fails with a message that names `antigravity`; nothing is switched silently, and sessions recorded on `gemini` still list and read. Also gone: importing, discovering and re-logging in to a Gemini CLI login, and `corpus distill --engine gemini`. Gemini models, the `google` provider key and the Gemini voice and batch clients are unchanged. `antigravity` signs in with a Google account and takes no API key, so no first-party harness bills the `google` key by default any more.

  `@agentproto/corpus-cli` takes a minor: it is still 0.x, where a minor carries breaking changes.

### Patch Changes

- Updated dependencies [a5387e7]
  - @agentproto/cli-exec@0.1.5

## 0.11.13

### Patch Changes

- @agentproto/corpus@1.0.9
- @agentproto/corpus-presets@0.2.27

## 0.11.12

### Patch Changes

- Updated dependencies [2389830]
- Updated dependencies [f14cc9f]
  - @agentproto/batch@0.3.0
  - @agentproto/corpus@1.0.8
  - @agentproto/corpus-presets@0.2.26

## 0.11.11

### Patch Changes

- 457ff53: Comment-only wording update in the AssemblyAI STT adapter and generic names in model-host test fixtures; no runtime behaviour changes.
- Updated dependencies [f60fb39]
  - @agentproto/corpus@1.0.7
  - @agentproto/corpus-presets@0.2.25

## 0.11.10

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/batch@0.2.5
  - @agentproto/cli-exec@0.1.4
  - @agentproto/corpus@1.0.6
  - @agentproto/corpus-presets@0.2.24

## 0.11.9

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5
  - @agentproto/batch@0.2.4
  - @agentproto/cli-exec@0.1.3
  - @agentproto/corpus-presets@0.2.23

## 0.11.8

### Patch Changes

- @agentproto/corpus@1.0.4
- @agentproto/corpus-presets@0.2.22

## 0.11.7

### Patch Changes

- @agentproto/corpus@1.0.3
- @agentproto/corpus-presets@0.2.21

## 0.11.6

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [5b792bc]
  - @agentproto/corpus@1.0.2
  - @agentproto/batch@0.2.3
  - @agentproto/cli-exec@0.1.2
  - @agentproto/corpus-presets@0.2.20

## 0.11.5

### Patch Changes

- @agentproto/corpus@1.0.1
- @agentproto/corpus-presets@0.2.19

## 0.11.4

### Patch Changes

- b67f58e: AGENT.md `tools` accepts the AIP-42 structured item `{ kind: mcp, server, allow?, deny? }` and refuses a malformed one (missing `server`, a `/` in a name, an extra key, an unknown `kind`); the item is part of the generated agent schema and exported as `McpToolRef` / `ToolRef`. The operator `tools` item is that same schema, taken from the agent package, and still accepts the deprecated scoped form `{ id, source?, scope? }`. `projectAgentToSpawn` maps each structured item to a per-server `allowTools` / `denyTools` (`servers` on the projection) instead of dropping it with a warning; a deny wins over an allow and over any other item admitting the same tool, and a bare string joins the `agentproto` server. The spec generator gains `--inline-ref <def>` and proves disjoint closed-object `oneOf` branches, so the agent package is now covered by `check:spec-drift`. The vendored specs are re-synced, which regenerates the memory frontmatter schema line; the bridge and `refKey` in the app package take the widened `ToolRef` (a server ref keys as `mcp:<server>`).

  Narrowing: a `server` in an operator or agent `tools` item must now match `^[A-Za-z0-9_.-]+$`, so a URL such as `https://mcp.local` is refused; use a host name such as `mcp-local`. The spawn still carries a single `allowTools` list for the daemon gateway, so a filter on any other server, or a `denyTools` with no allowlist, is exposed on `servers` and reported as a harness warning ("not applied") rather than enforced. The corpus validator and the corpus-cli bundle register the AIP-42 AGENT schema they now `$ref`.

- cda5782: New `@agentproto/memory` package for AIP-72 `memory/v1` items: `defineMemory` (writer path, canonical fields required, throws a `MemoryValidationError` naming the field), `validateMemory` (schema plus the single-document AIP-72 rules, returning `{ ok, errors, warnings }` with field paths), `parseMemory` / `renderMemory` (round-trip stable MEMORY.md with every string double-quoted), and the lifecycle helpers `memoryStatus`, `isAllowedStatusTransition` and `isInForce`.

  The bundled AIP schemas are re-synced with agentproto/agentproto main: `aip-72/draft/MEMORY.schema.json` is added, and `pending/memory` and `pending/harness` are removed.

- Updated dependencies [b67f58e]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/corpus@1.0.0
  - @agentproto/corpus-presets@0.2.18

## 0.11.3

### Patch Changes

- Updated dependencies [8aa0aeb]
  - @agentproto/corpus@0.9.0
  - @agentproto/corpus-presets@0.2.17

## 0.11.2

### Patch Changes

- @agentproto/corpus@0.8.4
- @agentproto/corpus-presets@0.2.16

## 0.11.1

### Patch Changes

- 4bab543: AIP-10 `knowledge.entry/v1` and `knowledge.source/v1` now accept a `title` of up to 1000 characters (was 200), so verbatim official legal headings no longer have to be truncated. `slug` and source `id` stay at 96. The change comes from the vendored `KNOWLEDGE.schema.json` (spec: agentproto/agentproto#79) and the regenerated zod in `@agentproto/knowledge`; `@agentproto/corpus-cli` bundles the schema at build, so `validate` / `lint` pick it up on its next publish. Relaxing a maximum is backwards compatible: every previously valid document stays valid.
- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/batch@0.2.3
  - @agentproto/cli-exec@0.1.2
  - @agentproto/corpus@0.8.3
  - @agentproto/corpus-presets@0.2.15

## 0.11.0

### Minor Changes

- ad98461: `import-web` now accepts a local audio/video file path or `file://` URI as a `--url` — a new `LocalFileFetcher` tier recognises it's already media on disk, skips the yt-dlp tiers entirely, and feeds it straight to the configured STT (`--diarize` for AssemblyAI, else Whisper). Extracted `isSttAuthError` out of `ytdlp-whisper-fetcher.adapter.ts` into `stt.port.ts` so both fetchers share the same auth-failure classification.

## 0.10.2

### Patch Changes

- 9f7a254: The bundled AIP schemas (`dist/specs/resources`) are re-synced with agentproto/agentproto main: `HARNESS.schema.json` moves from `aip-52/draft` to `pending/harness`, `GOVERNANCE.schema.json` (AIP-7) gains the approval-request doctype and signature evidence fields, and the AIP-54 REF / AIP-55 PRODUCT example descriptions are corrected.
- Updated dependencies [aa5e4bd]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2
  - @agentproto/corpus-presets@0.2.14

## 0.10.1

### Patch Changes

- @agentproto/corpus@0.8.1
- @agentproto/corpus-presets@0.2.13

## 0.10.0

### Minor Changes

- 2bbce06: Add structured speaker utterances from diarized transcription: `SttPort`'s `Transcript` gains an optional `utterances` field (`Utterance[]` with speaker, text, and optional second-based start/end), populated by AssemblyAI and time-shifted to absolute offsets by `ChunkedStt`; `YtDlpWhisperFetcher` now emits `via: "diarized-transcription"` with `metadata.speech` (diarized flag, engine, distinct speaker count) when utterances are present.

### Patch Changes

- 26eb9ab: STT pipeline improvements: add `engine` and `speakerLabelsLocalToSegment` to `Transcript`, suffix speaker labels by segment in `ChunkedStt`, advance chunk offsets by each part's real span, and tolerate explicit null utterance timestamps in the AssemblyAI adapter.
- b8a306f: Fix AssemblyAI STT adapter rejecting explicit `null` `text`/`language_code`/`error` fields on queued/processing poll responses; fields are now `.nullish()` and a regression test covers the queued → processing → completed flow.

## 0.9.4

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/batch@0.2.2
  - @agentproto/corpus@0.8.0
  - @agentproto/corpus-presets@0.2.12

## 0.9.3

### Patch Changes

- @agentproto/corpus@0.7.3
- @agentproto/corpus-presets@0.2.11

## 0.9.2

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/batch@0.2.1
  - @agentproto/cli-exec@0.1.1
  - @agentproto/corpus-presets@0.2.10
  - @agentproto/corpus@0.7.2

## 0.9.1

### Patch Changes

- Updated dependencies [f9e21fd]
  - @agentproto/corpus@0.7.1
  - @agentproto/corpus-presets@0.2.9
  - @agentproto/batch@0.2.0
  - @agentproto/cli-exec@0.1.0

## 0.9.0

### Minor Changes

- 4fb28be: Introduce `@agentproto/batch` — a unified batch-inference contract over provider Batch APIs (Anthropic Message Batches, OpenRouter Batch) plus a local-queue emulation for providers without native batch support. Supports submit, status polling, result collection, and cancellation with a driver-agnostic `BatchDriver` interface; includes durable filesystem store with resumption after crashes.

  Add optional `DistillBatchPort` capability to `@agentproto/corpus` for multi-item distillation in a single call, and implement batch distiller in `@agentproto/corpus-cli` with new `anthropic-batch` and `openrouter-batch` engines for the `corpus distill` command. Both existing `DistillPort` single-item and new batch paths are fully supported and tested.

### Patch Changes

- Updated dependencies [4fb28be]
  - @agentproto/batch@0.2.0
  - @agentproto/corpus@0.7.0
  - @agentproto/corpus-presets@0.2.8

## 0.8.0

### Minor Changes

- b7d9221: Add bibliography content-SHA verification to prevent citations from silently mismatching when packs are regenerated mid-run. New exports: `bibliographySha`, `bibShaMarker`, `recordedBibSha`, `stripBibShaMarker`. New optional parameters: `bibSha` in `AssembleOptions`, `bibSha` and `checkBibSha` in `ApplyEditsOptions`/`CollectSectionsOptions`. Enhanced CLI output and error handling.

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
  - @agentproto/corpus-presets@0.2.7

## 0.7.3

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
  - @agentproto/corpus@0.5.2
  - @agentproto/corpus-presets@0.2.6

## 0.7.2

### Patch Changes

- e68c999: Weekly minor/patch dependency bump (w33). Fixes `TUI` class → `TuiMainScreen` rename from `@earendil-works/pi-tui` 0.84.1.

## 0.7.1

### Patch Changes

- @agentproto/corpus@0.5.1
- @agentproto/corpus-presets@0.2.5

## 0.7.0

### Minor Changes

- bdba3a5: Add PDF fetcher: browser-free extraction with `unpdf` as tier-3 in the import-web fetcher chain. Preserves page breaks, extracts document metadata (page count, sha256, title/author/dates), and fails loudly on encryption/missing text layer. Type-safe integration with backward-compatible additions to `FetchedSource` interface.

### Patch Changes

- Updated dependencies [bdba3a5]
  - @agentproto/corpus@0.5.0
  - @agentproto/corpus-presets@0.2.4

## 0.6.0

### Minor Changes

- c4f2908: Adds `pr-review` corpus importer to transform GitHub pull requests into AIP-10 sources. Includes PrReviewImporter (pure, forge-agnostic), GhPrSourceAdapter (GitHub CLI backend), and import-prs CLI command. Sources marked as secondary authority (derived commentary). Supports --dry-run hermetic mode, per-PR error resilience, content-hash deduplication, and diff summaries.
- 8a4fed0: Add CodeImporter — new corpus importer that transforms source code trees into knowledge sources. Maintains strict notes-only seam: no symbol graphs, call graphs, or cross-source ref edges (deferred per AIP-27). Supports file or module granularity, include globs, symbol extraction, and content-hash deduplication. Includes comprehensive test coverage and safe CLI dry-run mode.

### Patch Changes

- Updated dependencies [c4f2908]
- Updated dependencies [8a4fed0]
- Updated dependencies [04aedad]
  - @agentproto/corpus@0.4.0
  - @agentproto/corpus-presets@0.2.3

## 0.5.0

### Minor Changes

- f4470d1: Add --lens/--lens-file to corpus distill, with a built-in craft lens

## 0.4.0

### Minor Changes

- a59c2d8: Add corpus verify command and lintReportConfig for report-config key hygiene

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- d89f0ad: Fix discover merge-across-runs, validator declared-schema dispatch, social lane test
- a32bb69: Bump test timeouts on subprocess/IO-heavy tests that flake under parallel load
- Updated dependencies [7b53b8c]
- Updated dependencies [d89f0ad]
- Updated dependencies [a59c2d8]
- Updated dependencies [e4d9087]
- Updated dependencies [67aabc9]
  - @agentproto/cli-exec@0.1.0
  - @agentproto/corpus-presets@0.2.2
  - @agentproto/corpus@0.3.0

## 0.3.0

### Minor Changes

- 9ab5473: Add YtDlpCaptionsFetcher caption-first video ingestion to import-web

### Patch Changes

- Updated dependencies [9ab5473]
  - @agentproto/corpus@0.2.1
  - @agentproto/corpus-presets@0.2.1

## 0.2.0

### Minor Changes

- 7560f31: Add ffmpegLocation option and harden YouTube yt-dlp args in import-web
- 7d1b98c: Add corpus discover command, distill --lang flag, and hermes engine

### Patch Changes

- Updated dependencies [a5b12cf]
- Updated dependencies [7d1b98c]
- Updated dependencies [a16968b]
  - @agentproto/corpus-presets@0.2.0
  - @agentproto/corpus@0.2.0

## 0.1.1

### Patch Changes

- @agentproto/corpus@0.1.1
- @agentproto/corpus-presets@0.1.1

## 0.1.0

### Patch Changes

- 44192c9: Add self_inspect MCP tool, extends-chain validation, driver MCP verb, and atomic manifest writes
- Updated dependencies [44192c9]
  - @agentproto/corpus@0.1.0
  - @agentproto/corpus-presets@0.1.0
