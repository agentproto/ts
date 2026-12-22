---
"@agentproto/runtime": minor
"agentproto-vscode": patch
---

Session side of tool-call detach, hooks only: a `tool-job` waitingOn kind, a `holdsToolJob` option on the idle reaper, the reap guard and the task wake, `tool-job:` prompt sources that are never matched as a structured-question answer and count as automated sources, and the report delivery port and session-state adapters under `tool-jobs/`. The daemon does not call them yet; wiring is a separate change. The report batcher also re-checks held batches periodically, and the VS Code sessions view labels the new wait kind.
