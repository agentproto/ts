---
"@agentproto/runtime": patch
---

One function now says who a caller is for every decision keyed on an agent: the operator reference the daemon fixed when it launched the session, or "not identified".

It reads the sessions registry only, never a label, an HTTP name or a tool argument. The shared `claude-desktop` name, a Claude Desktop conversation row and a session launched without an operator are not identified. The same function now feeds the identity copied on each approval request (`originOperator`, set only when the request was opened by a session the daemon identified; a session merely named over `POST /approvals` gives a separate `declaredOperator`, a hint that is never a right and still blocks answering for oneself), the Bureau approval bridge, the delegated-decision caller and the check that a launcher may name only its own operator for a child. A label stamped on an external row no longer counts as an agent identity. An `approval_request` with `wake: true` from the shared `claude-desktop` name no longer stores a wake target, and the answer says `wakeSet: false`; a call carrying the proven `cc:<id>` keeps its wake.
