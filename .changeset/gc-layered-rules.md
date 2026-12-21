---
"@agentproto/worktree": minor
"@agentproto/cli": minor
---

Worktree gc rules are now layered and composable: built-in defaults → host `~/.agentproto/gc-rules.json` → the repo's `worktree.gc` in `agentproto.json` (`ignoredArtifacts` additive, `replaceIgnoredArtifacts`, `minIdleHours`, `activeMinutes`). Artifact patterns accept relative path globs (`envs/**/.env.local`), `.pnpm-vstores` and `.husky/_` join the defaults, and the ignored-mtime walk no longer descends into nested `.git` (fixes false `recent-activity`). `worktree_gc`, `POST /worktrees/gc` and `agentproto worktree gc` all apply the layers; explicit inputs still win.
