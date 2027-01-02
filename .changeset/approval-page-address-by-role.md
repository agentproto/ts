---
"@agentproto/runtime": patch
---

Find the approval page's phone address by app role instead of a hand-written setting.

`approvalPageAddress` takes the app that plays the approval-page role and the host wiring every app link already uses, and
either returns the address a phone opens or names why there is none. An app served on its own origin (the approvals panel)
is refused instead of linked: the edge keeps it on this machine, so a card built from such an address would offer a button
to nothing.

Nothing calls it yet: the page it names does not decide yet, so no card gains a button from this change.

The address is judged by the product's own link rule (`publicHttpsUrl`, `links/rule.ts`), which is now exported for it: https, a
public host name, no port, no query, no fragment. A local name (`localhost`, `127.0.0.1`, `192.168.x`, `*.local`), a quick tunnel
(`*.trycloudflare.com`) or a sandbox's raw port address is refused, because none of them is an address a phone can open.

A link decision can also be held to what the page displayed: with `approvalsPageDecides` set by the host, a decision that
does not name the act it showed (its `viewedPayloadHash`) is refused with `act_not_shown` instead of being applied to a
request that may have moved since. Nothing sets it yet, so every host decides exactly as it does today.

A page session can also be bound to what the page showed: `pageSessionBinding` decides, before any token is minted, whether the
request the page asks for is the one its link names and whether the act it displayed is the act the request holds now. It mints
nothing and is not wired yet: the route that would use it, the page and the card's button come in their own commits.

The page's dedicated route also carries its own brake and its own identity rule: `pageAttempts` spends the route's and a
request's allowance before any proof (behind a tunnel no address is trustworthy, so nothing is counted by one) and an
identity's only once the exchange proved it; `pageIdentityRefusal` requires the identity the card was SENT to, from the
receipt, and that the owner still lists them. Both are pure and unwired until the route exists.
