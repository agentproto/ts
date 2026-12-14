---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

Add the operator path for `approvals.routing` (U-4b). Over HTTP, the daemon now serves `GET /approvals/routing`, `GET /approvals/routing/explain/<target>` and `POST /approvals/routing/<target>` (set or unset one line): the write route is gated by the daemon's per-boot bearer token, re-validates the whole table with the load-time validator (channels refused on a `bypass` target, an absent channel warned and dropped), applies hot, and appends one hash-chained audit event (`approval.routing.set` / `approval.routing.unset`) naming the principal, the target and the previous and next line.

Over MCP, a read-only `approval_routing_explain` tool answers, for one target, the line that answers, the priority level that gave it, the resolved channels and hints, and the table's warnings. There is no MCP tool that writes the table: `config_set` still refuses the key, and the operator writes through the new CLI, `agentproto approvals routing ls|get|set|unset|explain <target>` (`--principal` rides on every sub-verb, `owner` by default).
