---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Experimental: updates of a paid app follow the update window of its license. `app_updates` says whether the new version is `covered`, and names in `coveredVersion` a version the license does cover, when it is newer than the installed one. `app_resync` then installs that one and says so (`insteadOf`, `renewal`); otherwise it refuses, with the renewal address and the license id, and never goes back to an earlier version. A new installation also gets the latest version the license covers. That version is asked at the catalog's `latestCoveredUrl`, only when that address is on the origin of the catalog. `agentproto app update` shows what is not covered; `--all` installs the covered version, and skips the app when there is none. An installed app is not checked when it starts.
