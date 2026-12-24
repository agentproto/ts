---
"@agentproto/runtime": minor
"@agentproto/cli": minor
"@agentproto/acp": minor
---

Traffic of an ordinary paired device now reaches the daemon with a per-request proof (HTTP and terminal WebSocket) labelled with its origin, and the daemon classes it as `paired`: a distinct kind that stays served when the operator closes reserved acts to unproven calls, that is never `operator`, and that cannot change `defaults.identity.anonymousOperator`. A `host` pairing and the `serve --connect` tunnel stay without proof. The tunnel server drops a proof header sent by the far end and accepts per-request header computation. `GET /identity` reports paired calls by origin.
