---
"@agentproto/runtime": patch
---

A session that belongs to an app, itself or through a session that launched it, reaches its own app among the apps served on their own address (`apps.isolated`). The app's own agent also reaches what the app's `requires.apps` named when it was installed: the listed tools, and the listed workflows through `app_call` with the app as `callerAppId`. A `read` tool of another such app now has to be named there. A session with more than 16 launchers behind it, or whose launchers form a loop, reaches no app served on its own address, even when it belongs to no app. The operator and the other sessions of no app are unchanged.
