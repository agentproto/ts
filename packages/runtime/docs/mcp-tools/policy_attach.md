# policy_attach

Attach a completion policy to a running session or a fan-in group. When the
watched session emits turn-end — or, for a group, once EVERY member has
finished its turn — an optional gate runs (exit 0 = pass). The result is emitted
as `policy:passed` or `policy:failed` on the event bus (readable via
`session_events_poll`).

A policy may declare `next` to chain another policy when it completes (DAG).
Returns the `policyId` immediately.

## gate

A shell gate (`{ command, args?, cwd?, timeoutMs? }`, exit 0 = pass) or a
judge-agent gate (`{ judge: { harness, prompt, model?, timeoutMs? } }`). Absent
→ passes immediately after turn-end.

## commit

With `then:"commit"`, stage the explicit literal `commit.paths` and commit on
the host (never `-A`, never push). `requireHumanAck` defaults true: the green
gate parks in awaiting-ack and the commit runs only on
`policy_ack(approve:true)`.

## onFail

On gate failure: re-prompt the session up to `maxRetries` (default 2) then
block. The session must still be running to receive a nudge.

## next

A full completion policy (recursive) attached automatically when THIS policy
reaches done. It watches the sessions named in its own spec.
