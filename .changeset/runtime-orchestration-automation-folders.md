---
"@agentproto/runtime": patch
"@agentproto/adapter-mastra-agent": patch
"@agentproto/apps": patch
"@agentproto/cli": patch
"@agentproto/routine": patch
"@agentproto/workflow": patch
"@agentproto/worktree": patch
---

Internal reorganisation: the orchestration and automation modules of the runtime source move into `orchestration/` and `automation/` folders, the deep imports that pointed at them are updated, and the package docs that cite those paths follow. No behaviour or public export change.
