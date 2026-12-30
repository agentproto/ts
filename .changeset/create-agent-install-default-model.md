---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

`create_agent` and `agentproto agent create` take this installation's default model when none is given: the model role `agent.default` (`agentproto config set models.agent.default <model-id>`), else the model the default harness presets agree on, else `claude-sonnet-5` — the model earlier versions stamped — with a warning saying what to set. `create_agent` returns the warning in `warnings`; the CLI prints it on stderr and still succeeds. Nothing breaks on upgrade.

A `create_tool` refusal now gives the operator's commands: create an agent with `--grant create_tool`, start the session with that agent, and expect each call of the created tool to ask for approval. No right is added.
