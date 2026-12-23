---
"@agentproto/runtime": minor
---

`approval_wait` detaches: past 10 s it returns a detached result and the daemon prompts the caller with the final record when the approval is approved, denied, expired or cancelled, so the agent no longer loops on a 45 s wait. This changes behaviour on an unconfigured host: `approval_wait` is `auto` after 10 s by built-in default, even with the host default at `never`; set `tools.detach` to `never` for it to keep the blocking call. A `timeoutMs` below the threshold keeps the synchronous answer, and bounds only the blocking part. In the approvals engine, a detached wait adds a late wake target to the pending record (kept apart from `wake`, one per session), the wake now fires on expiry and cancel as well as on a decision (a requester cancelling its own approval is not told), and a pending approval now expires on its own through a timer armed at request time and at boot, so `approval:expired` is emitted even when nobody reads it.
