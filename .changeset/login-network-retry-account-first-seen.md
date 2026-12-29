---
"@agentproto/auth": minor
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

A login waiting for its code now starts the program again after a transient network failure, waiting longer after each failure in a row and until its own time is up, instead of failing; the login view carries a notice that the earlier code no longer works. An account first seen already spent or logged out is announced once, and the last announced state of each account is kept on disk so a change made while the daemon was stopped is announced at the next start, without repeating states already announced.
