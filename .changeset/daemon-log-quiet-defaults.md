---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

The daemon log no longer writes a line for every routine call. A `[tool-mode]` line for a tool running on its own `auto` default is written once per tool per process; a mode a user pinned, or one that asks for an approval or a bypass, is still written on every call. A `[tunnel-http]` line is no longer written for a GET answered below 400, in full, in under one second (the pair page's polls of `/sessions`, `/permissions`, `/approvals`); failures, slow or cut-short requests and every non-GET still are. `AGENTPROTO_TUNNEL_HTTP_LOG=all` brings the quiet GETs back for debugging.
