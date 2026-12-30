---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`create_agent` and `agentproto agent create` no longer stamp a Claude model on an agent created without one. They use this installation's default: the model role `agent.default` (`agentproto config set models.agent.default <model-id>`), else the model the default harness presets agree on. With neither set, creation asks for `model` / `--model`.

When upgrading: if your default harness presets name different models, run `agentproto config set models.agent.default <model-id>` once, or calls that omit the model will be refused.

A `create_tool` refusal now gives the operator's commands: create an agent with `--grant create_tool`, start the session with that agent, and expect each call of the created tool to ask for approval. No right is added.
