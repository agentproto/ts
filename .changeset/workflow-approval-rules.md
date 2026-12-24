---
"@agentproto/runtime": minor
---

A written rule now applies to a workflow approval step (`workflow:<workflow>/<step>`): only an `allow` rule that names a workflow target approves a step (a broad `allow` never does), a `deny` rejects it, and an `ask` names its responders, enforced on the request and on `workflow_escalation_resolve`, where, once a rule applies to the step, the session that launched the run can never approve its own step (a step no rule applies to behaves as before).
