---
"@agentproto/egress": patch
"@agentproto/secrets": patch
---

Enforce `intendedProviders` at the egress proxy: `proxyEgressRequest` accepts an `intendedProviders` lookup and refuses (fail-closed, `provider_not_allowed`, name-only audit via `onDenied`) a placeholder aimed at an upstream the secret is not bound to. Secrets declaring no providers keep the legacy permissive behavior unless `requireIntendedProviders` is set.
