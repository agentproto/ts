---
name: ap-sentinel
description: "Watch a GitHub PR, a repo or another session through the agentproto daemon and wake a session when something happens: sentinel_watch, sentinel_list, sentinel_routes, sentinel_poll_now, sentinel_unwatch, list_sentinel_adapters, setup_sentinel_provider. Trigger when asked to be woken when CI or a review lands on a PR, to watch a child session finish, to force a check now, to stop a watch, or to set up a sentinel provider."
---

# ap-sentinel

## MCP profile: admin and full

`sentinel_watch`, `sentinel_list`, `sentinel_routes`, `sentinel_unwatch`,
`sentinel_poll_now` and `setup_sentinel_provider` are on the `admin` MCP
profile (and `full`). `list_sentinel_adapters` is on `full` only. In a
session narrowed to `core`, `orchestrator` or `apps` they are not in
`tools/list`, so a call fails before reaching the daemon.

A sentinel is a persisted watch: events that match it are delivered as a
message into a session's inbox, and the watch ends on its own `until`.

## Tools

<!-- tools:sentinel -->

## Task: be woken when CI or a review lands on a PR

1. Call `sentinel_watch` with `prUrl`. Delivery defaults to the calling
   session, `until` to the PR's close, and `types` to the PR event set.
2. Keep going with other work; the event arrives as a notice in the inbox at
   the next turn (`urgency` is `next-turn` by default).
3. If you think an event was missed, call `sentinel_poll_now`, then
   `sentinel_list` and read `eventCount` and `lastError`.
4. When you no longer care, call `sentinel_unwatch`.

## Task: wake a supervisor when a child session finishes

Call `sentinel_watch` with `subject: "session:<child id>"` and `sessionId` set
to the supervisor. The `session` provider is chosen for you, needs no
credential, and the watch ends when the child exits. Prefer this to
`session_follow` for one known target; use `session_follow` for a broad
selector across many sessions.

## Task: set up a provider that needs a credential

1. `list_sentinel_adapters`: read each provider's `status` and
   `info.readiness.reason`.
2. For `agentpush`, ask the human for the workspace API key (the gesture is
   theirs: you cannot create one), then call `setup_sentinel_provider`. Never
   write the key in a message, a file or an example.
3. For `webhook` the human provides a public daemon URL (a named tunnel or
   `AGENTPROTO_PUBLIC_URL`) and a `gh` token with `admin:repo_hook`; there is
   no setup call for it.

## Gotchas

- `local-gh` polls about every 15 to 60 seconds, needs only the host's
  authenticated `gh`, and does not see issue comments. `webhook` is near
  real time; `agentpush` queues events while the daemon is down.
- Without `provider`, a GitHub subject picks `agentpush` when set up, else
  `webhook` when a stable public URL exists and it is ready, else `local-gh`.
  An explicit `provider` is never second-guessed and never falls back.
- `sessionId` is who gets woken; the id inside `session:<id>` is who is
  watched. Do not mix them up.
- A watch delivering to a session expires after 7 days unless you pass
  `expiresAt`, even with `until: "never"`.
- `sentinel_poll_now` polls everything; its `id` only picks what is echoed.
- From the shell, `agentproto sentinel watch ... --session <id>` needs
  `--session`; it has no calling session to default to.
- `sentinel_routes` explains routing but is shadow only: read its `legacy`
  field to know the provider really used.

## Pointers

- ap-reactions: run an action after a session completes (a sentinel wakes a
  session, a reaction acts on its own completion).
- ap-cron: time-based work; a sentinel is event-based.
- ap-tunnels: a named tunnel gives the `webhook` provider its public URL.
