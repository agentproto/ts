# session_follow

Wake a session (the follower, default: you) when OTHER sessions end a turn,
await input, exit/crash, or get a PR opened/merged — no polling.

`selector` picks sessions: `sessionIds`, `all: true` (evaluated at event time,
so sessions spawned later are covered; root sessions only unless
`rootOnly: false`), or `cwdPrefix`; or a task board with `boardId` (wake on that
board's `task-changed`, or the task steward's `task-digest`). `exclude` removes ids/labels. Events are coalesced
within `batchMs` into one automatic digest message that never interrupts a busy
follower.

`urgency` (default `"next-turn"`) sets how a digest lands: `"next-turn"` wakes
you for a turn; `"fyi"` parks it in your inbox and never starts a turn (use it
for high-volume follows you only skim). Your own events are never delivered to
you; your descendants' only with `excludeFollowerChildren: false`. Upserts by
`key` when given (a key is per follower). Survives daemon restarts.
