---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/reach-telegram": patch
---

The page a card opens on a phone takes its proof from the address, and only the person the card reached can spend the answer.

A page opened from a Mini App button cannot ask the app who opened it, so the proof Telegram puts in the address is read before
anything cleans it, kept for the exchange, and loaded from no other host. Each card carries a value drawn when it was sent: the
receipt keeps it, the button's address carries it, and an exchange that names another card's value is refused. An exchange is
charged to the person the card reached, while attempts that get nowhere are counted by request and for the route, so tries that
never reach a card cannot spend someone else's answer, and a proof already served is recognised before any allowance is spent. The
daemon hands back the request with the act and its hash, so the page shows what it was given instead of reading the request with no
token — the one read a tunnel refuses; the request shown must be the act the session answers, and no request handed back means no
button. The setting is read when a decision arrives and when an exchange runs, so turning it off closes both doors at once.

Everything stays behind `approvals.pageDecides`, off by default. Off, the daemon answers exactly what it answered before.
