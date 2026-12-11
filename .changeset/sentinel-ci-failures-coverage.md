---
"@agentproto/runtime": patch
"@agentproto/sentinel": patch
---

Sentinels now cover CI failures an agent used to miss: the PR sentinel is armed as soon as a session's shell runs `gh pr create` (no wait for the turn-end), checks already failing when a watch starts are reported once instead of being swallowed by the baseline, the `local-gh` repo watch reports failed workflow runs outside a PR (`github.workflow_run.completed`), and a session that runs `gh workflow run` gets a time-limited watch on those failures. `sentinel.autoWatchPrs` now defaults to `true` whatever the `gh` auth state read at boot.
