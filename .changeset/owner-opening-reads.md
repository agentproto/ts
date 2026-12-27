---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

Owner opening from a messaging client, second part (AIP-53): the owner's session key now calls the reads of the app it was issued for, through the same path and action gate as a page call. A closed set of host tools stays shut, and an optional `ui.remote` block (`open`, `close`, `page`) lets an app open a few small writes, close a read, or set the landing page.
