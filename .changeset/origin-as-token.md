---
"@agentproto/runtime": minor
---

New setting `defaults.identity.originAsToken` (`"allow"` by default, nothing changes): `"refuse"` stops an allowed `Origin`, or a same-origin read from a daemon page, from standing in for the daemon token on the browser-facing routes (`/sessions` writes, the routes under the write gate, protected reads and the terminal upgrade). A valid operator proof or paired-device proof is accepted in their place (a session proof is not), and a widget token (`?et=`) is still accepted and counted apart; that token comes from reading an MCP resource, which `local_read` of `anonymousOperator` governs, so the two settings go together. `Origin` keeps its other role, refusing a foreign page. Only a call carrying the operator proof can change the key, and a file the daemon cannot read never opens what was closed.

`GET /identity` shows the setting and `acceptedWithoutToken`: per path (`token`, `proof`, `origin`, `same_origin`, `widget`), the calls accepted and the route templates they went through (at most 64 labels per path). While the setting is closed, a request that carries a proof waits for its whole body (up to the held-body limit) before its route runs.
