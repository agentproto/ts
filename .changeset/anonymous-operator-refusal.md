---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add `defaults.identity.anonymousOperator`: by default nothing changes; the operator can list reserved acts that a local call without operator proof may no longer perform. A refused call gets a stable `operator_proof_required` answer (403 over HTTP, an error result for a tool, a refused upgrade for the terminal socket) before anything runs. Only a call that carries the operator proof can change the setting. `GET /identity` shows the active setting and the real refusals per act next to the calls each act would refuse. `daemonFetch` now also signs byte bodies.
