---
"@agentproto/cli": patch
"@agentproto/runtime": patch
---

Apply `daemon.env` to the macOS launchd service on `daemon install`, `start` and `restart`. The key was accepted in `config.json` but never reached the daemon.
