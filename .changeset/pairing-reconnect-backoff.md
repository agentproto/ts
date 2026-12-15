---
"@agentproto/pairing": patch
"@agentproto/pairing-host": patch
---

The pairing client no longer redials every few hundred milliseconds when a channel dies right after the greeting: the reconnect backoff only resets once a channel has stayed up for 10 s. The daemon's "channel closed" log line now also reports how long the channel lived.
