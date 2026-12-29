---
"@agentproto/runtime": patch
---

A join-token accept loop whose park times out with no box (a token nobody is dialing with) no longer logs `[join-tokens] "<name>": handshake failed: handshake timed out` on every 110 s cycle. Loop timing is unchanged; a box that hangs up mid-handshake or sends a rejected hello is still logged, naming the step.
