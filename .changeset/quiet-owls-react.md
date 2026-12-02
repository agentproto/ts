---
"@agentproto/runtime": minor
---

React to declared app events and scan the `on:` maps of agents bundled in installed apps. An app can declare events and emit them from its MCP server, but reactions accepted two host events only and bundled agents were never scanned. Declared app events are now registered for routines and `on:` maps, reactions fire once per `eventId`, and the new `session:message` action delivers the event into a session at its declared urgency (a binding may lower it, never raise it).
