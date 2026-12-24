---
"@agentproto/runtime": minor
---

A `gate` action of `.agentproto/hooks.json` whose command passes no longer approves a held prompt that a written `approvals.rules` rule has a say over: hooks.json lives in the workspace, so it may harden a rule but never lift one. While the rules are read, when they cannot be read, or when a rule reserved the request for its responders, the prompt stays held and the session says why; a failing command still refuses, and with no written rule nothing changes. While the command runs the prompt is marked as being checked, so a delegate answering through `permissions_respond` is told to retry, whatever the rules say (this includes a prompt no rule names: a deliberate hardening); the rules are read a second time after the command and that reading alone is applied. The owner can still answer at any time.
