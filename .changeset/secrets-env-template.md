---
"@agentproto/runtime": minor
"@agentproto/secrets-broker-local": minor
---

`agent_start.secrets.envTemplate` takes inline dotenv text whose values may be `$$SECRET[project/env/NAME]$$` references (or `NAME.part` for a composite secret). On the broker's agent lane (`AGENTPROTO_SECRETS_AGENT_LANE=1`) the daemon resolves them within the session's spaces and sets the variables in the agent's environment as the session's fake tokens; plain lines pass through, and no real value or template text is ever logged. The spawn is refused before any session starts for a reserved, duplicate or malformed key, an oversized template, the admin lane, or a `sandbox`, `cloud` or device target; a reference that is unknown or outside the session's spaces fails the session open with one neutral error.

`LocalBrokerAgent.openSession` accepts `refs` and returns `tokens` (reference to fake token).
