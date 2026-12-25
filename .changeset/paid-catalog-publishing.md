---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Experimental: publishing tools for paid catalog entries. `agentproto app pack --release --entry` takes `--purchase-url` and `--released-at` (both or neither) and writes a paid entry; without them the entry is unchanged. `agentproto catalog build --base` now carries the base's `keys`, `latestCoveredUrl` and showcases as written, fails on an unreadable key, and never accepts a private key; a showcase file is accepted like an entry file. `agentproto catalog verify` downloads nothing for a showcase, checks `paidEntryProblems` on paid entries, and reports a reserved bundle that answers HTTP 401 or 403 as "not checked, entitlement required" with exit code 3. The runtime exports `normalizeCatalogUrl`, `parseReleaseDate` and `readEntitlementKeys` from `app-catalog`, and `buildCatalogDocument` takes the document-level extras.
