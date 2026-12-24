---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A held permission request and its `session:permission-request` event now carry `resolvedToolName`, the tool's own name (`Write`, `Bash`, `mcp__<server>__<tool>`), next to `toolName`, which stays the title the harness displays (`Write new.txt`, the command itself). The runtime `permission.requested` event and the compact `permissions_list` rows carry it too, and `GET /permissions` returns it. It is absent when the harness could not establish the name.

`agentproto permissions watch` now approves only on the tool's own name: an `--allow` pattern or an `approve` rule never matches a title, so a request whose name is unknown is left parked. A `--deny` pattern or a `deny` rule still matches the name or the title, since refusing on a title is the safe side. Before, an auto-approval matched the displayed title.
