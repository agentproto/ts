---
"@agentproto/runtime": minor
---

`inbox_wait` detaches: when a wait is still open after 10 s the call returns a job instead of blocking, and a report wakes the caller at the first message that matches the filter (it names the message and consumes nothing; the message keeps its own delivery) or, with the new optional `wakeAfterMs` (1 s to 24 h, counted from the detach), as timed out with the children still working. A `fyi` message never wakes a detached wait, although the blocking wait still returns one. The released wait frees its waiter without consuming, so a later message is never swallowed. This changes behaviour on an unconfigured host: `inbox_wait` is `auto` at 10 s for wakeable agent sessions even with the host default at `never`; set `tools.detach` to `never` for it to keep the blocking call. A `timeoutMs` below the threshold keeps the synchronous answer; at exactly the threshold either outcome can happen.
