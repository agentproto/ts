---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Windows terminal sessions no longer leak a console host per session: stopping a Windows PTY no longer forwards a signal that node-pty rejects before closing the pseudo console, normal process exit also releases the console, repeated stops are idempotent, and PTY stop failures are logged instead of swallowed.
