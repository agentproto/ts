---
"@agentproto/runtime": patch
---

The daemon's `[heap]` log line now names the requests that are open (`openRequests=`, by route), and one is written at once when the heap left after a major collection rises by 512 MB since the last line, instead of up to five minutes later. A slow request whose client left before the answer is logged too, with `aborted=true`.
