---
"@agentproto/runtime": minor
---

Add the wait adapter seam of tool-call detach: a tool whose whole job is to wait can register an adapter, and a call to it that reaches the detach threshold is converted to a subscription (the blocking handler is released, the job settles through a handle) instead of keeping its handler alive. No tool registers an adapter yet, so behavior is unchanged.
