---
"@agentproto/acp": minor
"@agentproto/harness": minor
"@agentproto/adapter-opencode": minor
---

Deliver a mid-turn steer to the opencode harness instead of queueing it until the turn ends. opencode's ACP server does not implement the `_session/steering` extension, but it folds a user message that arrives during a running turn into that turn at its next step: a second `session/prompt` persists the message and the running loop re-reads messages between steps, so it is picked up before the turn ends. A new `concurrentPromptSteering` option on the ACP client (declared as `capabilities.steeringViaConcurrentPrompt` in a harness manifest, opted in by the opencode adapter) makes `steer()` send that concurrent prompt when the extension is absent, and reports the session's `steeringSupported` as true so the daemon's steer path injects rather than parking the message behind the turn. The concurrent prompt is not awaited to completion because the server keeps the joined RPC open until the turn ends; its updates flow into the in-flight turn's iterator. `steer()` still waits a short ack window so a fast rejection of the concurrent prompt reports `unsupported` and the queue remains the fallback. An agent that does not advertise the extension and has not opted in keeps reporting `unsupported`.
