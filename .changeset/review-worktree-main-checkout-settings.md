---
"@agentproto/runtime": patch
---

Reviewers of the `maintain` workflow start on a repo whose main checkout has an untracked `.claude/settings.local.json`. Claude Code started in a linked worktree loads that file from the main checkout; when that checkout sits in a hidden zone (the daemon workspace), the read failed with EPERM and the ACP bridge refused every reviewer. A session spawned in a review worktree now also gets the main checkout's `.claude/settings.json` and `.claude/settings.local.json` as read-only zones (files only, never `.claude/` itself, and never through a symlink), recorded as `hostConfig`.
