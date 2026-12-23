---
"@agentproto/cli": patch
"@agentproto/command-sandbox": minor
"@agentproto/harness": minor
"@agentproto/runtime": minor
---

A confined process can no longer rewrite the sandbox config, and a launch can now limit its writes to the workspace.

Config protection, always on in `workspace` and `strict`: the Seatbelt profile ends with rules that deny modifying, creating, deleting, renaming, chmod-ing or hard-linking `<workspace>/.agentproto/command-sandbox.json`, and deleting or renaming `.agentproto`, the workspace directory and its parents. No `extraWritePaths` grant re-opens them, and the rest of the workspace (including other files in `.agentproto`) stays writable. A workspace whose `.agentproto` or `command-sandbox.json` is a symbolic link that leads nowhere is refused at launch (`SandboxConfigError`) rather than half-protected. This holds for `command_execute` and for the adapter-spawn confinement, since both read that file. On Linux (bubblewrap) the config directory is bound onto itself with the file read-only on top; for a workspace with no `.agentproto` yet, the launch first creates the empty directory and binds it read-only, so the config file cannot be created there either (the session cannot write other files in that `.agentproto`).

Write scope, off by default: `agent_start` takes `commandSandboxWrites: "workspace"`. On macOS, `commandSandbox: "workspace"` only closed `$HOME`, so a confined process could still write to another volume or a checkout elsewhere; with the scope, writes are limited to the workspace, the paths the daemon grants the adapter (toolchain caches, its isolated config dir) and the OS temp dirs. Reads are unchanged. Real paths are resolved for the workspace and every grant, so a cache that is a symlink to another volume still works, and a symlink the session creates afterwards does not open anything. The field is a launch request only, with no config-file twin the session could rewrite. It is refused (never ignored) with `commandSandbox: "off"`, with no effective mode, or with `sandbox` / `cloud`, and an unknown value is rejected. The daemon refuses an adapter that cannot apply it. It is echoed as `commandSandboxWrites` on the session descriptor, so a caller can tell it was applied (an older daemon leaves it absent), and it is carried across `session_restart`, `session_continue_fresh` and lazy resume.
