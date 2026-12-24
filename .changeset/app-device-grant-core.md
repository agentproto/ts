---
"@agentproto/runtime": minor
---

A new kind of caller, `app-device`, for a browser page that holds a device grant for one app. It is never `operator`, `paired` or `session`, and `actsAsOperatorToday` is false for it. A device token that is present but unusable (unknown, finished, revoked, issued for another app, or on a forwarded request) gives `invalid` with `of: "app-device-token"`, never `anonymous`. Adds a pure signature check (`verifyDeviceSignature`: ECDSA P-256, canonical message, 60 s window, single-use nonce, whole-fingerprint key check; usages `exchange` and `revoke`) and a grant registry (`app-device-grants.json`, 0600, atomic writes, 12 h maximum, 4 active grants per app, re-checked on every call). No route or tool uses them yet.
