---
"@agentproto/runtime": minor
---

`app_run` can choose the harness. An AGENT.md that says `model: auto` with no `metadata.harness` leaves the choice to the machine: when the call names no `harness`, `model` or `access` either, the daemon tries your default harness presets, then Claude Code or Codex when signed in, then an API key alone, and keeps the first that is installed and starts for the app. `sessions[]` in the `app_run` and `app_status` results carries `harness` and `harnessReason`, and when nothing starts the error says what to connect. An app or a call that names a harness, a model or an account behaves as before.
