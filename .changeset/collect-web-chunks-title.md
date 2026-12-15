---
"@agentproto/collect": patch
---

The `web` connector now reads large pages in bounded chunks through the browser and reassembles them, so a page whose single `evaluate` result is capped by the host is no longer reported as `empty`. The item title now prefers `og:title`, then the JSON-LD headline, then the first `h1`, and only falls back to the live `<title>` (which some browser hosts decorate with a host prefix) as a last resort (AIP-#2955).
