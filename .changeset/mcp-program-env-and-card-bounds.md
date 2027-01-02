---
"@agentproto/runtime": minor
"@agentproto/cli": patch
---

A program launched for a newly imported stdio MCP server gets a basic set (PATH, HOME, locale, temporary folder, the daemon home) and the variables its entry declares, not the daemon's whole environment. It is not started when its entry refers to a variable that is not set, and the error names the variable. `agentproto mcp add` starts a stdio server under the same rule. Imports accepted before keep the whole environment and log a warning that names variables only. For MCP import proposals, a consented value holding a `${NAME}` placeholder is refused, and the cards sent over an hour are bounded.
