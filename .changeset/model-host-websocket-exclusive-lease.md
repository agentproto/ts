---
"@agentproto/model-host": minor
---

Add a WebSocket transport next to the request / response one, and an exclusive lease for targets that take one client at a time. `createWebSocketTransport` keeps the credential inside the transport (handshake header only, relative paths only, no clear-text outside loopback) and takes an injectable socket implementation. `BailGate` is a pure single-holder gate: a second caller is refused with a retry hint, and the bail is freed on release, on disconnection (client, remote, error) and after an idle timeout, in which case the session closes the socket. No new runtime dependency.
