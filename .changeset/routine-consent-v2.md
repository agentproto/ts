---
"@agentproto/runtime": patch
---

Routine consent: the fingerprint moves to `v2:` and also covers the trigger identity (`identity`, else the one the host derives); a stored `v1:` consent that still matches is upgraded in place without switching the routine off, and a `v1:` fingerprint passed to `routine_set_enabled` is refused as stale (409 on REST). An app routine a person switched on is now bound to its schedule, target, identity and workflow file like an agent routine: an app update that changes one switches it back off and removes its cron job; an existing app consent is bound on the next reconcile and stays on. `enabled: false` in a routine's file pauses an agent or app routine without erasing its consent. A card's `routines` and `workflows` entry `{ ref: "./…" }` is read as a path, with the same confinement to the card's folder.
