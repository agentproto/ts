---
"@agentproto/runtime": patch
---

An empty tool list is now an empty allowlist. `?allowTools=` present but empty on a `/mcp` mount admits no tool (an absent parameter still applies no allowlist). An agent manifest that declares `tools: []`, or a list with no entry naming a daemon tool, gives the session no daemon tool and no gateway mount, with a launch warning; the same holds for a workflow agent step and for `agent_start`, and the empty list is kept on the session record across a restart or fresh continuation. A manifest with no `tools` key is unchanged. The authoring tools (`create_agent`, `create_tool`, `delete_tool`, `created_tool_call`) and `self_inspect` now obey `allowTools` and `denyTools` like every other tool; `profile` and deferred loading are unchanged.
