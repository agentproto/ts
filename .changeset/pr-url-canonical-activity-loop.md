---
"@agentproto/runtime": patch
---

A PR is now recorded and projected under one canonical url (`…/pull/<n>`). The output scan used to record links such as `…/pull/<n>#issuecomment-…` or `…/pull/<n>/checks` as extra PRs of the session. They shared the activity id of the real PR, so on every session event the cached state flipped between `done` and `pending` and `activity:changed` was re-emitted for PRs merged days earlier (seen as an endless stream of `[session-follow] ignored stale pr-merged` lines). `recordOpenedPr` and the output scan now store the canonical url, and the activity projection folds the variants already persisted in session descriptors, so existing daemons stop the loop without any data migration.
