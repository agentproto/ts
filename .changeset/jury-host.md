---
"@agentproto/jury": patch
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Jury host in the daemon: `jury_run`, `jury_status` and `jury_cancel` run a `@agentproto/jury` jury with each juror as a child session (executor role, read-only, no worktree) kept for the whole run, so the reveal and the debate are follow-up prompts in the same session. A named jury, the per-profile ceiling on simultaneous jurors (2 by default) and the batch spending ceiling come from `~/.agentproto/juries.json`; a Claude juror routed through OpenRouter and a private subject sent to a juror whose exposure is not allowed are refused before anything is sent. Runs keep a journal on disk, a daemon restart marks a running jury `interrupted`, and `jury_run` with `resume` continues from the last complete round. The review host's shared pieces (preset resolution, OpenRouter check, wallet cooldowns, transcript read) moved to a shared module the review keeps using. New CLI verb: `agentproto jury run|status|cancel`.
