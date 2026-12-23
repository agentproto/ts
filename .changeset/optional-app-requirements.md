---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

`requires.apps` entries accept `optional: true`. An absent optional provider no longer blocks anything: install and `app_apply` pass, `app_unapply` of the provider is not refused, and the entry is not listed in `unmetRequires`. A present optional provider grants its `tools` and `workflows` like a required one, including when it is installed after the consumer. A present optional provider outside its `version` range grants nothing and is listed in `unmetRequires` with `optional: true`.
