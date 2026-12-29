---
"@agentproto/runtime": patch
---

An app service's durable log no longer drops output that arrives on one stream after the other has closed: stdout and stderr share the log file, which used to be ended by whichever stream closed first.
