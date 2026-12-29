---
"@agentproto/runtime": patch
"@agentproto/workflow-runtime": patch
---

A workflow step whose agent says `model: auto` is resolved by the same selection as `app_run`: the first connected harness that is installed here and reads no model from its AGENT.md, carrying that choice's auth profile, preset model and turn-retry settings into the step (`AgentRefResolution.access` and `.turnRetry`, used while the step spawns the adapter the host chose). When no harness is usable the step fails to compile with the same guidance as `app_run`. A step cannot try a candidate's start at compile time, so a candidate that is installed but fails to start is not replaced by the next one, as `app_run` does.

The choice is reported in the step's warnings ("running on <harness> (<reason>)"), so it shows in the run result.

A default preset that names an access profile now sends that profile (with its model and retry) with the step, as `app_run` does through its spawn; the host refuses the step when the profile cannot be applied, and never runs it on another account. An unusable `model: auto` agent that no step is known to use (a workflow with a subworkflow step resolves every agent of the app) no longer fails the launch: only a step that uses it fails to compile.
