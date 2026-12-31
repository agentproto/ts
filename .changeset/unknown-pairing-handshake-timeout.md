---
"@agentproto/pairing": minor
---

Give a pairing handshake timeout its own error code, `handshake_timeout`, distinct from a rendezvous dial failure (`offline`), while keeping the connection state `offline` and retrying with backoff.

The pair-page status screen now counts consecutive handshake-timeout attempts. After three it says the computer may be off or may no longer know this pairing, and offers "Pair again" and "Forget this computer" next to "Retry now". A successful connection resets the count, retries keep backing off, and forgetting one daemon's pairing removes only that daemon's credential in this browser after a confirmation step.
