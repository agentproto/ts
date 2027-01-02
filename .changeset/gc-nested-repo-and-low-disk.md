---
"@agentproto/worktree": patch
"@agentproto/runtime": patch
"@agentproto/apps": patch
---

Protect local work inside nested git repositories that sit under an `ignoredArtifacts` pattern (unpushed commits, uncommitted changes, stashes, precious ignored files), while ignoring the generated package-level `turbo.json` cache-off overrides written at worktree provisioning. The maintain workflow now warns and notifies through its existing `notify` target when free disk space on the repo/worktree volume drops below the configurable `maintain.lowDiskFreeGb` threshold (default 20 GiB, also `lowDiskFreeGb` input).
