---
"@agentproto/runtime": minor
---

An app served on its own origin (`apps.isolated`) is reached from its own address only, through every path that names it. A call from a page of another origin is refused with `app_isolated`; a call with no page behind it needs a proven operator or a proven session. This covers the MCP tools that take an app id, the tools and resources an app exposes, installs, the A2A task route, the `/workflows` and `/approvals` routes, the lists of workflow runs, a routine job of the app and its run history, and the cron events about it. The output of such a job is left out for a caller that may not reach the app. With the list empty nothing changes.
