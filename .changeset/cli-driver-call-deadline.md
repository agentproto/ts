---
"@agentproto/driver-cli": minor
"@agentproto/driver": minor
"@agentproto/runtime": patch
"@agentproto/worktree": patch
"@agentproto/tool": patch
"@agentproto/apps": patch
---

A tool call served by a CLI driver is now bounded by a deadline the driver owns,
and a call that reaches it says so.

A bundled tool runs through its DRIVER.md's CLI driver, which had no deadline of
its own: `runTool` aborted the signal at the tool contract's `timeout_ms` (30 s
by default) and the driver answered with the stopped child's exit code, so the
caller read `exit code 1` — not the tool, not the delay, not the child's last
words. A provider that never watched its signal could hold its caller forever,
since `runTool` awaited the dispatch without racing the abort.

- `@agentproto/driver-cli`: new `DEFAULT_CLI_CALL_TIMEOUT_MS`, the documented
  default AIP-53's "Call timeout" asks a host to have. It sits at 30 minutes
  rather than at the spec's minute floor because the driver cannot see the work
  behind a call nobody bounded: bundled tools, tools `create_tool` generates and
  third-party tools all arrive with no `timeout_ms`, a bundled id may not declare
  one in its APP.md (AIP-53 reserves that field for `imported:` ids), and
  `timeout_override_ms` may only narrow (AIP-30). A shorter default would cut an
  install, a build, a download or an index whose author had no way to ask for
  more; a tool that knows its own duration narrows or widens it with `timeout_ms`,
  and that declaration wins. One call gets one deadline — the one `runTool`
  computes and hands over as `deadlineMs`, or the driver's own
  `timeoutOverrideMs`, or the constant. At the deadline the whole process group is
  stopped (SIGTERM, then SIGKILL for a survivor) and the call rejects with a
  `CliDriverError` of code `timeout` naming the tool, the delay, the child's last
  few lines of output, and the declaration that lifts the ceiling.
- `@agentproto/driver`: `runTool` enforces the ceiling itself instead of
  trusting the provider to honour its abort — a provider that ignores the signal
  still answers its caller with `tool '<id>' timed out after <ms> ms`. **A ceiling
  applies only when one is declared** (contract, implementation, driver, or the
  host's per-call `timeoutMs`); an undeclared one is not a bound, so a provider
  whose work legitimately runs long — a search, a download, a provision, a card
  waiting on a person — is not cut by a default nobody asked for. New optional
  `timeoutMs` on `runTool` and `deadlineMs` on `ExecuteArgs`.
  `timeout_override_ms` now narrows the contract ceiling instead of replacing it,
  as AIP-30 states.
- `@agentproto/tool`: `defineTool` no longer invents a 30 s ceiling;
  `ToolHandle.timeoutMs` is `undefined` unless the author declared one. The
  field's meaning is unchanged for contracts that do declare it.
- `@agentproto/runtime`: an app's bundled tool call that may detach into a
  background job keeps the raised ceiling a detachable call gets everywhere else,
  instead of being cut at its contract's `timeout_ms` once nobody waits on it.
- `@agentproto/worktree`: `worktree.provision`, `worktree.run-gate`,
  `worktree.run-script` and `worktree.start-service` now declare a 30-minute
  ceiling instead of inheriting the tool contract's 30-second default, which a
  provisioning that waits five minutes in the scheduler queue and then installs
  could never meet once `runTool` enforced its own ceiling.
- `@agentproto/apps`: `mailtriage.rules.get` and `mailtriage.run.list` — the two
  reads a screen waits on — declare a 30-second ceiling instead of taking the
  driver's long default, so a stuck read answers quickly while the default stays
  permissive for work nobody described.
