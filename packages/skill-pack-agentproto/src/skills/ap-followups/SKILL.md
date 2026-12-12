---
name: ap-followups
description: "Record what you owe at a date, or what you need from a human, in the agentproto daemon's follow-up ledger, owned by your agent identity and not by your session: followup_open (commitment or wait), followup_redate, followup_close with evidence, followup_list, followup_get. Trigger when you are about to promise \"I'll come back to this\", need a human answer kept visible, are woken by a due notice, must push a date, or must close a commitment with proof."
---

# ap-followups

A follow-up is a durable record: who owes what to whom, by when, and what
closes it. Two kinds:

- **commitment**: you owe an act. The daemon holds the date and wakes your
  agent identity when it is due, whether a session of yours is alive or not.
- **wait**: you need an answer from a human. The daemon keeps it in that
  human's queue and presents it again on the host's rhythm. An unanswered
  wait is never an approval.

The conduct around these records (when to promise, when to ask, how to close
the loop) is in the `proactivity` skill. This skill is the mechanics.

## Tools

<!-- tools:followups -->

## Task: promise something for later

Record it in the same turn you say it.

```json
{"tool": "followup_open", "args": {"kind": "commitment", "title": "Re-check the staging deployment and report the status code", "dueIn": "PT4H", "dedupeKey": "recheck-staging"}}
```

Keep the returned `id` and name it in your reply. Use `dueIn` (a duration
resolved by the daemon clock) rather than writing the current time yourself.
A `dedupeKey` makes a retry return the same record instead of a duplicate.

## Task: act when another follow-up closes

"Once the executor's report is in, I'll review it": make the review due when
that record closes, with a deadline in case it never does.

```json
{"tool": "followup_open", "args": {"kind": "commitment", "title": "Review the executor's report", "afterFollowupClosed": "fu_example", "dueIn": "P1D"}}
```

## Task: ask a human a question that is not an approval

```json
{"tool": "followup_open", "args": {"kind": "wait", "title": "Which plan for the migration?", "options": [{"id": "a", "label": "Plan A, one window"}, {"id": "b", "label": "Plan B, in steps"}], "recommended": "b", "ifUnanswered": "the migration stays unscheduled"}}
```

`ifUnanswered` is a state of the world, never an act you will take. Approvals
you raise are recorded as waits by the daemon on their own: do not open a
second wait for them.

## Task: you were woken by a due notice

The notice arrives in your prompt with the record and its history. End the
turn with a state change:

- done: close it `kept` with evidence;
- needs more time for a real reason: push it once;
- no longer needed: close it `released` with the reason;
- will not happen: close it `broken` with the reason.

A wake that leaves the record unchanged is counted as idle; repeated idle
wakes escalate the commitment. If the notice is flagged late (the host was
down), re-check that the commitment still makes sense before acting.

```json
{"tool": "followup_close", "args": {"id": "fu_example", "outcome": "kept", "evidence": [{"kind": "url", "ref": "https://github.com/example/repo/pull/42"}]}}
```

```json
{"tool": "followup_redate", "args": {"id": "fu_example", "dueIn": "P1D", "reason": "The provider's report for yesterday is published tomorrow morning"}}
```

## Gotchas

- Re-dates are bounded over the commitment's lineage: closing and reopening the
  same promise does not reset the count. Past the bound, close it.
- You cannot close a wait as answered: only the human can. Withdraw a question
  you no longer need answered; cancel an approval instead of closing its wait.
- A session with no operator-assigned agent identity cannot own a follow-up.
- Answers reach you in the prompt of the session the daemon wakes for you, not
  in a file: read them there.
