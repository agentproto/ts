---
"@agentproto/cli": patch
---

`agentproto install codex` (and `claude-code`) no longer reports a CLI as installed when npm ended successfully but left no command in the directory it names: it fails with exit 1 and prints the exact `npm i -g` command to run. A failed npm run also prints that command. `agentproto app install <dir>`, from a home of its own (`AGENTPROTO_HOME` or a `HOME` that is not the account's), says which daemon it handed the app to: the daemon is found by `daemon.port` (default 18790), not by `HOME`, and it writes to its own registry.
