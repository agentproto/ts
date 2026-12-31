---
"@agentproto/runtime": minor
---

An app opened by its owner from a chat keeps working when it moves to another of its own pages, and the Telegram back button returns to the page before. The page bridge does it for ordinary links and reloads, offers `navigate(url)` for browsers that cannot intercept them (those need it to keep access), and tells the page with `McpApp.ownerOpening` that calls must go through the bridge.
