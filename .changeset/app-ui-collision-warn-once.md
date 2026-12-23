---
"@agentproto/runtime": patch
---

Log an installed-app UI panel collision once per daemon process instead of on every `/mcp` request, and name the app (or built-in tool) that already holds the `app_ui_<slug>` id. Two installs whose ids differ only by scope (`@old/x` and `@new/x`) used to flood `daemon.log` with hundreds of identical lines every 15 minutes.
