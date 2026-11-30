---
"@agentproto/app": patch
"@agentproto/cli": patch
---

`agentproto app pack` refusals, review follow-ups: a text file over 8 MiB that cannot be scanned is now refused when content rules are set (fail closed; binary files are still skipped), and the built-in working-notes names match regardless of case (`task-brief.md`). The operator's own path globs keep their exact case. The `app pack --help` text documents the size limit.
