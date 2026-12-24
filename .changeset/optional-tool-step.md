---
"@agentproto/workflow": minor
"@agentproto/workflow-runtime": minor
"@agentproto/workflow-mastra": minor
"@agentproto/runtime": minor
---

A workflow `tool` step can be marked `optional: true` for a tool another app may provide. `app_install` no longer refuses a workflow whose only reference to a missing tool is from optional steps: it adds a warning naming the tool and the workflow, and still refuses when any required step cites the tool. When the step starts, the daemon checks that the tool is registered at that moment; if it is not, the step succeeds with `{ "unavailable": true, "tool": "<id>" }`, is not cached, and the workflow continues. Only absence is tolerated: a tool error, a refused session or approval, a timeout or a daemon that is not ready fails the step. `optional` must be a boolean on a `tool` step.
