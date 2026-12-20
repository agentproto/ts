---
"@agentproto/cli": patch
---

Run macOS daemon restarts from a detached helper so the launchd stop/start sequence survives the daemon tearing down its own session tree.
