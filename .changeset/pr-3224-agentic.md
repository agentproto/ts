---
"@agentproto/runtime": patch
---

Add direct unit tests for pure helpers that were previously exercised only indirectly through full HTTP/workflow runs: the A2A task builders (`negotiateVersion`, `resolveExposedSkill`, `buildTask`, `buildWorkflowTask`, `mapAppArtifact`, `unwrapToolResult`), `stageValidateVerdict`'s state/approval/counter/audit branches, and `reviewLedgerView`'s filter, range resolution, subtree expansion, running rows and compact projection. Test-only.
