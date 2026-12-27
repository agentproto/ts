# session_follow

Wake a session (the follower, default: you) when OTHER sessions end a turn,
await input, exit/crash, or get a PR opened/merged — no polling.

`skipEmptyTurns` (default true) drops an empty turn, the runtime's `silent`
no-op ack, and a "silent turn": a completed turn whose whole final message is
one of `silentTurns.texts` or that called one of `silentTurns.tools` (per-follow,
unioned with the daemon `follow.silentTurns` lists). Questions, errors,
awaiting-input turns and PR events are never hidden by this.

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

`untilExit` (default true for a `sessionIds` selector) ends the follow once all
those sessions ended and the last digest went out; it has no effect for
`all`, `cwdPrefix` or `boardId`. `expiresAt` defaults to 7 days, and an upsert
by `key` that omits it keeps the old one.

`task-burst` is an opt-in event (not in the default list): the runtime emits it
when tasks are created abnormally fast (a new board, or a rate above the
`defaults.tasks.burst` thresholds), and a follow without a `boardId` selector
receives it for every board. `permanent: true` makes a follow never expire and
keeps it when its follower is archived, replaced or forgotten: it is re-pointed
at the live successor if there is one, otherwise it stays in place and its
digests are parked in `follows-parked.jsonl` until a session takes over. Only
the operator and its delegates (`defaults.tasks.operatorDelegates`) may set it.
