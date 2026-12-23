---
"@agentproto/runtime": patch
---

Tool-job result files are now written atomically: the body goes to a temporary sibling file that is renamed over the result, so a reader never sees an empty or half-written file while a job's file is being rewritten.
