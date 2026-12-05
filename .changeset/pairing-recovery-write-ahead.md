---
"@agentproto/pairing": patch
"@agentproto/pairing-host": patch
---

Pairing recovery no longer loses its live secret after a few failed attempts.

- `recoverPairing` writes the announced next secret ahead only once the broker socket is open (new `beforeHello` hook on `openChannel`), so attempts that cannot reach the rendezvous (DNS, reset, 429) no longer push older secrets out of the record. The pending list keeps up to 16 secrets instead of 2: with 2, a daemon that rotated on an attempt whose reply was lost became unrecoverable after two more retries, and the device had to pair again by QR.
- The pair page's service worker backs off between recovery attempts (1 min doubling to 15 min, reset on success; an explicit retry skips the wait) and gives a slow daemon more time to answer the recovery handshake.
- The daemon's standing rendezvous loops jitter their reconnect backoff, so a broker or network blip no longer makes every pairing re-dial in lockstep and trip the broker's per-IP rate limit.
