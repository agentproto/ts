---
"@agentproto/sandbox-e2b": minor
"@agentproto/sandbox": patch
---

e2b boxes get a paused retention. A box is created with `lifecycle.onTimeout: "pause"`, so an expired box is parked with its disk and memory instead of being destroyed — and e2b keeps a paused box until it is killed, with no time-to-live of its own, so every abandoned session left one behind forever. Every `"pause"` boot now also sends `lifecycle.pausedRetentionMs`, tunable with `config.pausedRetentionMs`: 7 days by default, so a box resumed within the week still has its state; `null` keeps paused boxes indefinitely, which is e2b's own default and this provider's behaviour before the option existed. The value must be a whole number of seconds inside e2b's bounds, 1 hour to 100 years — anything else fails the boot with the accepted range instead of degrading into "no retention" — and a `config.onTimeout: "kill"` box sends none, since it never pauses. `connect()` does not re-set it: the retention is a create-time property that survives a resume, and e2b restarts its clock each time a run of the box ends, so a reconnected box must not have a setting written onto it by a call that did not create it.
