---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

App visibility: `app_catalog` marks builtin panels with `builtin: true` and hides the builtin `@agentproto/store` and `@agentproto/session-chat-widget` fallbacks once their native apps are installed; `app catalog` separates installed, available, and builtin entries and labels builtins; `app list` shows each app's version, source (local/git/bundle plus catalog URL), and available updates.
