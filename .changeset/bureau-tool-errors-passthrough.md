---
"@agentproto/runtime": patch
---

The daemon's `browser_*` relay no longer reports an error thrown by a Bureau tool as "Bureau is unavailable". The tool's error now passes unchanged, with its code, as an `isError` result; so do a call timeout and a refusal by the import's `allowTools` or the call guard. "Unavailable" is kept for a Bureau that cannot be reached (connection refused, cut, or timed out while connecting).
