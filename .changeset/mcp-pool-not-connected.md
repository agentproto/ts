---
"@agentproto/runtime": patch
---

Treat the MCP SDK's `Not connected` transport error (and neighbouring socket/stream death shapes) as a dead connection in the imported-MCP proxy and client pool: drop the dead client and its cached tool list, coalesce concurrent reconnects into one open, and invalidate the handle when the transport closes on its own so import status stops reporting `connected`. Business `isError` results still do not reset the connection.
