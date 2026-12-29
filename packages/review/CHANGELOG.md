# @agentproto/review

## 1.0.10

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
- Updated dependencies [4342c79]
- Updated dependencies [cdfb7cb]
  - @agentproto/manifest@0.6.0
  - @agentproto/workflow@0.10.0

## 1.0.9

### Patch Changes

- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/doctype@0.4.0
  - @agentproto/manifest@0.5.0
  - @agentproto/workflow@0.9.1

## 1.0.8

### Patch Changes

- Updated dependencies [d5d564c]
  - @agentproto/workflow@0.9.0

## 1.0.7

### Patch Changes

- Updated dependencies [7e75691]
  - @agentproto/doctype@0.3.0
  - @agentproto/workflow@0.8.5

## 1.0.6

### Patch Changes

- Updated dependencies [a11aa6f]
- Updated dependencies [954ec48]
- Updated dependencies [9ee5ef9]
  - @agentproto/workflow@0.8.4

## 1.0.5

### Patch Changes

- Updated dependencies [386d931]
  - @agentproto/workflow@0.8.3

## 1.0.4

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/doctype@0.2.2
  - @agentproto/workflow@0.8.2

## 1.0.3

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/doctype@0.2.1
  - @agentproto/workflow@0.8.1

## 1.0.2

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests

## 1.0.1

### Patch Changes

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).
  - @agentproto/doctype@0.2.0
  - @agentproto/workflow@0.8.0

## 1.0.0

### Major Changes

- e301b84: Emit the canonical AIP-70 tags `review.attestation/v1` (attestation `schema`) and `review.pack-digest/v1` (`PackDigest.alg`) instead of `agentproto.review.attestation/v1` and `agentproto-pack-digest/v1`. Breaking for readers: files written by this version need @agentproto/review >= 0.7.0 to read, and the pack digest `alg` is compared strictly by earlier @agentproto/cli (`review verify`) and @agentproto/runtime (review ledger and compose), which need the releases that ship with this change to read it. Readers of this version still accept the legacy tags. Adds `LEGACY_PACK_DIGEST_ALG` and `normalizePackDigestAlg`.

## 0.7.0

### Minor Changes

- 52f8616: Accept the canonical AIP-70 document tags (for example `skill/v1` and `design/v1`) alongside their legacy aliases in every document parser. Writers keep emitting the legacy value until the next major.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export none.
- c6e0daa: Export each package's AIP-70 registry spec id as `SPEC_NAME`, and make `check-names` flag registered packages that export no `SPEC_NAME`/`SPEC_ID` constant (mirrors `.changeset/e33-spec-name-constants.md`).

### Patch Changes

- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package. Update dependency keys, import specifiers, tsup externals, and generated scaffolds; keep the shim and changelogs untouched.
- 5ab8114: Switch the workspace dependents of the deprecated `@agentproto/define-doctype` shim to the canonical `@agentproto/doctype` package: dependency keys, import specifiers, tsup externals, the lockfile, and the generated AIP scaffold. The shim itself and per-package changelogs are retained unchanged.
- Updated dependencies [8d8c10c]
- Updated dependencies [c6e0daa]
- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [f18edbc]
- Updated dependencies [5ab8114]
- Updated dependencies [c6e0daa]
- Updated dependencies [f18edbc]
  - @agentproto/doctype@0.2.0
  - @agentproto/workflow@0.8.0

## 0.6.2

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/define-doctype@0.1.4
  - @agentproto/workflow@0.7.2

## 0.6.1

### Patch Changes

- 5109708: README wording update describing the fail-closed verdict recovery ladder.

## 0.6.0

### Minor Changes

- ebfbfe2: Add bounded verdict recovery (`recovery` lane provenance, `review.recoveryPresets` config) and shared reviewer execution across lanes (`sharedExecution` provenance); attestation schema and AIP-62 draft extended with the new optional fields.
- ebfbfe2: Review reliability: a reviewer that ends its turn without a valid verdict file now gets one bounded, passive recovery step inside the review workflow (`review.recoveryPresets` + the `review.recovery` model role; inert unless configured). A small tool-less model may recover the reviewer's own conclusion and findings (the daemon validates and writes the verdict file, never fabricates an approval from partial or errored analysis) or classify why the review failed; it is bounded by the lane's original deadline and cancel, keeps the OpenRouter guard, and is recorded apart from the reviewer as the lane's `recovery` field. Lanes whose fallback chains resolve to the same actual reviewer, rubric bytes, effective frozen range and options now share one run-scoped reviewer execution, marked with `sharedExecution` so they are not read as independent agreement. The agent-lane prompt states one consistent verdict rule with a schema-valid example. AIP-62 attestation lanes gain optional `recovery` and `sharedExecution`.

## 0.5.0

### Minor Changes

- 41917fd: feat(review): per-lane reviewer fallback. An agent check may declare `fallbackPresets: [...]` (also on a `uses[]` entry and in `uses[].overrides.<id>`); when the lane's reviewer is unavailable — spawn failure, a turn that ends in an error, an empty turn, or a session that exits early, after the per-preset retries — the lane runs on the next preset instead of settling `skipped`. Never after a verdict (a `block` is final), a timeout, a cancel, or an OpenRouter refusal; the chain shares the lane's single `timeoutMs`. The lane records the reviewer that actually ran (`preset`/`model`/`sessionId`) plus `fallbacks: [{ preset, error }]` for each unavailable one, shown in `agentproto review` output and the review panel; an exhausted chain settles the lane `skipped` listing every error.

## 0.4.0

### Minor Changes

- e9400e1: Algorithm-tag the review pack digest (agentproto-pack-digest/v1)
- 7b442f7: Align @agentproto/review with AIP-62: add defineReview, generate the manifest, pack and attestation zod schemas from the spec's JSON schemas, and split git pack pins at the first '#' (the runtime pack loader used the last).

### Patch Changes

- Updated dependencies [461df5e]
  - @agentproto/define-doctype@0.1.3
  - @agentproto/workflow@0.7.1

## 0.3.0

### Minor Changes

- de2decc: Review attestation signing and composition: `@agentproto/review` gains `canonicalJson`, `canonicalAttestationBytes`, and `attestationSha256` plus optional `Attestor.signature` and `LaneResult.composedFrom` fields. `@agentproto/runtime` adds `review-signing.ts` (SSH-keygen-based `signAttestation`/`verifySignedAttestation`, key management, `ReviewConfig`) and `review-compose.ts` (delta re-review composition). `@agentproto/cli` adds the `review key` subcommand and `verify --allowed-signers/--require-signed` (exit code 6). The review panel shows signed/unsigned badges.

### Patch Changes

- c6e3989: Pack rubric paths are now confined to the pack's own root in the runtime loader: `PackSource.readRubric` realpaths both the resolved path and the pack root and refuses to read anything that resolves outside it — covering `../../` escapes, absolute paths, and same-directory symlinks pointing elsewhere — regardless of whether the pack is trusted. `resolvePacks` now eagerly reads every selected agent check's rubric at resolve time and wraps any loader failure in a `ReviewManifestError` naming the pack and check, so a violating pack fails the review up front instead of mid-session.

## 0.2.0

### Minor Changes

- 8fe9f81: Add @agentproto/review primitive + review_* daemon tools (run/status/cancel/ledger/export)
- a519173: Review primitive CLI and provenance: new `agentproto review run|verify|init` verb (daemon-backed or headless runs, attestation verification, REVIEW.md + pre-push hook + Actions scaffold); attestations gain optional `requester` and `pr` provenance and agent lanes record the reviewer's model; the runner gains `supersede` and head-aware dedupe; the ledger gains a mutable PR annotations sidecar with a new `review_pr` MCP tool that links attestations to GitHub PRs via `gh` and snapshots PR status.

### Patch Changes

- Updated dependencies [6c68009]
- Updated dependencies [9a5d311]
- Updated dependencies [502f4c9]
  - @agentproto/workflow@0.7.0
