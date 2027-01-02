---
"@agentproto/runtime": patch
---

A session now reports how its last turn ended (`lastTurnEmpty`, `lastTurnReason`) as soon as that turn counts as finished. A reader could briefly see the finished turn without its outcome, or with the previous turn's.
