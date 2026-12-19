---
"@agentproto/pair-page": patch
---

The pairing service worker keeps an app's UI document and its hashed `assets/*` files in the browser once they have arrived whole. Reopening a large UI over a slow or dropping pairing channel is served from the cache at once (the document is re-checked in the background with `If-None-Match`), and a dropped channel only restarts the one file it cut, never the page.
