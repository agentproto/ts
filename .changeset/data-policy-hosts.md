---
"@agentproto/model-catalog": minor
---

Evaluate a data requirement per host: normalized regions, the router's zero-retention list, and an admitted/refused verdict with the reason for every refusal.

An entry describes an access; the hosting provider behind a router is a different axis, chosen per call and published only as a machine-readable list. This adds the pieces needed to judge it:

- `inferenceRegions` / `storageRegions` on a hop, normalized to a closed `RegionCode` set, with the free-text geography kept beside them. A region requirement is an INCLUSION: every published code, processing and storage, must be inside the permitted list, so a host published `["eu", "us"]` is refused by `["eu"]` and `global` never satisfies a specific region. An unpublished geography stays `unknown`.
- `zdr.generated.ts`, written by the new `scripts/catalog-sync/sync-zdr.mjs` from OpenRouter's public key-less zero-retention list, keyed on the endpoint tag that `LLMPricingEndpoint.tag` also carries. `safety_retention` is kept per (model, tag) because the source states it per row, and the layer is trusted 7 days: past that, retention is `unknown` again.
- `satisfiesRequirement` and `evaluateHosts`: per host, the admitted/refused verdict, the unmet reasons (`retention_unknown`, `retention_above_cap`, `training_unknown`, `training_not_denied`, `region_unknown`, `region_not_permitted`, `zdr_not_listed`, `zdr_safety_retention`), and the source with its read date behind every fact. An unknown never satisfies a requirement it touches, and a router's own training setting is reported apart from the host's.
