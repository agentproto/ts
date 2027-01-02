# @agentproto/secrets-broker-local

## 0.3.4

### Patch Changes

- @agentproto/secrets@2.7.1

## 0.3.3

### Patch Changes

- Updated dependencies [02533bd]
- Updated dependencies [86a79f0]
  - @agentproto/secrets@2.7.0

## 0.3.2

### Patch Changes

- Updated dependencies [fae136d]
- Updated dependencies [16ee026]
  - @agentproto/secrets@2.6.4

## 0.3.1

### Patch Changes

- @agentproto/secrets@2.6.3

## 0.3.0

### Minor Changes

- e0b5a6d: `agent_start.secrets` can scope a session to vault spaces over the broker's agent lane. `LocalBrokerAgent` gains `openSession` / `revokeSession` on `agent.sock` (closed session limited to `spaces` and/or secret names; returns the proxy address, CA path and fake-token env only). The runtime accepts `{ mode: "blind", spaces: ["acme/dev"] }` or `spaces: "default"` (the workspace's entry in the daemon's local `secrets.defaultSpaces` config), validated against the space naming rule. The agent-lane path is off by default and enabled with `AGENTPROTO_SECRETS_AGENT_LANE=1`; the existing admin-lane behaviour is unchanged. The broker session is revoked when the agent session ends, and a session without `secrets` gets no proxy and no fake token.
- 9bf4c03: `agent_start.secrets.envTemplate` takes inline dotenv text whose values may be `$$SECRET[project/env/NAME]$$` references (or `NAME.part` for a composite secret). On the broker's agent lane (`AGENTPROTO_SECRETS_AGENT_LANE=1`) the daemon resolves them within the session's spaces and sets the variables in the agent's environment as the session's fake tokens; plain lines pass through, and no real value or template text is ever logged. The spawn is refused before any session starts for a reserved, duplicate or malformed key, an oversized template, the admin lane, or a `sandbox`, `cloud` or device target; a reference that is unknown or outside the session's spaces fails the session open with one neutral error.

  `LocalBrokerAgent.openSession` accepts `refs` and returns `tokens` (reference to fake token).

### Patch Changes

- @agentproto/secrets@2.6.2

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
