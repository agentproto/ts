---
"@agentproto/runtime": patch
---

The text of a workflow approval step is shown with credential-shaped spans masked (`[redacted]`) on the approval card and its preview, in `workflow_status`, the run's awaiting-approval record (also for a step parked before this change, from the first read after a restart), the `workflow:approval-requested` event and the message sent to the launching session. The agreement stays tied to the run, the step and the approval, not to the displayed text, so two steps whose texts differ only by a token remain two distinct requests.
