---
"@agentproto/runtime": patch
"@agentproto/cli": patch
"@agentproto/harness": patch
---

Fix sandbox cwd handling and `sessions prompt --wait` error reporting.

- Remote sandbox spawns no longer forward the host fallback working directory into a box with its own filesystem when no `cwd` is provided, and explicit missing working directories fail with a clear sandbox error that names the directory and default workspace.
- `agentproto sessions prompt --wait` now reports turn errors from the provider and exits non-zero instead of printing a successful completion.
