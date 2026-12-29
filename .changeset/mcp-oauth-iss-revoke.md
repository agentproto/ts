---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

MCP OAuth login checks the authorization response issuer (RFC 9207): an `iss` that differs from the server's metadata issuer is always refused, and a missing `iss` is refused only when the server announces `authorization_response_iss_parameter_supported`, so servers that never send it keep working. The check covers both the loopback callback and a pasted callback URL.

`agentproto mcp logout` now revokes the stored tokens at the server's `revocation_endpoint` (RFC 7009) when it publishes one, then erases the local copy even if the revocation fails or times out, and says which happened.
