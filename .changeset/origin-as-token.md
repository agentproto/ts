---
"@agentproto/runtime": patch
---

New setting `defaults.identity.originAsToken` (`"allow"` by default, nothing changes): `"refuse"` stops an allowed `Origin`, or a same-origin read from a daemon page, from standing in for the daemon token on the browser-facing routes (`/sessions` writes, the routes under the write gate, protected reads and the terminal upgrade). A valid operator, paired-device or session proof is accepted in their place, and a widget token (`?et=`) is still accepted and counted apart. `Origin` keeps its other role, refusing a foreign page. Only a call carrying the operator proof can change the key, and a file the daemon cannot read never opens what was closed.

`GET /identity` shows the setting and `acceptedWithoutToken`: per path (`token`, `proof`, `origin`, `same_origin`, `widget`), the calls accepted and the route templates they went through (at most 64 labels per path). While the setting is closed, a request that carries a proof waits for its whole body (up to the held-body limit) before its route runs.
