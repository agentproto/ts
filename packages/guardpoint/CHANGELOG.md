# @agentproto/guardpoint

## 0.2.0

### Minor Changes

- 7f2b97e: Compile rules packs into AIP-65 decisions, evaluate them with seam-aware dispositions and a rewrite ceiling, and require structural rule conditions.

  Keep advisory rules from deciding the ladder, honor semantic dispositions and custom rewrite limits, and use signal matching to select excerpts.

- 4a74ac7: Add corpus loading, replay reports with gates, and the `guardpoint replay` CLI.
  The optional `maxFpRateUpper95` manifest field sets the replay false-positive
  ceiling; `replay()`'s option and the CLI `--max-fp-rate` flag override it.
- 776fef2: Add the guardpoint rules-pack loader and rules digest.
- 3d49ed3: Add projection, sentence folding and rules-pack signal computation.
- 58ada39: Add the seam witness API (`witnessStatus`, `SeamCounters`, `WitnessStatus`),
  conformance tests over the earlier guardpoint lots, final package
  documentation in the README, and the guardpoint reference page.

### Patch Changes

- 5ba810e: Hold undecided guard choices for review, or block the operation when the seam cannot hold.
- Updated dependencies [7f2b97e]
  - @agentproto/decision@0.4.0
