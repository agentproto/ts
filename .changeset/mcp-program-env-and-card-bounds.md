---
"@agentproto/runtime": minor
---

A program launched for an MCP server no longer inherits the daemon's whole environment: it gets a basic set (PATH, HOME, locale, temporary folder, the daemon home) and the variables its entry declares. A server that relied on an undeclared variable, proxy settings included, now has to declare it; when a program fails to start, the error names the variables it was not given (names only). For MCP import proposals, a consented value holding a `${NAME}` placeholder is refused, and the cards sent over an hour are bounded.
