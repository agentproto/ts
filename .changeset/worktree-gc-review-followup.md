---
"@agentproto/cli": patch
"@agentproto/runtime": patch
"@agentproto/worktree": patch
---

Review follow-up for the worktree-gc ignored-entries fix: the check-ignore batch is NUL-delimited end to end (a newline inside an ignored path no longer vanishes from the listing), the destructive primitives re-list precious ignored entries before acting (reclaim and reviewed removal refuse on a new entry; salvage re-derives the set at archive time), the recent-write signal walks precious ignored entries too, `*.ext` artifact globs match files only, and the docs state that an explicit `ignoredArtifacts` list replaces the default one.
