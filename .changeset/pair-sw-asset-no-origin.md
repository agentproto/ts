---
---

The pairing service worker sends a UI asset to the daemon as a bare GET with no browser-set headers. A module script carries `Origin`, which the daemon's drive-by guard refused for the pair page's own origin, so the JS chunks of a split UI failed with 403 over a pairing.
