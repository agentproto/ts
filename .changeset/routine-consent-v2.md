---
"@agentproto/runtime": minor
---

Routine consent: the fingerprint moves to `v2:` and also covers the trigger identity (`identity`, else the one the host derives); a stored `v1:` consent that still matches is upgraded in place without switching the routine off, and a `v1:` fingerprint passed to `routine_set_enabled` is refused as stale (409 on REST). Downgrade note: a daemon of the `v1:` format reads every `v2:` consent as changed, so downgrading switches every agent routine off; each must be switched on again.

An app routine a person switched on is now bound to its schedule, target, identity and workflow file like an agent routine: an app update that changes one switches it back off and removes its cron job; an existing app consent is bound on the next reconcile and stays on, unless its target does not resolve then (it goes off until a person switches it on again, so nothing unreviewed is bound). A routine an app drops while it is switched on keeps its binding, so the same id re-added with other content is switched off. Switching an app routine on is refused while its routine file cannot be read (`not found`) or its target does not resolve (422 on REST), and `routine_trigger` now refuses an app routine that is off or was revoked. The consent of an uninstalled app's routine is forgotten.

`enabled: false` in a routine's file pauses an agent or app routine without erasing its consent; `routine_list` shows `pausedByFile: true`. Behaviour change for app routines: this field was ignored before, so an app that ships a routine with `enabled: false` now keeps it paused even once a person switches it on.

A card's `routines` and `workflows` entry `{ ref: "./…" }` is read as a path, with the same confinement to the card's folder.
