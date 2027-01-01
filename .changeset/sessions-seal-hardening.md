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
process can never be renamed into place with its old mode. A plaintext value that
only looks sealed but does not open under this key is now sealed, and an
unreadable sealed value warns once per key path instead of once per process.
