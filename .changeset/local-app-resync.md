---
"@agentproto/runtime": patch
---

Keep local app installs in step with their APP.md. `app_resync` now re-installs an app installed from a local `dir` from that same dir (data dir kept, `changed` reports whether the record moved) instead of refusing it, and at startup the daemon re-syncs every local install whose APP.md is newer than its registry record. A manifest that no longer loads, or that declares another app id, leaves the previous record untouched.
