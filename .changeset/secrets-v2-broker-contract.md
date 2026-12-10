---
"@agentproto/secrets": minor
---

Add the `secrets/v2` manifest (`schema: secrets/v2`): typed `egress` block, `egressPolicy`, `kind: composite`, recursive refusal of value-carrying fields, and the blind-only rule (an `egress` secret without `metadata.bindings.env` never gets env delivery). v1 manifests are unchanged and can no longer carry `egress`/`egressPolicy`/`composite` without the v2 declaration. New subpaths `@agentproto/secrets/v2` and `@agentproto/secrets/broker` (transport-neutral `Broker` interface, `BrokerError`, access-request types).
