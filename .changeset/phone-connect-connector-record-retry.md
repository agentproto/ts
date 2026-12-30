---
"@agentproto/runtime": patch
---

The phone-connect connector record retries reading the connector and daemon identities for a bounded time after spawn, when the first read returns nothing. Nothing is written for a process that ended or was replaced, and an identity that stays unreadable logs one warning without secrets.
