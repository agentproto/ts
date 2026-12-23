---
"@agentproto/runtime": patch
---

Read the sandbox ledger once per session-registry read instead of once per sandbox row. `list()` and `listSummaries()` used to read and parse `sandboxes.json` again for every remote row, which blocked the daemon's event loop for one to two seconds per call on a host with many boxes.
