---
"@agentproto/runtime": patch
---

session_follow: a follow with `urgency: "fyi"` no longer wakes its follower. Events are now batched per follower and urgency, so passive lines get their own inbox-only digest instead of riding in (or being promoted by) a `next-turn` digest. A follow on explicit `sessionIds` now removes itself once all those sessions have ended and the last digest is delivered (`untilExit`, default true; `false` keeps it).
