# @agentproto/model-routing

## 1.0.3

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 1.0.2

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 1.0.1

### Patch Changes

- 5b792bc: Covers the packages the PR's own changesets (`remove-private-names.md`, `voice-kit-turn-settings.md`) miss. Private product and repository names were scrubbed from comments, docs, changelogs, fixtures and tests in these packages; no runtime behavior changes (changelog/docs/test-only edits, plus the catalog-sync ledger key noted in the review).

## 1.0.0

### Major Changes

- e301b84: Remove the pre-AIP-70 leftovers: deprecated `SPEC_NAME` exports, the `definePack`/`Pack` model-routing aliases, the runtime re-exports of symbols owned by extracted packages, and the `inference-endpoint` compatibility bin. Import those symbols from their owning packages and use `defineRoutingPack`/`RoutingPack` for model-routing packs.
- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.

## 0.4.0

### Minor Changes

- d3dd524: Align `SPEC_NAME` with the canonical AIP-70 names registry, add the `defineAuth` alias for `defineAuthProvider`, and point the runtime approval request at the accepted AIP-7.

## 0.3.1

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.

## 0.3.0

### Minor Changes

- 38b821d: Renamed the AIP-57 pack constructor and type to `defineRoutingPack` / `RoutingPack`, since `definePack` and `Pack` collided in name with the unrelated `definePack` / `PackDefinition` in `@agentproto/pack` (AIP-52, a commercial vertical bundle — a different concept entirely). `definePack` and `Pack` remain exported as deprecated aliases for existing consumers.

## 0.2.0

### Minor Changes

- 4cae3f1: Initial release of `@agentproto/model-routing`, the AIP-57 MODEL-ROUTING reference implementation: packs over declared keyspaces, ordered override > env > pack layers that always report which layer won, `null` as a non-overridable capability gate, and deterministic sticky selection over chains via FNV-1a over the stable prefix. Pure per AIP-57 §7 — no I/O, no clock, no randomness.
