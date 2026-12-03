---
"@agentproto/app": patch
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Warn when an app declares a `data` block but none of its scripts read `AGENTPROTO_APP_DATA_DIR`.

An app whose scripts compute their own data folder keeps writing to the old place after its data dir is relocated. `agentproto app validate` now reports a warning for it, and `app_install` adds it to the install warnings. Nothing is blocked; apps without scripts are not flagged.
