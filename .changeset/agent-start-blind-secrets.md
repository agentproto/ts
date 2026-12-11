---
"@agentproto/runtime": minor
"@agentproto/secrets": minor
"@agentproto/secrets-broker-local": minor
---

`agent_start` accepts `secrets: { mode: "blind", allow: [...], allowHosts?: [...] }` for local spawns: the agent receives only fake tokens plus proxy and CA variables from the configured secrets broker (`AGENTPROTO_SECRETS_BROKER_DIR`), and the broker session is revoked when the session exits or fails to start. `OpenSessionInput` gains an optional `secrets` name list, honoured by the local broker adapter (an unknown name is refused before any session is opened).
