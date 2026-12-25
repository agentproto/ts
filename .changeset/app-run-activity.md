---
"@agentproto/runtime": minor
---

`app_status` now says whether the work of an `app_run` is over: `activity: {state: "busy" | "waiting" | "succeeded" | "error", reason?, message?}`, for the run and for each session. `status` is unchanged and follows the session process, which stays open after the agent answered, so a finished run could read `running` indefinitely; an app that shows a launch's progress should read `activity.state`. The A2A gateway uses the same rule, so a task no longer completes while a sub-agent, a queued prompt or an automatic retry is pending.
