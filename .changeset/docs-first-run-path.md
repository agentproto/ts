---
"@agentproto/cli": patch
---

Rewrite the README quick start: one first-run path from `npm i -g @agentproto/cli` to a first session.

The README now lists the prerequisites (Node 20.9 or newer, and the `claude` binary, which `agentproto install claude-code` does not install), puts `agentproto setup` and `agentproto doctor` first, and gives the exact commands that give claude-code a credential (an API key with `agentproto auth provider set anthropic`, or a Claude subscription through `defaults.harnesses.claude-code.auth`). The verb table matches `agentproto --help` again: `plugins` is gone, `adapters`, `doctor`, `harness`, `remote`, `devices` and `help` are listed.
