---
"@agentproto/runtime": minor
---

Owner opening keeps working when an app moves to another of its own pages in the same tab: `POST /apps/<appId>/open/telegram/handover` trades a live session key for a single-use 30 s code for the same app (same account, bot, mark, launcher grant, all checks reused), whose key never outlives the old one, and the page bridge exposes `navigate(url)` (plus automatic `window.navigation` interception) that carries the code and Telegram facts in the fragment without ever putting the key in a URL.
