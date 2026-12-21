---
"@agentproto/runtime": patch
"@agentproto/delivery": patch
---

Stream the action-decision report over the journal files instead of reading them synchronously, and bound `delivery-ledger.jsonl` with a single rotated generation so long-lived daemons do not block the event loop or grow the ledger without limit.
