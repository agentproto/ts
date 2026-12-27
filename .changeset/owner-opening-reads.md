---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

Owner opening from a messaging client, second part (AIP-53): the owner's session key now calls the reads of the app it was issued for, through the same path and action gate as a page call. Host tools are judged for the owner's key on the written approval rules, a short list of host reads is open with fixed arguments, a closed set stays shut, at most 8 calls run at once per key, and an optional `ui.remote` block (`open`, `close`, `page`) lets an app open a few small writes, close a read, or set the landing page.
