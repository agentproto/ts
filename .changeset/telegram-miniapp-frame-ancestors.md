---
"@agentproto/runtime": patch
---

App pages (`GET /apps/:appId/ui`) can now be framed by Telegram Web by default: `frame-ancestors` also lists `https://web.telegram.org`, `https://webk.telegram.org` and `https://webz.telegram.org`. A Mini App button (approval or session link) opened in Telegram Web no longer shows "refused to connect" when `frameAncestors` is not set in the config.
