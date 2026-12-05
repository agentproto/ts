---
"@agentproto/cli": patch
"@agentproto/harness": patch
---

Clearer messages on a first run.

- A daemon error is printed as its message, with the error code and HTTP status on a second line, instead of the raw `HTTP 500: {"error":…}` JSON body. `--json` output is unchanged.
- The missing-credential error for claude-code lists the two ways to fix it (subscription or API key) with the exact commands, in order.
- `agentproto` with an unknown argument prints the error and points to `agentproto --help` instead of the full usage. The usage starts with a short "New here?" block naming `agentproto setup` and `agentproto doctor`.
- `agentproto install <unknown slug>` prints the known adapters instead of a stack trace.
- `agentproto adapters list` no longer warns about the browser adapters that ship with the CLI.
- `doctor`, `setup` and `auth discover` no longer print the macOS `security: … could not be found in the keychain` line when no Claude Code login exists.
- `agentproto auth --help` says what the verb manages (provider API keys, auth profiles, host login) and opens with the two first-run credential commands. A test checks that `--help` on every `auth profile` sub-verb prints before any stdin or keychain read.
- `agentproto install <adapter>` ends with "Next:" lines (`agentproto serve`, `agentproto auth --help`, `agentproto doctor`) and, for claude-code, warns when `claude` is not on PATH with the same fix command as `doctor`.
- `agentproto setup`: when the first-run test session is not offered, the "First run" step says why (no harness ready) and gives the fix, instead of "Nothing to change automatically here".
- The credential hints of `agentproto run` and `agentproto adapters list` give the same commands as the missing-credential error, instead of `claude setup-token` alone.
