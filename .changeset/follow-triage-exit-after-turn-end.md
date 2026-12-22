---
"@agentproto/runtime": minor
---

Session-follow triage: new `exitAfterTurnEnd` rule (ledger id `exit-after-turn-end`, on by default). An `exited` event whose reason is `idle-reaped` or `guard-reaped` is classified `fyi` when a `turn-end` of that session already went through the follower's follow and the session started no new turn since. Every other exit reason still wakes.
