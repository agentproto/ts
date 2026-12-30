---
"@agentproto/acp": patch
"@agentproto/pairing-host": patch
"@agentproto/rendezvous": patch
---

Keep early frames until a pair is joined: the rendezvous broker buffers a parked socket's first frames (bounded) and flushes them in order on splice, the WebSocket frame adapter holds frames until the first subscriber and remembers an early close, and the pairing dial adapts inside the open handler so a flushed handshake hello is not dropped.
