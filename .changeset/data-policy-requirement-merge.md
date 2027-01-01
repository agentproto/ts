---
"@agentproto/model-catalog": minor
---

`mergeDataRequirement(finer, coarser)` merges two levels of a data requirement
into the one both name: the shorter retention, `training: deny` if either level
asks, the intersection of the permitted geography, a zero-retention endpoint if
either asks. A field the two levels share nothing on is a contradiction and
refuses, instead of being dropped as if no level had demanded it — two disjoint
region lists merge to an empty list, which no host satisfies.

`evaluateHosts` now judges a merged requirement as it stands, so that
contradiction reaches the hosts as `region_not_permitted` rather than throwing.
