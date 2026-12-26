---
"@agentproto/runtime": patch
---

A completion policy runs its gate again when the turn started by its own `onFail` nudge ends. That turn-end used to be dropped, so the policy stayed in `watching` until someone sent the session another message. A policy cancelled during the nudged turn now also stays cancelled.
