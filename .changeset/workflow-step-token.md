---
"@agentproto/runtime": patch
---

A workflow step is given its session token, on its daemon mount and in an owner-only file, like a session that is launched; with the default `shadow` mode an ordinary step now has a token and its file, where it had none. A step that has no daemon mount is noted as one that was given no token, except one that declares an empty tool list. The token is revoked if the start fails or the run is cancelled while the step starts. The step of an app is given none: its own access to the daemon is the one of `apps.door`. No configuration default changes.
