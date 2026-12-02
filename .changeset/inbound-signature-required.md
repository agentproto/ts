---
"@agentproto/runtime": minor
---

Behaviour change: inbound endpoints (`POST /inbound/<slug>`) of a signed dialect (agentpush, telegram, whatsapp, slack, generic) now require a secret. Creating one without a secret is refused unless `insecure: true` is passed explicitly, and `insecure: true` is itself refused while a public entry (an active tunnel) exists. An endpoint with no secret answers 401 (`signature_required`) to any request that arrives through the public entry; it stays reachable on loopback behind the sessions bearer. Endpoints saved before this rule, with no secret and no `insecure` flag, are listed in a warning at daemon boot and stay off the public entry until a secret is set with `inbound_endpoint_create` (or they are recreated there as explicit `insecure` endpoints, served off the public entry only). Requests with a missing or wrong signature already answered 401 and still do.
