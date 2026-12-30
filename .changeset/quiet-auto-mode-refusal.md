---
"@agentproto/acp": minor
"@agentproto/harness": patch
---

A claude-code session in `auto` mode no longer gets an automatic "yes". Claude Code hands a call over as a permission request once its classifier has refused three in a row, or when it cannot check it, and the daemon approved it, undoing the refusal. Such a request is now refused at once with the offered `reject_once` option (else `cancelled`), with no card and no wait, and so is a request raised by an `ask` setting of your own. The mode is read when the request comes, and an unknown or absent mode counts as `auto`.

Unchanged: requests a permission rule speaks about, sessions that hold their requests, other modes, other adapters, and the requests outside a rule on a tool for which the daemon had to write an `ask` line on the whole tool (unless the classifier raised them). `createAcpClient` takes a new `refusePermission` option.
