---
"@agentproto/runtime": patch
---

A page navigation (GET or HEAD asking for HTML) to an app that is served on its own origin, made from a tunnel or a paired address, now gets a short "This app opens on your Mac" page with the same 403 status, instead of a JSON body. The page names nothing of the app, carries a script-free CSP and `no-store`, and the refusal code is in the `x-agentproto-refusal` header. Tool routes, assets, POSTs and JSON requests keep the JSON refusal.
