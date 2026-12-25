---
"@agentproto/cli": minor
---

`agentproto install codex` now installs the Codex CLI when it is missing, as `install claude-code` does for Claude Code, and offers its sign-in. When the command was just installed in a directory this terminal does not see, the message names that directory instead of asking to install it again. On a machine whose Node came from the install script, `npm i -g` now puts commands in a directory that is on `PATH`.
