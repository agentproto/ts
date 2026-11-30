---
"@agentproto/runtime": patch
"@agentproto/reach-signal": minor
---

Add `@agentproto/reach-signal`, a REACH webhook receiver that relays a tell to Signal through a signal-cli REST API. A Signal route is one `webhook` line in `reach.routes`; the daemon has no Signal code. The receiver reserves each `dedupeKey` before sending, bounds its memory and the request body, validates its secret at construction, and truncates by code point. In the runtime, the approval engine no longer imports or names Telegram: the Telegram surfaces and bridge route now come from a contributor passed to `resolveApprovalSurfaces`, with unchanged behaviour.
