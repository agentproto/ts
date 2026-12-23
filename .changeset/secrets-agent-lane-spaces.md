---
"@agentproto/runtime": minor
"@agentproto/secrets-broker-local": minor
---

`agent_start.secrets` can scope a session to vault spaces over the broker's agent lane. `LocalBrokerAgent` gains `openSession` / `revokeSession` on `agent.sock` (closed session limited to `spaces` and/or secret names; returns the proxy address, CA path and fake-token env only). The runtime accepts `{ mode: "blind", spaces: ["acme/dev"] }` or `spaces: "default"` (the workspace's entry in the daemon's local `secrets.defaultSpaces` config), validated against the space naming rule. The agent-lane path is off by default and enabled with `AGENTPROTO_SECRETS_AGENT_LANE=1`; the existing admin-lane behaviour is unchanged. The broker session is revoked when the agent session ends, and a session without `secrets` gets no proxy and no fake token.
