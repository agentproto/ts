---
"@agentproto/runtime": patch
---

Make one-row session reads cost one row. The registry's `get()` now builds the `waitingOn` index and the busy-descendant rollup for that row only, instead of for every session, which made loops over `get()` quadratic. The activity projector now re-projects only the sessions an event names (through `registry.get()`), instead of running a full registry `list()` on every session event.
