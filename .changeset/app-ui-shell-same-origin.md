---
"@agentproto/runtime": patch
---

Serve an app UI shell and its assets to a page that reaches the daemon at its own
forwarded origin (tunnel, preview host), the exemption `link-auth` already takes, and
warn when a shell request is refused instead of answering 403 silently.
