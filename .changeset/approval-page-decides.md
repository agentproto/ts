---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/reach-telegram": patch
"@agentproto/approval-ui": patch
---

A card's page can answer the request it shows, behind a switch that stays off.

A request that must be reviewed on the page reached the chat as its whole text, with no way to answer it there. The page that
names it read the act and stopped there. With `approvals.pageDecides` on, a card whose request needs the page carries a Mini App
button, in a private chat only; the page presents the opener's signed identity in a request body, the daemon hands back the act's
hash and a session bound to it, and a decision names that hash — so a request that moved is refused rather than answered blind.
One proof serves one request, one session carries one decision, and somebody outside Telegram is told where the answer belongs
instead of being shown a button that cannot work. Off, nothing changes: the daemon answers exactly what it answered before.
