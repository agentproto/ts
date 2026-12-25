---
"@agentproto/app-client": minor
---

`ToolError` is exported: an error with a `code`, a `retryable` flag and an optional HTTP `status`, so every client branches on the same shape. `parseToolResult` now throws it for an `isError` result, with the `error.code` and `error.message` of the tool (code `"tool_error"` when absent), and `retryable: false`. `isRetryableStatus(status)` tells REST transports which statuses are worth retrying (>= 500, 401, 408, 429).

`McpToolError` (thrown by `callTool`) now extends `ToolError`, so one `instanceof ToolError` catches both entry points. Its name, message, `toolName`, `mode` and `detail` are unchanged; `code` comes from a JSON `{error:{code}}` detail, else `"tool_error"`.
