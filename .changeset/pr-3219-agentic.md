---
"@agentproto/cli": patch
---

Add direct tests for the `agentproto doctor` hook-PATH check (`commands/doctor-hook-path.ts`): the login-shell lookup success, the warn path with an export line and an absolute-path proposal, the warn path when the binary resolves nowhere, quoting of paths with spaces, and the no-settings / no-bare-hook-command short circuits. Test-only.
