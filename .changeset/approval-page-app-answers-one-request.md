---
"@agentproto/runtime": patch
"@agentproto/apps": patch
"@agentproto/reach-telegram": patch
---

A card's button opens the page that can answer it, by role and only once the setting is on.

A card whose request has to be read on a page carries a button to that page, and the address came from a hand-written base that named whatever app's page the owner had typed — a page with no code of its own, so the button led nowhere useful. The page that answers now has a role instead of an address.

- `@agentproto/approval-page` is the approval page app: one request, and its two answers, served by the daemon itself (`/apps/@agentproto/approval-page/ui`) and reserved — an installed app can never take its id.
- The page shows nothing at all until the opener's signed proof has been traded for a session bound to the act; it reads no list, no rules, no settings, and never the request directly, so an address alone reveals nothing.
- While `approvals.pageDecides` is off, nothing changes: the page role stays the configured page and a card's button stays what it was. Turned on, the role is the page app, and the button's address names it — same origin and device route as the configured base, only the app segment changes. A base that names no app page is refused, and the request goes out in full where it can be answered instead of behind a dead button.
- A card's button reads both settings once, at the moment it is built: the app the button names and the app the exchange accepts cannot disagree when the owner changes `approvals.uiBaseUrl` or `approvals.pageDecides` while the daemon runs, and an unreadable setting carries no button at all.
