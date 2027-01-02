# @agentproto/adapter-knowledge-corpus

## 0.4.22

### Patch Changes

- Updated dependencies [b65741a]
  - @agentproto/provider-kit@0.9.1

## 0.4.21

### Patch Changes

- @agentproto/knowledge-engine@0.4.14
- @agentproto/corpus@1.0.12

## 0.4.20

### Patch Changes

- Updated dependencies [16ee026]
  - @agentproto/corpus@1.0.11
  - @agentproto/knowledge-engine@0.4.13

## 0.4.19

### Patch Changes

- Updated dependencies [053219d]
  - @agentproto/provider-kit@0.9.0
  - @agentproto/knowledge-engine@0.4.12
  - @agentproto/corpus@1.0.10

## 0.4.18

### Patch Changes

- @agentproto/knowledge-engine@0.4.11

## 0.4.17

### Patch Changes

- @agentproto/knowledge-engine@0.4.10
- @agentproto/corpus@1.0.9

## 0.4.16

### Patch Changes

- @agentproto/knowledge-engine@0.4.9
- @agentproto/corpus@1.0.8

## 0.4.15

### Patch Changes

- Updated dependencies [3852d25]
- Updated dependencies [f60fb39]
- Updated dependencies [9b14e0b]
  - @agentproto/provider-kit@0.8.0
  - @agentproto/corpus@1.0.7
  - @agentproto/knowledge-engine@0.4.8

## 0.4.14

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/corpus@1.0.6
  - @agentproto/knowledge-engine@0.4.7
  - @agentproto/provider-kit@0.7.2

## 0.4.13

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [6693b03]
- Updated dependencies [d4fc593]
  - @agentproto/corpus@1.0.5
  - @agentproto/knowledge-engine@0.4.6
  - @agentproto/provider-kit@0.7.1

## 0.4.12

### Patch Changes

- @agentproto/corpus@1.0.4
- @agentproto/knowledge-engine@0.4.5

## 0.4.11

### Patch Changes

- @agentproto/knowledge-engine@0.4.4
- @agentproto/corpus@1.0.3

## 0.4.10

### Patch Changes

- @agentproto/knowledge-engine@0.4.3

## 0.4.9

### Patch Changes

- 5b792bc: Remove private product and repository names from comments, docs, examples and tests.

  `@agentproto/auth` no longer ships a vendor provider: the `acmeAuthProvider`-style builtin export is removed and `BUILTIN_AUTH_PROVIDERS` is empty, so the registry starts empty. A host declares its own provider with `parseAuthProviderManifest` (or `defineAuthProvider`) and `registerAuthProvider`, which already existed. Breaking for code that imported the old export or looked the old id up without registering it.

  `@agentproto/role-catalog`: the legacy role map export is now `LEGACY_OPERATOR_ROLE_MAP`.

  `@agentproto/apps` (session-steward): new `extraClosableOrigins` input appended to the closable origin list in force. The generic default roots are `orchestrator` and `orchestrator:*`; a host that stamps its own root label adds it with `extraClosableOrigins`.

  The private Replicate fine-tune entry is dropped from the model catalog.

- Updated dependencies [765660d]
- Updated dependencies [1741e68]
- Updated dependencies [5b792bc]
- Updated dependencies [89258dd]
  - @agentproto/provider-kit@0.7.0
  - @agentproto/corpus@1.0.2
  - @agentproto/knowledge-engine@0.4.2

## 0.4.8

### Patch Changes

- @agentproto/knowledge-engine@0.4.1
- @agentproto/corpus@1.0.1

## 0.4.7

### Patch Changes

- Updated dependencies [e56ebfe]
  - @agentproto/knowledge-engine@0.4.0

## 0.4.6

### Patch Changes

- Updated dependencies [b67f58e]
- Updated dependencies [3f90a9d]
- Updated dependencies [e301b84]
- Updated dependencies [e301b84]
  - @agentproto/corpus@1.0.0
  - @agentproto/provider-kit@0.6.0
  - @agentproto/knowledge-engine@0.3.5

## 0.4.5

### Patch Changes

- Updated dependencies [8aa0aeb]
- Updated dependencies [76003b9]
  - @agentproto/corpus@0.9.0
  - @agentproto/provider-kit@0.5.0
  - @agentproto/knowledge-engine@0.3.4

## 0.4.4

### Patch Changes

- @agentproto/corpus@0.8.4

## 0.4.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/corpus@0.8.3
  - @agentproto/knowledge-engine@0.3.3
  - @agentproto/provider-kit@0.4.7

## 0.4.2

### Patch Changes

- @agentproto/knowledge-engine@0.3.2

## 0.4.1

### Patch Changes

- e927cb2: Docs: document tunnel private-by-default and revoke, knowledge supersede/explain, pricing tiers, and compaction checkpoint/compactRequiresOperator.
- Updated dependencies [dbf571c]
- Updated dependencies [e927cb2]
  - @agentproto/knowledge-engine@0.3.1

## 0.4.0

### Minor Changes

- badf321: `IKnowledgeProvider` gains `supersede(id, by?)` and `explain(id)`, plus the `KnowledgeProvenance` type and a typed `KnowledgeNotSupportedError`. The corpus adapter implements both for real: `supersede` flips an AIP-10 entry to `deprecated` with a `supersededBy` link and a `deprecated` attestation (CAS write, `curate` capability when a caller is set), and `explain` returns the entry's sources and attestation chain, honoring the same visibility rules as reads. gbrain-doc implements `explain` from `get_page`; files returns file-level provenance; supersede (all three) and qdrant's explain throw `KnowledgeNotSupportedError`. `FederatedKnowledgeProvider` fans `supersede` out with `Promise.allSettled`: a backend that throws `KnowledgeNotSupportedError` is skipped while another succeeds, but a genuine failure on any backend is surfaced (a partial-apply error naming the failing backends) so backends never silently diverge; it answers `explain` with the first non-null result. Existing methods are unchanged.

  Breaking for out-of-tree implementers: `supersede` and `explain` are required members of `IKnowledgeProvider`, so a custom implementation stops compiling until it adds them (throwing `KnowledgeNotSupportedError` is a valid body). This ships as a minor because `@agentproto/knowledge-engine` is pre-1.0 (0.x, where minor is the breaking-change channel); optional methods were rejected because every caller would then need `provider.supersede?.()` guards and a missing implementation would fail at runtime instead of compile time. (runtime: test stub only.)

- badf321: Add `supersede()` and `explain()` to the knowledge provider contract, with `KnowledgeNotSupportedError` and provenance types. Implemented across the corpus, files, gbrain-doc, qdrant and federated providers.

### Patch Changes

- Updated dependencies [badf321]
- Updated dependencies [badf321]
  - @agentproto/knowledge-engine@0.3.0

## 0.3.11

### Patch Changes

- @agentproto/knowledge-engine@0.2.6

## 0.3.10

### Patch Changes

- Updated dependencies [aa5e4bd]
- Updated dependencies [88f2836]
- Updated dependencies [e8fc640]
  - @agentproto/corpus@0.8.2
  - @agentproto/provider-kit@0.4.6
  - @agentproto/knowledge-engine@0.2.5

## 0.3.9

### Patch Changes

- @agentproto/knowledge-engine@0.2.4
- @agentproto/corpus@0.8.1

## 0.3.8

### Patch Changes

- Updated dependencies [f30c959]
  - @agentproto/provider-kit@0.4.5

## 0.3.7

### Patch Changes

- Updated dependencies [c27f0b8]
- Updated dependencies [f94b632]
  - @agentproto/corpus@0.8.0
  - @agentproto/knowledge-engine@0.2.3
  - @agentproto/provider-kit@0.4.4

## 0.3.6

### Patch Changes

- @agentproto/corpus@0.7.3

## 0.3.5

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
  - @agentproto/corpus@0.7.2
  - @agentproto/knowledge-engine@0.2.2
  - @agentproto/provider-kit@0.4.3

## 0.3.4

### Patch Changes

- Updated dependencies [f9e21fd]
  - @agentproto/corpus@0.7.1
  - @agentproto/knowledge-engine@0.2.1
  - @agentproto/provider-kit@0.4.2

## 0.3.3

### Patch Changes

- Updated dependencies [4fb28be]
  - @agentproto/corpus@0.7.0

## 0.3.2

### Patch Changes

- Updated dependencies [2ac7025]
- Updated dependencies [dee9bd8]
- Updated dependencies [5864268]
- Updated dependencies [f0c51a7]
- Updated dependencies [b7d9221]
  - @agentproto/corpus@0.6.0
  - @agentproto/knowledge-engine@0.2.1
  - @agentproto/provider-kit@0.4.2

## 0.3.1

### Patch Changes

- @agentproto/corpus@0.5.2

## 0.3.0

### Minor Changes

- 54027de: Add legal validity window fields to corpus temporal metadata: `inForceFrom`, `inForceTo`, `abrogated`, `versionedAt`. These fields describe when a norm is legally in force (distinct from `halfLifeDays`, which governs relevance decay). Consumers can now flag not-in-force law without rescoring. All fields are optional and pass through verbatim when declared, omitted entirely when absent.

## 0.2.2

### Patch Changes

- @agentproto/corpus@0.5.1

## 0.2.1

### Patch Changes

- Updated dependencies [c1399f3]
- Updated dependencies [bdba3a5]
  - @agentproto/provider-kit@0.4.1
  - @agentproto/corpus@0.5.0

## 0.2.0

### Minor Changes

- e94885e: Lift the studio corpus-backed knowledge provider into a standalone adapter package. CorpusAdapterCore wraps any backing IKnowledgeProvider over an AIP-10 @agentproto/corpus workspace, hydrates every hit with canonical provenance + temporal decay score, enforces access policy, and rejects public ingest/delete (writes route through the privileged CorpusInternalWriter). Ships LocalFs node:fs FsPort + standalone factory + provider-kit family registration.
- a7a0b1f: knowledge qdrant adapter (pr4) stacked on the corpus adapter (pr3) — cumulative delta vs main until pr3 merges

### Patch Changes

- Updated dependencies [c4f2908]
- Updated dependencies [8a4fed0]
- Updated dependencies [4c399fa]
- Updated dependencies [f3b54ad]
- Updated dependencies [04aedad]
  - @agentproto/corpus@0.4.0
  - @agentproto/knowledge-engine@0.2.0
  - @agentproto/provider-kit@0.4.0
