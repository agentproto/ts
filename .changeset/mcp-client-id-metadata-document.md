---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`agentproto mcp login` now supports OAuth Client ID Metadata Documents (SEP-991): when an authorization server advertises `client_id_metadata_document_supported: true`, the OAuth provider presents the hosted metadata document URL as `client_id` instead of falling back to dynamic client registration, while servers without that capability keep using RFC 7591 registration unchanged. The document is shipped at `docs/mcp/oauth-client-metadata.json` for `https://agentproto.sh/oauth/client-metadata.json`, the login listener prefers the fixed loopback port `33418` (with an ephemeral fallback) so exact-match servers accept the registered `redirect_uri`, and `--client-metadata-url <url>` / `--client-id <id>` let a login override the metadata URL or use a pre-registered client. Refused clients now fail with a clear error naming the metadata document or client_id and the redirect URI, instead of the generic dynamic-registration failure.
