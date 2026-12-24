---
"@agentproto/run": minor
"@agentproto/runtime": minor
---

In `app_call`, the calling app is proven by its call token.

A valid call token (header `x-agentproto-app-call` on `/mcp`) names the calling app: `callerAppId` becomes optional with a token, and a different value is refused. A token that is malformed, unknown, expired or from another daemon is refused, never read as no token. A step of a workflow calls as the app that owns the workflow file. Without either, `callerAppId` is a declaration: it is counted and written once per pair of apps (without the content of the call), and the operator-only setting `tools.appCallDeclared` (`report` by default, `on`) refuses it.

The session behind a token stays behind the run the call starts, at any depth of calls: its explicit refusals and the rules written for it judge the provider's tools as if it called them, and its own refusal of `app_call` applies to the call.

The provider's tools are told the calling app by `AGENTPROTO_CALLER_APP_ID` and `AGENTPROTO_CALLER_APP_PROVED`, always set by the daemon (empty when no app called), and `WorkflowRun` gains an optional `callerApp` field (`{ appId, proved }`); a record without it reads as before. The token is never written to the run, the journal, an error or the provider.
