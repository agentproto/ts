---
"@agentproto/runtime": minor
---

Owner opening can answer some imported tools, only when the operator agrees in the daemon's configuration: `apps.ownerOpening.importedOpen` lists, per app, an import alias and exact tool names (no wildcard, no prefix). The app's manifest cannot create or widen that agreement and can still remove a tool with `ui.remote.close`; the alias must be bound to the opening app, the host's closed set keeps its priority, and the agreement is read again at every call. With no entry, every imported tool stays closed as before. A wrong form makes the setting invalid and closes the opening. The imported-call guard now knows a call comes from an owner's key: it is judged for `owner-opening:<account>`, anything that would ask a human is refused, a `bypass` line never applies, and a tool announcing `x-client-resolve` is refused to the key.
