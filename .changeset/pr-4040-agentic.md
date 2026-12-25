---
"@agentproto/runtime": patch
---

Wait for tool-job registry background record writes to settle before removing test temp directories, preventing flaky ENOTEMPTY cleanup failures.
