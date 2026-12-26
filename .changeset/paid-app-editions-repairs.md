---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Experimental: the editions and repairs a paid catalog announces are applied. A listing with `entitlement.editions` opens only for a license of one of these editions, at installation and at update; another one is refused as `entitlement-invalid` before any download. `agentproto app license add` refuses a license for another edition than the installed one, and keeps the recorded one. A version marked `entitlement.fix` is installed even when it came out after the update window; nothing else is lifted. When the publisher refuses that repair to the license, the latest version it covers is asked for once, and installed only if it is newer than the installed one. The install record also notes the editions the package accepts and the address where the app is sold.
