---
"@agentproto/runtime": minor
"@agentproto/cli": patch
"@agentproto/plugin-local-browser": patch
---

A program launched for a newly imported stdio MCP server, including one registered by the local browser plugin, gets a basic set (PATH, HOME, locale, temporary folder), the daemon home and the variables its entry declares, not the daemon's whole environment. The daemon home is the daemon's own: a declared `AGENTPROTO_HOME` is ignored and logged. The launch card says which environment the program receives. A yes to a launch now also covers the environment the card announces, and a yes for the daemon's whole environment covers the basic one. It is not started when its entry refers to a variable that is not set, and the error names the variable. `agentproto mcp add` starts a stdio server under the same rule. Imports accepted before keep the whole environment and log a warning that names variables only. For MCP import proposals, a consented value holding a `${NAME}` placeholder is refused, and the cards sent over an hour are bounded.
