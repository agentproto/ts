---
"@agentproto/acp": minor
"@agentproto/harness": patch
---

A claude-code session in `auto` mode no longer gets an automatic "yes". Claude Code raises a permission request once its classifier has refused three calls in a row, and the daemon approved it, undoing the refusal. Such a request is now refused at once with the offered `reject_once` option (else `cancelled`), with no card and no wait. The mode is read when the request comes, and an unknown or absent mode counts as `auto`. Requests a permission rule speaks about, sessions that hold their requests, other modes and other adapters are unchanged.

In `auto` mode this also refuses a request raised by an `ask` line that no daemon rule ends up speaking about, such as a native `ask` setting. `createAcpClient` takes a new `refuseInMode` option.
