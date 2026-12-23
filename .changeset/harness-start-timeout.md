---
"@agentproto/harness": minor
---

A local harness that hangs while it starts no longer blocks its caller forever. `start()` now has one time limit covering the protocol handshake and the `/model` control turn of `models.apply: "command"` adapters: 5 minutes by default, set per harness with `session.start_timeout_ms` in the manifest or per call with `startTimeoutMs`. When it expires the whole process tree is stopped, the state home is released, and `start()` rejects with a `HarnessStartTimeoutError` (as the `cause` when stderr is attached) naming the harness, the delay and the last stderr lines. Every other failed start now stops the whole process tree too, instead of only the direct child.
