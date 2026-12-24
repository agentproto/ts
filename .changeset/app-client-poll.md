---
"@agentproto/app-client": minor
"@agentproto/apps": patch
---

`@agentproto/app-client/poll` adds `poll(fn, { intervalMs, pauseWhenHidden, signal, backoff, immediate })`, which runs `fn` on a repeating, non-overlapping schedule and returns `stop()`. While the document is hidden it stops polling the daemon, and it runs `fn` again as soon as the page is visible. The work-board and review panels now use it, so a hidden panel no longer polls.
