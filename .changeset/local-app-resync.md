---
"@agentproto/runtime": patch
---

Keep local app installs in step with their APP.md. `app_resync` now re-installs an app installed from a local `dir` from that same dir (data dir kept, `changed` reports whether the record moved) instead of refusing it, and at startup the daemon re-syncs every local install whose APP.md changed since its record was written (the record now carries the manifest mtime it came from). The startup pass rebinds imports, uses the configured workspaces file, and leaves an APP.md that declares `ui.build` to `app_resync`. A manifest that no longer loads, or that declares another app id, leaves the previous record untouched.
