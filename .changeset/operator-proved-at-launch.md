---
"@agentproto/runtime": minor
---

The `operator` of a session is now proved at its launch. `agent_start` still starts a session whose `operator` was named without the operator proof, but records it as not proved and says so in the response. The rules written for such an agent never let it through with `allow` (its `ask` and `deny` still apply, and the resolution goes on with the inherited rules as if its own `allow` were not written), it holds no delegation, and as a delegate it cannot answer a request. A session launched by a session carries the proof only when the daemon verified the caller, the caller's operator is itself proved, and it is the same operator. Sessions recorded before this change count as not proved. A restart, resume or continue-fresh copies the flag from the session it replaces and never sets it.

`permissions_explain` shows whether the identity is proved and which rules were ignored, `session_list` shows `operatorProved`, and the daemon logs one line at startup with the number of sessions whose operator was not proved.

`approval_request` now publishes `payload` as optional, since a request with `exception` sends none. Without one, any other request is refused with `payload_required` instead of being opened. A delivery stopped while the conversation it would revive is being checked no longer restarts that conversation.
