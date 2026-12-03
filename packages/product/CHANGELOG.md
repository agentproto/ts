# @agentproto/product

## 1.0.8

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [0223ee2]
  - @agentproto/ref@0.2.6

## 1.0.7

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/ref@0.2.5

## 1.0.6

### Patch Changes

- Updated dependencies [4b307d0]
  - @agentproto/ref@0.2.4

## 1.0.5

### Patch Changes

- 97a0074: Rename three packages to their AIP-70 names: `@agentproto/llm-endpoint` to `@agentproto/inference-endpoint` (AIP-61), `@agentproto/app-kit` to `@agentproto/app` (AIP-53) and `@agentproto/mastra` to `@agentproto/bridge` (AIP-52). The old names stay as deprecated re-export shims with the same exports, and every workspace dependency, import, test and doc points at the new names.
- 97a0074: Complete the AIP-52/AIP-53/AIP-61 batch renames: add the canonical `@agentproto/bridge`, `@agentproto/app` and `@agentproto/inference-endpoint` packages (moved from `mastra`, `app-kit` and `llm-endpoint`), keep the old names as deprecated re-export shims, and repoint every workspace dependency, import, test and doc at the new names.

  This complements the changeset already in the PR (`.changeset/aip70-p3-batch7b-renames.md`); the two are merged by changesets so each package is bumped at most once.
  - @agentproto/ref@0.2.3

## 1.0.4

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/ref@0.2.3

## 1.0.3

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.
- 28fb5b7: Renumber app example refs to AIP-53 in product tests; empty the ratified spec-drift allowlist
- Updated dependencies [461df5e]
  - @agentproto/ref@0.2.2

## 1.0.2

### Patch Changes

- 835738c: Corrects the incorrect AIP-52 attribution in `@agentproto/pack`: PACK.md has no assigned AIP (AIP-52 is ADAPTER, implemented by `@agentproto/mastra`). Updates package metadata, docs, and comments accordingly; runtime error strings are unchanged.

## 1.0.1

### Patch Changes

- Updated dependencies [c27f0b8]
  - @agentproto/ref@0.2.1

## 1.0.0

### Major Changes

- 5befe96: Merge `@agentproto/ref-catalog` (AIP-54) into `@agentproto/ref`. `@agentproto/ref` now
  also exports `RefCatalog`, `refFor`, `refToUri`, `refFromUri`, `ArtifactRef`,
  `RefFamilyError`, and `RefUnresolvableError` alongside its existing AIP-27 `agentref/v1`
  scheme. **`@agentproto/ref-catalog` is removed outright** — there is no forwarding shim;
  anyone depending on the previously-published `@agentproto/ref-catalog@0.2.0` must switch
  their imports to `@agentproto/ref`.

  `@agentproto/product` is repointed at the merged package and ships two AIP-55 fixes:

  - `defineProduct`'s `on` field now also accepts the `aip://` URI string form (normalized
    and validated the same way as the object form), not just an `ArtifactRef` object.
  - **Breaking:** `collectPriced` no longer silently drops products whose ref fails to
    resolve. It now returns `{ resolved, dangling }` instead of a bare array — `resolved`
    is the array of previously-returned `{ product, resolved }` pairs, and `dangling` lists
    every product whose ref did not resolve. Any caller destructuring the old array return
    (e.g. `collectPriced(...).length` or iterating the result directly) must update to
    `collectPriced(...).resolved`.

### Minor Changes

- 5befe96: Consolidate `packages/ref-catalog` (AIP-54) back into `@agentproto/ref`, which now exports both the canonical `aip://` scheme (AIP-54) and the superseded `ws://` world scheme (AIP-27): `RefCatalog`, `refFor`, `refToUri`, `refFromUri`, `ArtifactRef`, and friends. `@agentproto/product` repoints its dependency accordingly and picks up two AIP-55 fixes: `defineProduct`'s `on` now also accepts the `aip://` URI string form (normalized + validated into `ref/v1`), and `collectPriced` reports dangling refs via `{resolved, dangling}` instead of silently dropping them.

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [5befe96]
- Updated dependencies [5befe96]
- Updated dependencies [2f37e7b]
  - @agentproto/ref@0.2.0

## 0.2.0

### Minor Changes

- 89f6662: Composable primitives foundation: add `@agentproto/ref-catalog` (AIP-54 — typed cross-AIP `ArtifactRef` + `aip://` URIs resolved through per-family AIP-43 registries via `RefCatalog`) and `@agentproto/product` (AIP-55 pricing capability — one-time / prepaid-pool / pay-per-call price union + billingRail attached to any artifact via an AIP-54 ref). `@agentproto/extension` gains AIP-40 v2 selective composition: `remove_fields` (guarded — parent-required fields refuse removal) and per-aspect `inherit: {schema, defaults, parse, path}`; omitted config reproduces v1 wholesale behavior exactly. Specs: `specs/resources/aip-54/draft/`, `specs/resources/aip-55/draft/` (rewritten to the capability shape), `specs/resources/aip-40/draft/` updated.
- 89f6662: Add ref-catalog (AIP-54) and product (AIP-53) primitives with specs

### Patch Changes

- Updated dependencies [89f6662]
- Updated dependencies [89f6662]
  - @agentproto/ref-catalog@0.2.0
