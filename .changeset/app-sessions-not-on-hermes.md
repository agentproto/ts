---
"@agentproto/runtime": minor
---

App sessions no longer run on Hermes, because a Hermes session shares state from the user's own Hermes home. Support returns once an app session gets its own.

Behavior change for apps that name Hermes: `app_run`, a step of the app's workflow, a restart, a resume, a continuation or a handoff to Hermes is now refused with `app_harness_unsupported` (or the equivalent error of that path) and a message that asks for another agent, for example Claude Code or Codex. An agent that leaves its harness to the machine skips Hermes for the next one, and `harnessReason` says so. Hermes sessions the user starts are unchanged.
