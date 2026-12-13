---
"@agentproto/runtime": minor
"@agentproto/cli": minor
---

App tool calls run under a user-set execution mode, resolved per call from the daemon config's `tools.modes` record: `auto` runs without a prompt while the action gate still decides, `approve` asks through the approval engine, `bypass` runs without a prompt and ignores the action gate's ask verdict (an explicit deny still applies). A TOOL.md can declare the action it performs (`metadata["agentproto.action"]`), which registers the action in the action gate's registry; a user pin then applies per tool (`app:<appId>/<toolId>`) or per action (`action:<action>`). A settings line may add `approver` (`human` by default, `agent` or `any`), which only rides on `approve` and is written onto the approval request; nothing reads it yet, so it changes no behavior. `human` remains accepted as a deprecated alias of `approve`: reads normalize it to `approve` with approver `human`, and both write surfaces store `approve`. New MCP tools (`tool_modes_get`, `tool_modes_set`) and a new `agentproto tool-modes` command (`set` takes `--approver` on `approve`) manage the pins.
