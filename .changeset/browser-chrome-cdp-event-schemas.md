---
"@agentproto/adapter-browser-chrome": patch
---

Parse the tracked CDP events (request, response, loading, frame navigation) with zod at the boundary instead of casting; a malformed event is now ignored instead of throwing.
