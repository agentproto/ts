# OAuth Client ID Metadata Document (SEP-991)

`docs/mcp/oauth-client-metadata.json` is the OAuth Client ID Metadata Document
for `agentproto mcp login`, used when an authorization server advertises
`client_id_metadata_document_supported: true` in its OAuth Authorization
Server Metadata and does not offer (or is not asked for) dynamic client
registration.

## Where to host it

Publish it verbatim as a static file at:

`https://agentproto.sh/oauth/client-metadata.json`

That path is the document's own `client_id`; the value **must** match the URL
byte-for-byte (SEP-991 / `draft-ietf-oauth-client-id-metadata-document` §4.1).
Serve it with `Content-Type: application/json`, over HTTPS, with no
authentication and no redirect. If another URL is used instead, copy the file
and update `client_id` in it, then pass that URL with
`agentproto mcp login --client-metadata-url <https://…/client-metadata.json>`
(or the default `DEFAULT_CLIENT_METADATA_URL` in
`packages/runtime/src/mcp/oauth.ts`).

**Deploy this URL before shipping a release that uses it as the default.**
The default path tells SEP-991-capable authorization servers to fetch
`https://agentproto.sh/oauth/client-metadata.json`; if the site does not serve
the JSON there yet, those logins are refused with the client-refusal error.

The document is deliberately generic: `client_name` is `agentproto`, it is a
public client (`token_endpoint_auth_method: "none"`), it requests
`authorization_code` and `refresh_token` grants, and `code_challenge_methods_supported`
records the PKCE `S256` method the client always uses. It contains no secrets
and stays well under the 5 KB size limit recommended by the draft.

## Loopback redirect URI and the port

The `redirect_uris` list contains the fixed loopback URI
`http://127.0.0.1:33418/callback`. RFC 8252 §7.3 requires authorization servers
to accept any port on a loopback redirect URI, and §8.4 requires exact matching
except for the port; however, a server that implements literal exact matching
against a Client ID Metadata Document's `redirect_uris` needs the port in the
document. `agentproto mcp login` therefore prefers port `33418` for its
one-shot listener and falls back to an ephemeral port if `33418` is already in
use. If the fallback happens and a strict server refuses the redirect URI, pass
`--client-id` with a client id registered at that server instead.
