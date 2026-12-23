---
"@agentproto/runtime": patch
---

Internal: the workflow run tools (`workflow_start`, `workflow_run_file`, `workflow_status`, `workflow_list` and the other `workflow_*` verbs) and their compact projections move out of `orchestration/orchestration-tools.ts` into `workflows/orchestration-tools.ts`. No behaviour change; the file's size ceiling in the freeze baseline is lowered accordingly.
