---
"@agentproto/pairing": patch
---

Count any frame from the daemon as proof the pairing channel is alive, not only a pong. The pong shares one FIFO with response bodies, so on a slow link a multi-MB page in flight held it back past the 10 s deadline: the client dropped the channel mid-transfer and reconnected, and the next attempt did the same. A ping with no frame of any kind for `pongTimeoutMs` still drops the channel.
