---
"@agentproto/runtime": minor
"@agentproto/reach-telegram": patch
---

Relay MCP `input_required` tool results from imported servers to a human confirmation. For the official Google Drive HTTP import (`drivemcp.googleapis.com/mcp/v1`), `share_file` uses the modern continuation relay: the daemon owner confirms on Telegram before a single continuation response is sent. The relay covers emailAddress + role reader/commenter/writer + optional RFC 3339 expiration on a file or folder id; other shapes are refused before sending. Uncertain outcomes surface as `effect: "unknown"` with no retransmit.
