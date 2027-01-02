---
"@agentproto/model-catalog": minor
---

`mergeDataRequirement(finer, coarser)` merges two levels of a data requirement
into the one both name: the shorter retention, `training: deny` if either level
asks, the intersection of the permitted geography, a zero-retention endpoint if
either asks. A field the two levels share nothing on is a contradiction and
refuses, instead of being dropped as if no level had demanded it — two disjoint
region lists merge to an empty list, which no host satisfies.

A level is checked and normalized before it is merged. Region codes are read
whatever their case (`EU` and `eu` are one region) and leave in the registry's
spelling; a retention that is not a non-negative integer, a code outside the
vocabulary, a `training` value other than `deny` and an unknown field are
refused with an error naming the field, never merged into a requirement that
would admit a host nobody allowed. `validateDataRequirement` gained the same
checks, plus `canonicalRegionCodes` and `normalizeRegionCode` for a caller that
compares region codes itself.

`evaluateHosts` now judges a merged requirement as it stands, so a region
contradiction reaches the hosts as `region_not_permitted` rather than throwing.
