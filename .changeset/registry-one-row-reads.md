---
"@agentproto/runtime": patch
---

Make one-row session reads cost one row. The registry's `get()` now builds the `waitingOn` index for that row only, instead of naming every session and resolving every agent label, which made loops over `get()` quadratic. Its busy-descendant rollup keeps that row's entry only and no longer copies every row into maps (it still reads each row's busy flag once). The activity projector now re-projects only the sessions an event names (through `registry.get()`), instead of running a full registry `list()` on every session event.
