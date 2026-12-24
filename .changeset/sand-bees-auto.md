---
"@agentproto/runtime": minor
---

A person can switch an agent card's routine on (`routine_set_enabled`, `POST /routine-defs/:ref/enabled`, by its full `agent:<cardKey>/<id>` name; unknown fields are refused). The daemon stores that consent in `routine-consent.json`, bound to a fingerprint of the routine's schedule and target: if the card changes either, the routine goes back off and its cron is deleted (the description does not matter, and a card that disappears and returns unchanged is on again). A switched-on routine gets a cron whose `createdBy` is the new `{ kind: "agent", cardKey, agentId }`, and `routine_trigger` runs only an on agent routine. Cleanup follows the card's state, and the card-path to owner map is now persisted so an unreadable card keeps only its own crons after a restart.

Compatibility: an older daemon reading a job store with this `createdBy` kind drops the field (the scheduler discards a creator kind it does not know); the job itself still loads.
