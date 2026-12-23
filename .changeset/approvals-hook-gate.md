---
"@agentproto/runtime": minor
---

A `gate` action of `.agentproto/hooks.json` whose command passes no longer approves a held prompt that a written `approvals.rules` rule has a say over: hooks.json lives in the workspace, so it may harden a rule but never lift one. While the rules are read, when they cannot be read, or when a rule reserved the request for its responders, the prompt stays held and the session says why; a failing command still refuses, and with no written rule nothing changes.
