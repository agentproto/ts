---
"@agentproto/runtime": patch
---

Serve an app UI shell and its assets to a page that proves its own origin with
Fetch Metadata (`Sec-Fetch-Site: same-origin` plus a matching `Origin`), and warn
when a shell request is refused instead of answering 403 silently.
