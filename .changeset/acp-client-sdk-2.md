---
"@agentproto/acp": minor
"@agentproto/sdk": patch
---

The ACP client and server now run on `@agentclientprotocol/sdk` 2.x, still speaking ACP v1 on the wire.

`AcpClient.connection` is now the SDK's `ClientConnection` and `AcpServer.connection` its `AgentConnection`, because SDK 2.0 removed `ClientSideConnection` and `AgentSideConnection`: call `connection.agent.request(method, params)` instead of a named method. `AcpClientOptions.handlers` keeps its shape and is exported as `AcpClientHandlers`. A `usage_update` with a negative or fractional `used` or `size` is now dropped by the SDK, and a terminal request the client has no handler for is answered with "method not found". The ACP server now also answers `initialize`, `authenticate`, `session/new` and `session/load`, which it does not implement, with "method not found" instead of an internal error.
