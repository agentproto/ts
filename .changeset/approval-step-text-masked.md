---
"@agentproto/runtime": patch
---

The text of a workflow approval step is shown with credential-shaped spans masked (`[redacted]`) on the approval card and its preview, in `workflow_status`, `workflow_list` and the run's awaiting-approval record, the `workflow:approval-requested` event and the message sent to the launching session. A run saved before this change, in whatever state it is now, is shown masked from its first read after a restart: the text is masked when it is read, and the file of such a run is rewritten only by its next save, never at start. The agreement stays tied to the run, the step and the approval, not to the displayed text, so two steps whose texts differ only by a token remain two distinct requests.
