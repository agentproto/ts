---
"@agentproto/runtime": minor
"@agentproto/reach-telegram": patch
---

Confirm a Google Drive share with the daemon owner. When `share_file` on the bound official Drive import (`mcp.driveShare`, endpoint `drivemcp.googleapis.com/mcp/v1`) is answered with `input_required`, the daemon shows the act and the service's question on a personal Telegram card, and only that owner's one-off decision sends the single confirmation. The relay covers a file or folder id, an email address, a reader, commenter or writer role and an optional RFC 3339 expiration; other shapes are refused before sending. Local rules and approvals apply first. `share_file` on that endpoint is refused on every other path. Uncertain outcomes return `effect: "unknown"` with no retransmit. A question from any other import, or on `resources/read`, is refused and not relayed.
