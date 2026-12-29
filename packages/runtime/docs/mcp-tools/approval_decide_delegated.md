# approval_decide_delegated

Decide a pending approval as an agent the operator delegated to, under the
session's own attested identity. Available only on a connection whose profile
includes `delegate` (`?profile=delegate` or `defaults.mcp.profile`); the default
and `full` surfaces never register it.

The request must still be `pending`, its current approver must accept this
caller (`approver: "agent"` or `"any"`, or the caller is a member of the joint
group now being asked), and the session's launch operator must hold an
`approval:decide` grant covering the request's target. The caller must be
proven by its own session token and is never an argument. An approve is signed
as `agent:<operator>`; a session can never decide a request opened by itself
or by another session of its own operator.

## id

The approval id (`apr_...`) returned by `approval_request` or read from
`approval_list` / `approval_get`.

## verdict

- `approve` — decide yes; recorded as a delegated agent decision (`by:
  "delegated:<operator>"`, channel `delegate`).
- `deny` — decide no.
- `decline` — you do not know: the request stays `pending` and moves to the
  next responder in sequence (audit `approval.declined`).

## reason

Optional free text (at most 500 characters) recorded with the decision.

## Refusals

Errors carry `{ error, message }` with one of these stable codes:

- `not_delegated` — the caller is not proven by its own session token, has no
  attested launch operator, or no `approval:decide` grant covers this target.
- `human_only` — the request may only be decided by a human.
- `personal_only` — the request asks for the owner in person.
- `not_pending` — the request is no longer pending (already decided, expired,
  cancelled, or the caller's turn is over).
