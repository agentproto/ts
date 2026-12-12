---
"@agentproto/runtime": patch
---

Reviewers of the `maintain` workflow start on a repo whose main checkout has an untracked `.claude/settings.local.json`. Claude Code started in a linked worktree loads that file from the main checkout; when that checkout sits in a hidden zone (the daemon workspace), the read failed with EPERM and the ACP bridge refused every reviewer. A session spawned in a review worktree now also gets the main checkout's `.claude/settings.local.json` as a read-only zone (the file only, never `.claude/` itself, never through a symlink), recorded as `hostConfig`. The file is readable by the whole session, as the host repo's `.claude/` already is.
