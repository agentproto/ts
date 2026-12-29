---
"@agentproto/runtime": patch
---

Reaction receipts: sweep reaps `dead` rows after 30 days, so old dead receipts stop accumulating and inflating the boot summary; pending and running rows are never removed.
