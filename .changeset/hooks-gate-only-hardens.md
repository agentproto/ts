---
"@agentproto/runtime": minor
---

A `gate` rule of `.agentproto/hooks.json` only hardens. A failing command still denies the request; a passing command no longer approves it, the request stays held for an answer and the session says so. To approve such requests without an answer, write an `allow` rule for the tool in `approvals.rules`: the command still has to pass.
