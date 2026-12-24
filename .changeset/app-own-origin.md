---
"@agentproto/runtime": minor
---

An app can be served on its own origin. The operator setting `apps.isolated` (a list of app ids, empty by default) names the apps that get a host of their own, `<name>-<8 hex>.localhost:<port>`; with the list empty nothing changes. On that host only the routes of that app are served, with that origin as the only `Origin` its tool routes accept; on the usual host its page redirects to its own host, and its tool routes refuse any other `Origin`. The origin is never added to the allowed origins of any other route. A setting that is present but invalid closes the pages and tool routes of apps with a 503 naming the setting (the daemon still starts), and `daemon_health` reports it as `appIsolation`. The setting covers the HTTP routes under `/apps/`; the MCP tools that reach an app are not changed by it.
