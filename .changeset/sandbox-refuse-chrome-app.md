---
"@agentproto/command-sandbox": patch
---

Seatbelt profile now refuses to exec the macOS Chrome app bundles (Google Chrome and its channels, Chrome for Testing, Chromium). Under the profile they abort in `_RegisterApplication` and macOS shows "Google Chrome quit unexpectedly"; the exec now fails with "Operation not permitted" and no crash or window. `chrome-headless-shell` is unaffected.
