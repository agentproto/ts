---
"@agentproto/runtime": patch
---

Every `/mcp` request (`ping`, notifications and `tools/call` included) checked the UI build state of every installed app: a recursive listing and a stat of each `ui.build` source, then a read of each panel's HTML. The daemon now does that work only when a panel is actually read (`resources/read` of `ui://app_ui_<slug>/view`), and only for that app. Tool names, metadata, CSP, the building/error pages and rebuild-on-open are unchanged; a stale bundle is now rebuilt when its panel is opened rather than on the next unrelated MCP request.
