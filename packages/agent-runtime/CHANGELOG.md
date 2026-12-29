# @agentproto/agent-runtime

## 1.0.6

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 1.0.5

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/manifest@0.5.0

## 1.0.4

### Patch Changes

- Updated dependencies [a5387e7]
  - @agentproto/cli-exec@0.1.5

## 1.0.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/cli-exec@0.1.4
  - @agentproto/telemetry@0.2.7

## 1.0.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/cli-exec@0.1.3
  - @agentproto/telemetry@0.2.6

## 1.0.1

### Patch Changes

- Updated dependencies [89258dd]
  - @agentproto/telemetry@0.2.5
  - @agentproto/cli-exec@0.1.2

## 1.0.0

### Major Changes

- e301b84: Emit the canonical AIP-70 `runtime/v1` schema tag for MultiAgentRuntime manifests instead of `agentruntimes/v1`. Breaking for readers: files written by this version need @agentproto/agent-runtime >= 0.2.0 to read. Readers of this version still accept `agentruntimes/v1`.

## 0.2.0

### Minor Changes

- 52f8616: Accept the canonical AIP-70 document tags (for example `skill/v1` and `design/v1`) alongside their legacy aliases in every document parser. Writers keep emitting the legacy value until the next major.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

## 0.1.6

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/cli-exec@0.1.2
  - @agentproto/telemetry@0.2.4

## 0.1.5

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.1.4

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/cli-exec@0.1.1
  - @agentproto/telemetry@0.2.3

## 0.1.3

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

## 0.1.2

### Patch Changes

- Updated dependencies [04aedad]
  - @agentproto/telemetry@0.2.2

## 0.1.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
  - @agentproto/cli-exec@0.1.0
  - @agentproto/telemetry@0.2.1

## 0.1.0

### Minor Changes

- 2d3038c: Fix run-swarm role paths, claude permission hang, and per-participant model config

### Patch Changes

- 994bfd1: Re-export Telemetry types and sinks from @agentproto/telemetry, removing inline duplicates
- Updated dependencies [559cd7d]
  - @agentproto/telemetry@0.2.0
