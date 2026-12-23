---
"@agentproto/cli": patch
"@agentproto/command-sandbox": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
---

`agent_start` takes `commandSandboxUnreadable`, a list of absolute (or `~/`) paths a confined session may neither read nor write.

By default a confined session can read `~/Library/Keychains` and `~/.config/gh` (the built-in toolchain reads that let a push use the machine's git and GitHub credentials). The new field closes any paths, those two included, as the last rule of the profile, so no default grant, `extraReadPaths` or `extraWritePaths` re-opens them. A path and its symlink target are both closed; a path that does not exist at launch is denied by path on macOS (a file created there later is denied too), while on Linux a missing path is simply not mounted over. Off by default.

It follows the same rules as `commandSandboxWrites`: a launch request only (no config-file twin the session could rewrite), refused rather than ignored with `commandSandbox: "off"`, with no effective mode, with `sandbox` or `cloud`, or for an adapter that cannot apply it, carried by `session_restart`, `session_continue_fresh` and lazy resume, and echoed as `commandSandboxUnreadable` on the session descriptor only when it was applied. `@agentproto/command-sandbox` also gains `SandboxPolicy.unreadable`, the same mechanism as `zones.unreadable` without zones.
