---
"@agentproto/runtime": patch
---

Security follow-up on the `sessions.json` sealing (#4390): each sealed value now
uses a fresh random IV, so two sessions carrying the same secret no longer carry
the same ciphertext and equality between secrets is not observable in the file.
The key file at `<home>/keys/sessions-seal.key` is narrowed to 0600 when it is
found wider, a symlinked key is refused instead of followed, and the cached key
is revalidated against the file so a rotated or deleted key takes effect on the
next read. A bucket tmp file is opened `wx`, so a stale one left by a crashed
process can never be renamed into place with its old mode. A value that is
already well-formed as a sealed blob is left as-is, even when this key cannot
open it, so a rotated or lost key remains recoverable; the trade-off is that a
secret whose own value is itself a well-formed sealed blob is stored unchanged.
An unreadable sealed value warns once per key path instead of once per process.
