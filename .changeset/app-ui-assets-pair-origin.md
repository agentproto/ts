---
"@agentproto/runtime": patch
---

An installed app's UI page and its `/ui/assets/*` files now accept a request whose `Origin` is the pair page's own origin, as signed by the daemon onto the request on the pairing path. A browser sends `Origin` on a module script, so every JS chunk of a split UI was refused with `403 forbidden_origin` over a pairing while the stylesheet (no `Origin`) loaded. The check is the signed public-base header, which a web page cannot forge; the browser drive-by guard is unchanged for every other route and origin.
