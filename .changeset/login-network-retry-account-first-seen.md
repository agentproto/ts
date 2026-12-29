---
"@agentproto/auth": patch
"@agentproto/runtime": patch
---

A login waiting for its code now starts the program again after a transient network failure, until its own time is up, instead of failing. An account first seen already spent or logged out is announced once, without repeating states already announced after a restart.
