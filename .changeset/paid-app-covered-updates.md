---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Experimental: updates of a paid app follow the update window of its license. `app_updates` says whether the new version is `covered`; `app_resync` refuses one that is not and gives the renewal address and the license id. A new installation gets the latest version the license covers, asked at the catalog's `latestCoveredUrl` when that address is on the origin of the catalog. `agentproto app update` shows what is not covered, and `--all` skips it. An installed app is not checked when it starts.
