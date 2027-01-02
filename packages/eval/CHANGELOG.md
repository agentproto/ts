# @agentproto/eval

## 1.1.8

### Patch Changes

- Updated dependencies [32ef6af]
- Updated dependencies [c96b589]
- Updated dependencies [8a36b4a]
  - @agentproto/workflow-runtime@0.27.0

## 1.1.7

### Patch Changes

- Updated dependencies [39bc96b]
- Updated dependencies [17ba0d3]
  - @agentproto/driver@0.7.0
  - @agentproto/tool@0.9.5
  - @agentproto/workflow-runtime@0.26.1

## 1.1.6

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [1ba82aa]
- Updated dependencies [16ee026]
  - @agentproto/driver@0.6.2
  - @agentproto/tool@0.9.4
  - @agentproto/workflow-runtime@0.26.0

## 1.1.5

### Patch Changes

- Updated dependencies [dba8709]
- Updated dependencies [d5d564c]
- Updated dependencies [c87d68b]
- Updated dependencies [57c159d]
  - @agentproto/workflow-runtime@0.25.0
  - @agentproto/tool@0.9.3
  - @agentproto/driver@0.6.1

## 1.1.4

### Patch Changes

- Updated dependencies [b3dc64e]
- Updated dependencies [19245c8]
- Updated dependencies [957b861]
- Updated dependencies [933276c]
- Updated dependencies [0de520a]
  - @agentproto/driver@0.6.0
  - @agentproto/workflow-runtime@0.24.0

## 1.1.3

### Patch Changes

- Updated dependencies [0831b96]
- Updated dependencies [2175136]
  - @agentproto/driver@0.5.0
  - @agentproto/workflow-runtime@0.23.2
  - @agentproto/tool@0.9.2

## 1.1.2

### Patch Changes

- Updated dependencies [878e09b]
  - @agentproto/driver@0.4.9
  - @agentproto/workflow-runtime@0.23.1

## 1.1.1

### Patch Changes

- Updated dependencies [4d6b4c5]
- Updated dependencies [f60fb39]
- Updated dependencies [d16db37]
  - @agentproto/workflow-runtime@0.23.0
  - @agentproto/driver@0.4.8
  - @agentproto/tool@0.9.1

## 1.1.0

### Minor Changes

- fcecda5: New `juryJudge`: a `JudgeFn` backed by `@agentproto/jury`. It builds a jury request from the output and the grading criteria (one default criterion, or a list), runs it through an injected `JurorPort`, and returns the verdict in the `[0, 1]` shape. When the jurors did not agree, the verdict says so (`agreed: false`, `score: null`, `passed: false`) instead of averaging, and the complete jury report rides along as `report`.

### Patch Changes

- Updated dependencies [d79f008]
- Updated dependencies [6b10f8a]
- Updated dependencies [fcc7e99]
  - @agentproto/jury@0.1.0

## 1.0.8

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.
- Updated dependencies [6bdfb6f]
- Updated dependencies [7982001]
- Updated dependencies [0223ee2]
- Updated dependencies [b527dc7]
  - @agentproto/tool@0.9.0
  - @agentproto/workflow-runtime@0.22.0
  - @agentproto/driver@0.4.7
  - @agentproto/telemetry@0.2.7

## 1.0.7

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).
- Updated dependencies [d4fc593]
  - @agentproto/driver@0.4.6
  - @agentproto/telemetry@0.2.6
  - @agentproto/tool@0.8.2
  - @agentproto/workflow-runtime@0.21.6

## 1.0.6

### Patch Changes

- @agentproto/driver@0.4.5
- @agentproto/tool@0.8.1
- @agentproto/workflow-runtime@0.21.5

## 1.0.5

### Patch Changes

- Updated dependencies [da79225]
  - @agentproto/tool@0.8.0
  - @agentproto/driver@0.4.4
  - @agentproto/workflow-runtime@0.21.4

## 1.0.4

### Patch Changes

- Updated dependencies [48a0e38]
  - @agentproto/tool@0.7.0
  - @agentproto/driver@0.4.3
  - @agentproto/workflow-runtime@0.21.3

## 1.0.3

### Patch Changes

- Updated dependencies [89258dd]
  - @agentproto/telemetry@0.2.5
  - @agentproto/driver@0.4.2
  - @agentproto/tool@0.6.1
  - @agentproto/workflow-runtime@0.21.2

## 1.0.2

### Patch Changes

- Updated dependencies [a0ecdcb]
- Updated dependencies [57396eb]
  - @agentproto/driver@0.4.2
  - @agentproto/workflow-runtime@0.21.1

## 1.0.1

### Patch Changes

- Updated dependencies [0380c2b]
  - @agentproto/workflow-runtime@0.21.0

## 1.0.0

### Major Changes

- e301b84: Remove the pre-AIP-70 leftovers: deprecated `SPEC_NAME` exports, the `definePack`/`Pack` model-routing aliases, the runtime re-exports of symbols owned by extracted packages, and the `inference-endpoint` compatibility bin. Import those symbols from their owning packages and use `defineRoutingPack`/`RoutingPack` for model-routing packs.
- e301b84: Remove the pre-AIP-70 aliases (`SPEC_NAME` exports, `definePack`/`Pack`, runtime re-exports, the duplicate `llm-endpoint` bin) and centralize the Anthropic unified rate-limit parser in `@agentproto/quota`. The CLI `review verify` path and the runtime review ledger and compose paths now treat `agentproto-pack-digest/v1` and `review.pack-digest/v1` as the same digest recipe, so attestations written with either tag compare correctly.

### Patch Changes

- @agentproto/workflow-runtime@0.20.3
- @agentproto/driver@0.4.1
- @agentproto/tool@0.6.1

## 0.4.0

### Minor Changes

- 8aa0aeb: Add an internal data-format id (`CATALOG_FORMAT`, `CORPUS_FORMAT`, `EVAL_FORMAT`), removing the packages' claims to be AIP registry specs. The legacy `SPEC_NAME` export is retained for compatibility and is now deprecated; it remains a legitimate pending registry-name deviation until it is removed.

### Patch Changes

- Updated dependencies [d3dd524]
- Updated dependencies [5ab8114]
- Updated dependencies [5ab8114]
  - @agentproto/driver@0.4.0
  - @agentproto/tool@0.6.0
  - @agentproto/workflow-runtime@0.20.2

## 0.3.14

### Patch Changes

- @agentproto/workflow-runtime@0.20.1

## 0.3.13

### Patch Changes

- Updated dependencies [8b228b0]
- Updated dependencies [8b228b0]
  - @agentproto/workflow-runtime@0.20.0

## 0.3.12

### Patch Changes

- 74f982c: Weekly dependency refresh (minor/patch within declared ranges) across the workspace. `@agentproto/runtime` moves to defuddle 0.19, which lifts a title-like `<h1>` into `title` instead of leading `text`, affecting `fetch_page`/`browser_extract_text` output.
- 74f982c: Weekly dependency refresh: minor/patch bumps within declared ranges across the workspace. `@agentproto/runtime` moves to defuddle 0.19 (GHSA-jg4p-g6xj-4qmf); `fetch_page`/`browser_extract_text` now return a title-like `<h1>` in `title` rather than repeating it at the top of `text`.
- Updated dependencies [74f982c]
- Updated dependencies [74f982c]
  - @agentproto/driver@0.3.3
  - @agentproto/telemetry@0.2.4
  - @agentproto/tool@0.5.2
  - @agentproto/workflow-runtime@0.19.1

## 0.3.11

### Patch Changes

- Updated dependencies [c1e3dfd]
  - @agentproto/workflow-runtime@0.19.0

## 0.3.10

### Patch Changes

- Updated dependencies [fe3c879]
- Updated dependencies [ff572e6]
  - @agentproto/workflow-runtime@0.18.0

## 0.3.9

### Patch Changes

- Updated dependencies [dcf3f33]
  - @agentproto/workflow-runtime@0.17.2

## 0.3.8

### Patch Changes

- Updated dependencies [ab367ec]
  - @agentproto/tool@0.5.1
  - @agentproto/driver@0.3.2
  - @agentproto/workflow-runtime@0.17.1

## 0.3.7

### Patch Changes

- Updated dependencies [4a833e9]
- Updated dependencies [5b021a8]
- Updated dependencies [3e61035]
  - @agentproto/workflow-runtime@0.17.0
  - @agentproto/tool@0.5.0
  - @agentproto/driver@0.3.1

## 0.3.6

### Patch Changes

- Updated dependencies [a68d1d6]
- Updated dependencies [4243c75]
  - @agentproto/driver@0.3.0
  - @agentproto/workflow-runtime@0.16.0
  - @agentproto/tool@0.4.0

## 0.3.5

### Patch Changes

- Updated dependencies [036c9df]
  - @agentproto/workflow-runtime@0.15.0
  - @agentproto/driver@0.2.5
  - @agentproto/tool@0.3.2

## 0.3.4

### Patch Changes

- Updated dependencies [8518b3f]
  - @agentproto/workflow-runtime@0.14.0

## 0.3.3

### Patch Changes

- Updated dependencies [b0eeee7]
- Updated dependencies [8a29038]
- Updated dependencies [b9f9bb6]
  - @agentproto/workflow-runtime@0.13.1

## 0.3.2

### Patch Changes

- Updated dependencies [c3314bd]
- Updated dependencies [cd00daa]
- Updated dependencies [7c059bc]
- Updated dependencies [582b79c]
- Updated dependencies [579227e]
- Updated dependencies [6c68009]
- Updated dependencies [1e871ec]
- Updated dependencies [5a466d6]
- Updated dependencies [9a5d311]
- Updated dependencies [bdb5830]
- Updated dependencies [219e8cf]
- Updated dependencies [502f4c9]
  - @agentproto/workflow-runtime@0.13.0
  - @agentproto/driver@0.2.4

## 0.3.1

### Patch Changes

- Updated dependencies [41b8b76]
- Updated dependencies [854db1f]
  - @agentproto/workflow-runtime@0.12.0

## 0.3.0

### Minor Changes

- c1a662e: Add style scorers: `eval.text-stats` and `eval.lexicon-hit-rate` (deterministic, bundled into a new `styleScorersProvider` builtin provider) plus model-backed `eval.style-pairwise`, `eval.style-embedding`, and `eval.outline-fidelity`, each built via an injected `make*Driver(judge/embed)` factory. Pure helpers `bulletsRatio`, `firstPersonRatio`, `questionRate`, `meanSentenceLength`, `computeTextStats`, `extractLexicon`, `pairwiseWinRate` (order-debiased win rate + Cohen's kappa), and `cosineToCentroid` are exported.
- 1ad2f1c: Harden the style scorers: Unicode-safe lexicon matching (lookaround boundaries instead of ASCII `\b`, NFC normalization) and an optional `background` corpus option on `extractLexicon` ranked by an add-one-smoothed log-odds ratio; item-keyed inter-judge Cohen's kappa in `pairwiseWinRate` (new required `item` field on `PairwiseVerdict`, `kappa` widened to `number | null`, new `nNormal`/`nSwapped`/`balanced` result fields, order-group-averaged win rate); `cosineToCentroid` clamped to `[0, 1]` via `max(0, cosine)` (orthogonal candidates score 0, not 0.5) with a new `EmbeddingDimensionError` caught at the driver boundary; malformed judge verdicts now fail the score via a new exported `parseVerdict` helper; French text-stats gains `me`/`m'`/`nous`/`notre`/`nos`/`mien(ne)(s)` first-person markers, whitespace-required bullet markers, and abbreviation-guarded sentence splitting via a new exported `splitSentences` helper.

## 0.2.11

### Patch Changes

- c27f0b8: Weekly minor/patch dependency bumps across workspaces (zod, @mastra/*, react, yaml, claude-agent-sdk, etc.).
- Updated dependencies [c27f0b8]
  - @agentproto/driver@0.2.3
  - @agentproto/tool@0.3.1
  - @agentproto/workflow-runtime@0.11.1

## 0.2.10

### Patch Changes

- Updated dependencies [c809f12]
  - @agentproto/workflow-runtime@0.11.0

## 0.2.9

### Patch Changes

- 2f37e7b: Bump third-party dependency versions (weekly deps update)
- Updated dependencies [2f37e7b]
- Updated dependencies [20ef731]
  - @agentproto/driver@0.2.2
  - @agentproto/telemetry@0.2.3
  - @agentproto/tool@0.3.0
  - @agentproto/workflow-runtime@0.10.1

## 0.2.8

### Patch Changes

- Updated dependencies [c4bff00]
- Updated dependencies [f9e21fd]
- Updated dependencies [c4ebbd3]
- Updated dependencies [a48dc03]
- Updated dependencies [1cd0220]
- Updated dependencies [ece3cae]
- Updated dependencies [e7e9261]
- Updated dependencies [a04bd29]
- Updated dependencies [fe9a374]
  - @agentproto/workflow-runtime@0.10.0
  - @agentproto/driver@0.2.1
  - @agentproto/telemetry@0.2.2
  - @agentproto/tool@0.2.2

## 0.2.7

### Patch Changes

- Updated dependencies [11b5564]
  - @agentproto/workflow-runtime@0.9.0

## 0.2.6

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
  - @agentproto/tool@0.2.2
  - @agentproto/workflow-runtime@0.8.1

## 0.2.5

### Patch Changes

- Updated dependencies [b1a8b7e]
  - @agentproto/workflow-runtime@0.8.0

## 0.2.4

### Patch Changes

- Updated dependencies [087f0ea]
- Updated dependencies [5e75a57]
- Updated dependencies [2962637]
  - @agentproto/workflow-runtime@0.7.0

## 0.2.3

### Patch Changes

- Updated dependencies [831d4f5]
- Updated dependencies [23fa73e]
- Updated dependencies [04aedad]
  - @agentproto/driver@0.2.0
  - @agentproto/workflow-runtime@0.6.0
  - @agentproto/telemetry@0.2.2

## 0.2.2

### Patch Changes

- Updated dependencies [57d1499]
  - @agentproto/workflow-runtime@0.5.0

## 0.2.1

### Patch Changes

- 7b53b8c: Relicense all packages from MIT to Apache-2.0
- Updated dependencies [7b53b8c]
- Updated dependencies [e0fbccc]
  - @agentproto/driver@0.1.3
  - @agentproto/telemetry@0.2.1
  - @agentproto/tool@0.2.1
  - @agentproto/workflow-runtime@0.4.0

## 0.2.0

### Minor Changes

- 559cd7d: Add @agentproto/telemetry port + OTel adapter and @agentproto/eval scorers + runEval
- fd03d7a: Add eval.llm-judge scorer with makeLlmJudgeDriver and llmJudge convenience factory

### Patch Changes

- Updated dependencies [f8ebe41]
- Updated dependencies [7aaf24a]
- Updated dependencies [559cd7d]
- Updated dependencies [2154ed5]
  - @agentproto/workflow-runtime@0.3.0
  - @agentproto/telemetry@0.2.0
