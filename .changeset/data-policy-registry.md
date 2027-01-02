---
"@agentproto/model-catalog": minor
---

Add `@agentproto/model-catalog/data-policy`: a versioned registry of where an inference request and its context go, resolved per access rather than per model.

`route-identity` already separates who built a model from how we reach it, but two accesses to the same model can carry different data terms. The new subpath adds one entry per access (`route` + `accessKind` + `tier` + optional model, endpoint, inference provider and region), each stating the hops the request traverses, what is retained, whether it is used for training, and the public source and read date of every fact. `resolveDataPolicy()` picks the entry from the effective access a launch resolved; `launchDataPolicyPreview()` returns the facts a surface can render, with the registry version and the entry's expiry. `dataPolicyQuery()` builds that lookup from a resolved access, and looks a loopback endpoint up as a relay of unknown provenance unless on-device inference is attested. `validateDataPolicyRegistry()` makes a stated fact without a cited source, two entries claiming the same access, or an entry published beyond its 30-day stable / 7-day volatile window a build failure, and `dueForReview()` lists the entries a daily pass must re-read. A fact no public source establishes stays `unknown`.
