---
"@agentproto/runtime": minor
"@agentproto/workflow-runtime": minor
---

A workflow `approval` step opens a request in the approvals engine next to the parked run: the same answer can come from the request or from `workflow_escalation_resolve`, the first one wins, and a restart closes the request (`host-restart`). Two approval steps parked at once keep separate entries (answered by `approvalId`), and `ApprovalRequest` now names the workflow that contains the step, so a sub-workflow step is no longer attributed to its parent.

Breaking type change: `workflowId` is now a required field of `ApprovalRequest` (`@agentproto/workflow-runtime`): code that builds an `ApprovalRequest` by hand must set it. Code that only receives one is unaffected.
