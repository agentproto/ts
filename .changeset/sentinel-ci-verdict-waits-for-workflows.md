---
"@agentproto/sentinel": patch
---

The repo-scope GitHub sentinel no longer reports `CI success` while a workflow of the head commit is still running. Right after a push, only skipped checks may be registered; they were rolled up as a pass, and the real verdict was then deduplicated away.
