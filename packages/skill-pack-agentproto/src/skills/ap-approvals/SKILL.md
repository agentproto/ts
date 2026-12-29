---
name: ap-approvals
description: "Ask a human to approve an irreversible action through the agentproto daemon: approval_request pins the exact payload, approval_wait blocks for the answer, approval_consume proves it before you act, approval_cancel withdraws a pending request. Trigger before sending, spending, publishing or deleting anything a human must okay first, or when a request is pending, denied, expired, or its payload no longer matches."
---

# ap-approvals

## MCP profile: full only

`approval_request`, `approval_get`, `approval_wait`, `approval_consume` and
`approval_cancel` exist only on the daemon's `full` MCP profile. In a session
narrowed to `core`, `orchestrator`, `apps` or `admin` they are not in
`tools/list`, so a call fails before reaching the daemon. If an approval tool
is "missing", check the profile of the connection that is asking.

## The human gesture is the decision

No tool here can approve or deny. The decision is made by a human, through a
channel the daemon declared on the request: a click on the approval card
(Approve or Deny) in an MCP Apps host, a messaging adapter the operator
enabled, or an approval link opened by a listed human. You raise the request,
wait, and act only on what the human decided. Never try to decide it yourself
or route around the gate.

## Tools

<!-- tools:approvals -->

## Task: gate an irreversible action

1. Build the final payload first: everything the action will run with
   (recipient, amount, body). The payload is frozen by its digest (sha256 of
   its canonical JSON); a later change to any value is a different payload.
2. `approval_request` with that payload, a one-line `title` and a `preview` a
   human can read. Keep the `id`. Add `wake: true` if the daemon should
   re-prompt this session on the decision instead of you polling.
3. Loop on `approval_wait` with the `id`. Each call blocks at most 45 seconds
   and returns the record either way: read `status`. Keep looping while it is
   `pending`.
4. `approved`: call `approval_consume` with the same `id` and the same
   payload, then run the action only if it succeeded. `denied`, `expired` or
   `cancelled`: stop, tell the user, and do not retry the action. Raise a new
   request only if the user asks.

## Task: replace a pending request

Raise the new request first, then `approval_cancel` the old one with
`supersedeBy` set to the new `id`. Do this when the payload has to change:
an approved request cannot be edited, and a changed payload fails to consume.

## Gotchas

- Consume means: same payload, same requester, once. A mismatch returns
  `payload_mismatch` and leaves the approval approved, so you can retry with
  the right payload; a second consume returns `approval_already_consumed`.
  A session may consume only what it requested itself.
- Tool failures come back as a result with an `error` field (for example
  `not_requester`, `approval_pending`, `approval_denied`, `approval_cancelled`,
  `approval_expired`, `approval_not_approved`), not as a thrown error. Check
  for it before acting.
- `approval_wait` takes `timeoutMs` from 0 to 45,000 (default 45,000). To
  wait longer, call it again. A timed-out call returns the record still
  `pending`.
- Set `expiresAt` when the human may be slow: a request still `pending` past
  it turns `expired` the next time anything reads it. Expiry only bounds a
  pending request; once approved, an approval stays consumable until it is
  consumed, so check yourself that the action is still wanted.
- Cancel works only on a request you raised and only while it is `pending`.
  It is not a decision, signs nothing, and closes the cards already sent.
- `title` and `preview` are for display and are not part of the digest. Put
  anything the action depends on in `payload`.
- A payload given as a string that is valid JSON is parsed before hashing, so
  `"{\"a\":1}"` and `{"a":1}` are the same payload.
- Never echo credentials in `preview` or `payload`: both are stored on disk and
  shown to the human.
- The rules the human reads in the approvals panel are opened with the
  operator's own command, `agentproto approvals panel`. It is the human's: run
  from a session it refuses, and no tool gives a session that read.
- A request to change the rules (`approval_rules_propose`, or one the panel sent) is answered by the owner on the phone, or by the operator with
  `agentproto approvals confirm <id>`, which shows all of it and asks at the keyboard. No tool and no session can answer it: do not try, wait for the answer.

## Pointers

- agentproto: daemon overview and MCP profiles.
- ap-tasks: task board; a request's `taskId` is recorded but this lane never
  reads or writes the task ledger.
- ap-transmit: outbound messages, a common thing to gate.
