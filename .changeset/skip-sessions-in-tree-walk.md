---
"@agentproto/workspace": patch
---

The workspace tree walk (`checkWorkspaceTree`, `loadNodeTree`) now skips `.sessions`. A session worktree holding a copy of an ancestor `WORKSPACE.md` made node ids appear declared twice, which broke roster derivation.
