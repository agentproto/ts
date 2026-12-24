---
"@agentproto/runtime": minor
---

A person can switch an agent card's routine on (`routine_set_enabled`, `POST /routine-defs/:ref/enabled`, by its full `agent:<cardKey>/<id>` name; unknown fields are refused). The daemon stores that consent in `routine-consent.json`, bound to a versioned fingerprint (`v1:`) of the routine's schedule, its target as written and, for a workflow target, the real path and content hash of the workflow file it resolves to (recomputed on every reconcile). If any of them changes, the routine goes back off, its cron is deleted and `routine_list` shows `consentRevoked`; the description does not matter, and a card that disappears and returns unchanged is on again. `routine_list` shows an agent routine's target and fingerprint, and `routine_set_enabled` takes an optional `fingerprint` and refuses a stale one. A switched-on routine gets a cron whose `createdBy` is the new `{ kind: "agent", cardKey, agentId }`, and `routine_trigger` runs only an on agent routine. Cleanup follows the card's state, and the card-path to owner map is now persisted so an unreadable card keeps only its own crons after a restart.

Behaviour changes to note:
- `routine_set_enabled` and `POST /routine-defs/:ref/enabled` are now reserved acts (`host_exec_and_auth`, like `cron_create`): once an operator closes that act, a caller without operator proof is refused, app routines included.
- The `/routine-defs/:id/trigger` route pattern now also accepts a raw `/` in the id (an agent routine's full name).
- An older daemon reading a job store with the new `createdBy` kind drops the field (the scheduler discards a creator kind it does not know); the job itself still loads.
- `POST /routine-defs/:ref/enabled` answers 422 (not 500) when an agent routine's target does not resolve.
