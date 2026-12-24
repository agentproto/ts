---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

One generic call path for daemon tools. `GET /tools` lists the tools the caller may call (name, description, input JSON schema, `access`), and `POST /tools/<name>` calls one with the body as its arguments: both go through the same per-caller server as `/mcp` (deferred loading off), so identity, rights, the call gate and validation are the MCP ones. An unknown field is refused with 400 before anything runs; a refusal is 403 with its code, an unknown or unavailable tool 404, a failure 500. A session is proven by its token: a claim without the token is refused when the daemon delivered that session a token, and a bare claim never carries the grants of its manifest. A device or widget credential is refused. `agentproto tools [--json]` and `agentproto call <name> [--<field> value ...] [--input @file.json] [--json]` use it, with options derived from the tool's schema (exit 0 ok, 2 invalid input, 1 refusal or failure). Pagination and long jobs keep their MCP form.
