---
"@agentproto/harness": patch
"@agentproto/sdk": patch
---

Guard variables written in the user's Codex config (`[shell_environment_policy.set]`), for the Codex app for instance, no longer change the Codex sessions the daemon guards. Those sessions keep the guard settings the daemon gave them, or the host's.
