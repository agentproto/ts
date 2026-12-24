---
"@agentproto/app": minor
"@agentproto/runtime": minor
---

An app can reserve tools to its own page with `ui.pageTools`. The page runs them through its bridge; no agent session can call them, whatever else the session is granted.

Each entry is a tool the app bundles (a `TOOL.md` of its own), kept apart from `ui.tools`, and in no other list: `defineApp` refuses an `imported:` id, `app_tool_call`, `app_link_mint`, an approval tool, an id that is not one of the app's own tools, or an id also in `ui.tools`, `ui.renders`, `ui.toolScope` or `exposes.tools`. The field is written to APP.md, read back, kept at install and resync; `app_install` refuses a name that is one of the daemon's own tools. A daemon that does not know it sees the tool in no list and refuses every caller.

The daemon refuses by default. Only the page's own `POST /apps/:appId/tool-call`, for a request that names no session, opens such a tool. The `app_tool_call` verb, a request that names a session, a page opened with an operator grant, a link token, a paired device, another app's page, the exposed-tool gateway and workflow steps all refuse it, with a message saying the tool is reserved to the app's own page. `app_list` leaves the field out. The reference page `docs/reference/page-only-tools.md` states the limit: a local program that posts to the page route without naming a session is not stopped by this field.
