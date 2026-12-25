---
"@agentproto/app-client": minor
---

`parseToolResult(result)` turns an MCP `tools/call` result into the tool's value, with its behaviour written in its TSDoc: `isError` throws an `Error` whose message comes from the text or a nested JSON error, `structuredContent` wins, else the first text block is parsed as JSON (raw text when it is not JSON), and an empty result is returned unchanged.
