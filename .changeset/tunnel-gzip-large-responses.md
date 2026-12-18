---
"@agentproto/acp": patch
"@agentproto/pairing": patch
---

Compress large text responses (a multi-MB single-file UI) with gzip across the pairing tunnel. The daemon advertises `httpResponseGzip` in its hello; a client that supports it opts in per request, and the daemon re-compresses a buffered text body of 32 KiB or more when that saves at least 10 %. The client inflates it transparently. Older daemons and clients keep the uncompressed path. A phone on a mobile link now receives about a quarter of the bytes before the page can start.
