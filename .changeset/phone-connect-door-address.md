---
"@agentproto/runtime": patch
---

Add the phone-connect door: a loopback listener on a port of its own (exact public `Host`, every other route a 404, never a daemon port), a public address on a dedicated `cloudflare-provisioned` tunnel opened by a gesture and closed on success, cancel, withdrawal, 30 minutes, a connector that stays down, or a pause of the machine, and a trial page that opens the official sign-in pages in the system browser without collecting anything. A quick tunnel is never used. The provisioned tunnel PUT now accepts an optional `leaseSeconds` (`TunnelIdentity.leaseSeconds`) so the service can expire a reservation the machine could not delete.
