---
"@agentproto/sandbox-computer": minor
---

Add `retainOnLastStop`: when the last attached session stops, suspend the computer instead of deleting it, so a later connect resumes the same box. Off by default. README: the reference controller keeps the API id stable across resume. The handle returned by `connect()` honours it as well, so a reconnected session that is the last to stop suspends the box.
