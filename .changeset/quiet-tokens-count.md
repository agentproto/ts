---
"@agentproto/runtime": patch
---

The class of session callers that could not be given a token is limited to the sessions it was meant for: a live session whose last start handed it no token. A session that ended, was killed or lost its token is no longer in it. Default settings are unchanged.
