# @agentproto/secrets-broker-local

## 0.2.3

### Patch Changes

- @agentproto/secrets@2.6.1

## 0.2.2

### Patch Changes

- Updated dependencies [5afa66e]
  - @agentproto/secrets@2.6.0

## 0.2.1

### Patch Changes

- 282c2f0: Docs sync with current behavior: the REACH README documents the `ordinal` envelope field and the `ordinal?` field on the webhook `close` body; the `@agentproto/secrets-broker-local` README documents `openSession`'s optional `secrets` name list and `allowHosts`.
- Updated dependencies [386d931]
  - @agentproto/secrets@2.5.1

## 0.2.0

### Minor Changes

- 63a5f77: `agent_start` accepts `secrets: { mode: "blind", allow: [...], allowHosts?: [...] }` for local spawns: the agent receives only fake tokens plus proxy and CA variables from the configured secrets broker (`AGENTPROTO_SECRETS_BROKER_DIR`), and the broker session is revoked when the session exits or fails to start. `OpenSessionInput` gains an optional `secrets` name list, honoured by the local broker adapter (an unknown name is refused before any session is opened).

### Patch Changes

- Updated dependencies [63a5f77]
- Updated dependencies [ba7ad47]
  - @agentproto/secrets@2.5.0

## 0.1.0

### Minor Changes

- a3a37dd: New package: implements the `@agentproto/secrets` `Broker` contract over the admin and agent unix sockets of a local blind-secrets broker daemon, with strictly separated planes (`LocalBrokerAdmin`, `LocalBrokerAgent`, `LocalBroker`).

### Patch Changes

- Updated dependencies [4615d68]
- Updated dependencies [56b04d6]
  - @agentproto/secrets@2.4.0
