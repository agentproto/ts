---
"@agentproto/runtime": patch
---

The app event router refuses an event with a missing or empty `eventId` as malformed, instead of publishing it and letting every reaction ignore it silently. The `eventId` is the occurrence id of a reaction.
