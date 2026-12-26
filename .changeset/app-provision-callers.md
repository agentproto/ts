---
"@agentproto/runtime": patch
"@agentproto/cli": patch
---

`agentproto steward`, `agentproto maintain` and the `maintain_run` tool now install their bundled app with `app_provision`: an app the user installed from their own folder keeps its folder, data and record, and the command says which copy it uses and how to switch. A daemon that does not know `app_provision` still gets `app_install`.
