---
"@agentproto/worktree": minor
"@agentproto/runtime": minor
"@agentproto/sentinel": minor
"@agentproto/cli": minor
---

Worktrees can leave as soon as their pull request ends. Set `worktrees.gcOnPrEnd` to `true` (default `false`) and, when a watched PR is merged or closed, the daemon runs `worktree gc` on the worktree of that PR's head branch only. Every gc guard applies (never `salvageDirty`, never a forced removal), plus a 2 h idle floor and an open-file check (`lsof`); any error keeps the worktree, and one retry follows after the idle window. The scheduled sweep stays the catch-all.

`worktree_gc` and `POST /worktrees/gc` accept `onlyBranches` to restrict a run to the worktrees on those branches. The gc engine also takes `refuseRemoval`, a last veto before a removal, and the sentinel runtime an `onEvent` observer.

Every daemon gc run (the scheduled sweep included), `agentproto worktree gc` and the session-exit reclaim now keep a worktree an installed app runs from. An `apps.json` that is there but unreadable stops the removal, with the reason.
