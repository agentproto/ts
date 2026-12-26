---
"@agentproto/cli": patch
---

The stage board answers a parked approval with the run id that `workflow_escalation_resolve` requires, so Approve is no longer refused. A row without a run id sends nothing and says so. A refusal and a lost answer show two different messages, the status is read again after both, and the buttons are off while the call is in flight. An unreadable status keeps the rows already shown and says it could not be read. Who is deciding is an inline field (default "human") instead of a prompt, which a sandboxed page cannot open. A new Reject button asks for a note and sends `approved: false` with it; the rejection goes to the approval the form was opened on, the form closes if that approval is no longer waiting, and the board is not redrawn while a note or the name field is being typed in.
