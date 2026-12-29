# @agentproto/guardpoint

## 0.2.3

### Patch Changes

- @agentproto/decision@0.4.2

## 0.2.2

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/decision@0.4.1

## 0.2.1

### Patch Changes

- b4dba77: Add package homepage metadata and installation/basic usage documentation.

## 0.2.0

### Minor Changes

- 7f2b97e: Compile rules packs into AIP-65 decisions, evaluate them with seam-aware dispositions and a rewrite ceiling, and require structural rule conditions.

  Keep advisory rules from deciding the ladder, honor semantic dispositions and custom rewrite limits, and use signal matching to select excerpts.

- 80c101d: Add two pattern directives. `#! require-phrases: <fact>` matches a sentence whose folded words contain, contiguously and in order, the word sequence of one string-array fact entry, and feeds the same signals as `#! require-words`. `#! unless-listed: <fact>` exposes `form.<stem>.unlisted` when a pattern occurrence is not covered by a string-array fact. Existing packs keep the same digest and verdicts.
- cb2cc5f: Add the `#! regex-from: <fact>` pattern directive, which takes validated regex lines from a runtime string-array fact while keeping existing packs' digest and verdicts unchanged.
- c2b492e: Add the `#! regex: true` and `#! source: attachments[:kind]` pattern directives and the `form.<stem>.together` signal, additively; packs that use none of them keep their digest and verdicts.
- 4a74ac7: Add corpus loading, replay reports with gates, and the `guardpoint replay` CLI.
  The optional `maxFpRateUpper95` manifest field sets the replay false-positive
  ceiling; `replay()`'s option and the CLI `--max-fp-rate` flag override it.
- 32d4c30: Add two pattern directives for runtime word overlap and per-sentence exclusion. `#! require-words: <fact>` matches a sentence when it shares a folded word with a string-array fact supplied in the projection, and `#! alone: <companion>` exposes `form.<stem>.alone` when a sentence matches a file but not its named companion. Packs that do not use the new directives keep the same digest and verdicts.
- 776fef2: Add the guardpoint rules-pack loader and rules digest.
- 3d49ed3: Add projection, sentence folding and rules-pack signal computation.
- 58ada39: Add the seam witness API (`witnessStatus`, `SeamCounters`, `WitnessStatus`),
  conformance tests over the earlier guardpoint lots, final package
  documentation in the README, and the guardpoint reference page.

### Patch Changes

- cd9b9a9: Apply `outcome: "ok"` consistently for semantic rules in evaluation and replay. Semantic exemption rules now resolve to `pass` (instead of being treated as faults) the same way structural exemptions do, so replay no longer reports false-positive fires for semantic `ok` rules.
- 5ba810e: Hold undecided guard choices for review, or block the operation when the seam cannot hold.
- Updated dependencies [7f2b97e]
  - @agentproto/decision@0.4.0
