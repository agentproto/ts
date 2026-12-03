# @agentproto/ref

## 0.2.6

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.5

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.4

### Patch Changes

- 4b307d0: use neutral names in comments, docs, examples and tests

## 0.2.3

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.2.2

### Patch Changes

- 461df5e: Package-metadata refresh accompanying the vendored-specs resync (PR #1554): homepage URLs and keyword tags renumbered to the ratified AIP numbers (app-kit/apps → AIP-53, mastra → AIP-52, define-doctype → AIP-56, wallet → AIP-49), a stale agentik.net homepage corrected (redaction), new keyword tags (pair-client → AIP-59, runtime → AIP-46/AIP-58), and test/doc-comment updates replacing the retired sandbox AIP-61 placeholder with a 9999 fixture number (product, ref), plus bundled SKILL.md renumbering (skill-pack-agentproto) and a routine doc comment aligned with the now-upstream `targetAgent` variant. No runtime behavior changes.

## 0.2.1

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).

## 0.2.0

### Minor Changes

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

- 5befe96: Consolidate `packages/ref-catalog` (AIP-54) back into `@agentproto/ref`, which now exports both the canonical `aip://` scheme (AIP-54) and the superseded `ws://` world scheme (AIP-27): `RefCatalog`, `refFor`, `refToUri`, `refFromUri`, `ArtifactRef`, and friends. `@agentproto/product` repoints its dependency accordingly and picks up two AIP-55 fixes: `defineProduct`'s `on` now also accepts the `aip://` URI string form (normalized + validated into `ref/v1`), and `collectPriced` reports dangling refs via `{resolved, dangling}` instead of silently dropping them.

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)

## 0.1.1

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

## 0.1.0

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
