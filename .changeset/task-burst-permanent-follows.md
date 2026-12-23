---
"@agentproto/runtime": minor
---

The runtime now raises an alert when tasks are created abnormally fast, and a follow can be made permanent.

A new sliding-window detector watches task creation and emits one `task:burst` event per window and reason (`new-board`, `board-rate`, `global-rate`, `creator-rate`), then `task:burst-ended` once the rate has fallen back. It never blocks a create. The operator and its delegated sessions are not counted for the per-board and per-creator rates on a known board; a board's first task always alerts. Thresholds live under `defaults.tasks.burst` (`enabled`, `windowMs`, `boardRate`, `globalRate`, `creatorRate`).

`session_follow` accepts a new opt-in event `task-burst`, delivered to follows without a board selector. A new `permanent: true` field, reserved for the operator and its delegates, makes a follow never expire: when its follower is archived, replaced or forgotten it moves to the live successor, or stays in place with its digests parked in `follows-parked.jsonl` until a session takes over.
