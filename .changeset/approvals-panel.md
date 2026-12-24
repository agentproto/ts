---
"@agentproto/runtime": minor
"@agentproto/apps": minor
---

A read-only approvals panel. It lists what waits for a person (requests, held harness prompts, questions) and the requests already decided, and says for each one why it is there, since when, and where to answer. It decides nothing and holds no link that does. It is served on an origin of its own and reads the daemon's inbox there, the one read that origin may make; no tool is added. It is opened at `/apps/@agentproto/approvals/ui` on the daemon's address (the page redirects to its own origin); it is not in the app catalog, and a link to it comes later.

`GET /approvals/inbox` takes `decided=true`: every decided request (any status but `pending`), newest opened first, with the same cursor. Only `true` is admitted, and it cannot be combined with `status` or `state`. The id `@agentproto/approvals` belongs to the panel: an installed app cannot take it.

The registry no longer loads a record stored under the id of a built-in panel that is served on its own origin (an app installed before the panel existed): the panel is served under that id, the daemon logs one line naming the id, and the record and the app's files are left where they are.
