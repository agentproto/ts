---
"@agentproto/runtime": minor
---

Experimental: a catalog can describe a paid app. A catalog source may announce its Ed25519 public keys (`keys`, each with a `keyId`) and the address of its latest covered version (`latestCoveredUrl`); a malformed key is dropped with a warning and the catalog still loads. An entry may carry `entitlement: { required: true, purchaseUrl }` (https) and `releasedAt`. An entry with no package, only a purchase address and the publisher's catalog address (`publisherCatalogUrl`), is read as a showcase, apart from the installable entries. The keys of a source are returned with that source's address and are never merged with another source's. A free entry reads exactly as before; a daemon from before this change ignores the new fields and skips a showcase with a warning.
