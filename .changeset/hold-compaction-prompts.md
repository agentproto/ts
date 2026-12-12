---
"@agentproto/runtime": patch
---

Keep incoming prompts and session messages queued through context compaction, including checkpoint creation. Blocking callers wait for their own turn and HTTP callers can track the queued prompt. Stale operator and parent instructions move ahead of child wakes, with steering retried when requested.
