---
"@agentproto/runtime": patch
---

Bound the journal of undelivered follow digests (`follows-parked.jsonl`), which never shrank and was read in full every minute. A digest parked more than 30 days ago is now dropped when its follower no longer exists, or ended on purpose more than 30 days ago and has no successor that could still come back.
