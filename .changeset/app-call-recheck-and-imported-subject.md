---
"@agentproto/runtime": patch
---

Two optional seams on an app tool call (`AppToolCallDeps`); a call that supplies neither behaves as before.

- `recheckBeforeRun` is asked once a person's yes was used for the call (waited for, or already held), as the last awaited step before the tool runs. It covers an app's own tool, a cross-app `approve` tool and a daemon tool an approval rule holds. A refusal or a throw runs nothing and answers `errorCode: "access_withdrawn"`; the yes is spent.
- `importedCallSubject` gives the imported-call guard an identity without judging the app's own tools as an unidentified caller.
