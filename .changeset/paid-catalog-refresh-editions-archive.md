---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Experimental: a paid catalog can announce more. A source may announce `entitlementRefreshUrl` (https, on the catalog's own origin; another address is dropped with a warning), reported in the `{ sources }` block of `app_catalog`. A paid listing may carry `entitlement.editions`, `entitlement.fix` (this version repairs a version that was sold; it lifts the end of the update window and nothing else), and, for display only, `entitlement.model` and `entitlement.trialUrl`. An `.agentapp` source may carry `archiveSha256`, the SHA-256 of the whole file: `agentproto app pack --entry` writes it, `agentproto catalog verify` checks it before opening the archive, and `paidEntryProblems` now reports a paid entry that has none. `agentproto catalog build --base` keeps all of these as written. A free entry reads as before.
