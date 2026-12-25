---
"@agentproto/runtime": patch
---

`POST /tools/<name>` and `agentproto call` now give each `app_call` error code an explicit kind: `caller-not-installed`, `not-declared` and `workflow-not-exposed` are refusals (403), `provider-not-installed` is not found (404), `version-mismatch` is a conflict (409); they were all failures (500). A code in the `<tool> failed [<code>]: ...` text form may now be spelled with `-` (`[label-in-use]`), as everywhere else.
