# @agentproto/adapter-knowledge-gbrain-doc

## 0.3.21

### Patch Changes

- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1

## 0.3.20

### Patch Changes

- @agentproto/knowledge-engine@0.4.14

## 0.3.19

### Patch Changes

- @agentproto/knowledge-engine@0.4.13

## 0.3.18

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0
  - @agentproto/knowledge-engine@0.4.12

## 0.3.17

### Patch Changes

- @agentproto/knowledge-engine@0.4.11

## 0.3.16

### Patch Changes

- @agentproto/knowledge-engine@0.4.10

## 0.3.15

### Patch Changes

- @agentproto/knowledge-engine@0.4.9

## 0.3.14

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/knowledge-engine@0.4.8

## 0.3.13

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/knowledge-engine@0.4.7
  - @agentproto/provider-kit@0.7.2

## 0.3.12

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/knowledge-engine@0.4.6
  - @agentproto/provider-kit@0.7.1

## 0.3.11

### Patch Changes

- @agentproto/knowledge-engine@0.4.5

## 0.3.10

### Patch Changes

- @agentproto/knowledge-engine@0.4.4

## 0.3.9

### Patch Changes

- @agentproto/knowledge-engine@0.4.3

## 0.3.8

### Patch Changes

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/knowledge-engine@0.4.2

## 0.3.7

### Patch Changes

- @agentproto/knowledge-engine@0.4.1

## 0.3.6

### Patch Changes

- Updated dependencies [e56ebfe]
  - @agentproto/knowledge-engine@0.4.0

## 0.3.5

### Patch Changes

- Updated dependencies [3f90a9d]
  - @agentproto/provider-kit@0.6.0
  - @agentproto/knowledge-engine@0.3.5

## 0.3.4

### Patch Changes

- Updated dependencies [76003b9]
  - @agentproto/provider-kit@0.5.0
  - @agentproto/knowledge-engine@0.3.4

## 0.3.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/knowledge-engine@0.3.3
  - @agentproto/provider-kit@0.4.7

## 0.3.2

### Patch Changes

- @agentproto/knowledge-engine@0.3.2

## 0.3.1

### Patch Changes

- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.
- Updated dependencies [dbf571c]
- Updated dependencies [e927cb2]
  - @agentproto/knowledge-engine@0.3.1

## 0.3.0

### Minor Changes

- badf321: `IKnowledgeProvider` gains `supersede(id, by?)` and `explain(id)`, plus the `KnowledgeProvenance` type and a typed `KnowledgeNotSupportedError`. The corpus adapter implements both for real: `supersede` flips an AIP-10 entry to `deprecated` with a `supersededBy` link and a `deprecated` attestation (CAS write, `curate` capability when a caller is set), and `explain` returns the entry's sources and attestation chain, honoring the same visibility rules as reads. gbrain-doc implements `explain` from `get_page`; files returns file-level provenance; supersede (all three) and qdrant's explain throw `KnowledgeNotSupportedError`. `FederatedKnowledgeProvider` fans `supersede` out with `Promise.allSettled`: a backend that throws `KnowledgeNotSupportedError` is skipped while another succeeds, but a genuine failure on any backend is surfaced (a partial-apply error naming the failing backends) so backends never silently diverge; it answers `explain` with the first non-null result. Existing methods are unchanged.

  Breaking for out-of-tree implementers: `supersede` and `explain` are required members of `IKnowledgeProvider`, so a custom implementation stops compiling until it adds them (throwing `KnowledgeNotSupportedError` is a valid body). This ships as a minor because `@agentproto/knowledge-engine` is pre-1.0 (0.x, where minor is the breaking-change channel); optional methods were rejected because every caller would then need `provider.supersede?.()` guards and a missing implementation would fail at runtime instead of compile time. (runtime: test stub only.)

- badf321: Add `supersede()` and `explain()` to the knowledge provider contract, with `KnowledgeNotSupportedError` and provenance types. Implemented across the corpus, files, gbrain-doc, qdrant and federated providers.

### Patch Changes

- Updated dependencies [badf321]
- Updated dependencies [badf321]
  - @agentproto/knowledge-engine@0.3.0

## 0.2.8

### Patch Changes

- @agentproto/knowledge-engine@0.2.6

## 0.2.7

### Patch Changes

- Updated dependencies [88f2836]
  - @agentproto/provider-kit@0.4.6
  - @agentproto/knowledge-engine@0.2.5

## 0.2.6

### Patch Changes

- @agentproto/knowledge-engine@0.2.4

## 0.2.5

### Patch Changes

- Updated dependencies [f30c959]
  - @agentproto/provider-kit@0.4.5

## 0.2.4

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/knowledge-engine@0.2.3
  - @agentproto/provider-kit@0.4.4

## 0.2.3

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/knowledge-engine@0.2.2
  - @agentproto/provider-kit@0.4.3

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

- Updated dependencies [f0c51a7]
  - @agentproto/knowledge-engine@0.2.1
  - @agentproto/provider-kit@0.4.2

## 0.2.1

### Patch Changes

- Updated dependencies [c1399f3]
  - @agentproto/provider-kit@0.4.1

## 0.2.0

### Minor Changes

- 8e16e61: knowledge gbrain-doc adapter — IKnowledgeProvider over gbrain document API (put_page/search via JSON-RPC /mcp endpoint), pure fetch, no vendor SDK

### Patch Changes

- Updated dependencies [4c399fa]
- Updated dependencies [f3b54ad]
  - @agentproto/knowledge-engine@0.2.0
  - @agentproto/provider-kit@0.4.0
