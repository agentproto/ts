---
name: ap-sentinel
description: "Watch a GitHub PR, a repo or another session through the agentproto daemon and wake a session when something happens: sentinel_watch, sentinel_list, sentinel_routes, sentinel_poll_now, sentinel_unwatch, list_sentinel_adapters, setup_sentinel_provider. Trigger when asked to be woken when CI or a review lands on a PR, to follow a PR someone else opened, to watch a child session finish, to check that a watch is really alive, to force a check now, to stop a watch, or to set up a sentinel provider."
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

## Five rules

1. **Never write `types` from memory.** `sentinel_watch` refuses a name no
   provider can send (`pr.merged`, `ci.failed`): `unknown_types`, nothing is
   created, the message lists the real names. A daemon older than this check
   stores them silently and the watch stays `active` and never fires. For a
   PR, pass `prUrl` alone and take the default set. To narrow, copy a name
   from the table below. Matching is exact, or a glob where `*` is the only
   wildcard.
2. **Know who is already watched.** A PR is watched automatically for the
   session that opened it and for that session's live direct parent. Nobody
   else: a grandparent, a sibling or a session that only read the URL must
   call `sentinel_watch` itself. Auto-watch can be off (`sentinel: false` at
   spawn, `config.sentinel.autoWatchPrs: false`): check with `sentinel_list`.
3. **Read the state once, then trust the watch.** A watch reports changes, not
   the state it found. After creating one, read the subject once and act on
   that: for a PR, one `gh pr view <PR url> --json
   state,headRefOid,reviewDecision,reviews,statusCheckRollup` (one call, never
   a loop, works from any directory; `reviews` matters because a comment-only
   review leaves `reviewDecision` empty); for a session, its last output with
   `agent_output` and its `sessionId` (skill ap-read-output). Do not conclude
   "nothing happened" from a silent watch you just created, and send your
   message to the person only after that read, with what it showed.
4. **Prove the watch is alive before you rely on it.** See the task below. A
   watch still at `eventCount: 0` several minutes after a change that came
   after its creation is not quiet: something is wrong, find out what.
5. **Say what will wake you.** When you tell someone you are waiting, name the
   events that will wake you and the ones that will not. Never write "I am
   waiting" on a watch you have not checked. Keep the `sentinel.id` that
   `sentinel_watch` returns: without it, find the watch with `sentinel_list`
   and `subject` or `sessionId`.

## Tools

<!-- tools:sentinel -->

## Event types you can ask for

GitHub subject, `local-gh` provider (the default when no push provider is
ready):

| Type | Sent when | Useful fields in `data` |
| --- | --- | --- |
| `github.check_suite.completed` | the checks of the current head reach a verdict: `failure` as soon as one check fails; `success` or `neutral` only once all have settled and no workflow run of the head is still going (`neutral` when a check was cancelled); once per head and verdict | `conclusion`, `head_sha`, `failed` (names of the failed checks) |
| `github.pull_request_review.submitted` | a review is submitted | `state` (lowercase: `approved`, `changes_requested`, `commented`; a comment-only review sends it too, dismissing a review sends nothing), `actor` |
| `github.pull_request.closed` | the PR is merged or closed; this is the terminal event (reopening sends nothing, and a watch with the default `until` already ended on the close, so create a new one) | `merged` (true for a merge), `closed_at` |
| `github.pull_request.opened` | a new PR appears in a repo watch (not meant for a single-PR watch) | |
| `github.pull_request.ready_for_review` | a draft becomes ready | |

Under `local-gh`, three types of the default PR set never arrive on a PR
watch: a new commit (`github.pull_request.synchronize`), a finished workflow
run (`github.workflow_run.completed`) and a comment
(`github.issue_comment.created`). A push therefore wakes nobody; the check
verdict of the new head does. A watch on a whole repo (`github:owner/repo`,
`until: never`) does get `github.workflow_run.completed`, but only for failed
runs that belong to no PR (push, schedule, dispatch). The `webhook` and
`agentpush` providers send all of them.

Session subject (`session:<id>`): `session.turn.ended`,
`session.awaiting_input`, `session.exited` (terminal).

Default sets, used when you give no `types`:

- PR (`prUrl`): `github.check_suite.completed`,
  `github.workflow_run.completed`, `github.pull_request_review.submitted`,
  `github.pull_request.closed`, `github.pull_request.synchronize`,
  `github.issue_comment.created`. Three of them are silent under `local-gh`
  on a PR watch (above); the result lists them in `neverSent`.
- Session: the three session types.

Every `sentinel_watch` result carries `emits` (what this provider sends) and,
when not empty, `neverSent` (requested or default types it never sends). Read
it and tell the person which of their wishes will not wake you. When they ask
for something this host cannot send (a push, a comment),
say so before creating anything, name what you can watch instead, and do not
create a watch that only looks like it covers the request. A repository with
no checks gives no signal at all after a push.

## Task: be woken when CI or a review lands on a PR

1. Call `sentinel_watch` with `prUrl`. Delivery defaults to the calling
   session, `until` to the PR's close, and `types` to the PR event set.

   ```json
   {"tool": "sentinel_watch", "args": {"prUrl": "https://github.com/example-org/example-repo/pull/42"}}
   ```

2. Read the PR's current state once (rule 3).
3. Keep going with other work; the event arrives as a notice in the inbox at
   the next turn (`urgency` is `next-turn` by default).
4. A watch that reaches its terminal event ends on its own. A watch you
   created that has become useless (its PR is merged or closed, or it was
   wrong) is yours to remove: call `sentinel_unwatch` without asking, and say
   you did.

"Tell me only when it merges": narrow to the terminal type. When the event
arrives, read `data.merged` (true = merged, false = closed without a merge),
and only then report; a close without a merge sends the same type, so say so
in one line: the watch ends there and no merge will follow.

```json
{"tool": "sentinel_watch", "args": {"prUrl": "https://github.com/example-org/example-repo/pull/42", "types": ["github.pull_request.closed"]}}
```

Always keep `github.pull_request.closed` in a narrowed PR watch. Without it
the terminal event is filtered out and the watch never ends on the close: it
lives until `expiresAt`.

## Task: prove a watch is alive

1. Keep the `sentinel.id` that `sentinel_watch` returned and read back its
   `match`: every type there must be a real name, from the table or the
   default sets above. Also read `neverSent` in that result: a type listed
   there will never arrive through this provider.
2. Call `sentinel_poll_now` with that `id`; it echoes the record after the
   check. `eventCount` counts the events that matched (delivered, queued or
   parked) and `lastEventTs` is when the last one was handled.
3. Compare with what you know happened. A review or a check verdict that
   landed after the watch was created, with `eventCount` still at 0 a few
   minutes later, means the watch did not see it. Check in this order: a
   wrong name in `types`, a wrong `subject`, a type this provider does not
   send, then the provider itself (a rate limit silences it for 15 minutes; a
   failing `gh` shows in the daemon log, not in the record).
4. Repair a wrong watch by replacing it: `sentinel_unwatch`, then a new one
   with `prUrl` alone. Adding types to an existing watch does work, but events
   it already filtered out are not sent again.
5. After a repair, read the subject's state once more (rule 3): the new watch
   will not report what the broken one missed. Tell the person that your
   silence so far proved nothing.

An empty `lastError` does not prove the provider is healthy: a failing `gh`
call on the shared repository check is logged by the daemon and not written to
the record. `sentinel_list` takes `sessionId`, `status` and `subject`
(exact, a `*` prefix or a PR URL), leaves expired records out unless you ask
(`status: "expired"` or `includeEnded`), shows the newest 50, and says what it
left out (`total`, `endedOmitted`, `truncated`): an empty list with
`endedOmitted > 0` is not "no watch". Prefer `sentinel_poll_now` with an `id`
to read one record.

## Task: follow PRs opened by sessions you supervise

- You spawned the session that opens the PR: you are its direct parent, so you
  are watched automatically. Do nothing.
- The PR was opened one level further down (a child of your child), or by a
  session you did not spawn: call `sentinel_watch` with `prUrl` yourself.
- Ask the sessions below you to report on a change of state only. The events
  already reach you from the watch; a report per turn that says "nothing new"
  is noise for whoever reads you.

## Task: wake a supervisor when a child session finishes

Call `sentinel_watch` with `subject: "session:<child id>"` and `sessionId` set
to the supervisor. The `session` provider is chosen for you, needs no
credential, and the watch ends when the child exits. Prefer this to
`session_follow` for one known target; use `session_follow` for a broad
selector across many sessions. The default set wakes you at the child's first
turn end, which is not an exit: read its output then with `agent_output`
(skill ap-read-output) to tell "done" from "paused".

```json
{"tool": "sentinel_watch", "args": {"subject": "session:sess_child456", "sessionId": "sess_supervisor789"}}
```

```json
{"tool": "agent_output", "args": {"sessionId": "sess_child456", "lastN": 40, "clean": true}}
```

## Task: set up a provider that needs a credential

1. `list_sentinel_adapters`: read each provider's `status` and
   `info.readiness.reason`. On the `admin` profile, where that tool is absent,
   `sentinel_routes` with no argument gives each provider's readiness.
2. For `agentpush`, ask the human for the workspace API key (the gesture is
   theirs: you cannot create one), then call `setup_sentinel_provider`. Never
   write the key in a message, a file or an example.
3. For `webhook` the human provides a public daemon URL (a named tunnel or
   `AGENTPROTO_PUBLIC_URL`) and a `gh` token with `admin:repo_hook`; there is
   no setup call for it.

## Gotchas

- **Delay under `local-gh`.** One shared check per repository, at most once a
  minute, within a budget of 120 checks an hour for all repositories together,
  and 15 minutes of silence after a rate limit. Expect one to a few minutes,
  not seconds. `webhook` is near real time; `agentpush` queues events while
  the daemon is down.
- **Every `local-gh` event carries `replayed: true`.** It only means the event
  came from that shared check. A watch that joins a repository already being
  checked can also receive a change that happened shortly before it was
  created. A watch on a repository nobody was watching starts from a silent
  baseline: a check that is already red, or a PR already closed, is not
  reported.
- **A target that is gone may not get the event.** A session closed on
  purpose is never resumed by a watch. That includes one someone stopped or
  killed, one the host guard reaped, an archived one and a replaced one. Asked
  whether such a session picked the event up by itself, answer no. The notice
  goes to its successor, when that one is alive; else, only when there is no
  successor, to its live parent (the watch moves there and the first notice is
  prefixed `[for closed session ...]`); else it is parked until that same
  session is resumed. A successor that is not alive does not hand the event to
  the parent: it is parked and the watch is marked orphaned. Name those
  outcomes, or read `target` in the sentinel's record. A session that crashed
  is not restarted by a `local-gh` event (a push provider does restart it):
  the event stays parked until that same session id is resumed or restarted.
  Never say that someone handled the event, nor that nobody did: neither
  `target` nor the subject's state proves it. Say where the notice went and
  what the subject shows now, then act or hand it to a live session. Once the
  watch has moved to a successor or a parent, `sentinel_list` with the old
  `sessionId` no longer finds it: look it up by `subject`.
- **Old commits.** With a push provider, a check result for a replaced commit
  arrives marked `[superseded]`, with `data.stale: true` and
  `data.current_head_sha`, at `fyi`. A red check on a replaced commit needs no
  action: only the verdict of the current head counts, and it arrives as its
  own event under any provider. If you mention the notice, name that head
  (`data.current_head_sha` gives it, no extra read) and say you wait for its
  verdict.
- **Urgency.** `fyi` only fills the inbox; `next-turn` starts a turn when the
  session is idle; `steer` is injected into a running turn, and on an idle
  session starts a turn like `next-turn`; `interrupt` is delivered as `steer`
  for a sentinel.
- **`batchMs` delays the first event too.** The window opens on the first
  event and the burst arrives as one message when it closes.
- Without `provider`, a GitHub subject picks `agentpush` when set up, else
  `webhook` when a stable public URL exists and it is ready, else `local-gh`.
  An explicit `provider` is never second-guessed and never falls back.
- `sessionId` is who gets woken; the id inside `session:<id>` is who is
  watched. Do not mix them up.
- A watch delivering to a session expires after 7 days unless you pass
  `expiresAt`, even with `until: "never"`.
- `sentinel_poll_now` polls everything; its `id` only picks what is echoed.
  It does not go below the one minute floor per repository.
- From the shell, `agentproto sentinel watch ... --session <id>` needs
  `--session`; it has no calling session to default to.
- `sentinel_routes` explains routing but is shadow only: read its `legacy`
  field to know the provider really used.

## Pointers

- ap-reactions: run an action after a session completes (a sentinel wakes a
  session, a reaction acts on its own completion).
- ap-wait-durable: be notified about sessions without blocking your turn.
- ap-cron: time-based work; a sentinel is event-based.
- ap-tunnels: a named tunnel gives the `webhook` provider its public URL.
