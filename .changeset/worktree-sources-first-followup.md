---
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/worktree": patch
---

Sessions that start from prepared sources are reclaimed on exit again, once their background preparation has stopped. An opted-in `sourcesFirst` that cannot apply (dependency or clone settings, committed setup hooks) now says so in the setup output. The agent tool doc mentions `worktreePreparation` and `agentproto worktree wait`.
