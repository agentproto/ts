---
"@agentproto/workflow-runtime": minor
"@agentproto/runtime": minor
---

A WORKFLOW.md `approval` step now follows its `on_approve`, `on_reject` and `on_timeout` fields (AIP-15); they were ignored without a warning. `on_approve` and `on_reject` take `next: <later step>` or `next: $end`, which ends the workflow and skips the remaining steps. `on_timeout` takes `cancel`, `continue` or a later step. A value that is not supported is refused when the workflow is loaded, so a workflow that carried one and ran before may now need a fix. An approval step without any of these fields behaves as before: after a rejection or a timeout, the run goes on with the next step.

A run cancelled while its last step is a tolerant `map` (`onError: collect`) now stays cancelled; it used to end as a success.
