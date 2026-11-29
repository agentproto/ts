---
"@agentproto/secrets": minor
"@agentproto/pairing": minor
"@agentproto/pairing-host": minor
---

Let a browser that lost its pairing key reattach to its daemon without a new QR. At first contact the client registers a random recovery secret (kept in a cookie and a separate IndexedDB store by the pair page) inside the sealed hello; the daemon stores only its rendezvous route and a hash of its proof, never the secret. When the credential is gone, the client presents the secret through the existing handshake on a recovery route, and the daemon rotates the pairing in one step: new pair root (the old key stops working), renewed secret (single-use), constant-time check, a failure ceiling, an expiry extended by every authenticated reconnect, and a `pairing_revoked` answer for a revoked device. Pairings made without a secret behave exactly as before. The hello also carries an optional `navigator.storage.persisted()` report, which the daemon logs on a `[pairing] handshake ok <code> persisted=yes|no|unknown` line.
