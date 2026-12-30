---
"@agentproto/runtime": patch
---

Two optional seams on an app tool call (`AppToolCallDeps`); a call that supplies neither behaves as before.

- `recheckBeforeRun` is asked once a person's yes was used for the call (waited for, or already held). It is the last step awaited before the call is handed over: for a bundled tool that is the run itself; an imported tool still connects to its server after it, and a daemon tool still reaches the in-process server. It covers an app's own tool, a cross-app `approve` tool and a daemon tool an approval rule holds. A refusal or a throw runs nothing and answers `errorCode: "access_withdrawn"`; the yes is spent.
- `importedCallSubject` gives the imported-call guard an identity without judging the app's own tools as an unidentified caller.

A call that supplies either seam is not handed to a daemon tool that would reach an import or an app tool without them: `mcp_imported_call`, `mcp_app_tool_call`, `app_module_call`, `created_tool_call`, or the MCP name of an installed app's `exposes.tools` entry. An imported tool under `recheckBeforeRun` also needs an identity, or it is refused. Under either seam, a blank `importedCallSubject` or `unidentifiedCaller` is refused.
