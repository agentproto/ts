---
"@agentproto/runtime": patch
---

Keep the mount prefix on the app UI bridge call served at a sub-path of `/apps/<id>/ui`. The injected bridge was pinned to the absolute `/apps/<id>/tool-call`, which drops any prefix the browser sees in front of `/apps` (for example a tunnel serving the page under `/d/<fingerprint>/apps/<id>/ui/...`) and made the call fail with 405. It now uses a relative URL sized to the page depth (`../` per sub-path segment, one more with a trailing slash), so it resolves under any prefix. `/ui` and `/ui/` are unchanged byte for byte.
