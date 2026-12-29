# @agentproto/decision

## 0.4.2

### Patch Changes

- Updated dependencies [f2674b9]
- Updated dependencies [578aba9]
  - @agentproto/manifest@0.6.0

## 0.4.1

### Patch Changes

- fae136d: Remove the unused `gray-matter` dependency from packages that no longer import it. No behavior change.
- 16ee026: Read and write front matter through the shared YAML-only reader: `@agentproto/doctype/front-matter` (re-exported as `@agentproto/manifest/front-matter`). A header in another language is refused with an error. Generated packages from `scaffold-aip` use it too.
- Updated dependencies [16ee026]
- Updated dependencies [470041a]
  - @agentproto/manifest@0.5.0

## 0.4.0

### Minor Changes

- 7f2b97e: Add a per-judge circuit breaker, the latency budget check and the `configuration-error` abstention reason to the decision ladder.

  Distinguish judge configuration failures from outages and retain circuit causes, rule identities, and pack provenance in decision records.

## 0.3.0

### Minor Changes

- ab5d4c5: decision: a browser-safe `@agentproto/decision/core` (first step toward AIP-65): a strict `when` schema that rejects unknown keys at every level, `lt` and `gt` leaves, the Judge contract, a synchronous rules judge, the pick rules, a ladder (`runDecision`) with a per-rung deadline where a late judge becomes `unavailable`, sampled decision records through an injected `DecisionSink` (fallbacks, disagreements and fired rules are always kept), digests with an injected hasher, and `createJevJudge`. The legacy `decide()` now runs on the ladder with unchanged results. runtime: `createResolvedJevJudge` wires the package Jev judge to the host's key and config resolution.

### Patch Changes

- 0223ee2: First release through npm trusted publishing (OIDC): published by the Release workflow without a stored npm token, with provenance. No code change.

## 0.2.1

### Patch Changes

- d4fc593: Weekly dependency refresh (minor-patch).

## 0.2.0

### Minor Changes

- a54ae71: Extract the AIP-65 decision core into the new `@agentproto/decision` package. Policy parsing, bounded evidence collection, and the typed decision primitive now live there; `@agentproto/runtime` depends on the package and re-exports the same public names.
