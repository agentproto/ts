---
"@agentproto/runtime": patch
---

The daemon log now says why an app service died. Each unexpected exit, of a keep-alive or an on-demand service, is reported with its exit code or signal and the last lines the process wrote to stderr (at most 20 lines, secrets masked), and the "gave up" message names the last exit. A service that receives credentials still has none of its output in the log, only the exit code or signal.
