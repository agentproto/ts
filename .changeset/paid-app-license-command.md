---
"@agentproto/cli": minor
"@agentproto/runtime": minor
---

Experimental: `agentproto app license add <appId>` records the license of a paid app, and `agentproto app install <appId> --license <file|https url|->` records it and installs. A publisher that is new, or whose keys changed, is trusted only after a typed "yes" at a terminal or with its exact fingerprint in `--trust-publisher`, never from an agent session. Neither the license address nor the entitlement is ever printed. The runtime gains the `@agentproto/runtime/app-license` subpath.
