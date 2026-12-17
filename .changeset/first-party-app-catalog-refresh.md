---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

Regenerate the embedded first-party app catalog from the published catalog, so a fresh offline install lists App Store 0.3.5 and Control Center (`@agentproto/session-chat` 0.1.29, featured) instead of the old session-chat id. `app_catalog` now reports `installedVersion` for every installed catalog entry. `agentproto setup` now preselects the App Store and Control Center explicitly (accepting the previous session-chat id), shows installed/available versions and update availability in app checks, and offers replacing an app installed under a replaced id with its successor.
