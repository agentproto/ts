---
"@agentproto/pairing-host": minor
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Delete revoked pairings outright.

- `PairingRegistry.revoke(idOrName, { force: true })` keeps no tombstone; on an already revoked pairing it deletes the tombstone. New `purgeRevoked(idOrName?)` drops one or every tombstone at once. Either way the rendezvous connections the tombstone kept open close immediately.
- Daemon: `DELETE /pairings/:fingerprint?force=1` and `POST /pairings/purge-revoked` (`{ target? }`); the `pair_revoke` tool takes `force`.
- CLI: `agentproto pair revoke <fp|name> --force` and `agentproto pair purge --revoked [<fp|name>]`.
