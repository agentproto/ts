---
"@agentproto/cli": patch
---

Report why a worktree command or daemon request could not resolve a git repository. A missing `git` binary and a directory outside a repository now produce distinct messages that name the directory, the cause, and how to pass `--repo`.
