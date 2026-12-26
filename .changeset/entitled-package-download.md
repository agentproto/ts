---
"@agentproto/runtime": minor
---

Experimental: the parts that will install a paid app, not reachable from a command or a tool yet. An entitlement is recorded per app under `~/.agentproto/entitlements/`, readable by the user only. A publisher's keys count once the user has confirmed the address of its catalog and their fingerprint; a new or changed key has to be confirmed again. The entitlement is sent over https to the exact origin of the catalog that issued it, never to another host, subdomain or port, redirects included. A download answered with 401 or 403 now fails with a `DownloadRefusedError` (same message as before).
