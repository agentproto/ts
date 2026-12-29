---
"@agentproto/cli": patch
---

`agentproto install codex` (and `claude-code`) no longer reports a CLI as installed when npm ended successfully but left no command in the directory it names: it fails with exit 1 and prints the exact `npm i -g` command to run. A failed npm run also prints that command. `agentproto app install <dir>` says which daemon it handed the app to and that the daemon is found by `daemon.port` (default 18790), not by `HOME`: a second `HOME` without its own port reaches the default daemon, which writes to its own registry.
