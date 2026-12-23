---
"@agentproto/runtime": minor
---

Sandbox sessions can now use vault secrets blind through a host relay. With `AGENTPROTO_SECRETS_SANDBOX_RELAY=1` and `AGENTPROTO_SECRETS_AGENT_LANE=1`, `agent_start` accepts `secrets` for a sandbox: the box gets fake tokens, `HTTPS_PROXY` pointing at the relay and a per-session CA, while real values stay on the host. Without the flags the `secrets_unsupported_target` refusal is unchanged.
