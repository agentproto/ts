---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

A held permission request and its `session:permission-request` event now carry `resolvedToolName`, the tool's own name (`Write`, `Bash`, `mcp__<server>__<tool>`), next to `toolName`, which stays the title the harness displays (`Write new.txt`, the command itself). The runtime `permission.requested` event and the compact `permissions_list` rows carry it too, and `GET /permissions` returns it. It is absent when the harness could not establish the name.

`agentproto permissions watch` now approves only on the tool's own name: an `--allow-tool` pattern or an `approve` rule never matches a title, so a request whose name is unknown is left parked. A `--deny-tool` pattern or a `deny` rule still matches the name or the title, since refusing on a title is the safe side. Before, an auto-approval matched the displayed title.

Consequence, intended: a harness that does not give the tool's name, or a daemon older than this field that does not send `resolvedToolName`, no longer gets an automatic approval by name from `permissions watch`; the request stays parked until it is approved by hand. Refusals are unchanged. The notification filters of the Telegram bridge and of the reach router still choose the tools to announce from the title; they approve nothing.
