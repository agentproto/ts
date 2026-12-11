---
"@agentproto/secrets-broker-local": minor
---

New package: implements the `@agentproto/secrets` `Broker` contract over the admin and agent unix sockets of a local blind-secrets broker daemon, with strictly separated planes (`LocalBrokerAdmin`, `LocalBrokerAgent`, `LocalBroker`).
