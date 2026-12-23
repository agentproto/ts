---
"@agentproto/acp": patch
---

`createAcpServer` now honours cancellation and `close()`. A `session/cancel` aborts the `signal` of every running prompt of that session before `onCancel` is called; until now the signal only aborted when `onPrompt` threw. The signal also aborts when the client cancels the request or disconnects. `AcpServer.close()`, which did nothing, now closes the connection and aborts the running prompts without waiting for them to settle.
