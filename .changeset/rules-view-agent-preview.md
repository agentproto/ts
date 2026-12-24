---
"@agentproto/runtime": minor
---

`permissions_explain` can read the sealed rules and preview a verdict by agent name, both read-only. `rules: true` returns one row per sealed rule (layer, target, verdict, responders, exception) with the author, channel and date of the seal for the whole block (not recorded per rule, so read as unknown), and shows rules written by hand outside the seal apart, with the effect they really have. `agent` with `target` asks the gate itself, without remembering anything, what it would say for that agent, read as proved and launched by nobody; the answer lists what only a real session decides, and says when no rule is written for the agent. Both are the operator's lens: an app call is refused, and a session may name only its own agent.
