---
"@agentproto/pairing": minor
"@agentproto/pairing-host": minor
"@agentproto/cli": minor
---

Pairing dial diagnostics and parked-loop visibility: `errMsg` now describes `AggregateError` and empty-message errors (name, code, syscall, `address:port`, and joined child error codes) instead of logging an empty line; the host's rendezvous WebSocket dial applies a connect/handshake timeout and logs timeouts as a distinct failure; a standing dial that succeeds after a failure streak logs the recovery; and the pairing registry exposes the number of loops currently parked at the broker (separate from `online`) in its heap stats, reconnect log, `reconnect()` result, and `agentproto pair reconnect` output (`--json` includes `parked`).
