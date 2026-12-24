---
"@agentproto/workflow-runtime": minor
"@agentproto/runtime": minor
---

A workflow can declare the card of an approval step in `metadata.agentproto.approvalCards.<step>` (the shape of a tool's `agentproto.approvalCard`, plus `args` for the values, written like `prompt`). `workflow-runtime` renders the values with the run's bindings and hands them to the host as `ApprovalStep.card` and `ApprovalRequest.card` (with `omitted` counting the values it did not hand over), and `CompileWorkflowOptions.onWarn` receives one line when a declaration names a step that is not an approval step. The daemon adds the declared lines to the request's card without replacing its own: every declared line carries the prefix "From the workflow: ", a value is printed as text and never interpreted, token-shaped text is hidden, nothing is cut or left out without saying so, a reference that does not resolve shows "value not available", and one keyed fingerprint of the whole card (values taken whole) is pinned in the request's payload. A workflow with no declaration opens the same request as before.
