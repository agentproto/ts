---
"@agentproto/acp": patch
"@agentproto/harness": patch
"@agentproto/runtime": patch
---

A held Claude Code permission prompt is now judged under the tool's own name, not under its title.

The ACP permission request carries a title for a person to read ("Write new.txt", the command itself, "srv: ok"), so a written rule for `Write`, `Bash` or `mcp__<server>__<tool>` never matched it: rules named `harness:claude-code/<title>`. The ACP client now accepts a `permissionToolName` resolver and puts its answer on the held prompt event as `resolvedToolName` (the title stays in `toolName` for display). The harness arm resolves it from the request's own `_meta` or from the `tool_call` announcement of the same call, never from the title. The call gate, the sealed payload, the daemon-served tool check and the hooks rules read that name. When the name cannot be established, the title can still make a rule ask or refuse, but it never gives a right: no `allow` is applied, no approval is used up, and no daemon tool is answered for.
