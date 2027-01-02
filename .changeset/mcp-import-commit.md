---
"@agentproto/runtime": minor
---

Add `POST /mcps/imports/commit`, off by the same `approvals.mcpImportProposals` setting as the proposal route: only the caller that proposed the import (operator or the same daemon session) may commit it, once, through the approvals engine and the owner's in-memory presence. The tools and their read-only mention are listed again from the server and compared with the approved content before anything is written; named secret values are read only from that request's keychain namespace and never shown or logged; an alias collision is re-checked; and `imported-mcps.json` is written once, after every check, or not at all.
