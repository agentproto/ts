---
"@agentproto/runtime": minor
---

`defaults.identity.anonymousOperator` can now also refuse reads and unclassified calls to a caller without proof: its `refuse` list accepts `local_read` (a read-only tool, a GET/HEAD route that returns state, an MCP resource read) and `unclassified` (a tool or route that is neither a reserved act nor a known read), next to the existing acts. A proven operator, paired device, session or scope, and a claim from a session whose token was never deliverable, are still served.

Reads are now counted under `local_read` in `GET /identity`, by tool name or route template, never an identifier. `POST /tools/<name>` and `/mcp/imported/<id>` are judged like the other calls. The routes that prove their caller by their own means, the health probe and the static page files stay open (`operator-proof/open-routes.ts`), including a call that carries a valid app operator right for its own app. The secret-setup step route stays closed: its GET hands out its token to any caller. With the setting absent or `"allow"`, which stays the default, no call is refused.

Each count in `GET /identity` also says which kind of client called (`byClient`: `widget`, `daemon_page`, `local_page` or `program`), as the request's own headers declare it. It is a label for the operator, never a proof, and no decision reads it.
